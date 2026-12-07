from collections import defaultdict
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import unittest

import pandas as pd

from automation.check_scheduled_daily_prices import candidate_retry_pending
from automation.check_sites_collection import INCOMPLETE, SAVED_COLLECTIONS, only_incomplete_saved_closes
from candidate_refresh_state import classify_failure
from kis_provider import KISError
from sites.snapshot import add_histories, breakout_watch_count, mark_stale_closes, validate_collection_status


class SitesPartialCollectionTests(unittest.TestCase):
    def test_private_collection_must_save_and_leave_tracked_prices_untouched(self):
        name = "Store Mainland and Hong Kong closes"
        collect, verify = SAVED_COLLECTIONS[name]
        for outcomes, allowed in (
            ({collect: "success", verify: "success", INCOMPLETE: "failure"}, True),
            ({collect: "failure", verify: "success", INCOMPLETE: "skipped"}, False),
            ({collect: "success", verify: "failure", INCOMPLETE: "skipped"}, False),
            ({collect: "success", INCOMPLETE: "failure"}, False),
        ):
            job = {"name": name, "run_attempt": 1, "conclusion": "failure", "steps": [
                {"name": step, "conclusion": outcome} for step, outcome in outcomes.items()
            ]}
            with self.subTest(outcomes=outcomes):
                self.assertEqual(only_incomplete_saved_closes([{"jobs": [job]}], 1), allowed)

    def test_japan_topix_same_slot_retry_only_publishes_verified_partial_progress(self):
        fetch, save = SAVED_COLLECTIONS["observe"]
        slot = "Check whether the scheduled collection is already saved"
        topix = "Update previously collected TOPIX 500 research histories"
        base = {fetch: "skipped", save: "skipped", slot: "success", topix: "success",
                INCOMPLETE: "failure"}
        for changes, allowed in (({}, True), ({topix: "failure"}, False),
                                 ({topix: "skipped"}, False), ({slot: "skipped"}, False),
                                 ({fetch: "success"}, False)):
            outcomes = {**base, **changes}
            job = {"name": "observe", "run_attempt": 2, "conclusion": "failure",
                   "steps": [{"name": step, "conclusion": outcome} for step, outcome in outcomes.items()]}
            with self.subTest(outcomes=outcomes):
                self.assertEqual(only_incomplete_saved_closes([{"jobs": [job]}], 2), allowed)

    def test_only_incomplete_after_save_can_publish(self):
        name = "research / refresh-candidates"
        fetch, save = SAVED_COLLECTIONS[name]

        def job(name, attempt, conclusion, steps):
            return {"name": name, "run_attempt": attempt, "conclusion": conclusion, "steps": [
                {"name": step, "conclusion": outcome} for step, outcome in steps.items()
            ]}

        operating = job("refresh", 1, "success", {})
        partial = job(name, 1, "failure", {fetch: "success", save: "success", INCOMPLETE: "failure"})
        self.assertTrue(only_incomplete_saved_closes([{"jobs": [partial, operating]}], 1))

        for bad in (
            job(name, 2, "failure", {fetch: "success", save: "failure", INCOMPLETE: "skipped"}),
            job(name, 2, "failure", {fetch: "failure", save: "success", INCOMPLETE: "failure"}),
            job(name, 2, "failure", {fetch: "success", save: "success", INCOMPLETE: "failure",
                                    "Request coverage report": "failure"}),
            job("unrelated", 2, "failure", {INCOMPLETE: "failure"}),
            job(name, 2, "cancelled", {}),
        ):
            with self.subTest(bad=bad):
                pages = [{"jobs": [bad]}, {"jobs": [partial, operating]}]
                self.assertTrue(only_incomplete_saved_closes(pages, 1))
                self.assertFalse(only_incomplete_saved_closes(pages, 2))

        partial["run_attempt"] = 2
        self.assertTrue(only_incomplete_saved_closes([{"jobs": [partial, operating]}], 2))

    def test_verified_partial_snapshot_can_publish_and_reuse_progress(self):
        slot = datetime(2026, 11, 30, 22, tzinfo=timezone.utc)
        with TemporaryDirectory() as directory:
            data = Path(directory)
            prices = data / "candidate_daily_prices.csv"
            status_path = data / "candidate_daily_prices_status.json"
            session_full = KISError("KIS price request failed for OSW: SESSION FULL (OPSQ1002)")
            category = classify_failure(session_full)
            self.assertEqual(category, "temporary_server_error")
            prices.write_bytes(b"saved prices")
            status = {
                "collection_phase": "finished",
                "snapshot_sha256": sha256(b"saved prices").hexdigest(),
                "scheduled_slot": slot.isoformat(),
                "scheduled_completed_symbols": ["SPY"],
                "errors": [
                    {"symbol": "OSW", "category": category, "error": f"KISError: {session_full}"},
                    {"symbol": "MSGS", "category": "no_data", "error": "empty_response"},
                ],
            }
            status_path.write_text(json.dumps(status), encoding="utf-8")
            validate_collection_status(data, "candidate_daily_prices", status)
            self.assertTrue(candidate_retry_pending(slot, status_path, prices))
            self.assertFalse(candidate_retry_pending(slot.replace(day=29), status_path, prices))

            for bad in (
                {**status, "collection_phase": "failed"},
                {**status, "collection_phase": "in_progress"},
                {**status, "snapshot_sha256": None},
                {**status, "errors": [{"category": "validation_error"}]},
                {**status, "errors": [{"category": "authentication_failed"}]},
            ):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    validate_collection_status(data, "candidate_daily_prices", bad)
            prices.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "digest"):
                validate_collection_status(data, "candidate_daily_prices", status)
            self.assertFalse(candidate_retry_pending(slot, status_path, prices))

    def test_saved_operating_prices_must_pass_ohlcv_validation(self):
        with TemporaryDirectory() as directory:
            data = Path(directory)
            prices = data / "daily_prices.csv"
            header = "date,symbol,open,high,low,close,volume\n"
            bar = "2026-11-30,SPY,10,11,9,10,100\n"
            prices.write_text(header + bar, encoding="utf-8")
            validate_collection_status(data, "daily_prices", {})
            prices.write_text(header + bar + bar, encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "duplicate"):
                validate_collection_status(data, "daily_prices", {})

    def test_missing_close_retains_chart_without_new_stage2_signal(self):
        rows = pd.DataFrame([
            {"symbol": "MSGS", "exchange": "NYS", "stage_label": "Stage 2",
             "stage2_new_entry": True, "last_daily_date": "2026-11-27", "data_stale": False},
            {"symbol": "SPY", "exchange": "AMS", "stage_label": "Stage 2",
             "stage2_new_entry": True, "last_daily_date": "2026-11-30", "data_stale": False},
        ])
        chart = pd.DataFrame({"date": pd.to_datetime(["2026-11-27"]), "close": [384.39]})
        buckets = defaultdict(dict)
        rows = add_histories(buckets, "us-research", rows, {"MSGS": (chart, chart)})
        rows = mark_stale_closes(rows, datetime(2026, 11, 30, 23, tzinfo=timezone.utc)).set_index("symbol")
        self.assertTrue(rows.loc["MSGS", "price_available"])
        self.assertTrue(rows.loc["MSGS", "data_stale"])
        self.assertEqual(rows.loc["MSGS", "last_daily_date"], "2026-11-27")
        self.assertEqual(rows.loc["MSGS", "stage_label"], "Stage 2")
        self.assertFalse(rows.loc["MSGS", "stage2_new_entry"])
        self.assertTrue(rows.loc["SPY", "stage2_new_entry"])
        self.assertFalse(rows.loc["SPY", "data_stale"])

    def test_hong_kong_and_mainland_staleness_follow_local_completed_sessions(self):
        rows = pd.DataFrame({"exchange": ["SHS", "SZS", "HKS", "HKS"],
                             "last_daily_date": ["2026-10-16", "2026-10-19", "2026-10-16", "2026-10-15"],
                             "stage2_new_entry": [True, True, True, True]})
        # October 19 is a Hong Kong holiday and a Mainland trading day.
        now = datetime.fromisoformat("2026-10-19T18:45:00+09:00")
        marked = mark_stale_closes(rows, now)
        self.assertEqual(list(marked.data_stale), [True, False, False, True])
        self.assertEqual(list(marked.stage2_new_entry), [False, True, True, False])

    def test_a_daily_cross_and_stale_close_remove_watch_without_changing_stage(self):
        common = {"exchange": "NYS", "stage_label": "Stage 1/3", "breakout_watch_status": "watch",
                  "breakout_price": 100.0, "breakout_gap_pct": 2.0}
        rows = pd.DataFrame([
            {**common, "symbol": "CROSS", "last_daily_date": "2026-11-30"},
            {**common, "symbol": "OLD", "last_daily_date": "2026-11-27"},
        ])
        charts = {
            symbol: (pd.DataFrame({"date": pd.to_datetime([day]), "close": [close]}), None)
            for symbol, day, close in (("CROSS", "2026-11-30", 101.0), ("OLD", "2026-11-27", 98.0))
        }
        with_charts = add_histories(defaultdict(dict), "operating", rows, charts)
        marked = mark_stale_closes(with_charts, datetime(2026, 11, 30, 23, tzinfo=timezone.utc))
        self.assertEqual(list(marked.stage_label), ["Stage 1/3", "Stage 1/3"])
        self.assertEqual(list(marked.breakout_watch_status), ["already_broken", "stale"])
        self.assertTrue(marked.breakout_price.isna().all())

    def test_watch_count_excludes_research_without_comparison_eligibility(self):
        watch = {"breakout_watch_status": "watch", "price_available": True}
        rows = [
            {**watch, "scope": "operating"},
            {**watch, "scope": "japan-research", "stage2_research_comparable": True},
            {**watch, "scope": "japan-research", "stage2_research_comparable": None},
            {**watch, "scope": "china-research"},
            {**watch, "scope": "us-research", "stage2_research_comparable": False},
            {**watch, "scope": "operating", "price_available": False},
            {**watch, "scope": "operating", "breakout_watch_status": "stale"},
        ]
        self.assertEqual(breakout_watch_count(rows), 2)
