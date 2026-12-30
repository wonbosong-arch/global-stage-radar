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
from refresh_japan_candidate_prices import TOPIX_CHECKPOINT, refresh_topix
from test_japan_sector_research import make_prices
from test_japan_stock_research import NOW, START, TARGET
from test_japan_topix500 import workbook

SYMBOLS = [str(code) for code in range(1001, 1151)]
# Two sessions behind: the day before the target was also missed.
STALE = "2026-11-25"
SLOT = "2026-11-27T08:30:00+00:00"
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
    def run_close(self, store, client, slot=SLOT, factory_error=None):
        """One job's `--topix500` collection for the slot; returns its step outputs."""
        outputs = {}
        environment = {"JAPAN_STOCK_RESEARCH_SYMBOLS": "disabled", "SCHEDULED_SLOT": slot}
        with patch.dict("os.environ", environment), \
             patch("refresh_japan_candidate_prices.monotonic", side_effect=lambda: client.now), \
             patch("refresh_japan_candidate_prices.KISOverseasPrices", return_value=client,
                   side_effect=factory_error), \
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
        from kis_provider import KISError

        for message, retry in (("KIS network request failed", True), ("(HTTP 429)", True),
                               ("(HTTP 401)", False)):
            store = Store(stored_prices({**dict.fromkeys(SYMBOLS, TARGET), "1001": STALE}))
            with self.subTest(message=message):
                outputs = self.run_close(store, Client(errors={"1001": KISError(message)}))
                self.assertEqual("retry" in outputs, retry)
                self.assertEqual(outputs["incomplete"], "true")

    def test_workflow_bounds_one_recovery_of_the_same_slot(self):
        workflow = (ROOT / ".github/workflows/japan_candidate_prices.yml").read_text(encoding="utf-8")
        recovery = workflow.split(f"  {RECOVERY_JOB}:\n", 1)[1].split("  # The one coverage", 1)[0]
        coverage = workflow.split("  coverage-report:\n", 1)[1].split("  topix500-backfill:", 1)[0]
        for text in ("needs: observe", "needs.observe.outputs.topix_retry == 'true'",
                     "needs.observe.outputs.topix_finished != 'true'", "timeout-minutes: 22",
                     "timeout-minutes: 17", "SCHEDULED_AT: ${{ inputs.scheduled_at }}",
                     f"- name: {RECOVERY_STEP}", f"- name: {INCOMPLETE}", "--topix500"):
            self.assertIn(text, recovery)
        for text in ("--private", "git push", "gh workflow run"):
            self.assertNotIn(text, recovery)
        # An observe failure which never reached the TOPIX step is not a TOPIX interruption.
        self.assertIn("needs.observe.outputs.topix_outcome != 'skipped'", recovery)
        self.assertIn("topix_outcome: ${{ steps.refresh_topix.outcome }}", workflow)
        # A cancelled run is never resumed.
        self.assertIn("!cancelled() &&", recovery)
        # Coverage is requested from the recovered data, before the job reports what remains.
        for text in (f"needs: [observe, {RECOVERY_JOB}]", f"needs.{RECOVERY_JOB}.result != 'skipped'",
                     "needs.observe.outputs.coverage_needed == 'true'", "!cancelled() &&",
                     "gh workflow run candidate_coverage_report.yml"):
            self.assertIn(text, coverage)
        # Sites publishes and re-reads when the whole run, recovery included, completes.
        publisher = (ROOT / ".github/workflows/sites_snapshot.yml").read_text(encoding="utf-8")
        self.assertIn(f"- {workflow.splitlines()[0].removeprefix('name: ')}\n", publisher)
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
        cancelled = job(RECOVERY_JOB, "cancelled", {RECOVERY_STEP: "cancelled"})
        unrelated = job("observe", "failure", {fetch: "failure", TOPIX_STEP: "skipped"})
        skipped = job(RECOVERY_JOB, "skipped", {})
        for jobs, allowed in (
            ([stopped, recovered], True),
            ([stopped, partial], True),
            ([stopped, broken], False),
            ([stopped], False),
            ([stopped, cancelled], False),
            ([stopped, skipped], False),
            ([unrelated, recovered], False),
            ([succeeded, partial], True),
            ([succeeded, broken], True),
            ([broken], False),
            ([job("observe", "failure", {fetch: "success", save: "failure"}), recovered], False),
        ):
            with self.subTest(jobs=jobs):
                self.assertEqual(only_incomplete_saved_closes([{"jobs": jobs}], 1), allowed)

    def mixed_errors(self):
        """One transient failure, one adjustment hold and one invalid history."""
        from kis_provider import KISError

        store = Store(stored_prices({**dict.fromkeys(SYMBOLS, TARGET),
                                     "1001": STALE, "1002": STALE, "1003": STALE}))

        class Mixed(Client):
            def daily_bars(self, symbol, **options):
                fresh = super().daily_bars(symbol, **options)
                if symbol == "1002":
                    return fresh.tail(40)  # restated without a full year
                if symbol == "1003":
                    return fresh.drop(columns="close")
                return fresh

        return store, Mixed(restated=["1002"], errors={"1001": KISError("KIS network request failed")})

    def test_recovery_requests_only_the_transient_failure_of_a_mixed_run(self):
        store, first = self.mixed_errors()
        self.assertEqual(self.run_close(store, first), {"retry": "true", "incomplete": "true"})
        self.assertEqual(json.loads(store.objects[TOPIX_ROSTER][0])["slot_holds"], {
            "slot": SLOT, "holds": {"1002": "retained_adjustment_conflict", "1003": "invalid_history"}})

        second = Client()
        # The permanent hold is still reported, so the close is not called complete.
        self.assertEqual(self.run_close(store, second), {"changed": "true", "incomplete": "true"})
        self.assertEqual(second.requested, ["1001"])

        # The next scheduled slot judges the held listings again.
        later = Client()
        self.run_close(store, later, slot="2026-11-30T08:30:00+00:00")
        self.assertEqual(sorted(later.requested), ["1002", "1003"])

    def test_a_hold_found_before_an_interruption_is_not_requested_again(self):
        store = Store(stored_prices(dict.fromkeys(SYMBOLS, STALE)))

        class Short(Client):
            def daily_bars(self, symbol, **options):
                fresh = super().daily_bars(symbol, **options)
                return fresh.tail(40) if symbol == "1001" else fresh

        stopped = Short(restated=["1001"], stop_after=TOPIX_CHECKPOINT + 8)
        with self.assertRaises(KeyboardInterrupt):
            self.run_close(store, stopped)
        done = {symbol for symbol, day in store.latest().items() if day == TARGET}
        self.assertEqual(len(done), TOPIX_CHECKPOINT)

        resumed = Client()
        # An adjustment hold alone does not make the close incomplete (existing rule).
        self.assertEqual(self.run_close(store, resumed), {"changed": "true"})
        self.assertEqual(set(resumed.requested), set(SYMBOLS) - done - {"1001"})
        self.assertEqual(store.latest()["1001"], STALE)

    def test_failures_of_either_request_and_of_the_token_are_classified_alike(self):
        from kis_provider import KISError

        rejected = "KIS token request failed (HTTP 401, no error code)."
        cases = (
            ("KIS price request failed for 1002 (HTTP 401) (no error code)", False),
            (rejected, False),
            ("KIS token request failed: replacement token rejected (EGW00123).", False),
            ("KIS price request failed for 1002 (HTTP 400) (no error code)", False),
            ("KIS token request failed: network error (read_timeout).", True),
            ("KIS token request failed (HTTP 503, no error code).", True),
            ("KIS token request failed: shared refresh is in cooldown.", True),
            ("KIS network request failed for 1002 after retries: ConnectionError", True),
            ("KIS price request failed for 1002 (HTTP 429) (no error code)", True),
        )
        for message, retry in cases:
            for request in (1, 2):
                with self.subTest(message=message, request=request):
                    store = Store(stored_prices({"1001": STALE, "1002": STALE}))

                    class Failing(Client):
                        def daily_bars(self, symbol, **options):
                            # Request 2 is the full window fetched for restated prices.
                            seen = self.requested.count(symbol) + 1
                            if symbol == "1002" and seen == request:
                                self.requested.append(symbol)
                                raise KISError(message)
                            return super().daily_bars(symbol, **options)

                    client = Failing(restated=["1002"])
                    outputs = self.run_close(store, client)
                    self.assertEqual("retry" in outputs, retry)
                    self.assertEqual(outputs["incomplete"], "true")
                    # Progress before the failure is saved, and the failed history is untouched.
                    self.assertEqual(store.latest()["1001"], TARGET)
                    self.assertEqual(store.latest()["1002"], STALE)
                    self.assertEqual(client.requested.count("1002"), request)

        store = Store(stored_prices({"1001": STALE}))
        outputs = self.run_close(store, Client(), factory_error=KISError("KIS_APP_KEY is missing."))
        self.assertEqual(outputs, {"incomplete": "true"})

    def test_a_storage_failure_is_raised_and_never_reported_as_complete(self):
        class Full(Store):
            def put(self, key, payload, *, previous=None):
                raise RuntimeError("Private Sites input write failed")

        store = Full(stored_prices({"1001": STALE}))
        with self.assertRaisesRegex(RuntimeError, "write failed"):
            self.run_close(store, Client())
        self.assertEqual(store.latest()["1001"], STALE)
