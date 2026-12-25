"""Offline regression for the shared KIS token lifecycle and R2 security boundary."""
from __future__ import annotations

import io
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch

import requests
from botocore.exceptions import ClientError

from kis_auth import KISError, KISTokenAuth, KST, TokenState
from kis_domestic_provider import KISDomesticPrices
from kis_provider import KISOverseasPrices, LIVE_BASE_URL, PAPER_BASE_URL
from kis_token_store import R2TokenStore, configured_token_store
from kis_universe import fetch_us_market_cap_candidates

APP_KEY = "synthetic-app-key"
APP_SECRET = "synthetic-app-secret"
ENCRYPTION_KEY = b"x" * 32
OLD_TOKEN = "synthetic-original-token"
NEW_TOKEN = "synthetic-replacement-token"


def s3_error(code, status):
    return ClientError({"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}, "test")


class FakeR2:
    """Process-safe substitute for conditional S3 reads and writes."""

    def __init__(self, path):
        self.path = path
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE IF NOT EXISTS objects (bucket, key, body, version, PRIMARY KEY (bucket, key))")

    def get_object(self, *, Bucket, Key):
        with closing(sqlite3.connect(self.path)) as db:
            item = db.execute(
                "SELECT body, version FROM objects WHERE bucket = ? AND key = ?", (Bucket, Key)
            ).fetchone()
        if item is None:
            raise s3_error("NoSuchKey", 404)
        data, version = item
        return {"Body": io.BytesIO(data), "ETag": version}

    def put_object(self, *, Bucket, Key, Body, IfMatch=None, IfNoneMatch=None):
        version = f'"{os.urandom(16).hex()}"'
        with closing(sqlite3.connect(self.path)) as db, db:
            if IfNoneMatch == "*":
                changed = db.execute("INSERT OR IGNORE INTO objects VALUES (?, ?, ?, ?)", (Bucket, Key, Body, version))
            else:
                changed = db.execute(
                    "UPDATE objects SET body = ?, version = ? WHERE bucket = ? AND key = ? AND version = ?",
                    (Body, version, Bucket, Key, IfMatch),
                )
            if not changed.rowcount:
                raise s3_error("PreconditionFailed", 412)
        return {"ETag": version}


def response(payload, status=200):
    return Mock(status_code=status, ok=status == 200, json=Mock(return_value=payload), headers={})


def issued(token, expiry):
    return response({
        "access_token": token,
        "access_token_token_expired": datetime.fromtimestamp(expiry, KST).strftime("%Y-%m-%d %H:%M:%S"),
        "expires_in": 86400,
    })


def token_store(r2, app_key=APP_KEY, base_url=LIVE_BASE_URL):
    return R2TokenStore(r2, "synthetic-kis-bucket", ENCRYPTION_KEY, base_url, app_key)


def collect_in_process(store_path, domestic):
    # A clean interpreter emulates a separate Actions job. A ready file from
    # each collector ensures both jobs contend for the same cold store.
    Path(f"{store_path}.{domestic}.ready").touch()
    peer = Path(f"{store_path}.{not domestic}.ready")
    deadline = time.monotonic() + 15
    while not peer.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError("The other mock collector failed to start.")
        time.sleep(0.05)

    with patch("kis_provider.configured_token_store", return_value=token_store(FakeR2(store_path))):
        session = Mock()
        session.post.return_value = issued(NEW_TOKEN, time.time() + 3600)
        session.get.return_value = response({"rt_cd": "0", "output2": []})
        client_type = KISDomesticPrices if domestic else KISOverseasPrices
        client = client_type(APP_KEY, APP_SECRET, session=session)
        result = client.domestic_daily_bars("005930") if domestic else client.daily_bars("AAPL")
        if not result.empty or session.get.call_args.kwargs["headers"]["authorization"] != f"Bearer {NEW_TOKEN}":
            raise AssertionError("The mock collection did not use the shared token.")
        print(session.post.call_count)


class Clock:
    """A wall clock that moves only when the code under test waits or sends."""

    def __init__(self, now):
        self.now = now

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    def patch(self):
        return patch.multiple("kis_auth.time", time=self.time, sleep=self.sleep, monotonic=self.time)


class SharedKISTokenTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.r2 = FakeR2(os.path.join(directory, "r2.sqlite"))
        self.store = token_store(self.r2)
        self.session = Mock()
        self.now = int(time.time())

    def auth(self, store=None, session=None):
        return KISTokenAuth(session or self.session, LIVE_BASE_URL, APP_KEY, APP_SECRET, 20, store or self.store)

    def provider(self, kind=KISOverseasPrices):
        with patch("kis_provider.configured_token_store", return_value=self.store):
            return kind(APP_KEY, APP_SECRET, session=self.session)

    def post_sequence(self, clock, *steps):
        """Each step is (seconds the request takes, response or exception)."""
        remaining = list(steps)
        sent_at = []

        def post(*args, **kwargs):
            sent_at.append(clock.now)
            elapsed, result = remaining.pop(0)
            clock.now += elapsed
            if isinstance(result, Exception):
                raise result
            return result

        self.session.post.side_effect = post
        return sent_at

    def test_shared_resend_happens_while_the_reservation_is_owned(self):
        clock = Clock(self.now)
        timeout = requests.exceptions.ConnectTimeout()
        sent_at = self.post_sequence(clock, (20, timeout), (20, timeout), (1, issued(NEW_TOKEN, self.now + 3600)))
        with clock.patch():
            self.assertEqual(self.auth().get(), NEW_TOKEN)
        self.assertEqual(len(sent_at), 3)
        self.assertEqual(self.store.read()[0].token, NEW_TOKEN)

    def test_shared_resend_stops_before_the_reservation_runs_out(self):
        # A request may outlast its timeout, for example across several addresses.
        for elapsed in (190, 400):
            with self.subTest(elapsed=elapsed):
                self.setUp()
                clock = Clock(self.now)
                sent_at = self.post_sequence(clock, (elapsed, requests.exceptions.ConnectTimeout()))
                with clock.patch(), self.assertRaisesRegex(KISError, "connect_timeout"):
                    self.auth().get()
                self.assertEqual(len(sent_at), 1)

    def test_rate_limit_after_connect_timeouts_stays_inside_the_reservation(self):
        clock = Clock(self.now)
        timeout = requests.exceptions.ConnectTimeout()
        limited = response({"error_code": "EGW00133"}, status=403)
        sent_at = self.post_sequence(clock, *[(20, timeout)] * 4, (20, limited), (1, issued(NEW_TOKEN, self.now + 3600)))
        with clock.patch(), self.assertRaisesRegex(KISError, "EGW00133"):
            self.auth().get()
        self.assertEqual(len(sent_at), 5)
        self.assertLess(sent_at[-1], self.now + 300 - 105)

    def test_shared_resend_stops_when_another_issuer_holds_the_reservation(self):
        clock = Clock(self.now)
        other = TokenState(in_flight=True, blocked_until=self.now + 900)

        def take_over(*args, **kwargs):
            self.store.write(other, self.store.read()[1])
            raise requests.exceptions.ConnectTimeout()

        self.session.post.side_effect = take_over
        with clock.patch(), self.assertRaisesRegex(KISError, "connect_timeout"):
            self.auth().get()
        self.assertEqual(self.session.post.call_count, 1)
        self.assertEqual(self.store.read()[0], other)

    def test_slow_reservation_write_or_check_read_sends_nothing(self):
        # Each case leaves less than the margin only once the slow call returns.
        for slow in ("put_object", "get_object"):
            with self.subTest(slow=slow):
                self.setUp()
                clock = Clock(self.now)
                original = getattr(self.r2, slow)
                calls = []

                def delayed(**kwargs):
                    result = original(**kwargs)
                    calls.append(None)
                    # First call that returns: the reserving write, or the check
                    # read (the cold read before it raises NoSuchKey).
                    if len(calls) == 1:
                        clock.now += 250
                    return result

                with patch.object(self.r2, slow, delayed), clock.patch():
                    with self.assertRaisesRegex(KISError, "temporarily deferred"):
                        self.auth().get()
                self.session.post.assert_not_called()

    def test_two_concurrent_collection_processes_use_one_issuance(self):
        worker = (
            "import runpy, sys; "
            "runpy.run_path(sys.argv[1])['collect_in_process'](sys.argv[2], sys.argv[3] == 'domestic')"
        )
        test_file = Path(__file__).resolve()
        processes = []
        try:
            for market in ("domestic", "overseas"):
                processes.append(subprocess.Popen(
                    [sys.executable, "-c", worker, str(test_file), self.r2.path, market],
                    cwd=test_file.parents[1], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                ))
            issuance_counts = []
            for process in processes:
                stdout, stderr = process.communicate(timeout=30)
                self.assertEqual(process.returncode, 0, stderr)
                issuance_counts.append(int(stdout.strip()))
            self.assertEqual(sorted(issuance_counts), [0, 1])
            self.assertEqual(self.store.read()[0].token, NEW_TOKEN)
        finally:
            for process in processes:
                if process.poll() is None:
                    process.kill()
                process.communicate()

    def test_absolute_kst_expiry_overrides_relative_ttl_and_renews_only_at_expiry(self):
        expiry = self.now + 3600
        self.session.post.side_effect = [issued(OLD_TOKEN, expiry), issued(NEW_TOKEN, expiry + 3600)]
        with patch("kis_auth.time.sleep"), patch("kis_auth.time.time", return_value=self.now):
            self.assertEqual(self.auth().get(), OLD_TOKEN)
        self.assertEqual(self.store.read()[0].expires_at, expiry)
        with patch("kis_auth.time.time", return_value=expiry - 1):
            self.assertEqual(self.auth().get(), OLD_TOKEN)
        self.assertEqual(self.session.post.call_count, 1)
        with patch("kis_auth.time.sleep"), patch("kis_auth.time.time", return_value=expiry):
            self.assertEqual(self.auth().get(), NEW_TOKEN)
        self.assertEqual(self.session.post.call_count, 2)

    def test_returning_same_value_cannot_extend_expiry(self):
        self.store.write(TokenState(OLD_TOKEN, self.now - 1), None)
        self.session.post.return_value = issued(OLD_TOKEN, self.now + 86400)
        with self.assertRaisesRegex(KISError, "expired or rejected"):
            self.auth().get()
        self.assertEqual(self.store.read()[0].expires_at, self.now - 1)
        self.assertEqual(self.session.post.call_count, 1)

    def test_shared_bootstrap_rejects_relative_only_expiration(self):
        self.session.post.return_value = response({"access_token": OLD_TOKEN, "expires_in": 86400})
        with self.assertRaisesRegex(KISError, "no absolute expiration"):
            self.auth().get()
        self.assertFalse(self.store.read()[0].token)

    def test_shared_auth_error_replays_overseas_domestic_and_ranking_reads_once(self):
        for kind, get in (
            (KISOverseasPrices, lambda p: p.daily_bars("AAPL", pause_seconds=0)),
            (KISDomesticPrices, lambda p: p.domestic_daily_bars("005930", pause_seconds=0)),
            (KISOverseasPrices, lambda p: fetch_us_market_cap_candidates(p, max_pages=1)),
        ):
            with self.subTest(provider=kind.__name__, endpoint=get):
                _, version = self.store.read()
                self.store.write(TokenState(OLD_TOKEN, self.now + 3600), version)
                self.session.reset_mock()
                self.session.get.side_effect = [
                    response({"rt_cd": "1", "msg_cd": "EGW00123"}, 500),
                    response({"rt_cd": "0", "output2": []}),
                ]
                self.session.post.return_value = issued(NEW_TOKEN, self.now + 7200)
                with patch("kis_auth.time.sleep"):
                    self.assertTrue(get(self.provider(kind)).empty)
                headers = [call.kwargs["headers"]["authorization"] for call in self.session.get.call_args_list]
                self.assertEqual(headers, [f"Bearer {OLD_TOKEN}", f"Bearer {NEW_TOKEN}"])
                self.session.post.assert_called_once()

    def test_rejected_old_token_reuses_newer_shared_record(self):
        version = self.store.write(TokenState(OLD_TOKEN, self.now + 3600), None)
        old_client = self.auth()
        self.assertEqual(old_client.get(), OLD_TOKEN)
        self.store.write(TokenState(NEW_TOKEN, self.now + 3600), version)
        self.assertEqual(old_client.get(rejected=OLD_TOKEN), NEW_TOKEN)
        self.session.post.assert_not_called()

    def test_reservation_prevents_expired_owner_from_overwriting_new_token(self):
        initial = self.store.write(TokenState(OLD_TOKEN, self.now - 1), None)
        abandoned = self.store.write(TokenState(OLD_TOKEN, self.now - 1, self.now + 300, in_flight=True), initial)
        with patch("kis_auth.WAIT_FOR_WRITER_SECONDS", 0), self.assertRaisesRegex(KISError, "deferred"):
            self.auth().get()
        self.session.post.assert_not_called()
        self.session.post.return_value = issued(NEW_TOKEN, self.now + 3600)
        with patch("kis_auth.time.time", return_value=self.now + 301), patch("kis_auth.time.sleep"):
            self.assertEqual(self.auth().get(), NEW_TOKEN)
        self.assertIsNone(self.store.write(TokenState(OLD_TOKEN, self.now + 3600), abandoned))
        self.assertEqual(self.store.read()[0].token, NEW_TOKEN)
        self.session.post.assert_called_once()

    def test_valid_in_process_token_is_reused_during_store_outage(self):
        self.store.write(TokenState(OLD_TOKEN, self.now + 3600), None)
        damaged = Mock(wraps=self.r2)
        auth = self.auth(store=token_store(damaged))
        self.assertEqual(auth.get(), OLD_TOKEN)
        damaged.get_object.side_effect = RuntimeError("store outage")
        self.assertEqual(auth.get(), OLD_TOKEN)
        damaged.get_object.assert_called_once()
        self.session.post.assert_not_called()

    def test_repeated_rejection_blocks_callers_and_does_not_reissue(self):
        self.store.write(TokenState(OLD_TOKEN, self.now + 3600), None)
        self.session.post.return_value = issued(NEW_TOKEN, self.now + 3600)
        self.session.get.return_value = response({"rt_cd": "1", "msg_cd": "EGW00121"}, 401)
        client = self.provider()
        with patch("kis_auth.time.sleep"):
            with self.assertRaisesRegex(KISError, "replacement token rejected"):
                client.daily_bars("AAPL", pause_seconds=0)
        with self.assertRaisesRegex(KISError, "deferred"):
            client.daily_bars("MSFT", pause_seconds=0)
        with self.assertRaisesRegex(KISError, "cooldown"):
            self.auth().get()
        self.assertTrue(self.store.read()[0].rejected)
        self.assertEqual(self.session.get.call_count, 2)
        self.session.post.assert_called_once()

    def test_transient_price_retry_cannot_reset_token_replay_budget(self):
        self.store.write(TokenState(OLD_TOKEN, self.now + 3600), None)
        self.session.post.return_value = issued(NEW_TOKEN, self.now + 3600)
        self.session.get.side_effect = [
            response({"rt_cd": "1", "msg_cd": "EGW00121"}, 401),
            response({}, 503),
            response({"rt_cd": "1", "msg_cd": "EGW00121"}, 401),
        ]
        client = self.provider()
        with patch("kis_auth.time.sleep"), self.assertRaisesRegex(KISError, "replacement token rejected"):
            client.daily_bars("AAPL", pause_seconds=0)
        self.assertEqual(self.session.get.call_count, 3)
        self.session.post.assert_called_once()
        self.assertTrue(self.store.read()[0].rejected)

    def test_unconfirmed_auth_status_does_not_trigger_refresh_and_errors_are_safe(self):
        self.store.write(TokenState(OLD_TOKEN, self.now + 3600), None)
        leaked = " ".join((OLD_TOKEN, APP_KEY, APP_SECRET))
        self.session.get.return_value = response({"msg_cd": leaked, "msg1": leaked}, 403)
        with self.assertRaisesRegex(KISError, "HTTP 403") as result:
            self.provider().daily_bars("AAPL", pause_seconds=0)
        self.assertNotIn(leaked, str(result.exception))
        for value in (OLD_TOKEN, APP_KEY, APP_SECRET):
            self.assertNotIn(value, str(result.exception))
        self.session.post.assert_not_called()

    def test_unknown_or_failed_storage_never_issues_without_a_reservation(self):
        for operation in ("get_object", "put_object"):
            with self.subTest(operation=operation):
                mock = Mock(wraps=self.r2)
                getattr(mock, operation).side_effect = RuntimeError(APP_SECRET)
                auth = self.auth(store=token_store(mock))
                with self.assertRaisesRegex(KISError, "shared store") as result:
                    auth.get()
                with self.assertRaisesRegex(KISError, "deferred"):
                    auth.get()
                self.session.post.assert_not_called()
                self.assertNotIn(APP_SECRET, "".join(traceback.format_exception(result.exception)))

    def test_successful_issuance_survives_failed_publication_only_in_issuing_process(self):
        mock = Mock(wraps=self.r2)
        def fail_publication(**kwargs):
            if "IfMatch" in kwargs:
                raise RuntimeError(APP_SECRET)
            return self.r2.put_object(**kwargs)

        mock.put_object.side_effect = fail_publication
        self.session.post.return_value = issued(NEW_TOKEN, self.now + 3600)
        auth = self.auth(store=token_store(mock))
        with patch("kis_auth.time.sleep"):
            self.assertEqual(auth.get(), NEW_TOKEN)
        self.assertEqual(auth.get(), NEW_TOKEN)
        persisted, _ = self.store.read()
        self.assertTrue(persisted.in_flight)
        self.assertFalse(persisted.token)
        with patch("kis_auth.WAIT_FOR_WRITER_SECONDS", 0):
            with self.assertRaisesRegex(KISError, "deferred"):
                self.auth().get()
        self.session.post.assert_called_once()

    def test_storage_is_encrypted_and_app_and_mode_are_isolated(self):
        state = TokenState(OLD_TOKEN, self.now + 3600)
        live, paper, other = self.store, token_store(self.r2, base_url=PAPER_BASE_URL), token_store(self.r2, "another-app")
        self.assertEqual(len({live.key, paper.key, other.key}), 3)
        live.write(state, None)
        self.assertEqual(paper.read()[0], TokenState())
        self.assertEqual(other.read()[0], TokenState())
        stored = self.r2.get_object(Bucket=live.bucket, Key=live.key)["Body"].read()
        for value in (OLD_TOKEN, APP_KEY, APP_SECRET):
            self.assertNotIn(value.encode(), stored)
            self.assertNotIn(value, live.key)
            self.assertNotIn(value, repr(state))
        self.r2.put_object(Bucket=live.bucket, Key=paper.key, Body=stored, IfNoneMatch="*")
        with self.assertRaisesRegex(KISError, "store read unavailable"):
            self.auth(store=paper).get()
        self.session.post.assert_not_called()

    def test_credential_echoes_are_absent_from_token_errors_and_event_log(self):
        self.session.post.return_value = response(
            {"error_code": APP_SECRET, "error_description": f"{OLD_TOKEN} {APP_KEY}"},
            403,
        )
        stream = io.StringIO()
        with patch("sys.stderr", stream), self.assertRaises(KISError) as result:
            self.auth().get()
        recorded = stream.getvalue() + str(result.exception)
        self.assertIn("event=refresh_failed count=1", recorded)
        for value in (OLD_TOKEN, APP_KEY, APP_SECRET):
            self.assertNotIn(value, recorded)

    def test_partial_configuration_fails_closed(self):
        with patch.dict(os.environ, {"KIS_TOKEN_STORE_CONFIG": APP_SECRET}):
            with self.assertRaises(KISError) as result:
                configured_token_store(LIVE_BASE_URL, APP_KEY)
        self.assertNotIn(APP_SECRET, str(result.exception))


if __name__ == "__main__":
    unittest.main()
