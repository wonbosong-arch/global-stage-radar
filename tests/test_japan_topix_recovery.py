"""Issue #504: a same-slot continuation recovers TOPIX 500 closes the first run left behind."""
from datetime import date
from gzip import compress
import json
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

import pandas as pd

from automation.check_sites_collection import (
    INCOMPLETE, RECOVERY_JOB, RECOVERY_STEP, SAVED_COLLECTIONS, TOPIX_STEP, only_incomplete_saved_closes,
)
from japan_topix500 import JPX_FILE, TOPIX_PRICES, TOPIX_ROSTER, build_roster, read_topix_prices
from kis_provider import KISError
from refresh_japan_candidate_prices import TOPIX_CHECKPOINT, refresh_topix, topix_failure
from test_japan_sector_research import make_prices
from test_japan_stock_research import NOW, START, TARGET
from test_japan_topix500 import workbook

SYMBOLS = [str(code) for code in range(1001, 1151)]
# Two sessions behind: the day before the target was also missed.
STALE = "2026-11-25"
ROOT = Path(__file__).resolve().parents[1]


def stored_prices(latest):
    frame = pd.concat([make_prices(symbol, START, end) for symbol, end in latest.items()])
    frame["date"] = frame.date.dt.strftime("%Y-%m-%d")
    return compress(frame.to_csv(index=False).encode(), mtime=0)


class Store:
    """The private store's conditional writes: a stale ETag is refused."""

    def __init__(self, prices):
        roster = build_roster(workbook(), b"synthetic-only", JPX_FILE, set(SYMBOLS), date(2026, 11, 27))
        roster["scheduled"] = True
        self.objects = {TOPIX_ROSTER: (json.dumps(roster).encode(), 1), TOPIX_PRICES: (prices, 1)}

    def get(self, key, **_):
        return self.objects.get(key, (None, None))

    def put(self, key, payload, *, previous=None):
        if self.objects[key][1] != previous:
            raise RuntimeError("Private Sites input write failed")
        self.objects[key] = payload, previous + 1

    def latest(self):
        payload = self.objects[TOPIX_PRICES][0]
        return read_topix_prices(payload, NOW.date(), TARGET).groupby("symbol").date.max().to_dict()


class Client:
    def __init__(self, seconds=0, restated=(), stop_after=None, errors=()):
        self.now, self.seconds, self.restated = 0, seconds, set(restated)
        self.stop_after, self.errors, self.requested = stop_after, dict(errors), []

    def daily_bars(self, symbol, **_):
        if len(self.requested) == self.stop_after:
            raise KeyboardInterrupt  # the runner is stopped; nothing below may catch this
        self.requested.append(symbol)
        self.now += self.seconds
        if symbol in self.errors:
            raise self.errors[symbol]
        fresh = make_prices(symbol, START, TARGET)
        if symbol in self.restated:
            fresh[["open", "high", "low", "close"]] *= .5
        return fresh


class TopixRecoveryTests(TestCase):
    def run_close(self, store, client, slot="2026-11-27T08:30:00+00:00"):
        """One job's `--topix500` collection for the slot; returns its step outputs."""
        outputs = {}
        with patch.dict("os.environ", {"JAPAN_STOCK_RESEARCH_SYMBOLS": "disabled", "SCHEDULED_SLOT": slot}), \
             patch("refresh_japan_candidate_prices.monotonic", side_effect=lambda: client.now), \
             patch("refresh_japan_candidate_prices.KISOverseasPrices", return_value=client), \
             patch("refresh_japan_candidate_prices.write_step_outputs", side_effect=outputs.update):
            refresh_topix(store, NOW, TARGET, TARGET, 0, client.now + 500)
        return outputs

    def test_restatements_beyond_850_seconds_are_finished_by_the_recovery_run(self):
        store = Store(stored_prices(dict.fromkeys(SYMBOLS, STALE)))
        first = Client(seconds=8, restated=SYMBOLS[:70])
        self.assertEqual(self.run_close(store, first), {"changed": "true", "retry": "true", "incomplete": "true"})
        done = {symbol for symbol, day in store.latest().items() if day == TARGET}
        self.assertEqual(done, set(first.requested))
        self.assertLess(len(done), len(SYMBOLS))

        second = Client(seconds=1)
        self.assertEqual(self.run_close(store, second), {"changed": "true"})
        self.assertEqual(set(second.requested), set(SYMBOLS) - done)
        self.assertEqual(store.latest(), dict.fromkeys(SYMBOLS, TARGET))
        saved = read_topix_prices(store.objects[TOPIX_PRICES][0], NOW.date(), TARGET)
        # The missed previous session came back together with the target session.
        self.assertIn("2026-11-26", set(saved.loc[saved.symbol.eq(SYMBOLS[-1]), "date"]))

    def test_a_stopped_runner_keeps_committed_histories_and_resumes_the_rest(self):
        store = Store(stored_prices(dict.fromkeys(SYMBOLS, STALE)))
        stopped = Client(stop_after=TOPIX_CHECKPOINT * 2 + 7)
        with self.assertRaises(KeyboardInterrupt):
            self.run_close(store, stopped)
        done = {symbol for symbol, day in store.latest().items() if day == TARGET}
        self.assertEqual(done, set(stopped.requested[:TOPIX_CHECKPOINT * 2]))

        resumed = Client()
        self.run_close(store, resumed)
        self.assertEqual(set(resumed.requested), set(SYMBOLS) - done)
        self.assertEqual(store.latest(), dict.fromkeys(SYMBOLS, TARGET))

    def test_another_writer_stops_the_run_without_overwriting_its_prices(self):
        store = Store(stored_prices(dict.fromkeys(SYMBOLS, STALE)))
        other = stored_prices(dict.fromkeys(SYMBOLS, TARGET))

        class Raced(Client):
            def daily_bars(self, symbol, **options):
                if len(self.requested) == 10:
                    store.objects[TOPIX_PRICES] = other, 9
                return super().daily_bars(symbol, **options)

        with self.assertRaisesRegex(RuntimeError, "write failed"):
            self.run_close(store, Raced())
        self.assertEqual(store.objects[TOPIX_PRICES], (other, 9))

    def test_current_histories_and_permanent_holds_never_ask_for_another_run(self):
        store = Store(stored_prices(dict.fromkeys(SYMBOLS, TARGET)))
        client = Client()
        self.assertEqual(self.run_close(store, client), {})
        self.assertEqual(client.requested, [])

        store = Store(stored_prices({**dict.fromkeys(SYMBOLS, TARGET), "1001": STALE}))

        class Held(Client):
            def daily_bars(self, symbol, **options):
                # Restated prices without a full year cannot replace the saved history.
                return super().daily_bars(symbol, **options).tail(40)

        self.assertEqual(self.run_close(store, Held(restated=["1001"])), {})
        self.assertEqual(store.latest()["1001"], STALE)

    def test_transient_errors_retry_but_authentication_failure_does_not(self):
        for message, retry in (("KIS network request failed", True), ("(HTTP 429)", True),
                               ("(HTTP 401)", False)):
            store = Store(stored_prices({**dict.fromkeys(SYMBOLS, TARGET), "1001": STALE}))
            with self.subTest(message=message):
                outputs = self.run_close(store, Client(errors={"1001": KISError(message)}))
                self.assertEqual("retry" in outputs, retry)
                self.assertEqual(outputs["incomplete"], "true")

    def test_recovery_skips_holds_and_completed_members_after_a_stopped_runner(self):
        store = Store(stored_prices(dict.fromkeys(SYMBOLS, STALE)))

        class Mixed(Client):
            def daily_bars(self, symbol, **options):
                frame = super().daily_bars(symbol, **options)
                # 1001 is restated without a full year: a lasting adjustment hold.
                return frame.tail(40).assign(close=frame.close * .5, open=frame.open * .5,
                                             high=frame.high * .5, low=frame.low * .5) \
                    if symbol == "1001" else frame

        stopped = Mixed(stop_after=TOPIX_CHECKPOINT + 10, errors={"1002": KISError("(HTTP 503)")})
        with self.assertRaises(KeyboardInterrupt):
            self.run_close(store, stopped)
        done = {symbol for symbol, day in store.latest().items() if day == TARGET}
        resumed = Mixed()
        outputs = self.run_close(store, resumed)
        self.assertEqual(set(resumed.requested), set(SYMBOLS) - done - {"1001"})
        self.assertIn("1002", resumed.requested)
        self.assertNotIn("retry", outputs)

        # The next regular slot evaluates the held member again.
        later = Mixed()
        self.run_close(store, later, slot="2026-11-30T08:30:00+00:00")
        self.assertEqual(later.requested.count("1001"), 2)  # incremental and full window

    def test_full_window_and_token_failures_are_classified_like_the_first_request(self):
        for message, expected, retry in (
            ("KIS token request failed (HTTP 401, no error code).", "authentication_failed", False),
            ("KIS price request failed for 1001: (no error code)", "validation_error", False),
            ("KIS token request failed: network error (dns).", "temporary_server_error", True),
            ("KIS network request failed for 1001 after retries", "temporary_server_error", True),
        ):
            for failing_call in (1, 2):  # first request, then the restatement's full window
                store = Store(stored_prices({**dict.fromkeys(SYMBOLS, TARGET), "1001": "2026-11-20"}))

                class Failing(Client):
                    def daily_bars(self, symbol, **options):
                        frame = super().daily_bars(symbol, **options)
                        if len(self.requested) == failing_call:
                            raise KISError(message)
                        return frame

                with self.subTest(message=message, call=failing_call), \
                     patch("refresh_japan_candidate_prices.japan_price_pages", return_value=1):
                    client = Failing(restated=["1001"])
                    outputs = self.run_close(store, client)
                    self.assertEqual(len(client.requested), failing_call)
                    self.assertEqual("retry" in outputs, retry)
                    self.assertEqual(outputs["incomplete"], "true")
                    self.assertEqual(topix_failure(KISError(message)), expected)

    def test_unusable_credentials_finish_without_a_retry(self):
        store = Store(stored_prices({**dict.fromkeys(SYMBOLS, TARGET), "1001": STALE}))
        outputs = {}
        with patch.dict("os.environ", {"JAPAN_STOCK_RESEARCH_SYMBOLS": "disabled"}), \
             patch("refresh_japan_candidate_prices.KISOverseasPrices", side_effect=KISError("missing")), \
             patch("refresh_japan_candidate_prices.write_step_outputs", side_effect=outputs.update):
            refresh_topix(store, NOW, TARGET, TARGET, 0, float("inf"))
        self.assertEqual(outputs, {"incomplete": "true"})

    def test_coverage_and_publication_follow_the_recovery(self):
        workflows = ROOT / ".github/workflows"
        workflow = (workflows / "japan_candidate_prices.yml").read_text(encoding="utf-8")
        report = workflow.split("  coverage-report:\n", 1)[1].split("  topix500-backfill:", 1)[0]
        self.assertIn(f"needs: [observe, {RECOVERY_JOB}]", report)
        self.assertIn("!cancelled()", report)
        self.assertIn("gh workflow run candidate_coverage_report.yml", report)
        self.assertIn("needs.observe.outputs.topix_outcome != 'skipped'", workflow)
        # Sites publishes only once the whole run, recovery included, has completed.
        snapshot = (workflows / "sites_snapshot.yml").read_text(encoding="utf-8")
        self.assertIn(f"- {workflow.splitlines()[0].removeprefix('name: ')}\n", snapshot)
        self.assertIn("types: [completed]", snapshot)

    def test_workflow_bounds_one_recovery_of_the_same_slot(self):
        workflow = (ROOT / ".github/workflows/japan_candidate_prices.yml").read_text(encoding="utf-8")
        recovery = workflow.split(f"  {RECOVERY_JOB}:\n", 1)[1].split("  coverage-report:", 1)[0]
        for text in ("needs: observe", "needs.observe.outputs.topix_retry == 'true'",
                     "needs.observe.outputs.topix_finished != 'true'", "timeout-minutes: 22",
                     "timeout-minutes: 17", "SCHEDULED_AT: ${{ inputs.scheduled_at }}",
                     f"- name: {RECOVERY_STEP}", f"- name: {INCOMPLETE}", "--topix500"):
            self.assertIn(text, recovery)
        for text in ("--private", "git push", "gh workflow run"):
            self.assertNotIn(text, recovery)
        self.assertIn(f"- name: {TOPIX_STEP}", workflow)

    def test_sites_publication_follows_the_recovery_result(self):
        fetch, save = SAVED_COLLECTIONS["observe"]

        def job(name, conclusion, steps):
            return {"name": name, "run_attempt": 1, "conclusion": conclusion, "steps": [
                {"name": step, "conclusion": outcome} for step, outcome in steps.items()]}

        saved = {fetch: "success", save: "success"}
        stopped = job("observe", "failure", {**saved, TOPIX_STEP: "failure"})
        succeeded = job("observe", "success", {**saved, TOPIX_STEP: "success"})
        recovered = job(RECOVERY_JOB, "success", {RECOVERY_STEP: "success"})
        partial = job(RECOVERY_JOB, "failure", {RECOVERY_STEP: "success", INCOMPLETE: "failure"})
        broken = job(RECOVERY_JOB, "failure", {RECOVERY_STEP: "failure"})
        for jobs, allowed in (
            ([stopped, recovered], True),
            ([stopped, partial], True),
            ([stopped, broken], False),
            ([stopped], False),
            ([succeeded, partial], True),
            ([succeeded, broken], True),
            ([broken], False),
            ([job("observe", "failure", {fetch: "success", save: "failure"}), recovered], False),
            ([succeeded, job(RECOVERY_JOB, "cancelled", {})], False),
            ([job("observe", "cancelled", {}), recovered], False),
        ):
            with self.subTest(jobs=jobs):
                self.assertEqual(only_incomplete_saved_closes([{"jobs": jobs}], 1), allowed)
