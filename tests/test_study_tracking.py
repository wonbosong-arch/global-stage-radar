"""Study-candidate tracking: breakout, simulated trade, ledger and backfill."""
from datetime import date, timedelta
from gzip import compress
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import exchange_calendars as xcals

from sites import study_tracking as st

NYSE = xcals.get_calendar("XNYS")


def nyse_days(start, count):
    """`count` NYSE sessions starting on or after `start`."""
    days = NYSE.sessions_in_range(start, start + timedelta(days=count * 2 + 10))
    return [stamp.date() for stamp in days[:count]]


def bars(days, closes, *, highs=None, lows=None):
    highs = highs or {}
    lows = lows or {}
    return [[day.isoformat(), close, highs.get(day, close), lows.get(day, close), close, 1000, None, None]
            for day, close in zip(days, closes)]


def record(data_date, *, resistance=100.0, reference=95.0, benchmark=None):
    return {"opportunity_id": "SO-test", "asset_id": "NAS:TEST", "row_id": "operating/NAS:TEST",
            "data_date": data_date.isoformat(), "selected_at": data_date.isoformat() + "T08:00:00+09:00",
            "resistance_price": resistance, "reference_close": reference, "calendar": "XNYS",
            "market_benchmark": benchmark, "sector_benchmark": None}


class EvaluateTest(unittest.TestCase):
    def setUp(self):
        self.days = nyse_days(date(2026, 3, 2), 120)
        self.selection = self.days[0]

    def run_case(self, closes, as_of=None, **kwargs):
        days = self.days[:len(closes)]
        series = st.Series(bars(days, closes, highs=kwargs.pop("highs", None), lows=kwargs.pop("lows", None)),
                           as_of)
        return st.evaluate(record(self.selection, **kwargs.pop("record", {})), series, as_of or days[-1],
                           calendar="XNYS", **kwargs)

    def test_intraday_breakout_without_close_is_not_a_breakout(self):
        result = self.run_case([95, 96, 99], highs={self.days[1]: 104, self.days[2]: 101})
        self.assertEqual(result["status"], "not_broken")
        self.assertNotIn("breakout_date", result)

    def test_close_equal_to_resistance_is_not_a_breakout(self):
        result = self.run_case([95, 100, 100.0, 101])
        self.assertEqual(result["breakout_date"], self.days[3].isoformat())
        self.assertEqual(result["entry_price"], 101)
        self.assertEqual(result["status"], "holding")

    def test_exact_minus_seven_percent_close_stops_at_that_close(self):
        entry = 100.5
        closes = [95, entry, 99, entry * 0.93, 120]
        result = self.run_case(closes)
        self.assertEqual(result["status"], "stopped")
        self.assertEqual(result["exit_date"], self.days[3].isoformat())
        self.assertAlmostEqual(result["final_return_pct"], -7.0, places=3)
        self.assertEqual(result["exit_reason"], "stop_loss")
        self.assertTrue(result["stopped"])

    def test_close_beyond_seven_percent_records_the_actual_loss(self):
        result = self.run_case([95, 101, 99, 89.89, 95])
        self.assertEqual(result["status"], "stopped")
        self.assertAlmostEqual(result["final_return_pct"], (89.89 / 101 - 1) * 100, places=3)
        self.assertLess(result["final_return_pct"], -7)

    def test_intraday_stop_breach_with_close_recovery_keeps_the_position(self):
        result = self.run_case([95, 101, 99, 98], lows={self.days[2]: 90, self.days[3]: 85})
        self.assertEqual(result["status"], "holding")
        self.assertIsNone(result["exit_date"])
        self.assertAlmostEqual(result["max_adverse_low_pct"], (85 / 101 - 1) * 100, places=3)
        self.assertAlmostEqual(result["max_adverse_close_pct"], (98 / 101 - 1) * 100, places=3)

    def test_thirteen_week_expiry_uses_last_session_before_a_holiday(self):
        breakout = date(2026, 8, 27)  # +91 days is Thanksgiving, 2026-11-26.
        days = nyse_days(date(2026, 8, 24), 80)
        selection = days[0]
        closes = [95 if day < breakout else 101 + index * 0.01 for index, day in enumerate(days)]
        series = st.Series(bars(days, closes))
        result = st.evaluate(record(selection), series, days[-1], calendar="XNYS")
        self.assertEqual(result["breakout_date"], breakout.isoformat())
        self.assertEqual(result["status"], "expired")
        self.assertEqual(result["exit_date"], "2026-11-25")
        self.assertEqual(result["exit_reason"], "max_holding_13w")
        self.assertTrue(result["evaluation_complete"])
        self.assertEqual(result["returns"]["13w"], result["final_return_pct"])
        # On Thanksgiving itself the period is already final with the Wednesday close.
        early = st.evaluate(record(selection), st.Series(bars(days, closes), date(2026, 11, 26)),
                            date(2026, 11, 26), calendar="XNYS")
        self.assertEqual(early["exit_date"], "2026-11-25")
        # One session earlier the trade is still open.
        before = st.evaluate(record(selection), st.Series(bars(days, closes), date(2026, 11, 24)),
                             date(2026, 11, 24), calendar="XNYS")
        self.assertEqual(before["status"], "holding")
        self.assertIsNone(before["returns"]["13w"])
        self.assertIsNotNone(before["returns"]["8w"])

    def test_metrics_and_benchmark_excess(self):
        closes = [95, 101, 110, 125, 100, 104]
        days = self.days[:len(closes)]
        bench = st.Series(bars(days, [50, 50, 51, 52, 53, 55]))
        series = st.Series(bars(days, closes, highs={days[3]: 130}))
        result = st.evaluate(record(self.selection, benchmark="SPY"), series, days[-1], calendar="XNYS",
                             benchmarks={"SPY": bench})
        self.assertAlmostEqual(result["max_gain_close_pct"], (125 / 101 - 1) * 100, places=3)
        self.assertAlmostEqual(result["max_gain_high_pct"], (130 / 101 - 1) * 100, places=3)
        self.assertTrue(result["reached_20pct_close"])
        self.assertAlmostEqual(result["max_drawdown_close_pct"], (100 / 125 - 1) * 100, places=3)
        own = 104 / 101 - 1
        self.assertAlmostEqual(result["market_excess_pct"], (own - (55 / 50 - 1)) * 100, places=3)
        # One week after the breakout session has not been saved yet.
        self.assertIsNone(result["returns"]["1w"])

    def test_missing_session_requires_data_check(self):
        days = self.days[:6]
        daily = bars(days, [95, 101, 102, 103, 104, 105])
        del daily[3]
        result = st.evaluate(record(self.selection), st.Series(daily), days[-1], calendar="XNYS")
        self.assertEqual(result["status"], "data_check")
        self.assertEqual(result["status_reason"], "missing_sessions_after_breakout")

    def test_restated_split_history_adjusts_the_fixed_resistance(self):
        # A 2:1 split restated every saved close; the selection close 95 is now 47.5.
        result = self.run_case([47.5, 49, 50.5, 51], record={"resistance": 100.0, "reference": 95.0})
        self.assertEqual(result["adjustment_factor"], 0.5)
        self.assertEqual(result["breakout_date"], self.days[2].isoformat())

    def test_unadjusted_split_jump_is_not_a_stop(self):
        result = self.run_case([95, 101, 102, 51, 52])
        self.assertEqual(result["status"], "data_check")
        self.assertEqual(result["status_reason"], "possible_unadjusted_corporate_action")

    def test_future_bars_are_ignored(self):
        days = self.days[:5]
        series = st.Series(bars(days, [95, 96, 97, 98, 120]), days[3])
        result = st.evaluate(record(self.selection), series, days[3], calendar="XNYS")
        self.assertEqual(result["status"], "not_broken")
        self.assertEqual(result["valuation_date"], days[3].isoformat())

    def test_stale_or_delisted_series_needs_data_check(self):
        days = self.days[:4]
        result = st.evaluate(record(self.selection), st.Series(bars(days, [95, 101, 102, 103])),
                             self.days[15], calendar="XNYS")
        self.assertEqual(result["status"], "data_check")
        self.assertEqual(result["status_reason"], "stale_or_delisted")


class WatchPeriodTest(unittest.TestCase):
    """Unbroken bases are watched for 91 days from the first selection data date."""

    def setUp(self):
        self.selection = date(2026, 8, 27)  # +91 days is Thanksgiving, 2026-11-26.
        self.days = nyse_days(self.selection, 80)

    def evaluate(self, closes, as_of, **kwargs):
        series = st.Series(bars(self.days[:len(closes)], closes), as_of)
        return st.evaluate(record(self.selection), series, as_of, calendar="XNYS", **kwargs)

    def test_no_breakout_within_the_period_expires_at_its_last_session(self):
        closes = [95] * 80
        result = self.evaluate(closes, date(2026, 11, 25))
        self.assertEqual(result["status"], "watch_expired")
        self.assertEqual(result["watch_end_date"], "2026-11-26")
        self.assertNotIn("breakout_date", result)
        before = self.evaluate(closes, date(2026, 11, 24))
        self.assertEqual(before["status"], "not_broken")

    def test_a_close_above_after_the_period_is_not_a_breakout(self):
        closes = [95 if day <= date(2026, 11, 25) else 110 for day in self.days]
        self.assertEqual(self.evaluate(closes, self.days[-1])["status"], "watch_expired")
        closes = [95 if day < date(2026, 11, 25) else 110 for day in self.days]
        inside = self.evaluate(closes, self.days[-1])
        self.assertEqual(inside["breakout_date"], "2026-11-25")
        self.assertEqual(inside["status"], "holding")

    def test_a_newer_base_inside_the_period_still_supersedes(self):
        result = self.evaluate([95] * 80, self.days[-1], scan_until=date(2026, 10, 1))
        self.assertEqual(result["status"], "superseded")
        # A newer base selected after the period ends does not replace the expiry.
        result = self.evaluate([95] * 80, self.days[-1], scan_until=date(2026, 12, 1))
        self.assertEqual(result["status"], "watch_expired")

    def test_a_recorded_breakout_is_not_rejudged(self):
        closes = [95 if day <= date(2026, 11, 25) else 110 for day in self.days]
        kept = self.evaluate(closes, self.days[-1], watch_deadline=False)
        self.assertEqual(kept["status"], "holding")
        self.assertEqual(kept["watch_end_date"], "2026-11-26")


def write_bundle(root, catalog, bars_by_id):
    root.mkdir(parents=True)
    files = []
    for name, value in (("catalog.json.gz", catalog), ("bars-00.json.gz", bars_by_id)):
        body = compress(json.dumps(value).encode(), mtime=0)
        (root / name).write_bytes(body)
        files.append({"name": name, "size": len(body), "sha256": sha256(body).hexdigest()})
    (root / "manifest.json").write_text(json.dumps({"id": catalog["id"], "files": files}))
    return root


def candidate_row(symbol, *, peak, resistance, close, last_daily, status="candidate"):
    return {"id": f"operating/NAS:{symbol}", "symbol": symbol, "name": symbol, "exchange": "NAS",
            "market": "United States", "scope": "operating", "asset_type_norm": "stock", "currency": "USD",
            "price_available": True, "data_stale": False, "benchmark_data_stale": False,
            "study_status": status, "study_breakout_price": resistance, "study_peak_date": peak + "T00:00:00.000",
            "study_breakout_gap_pct": (resistance / close - 1) * 100, "close": close,
            "last_daily_date": last_daily.isoformat() + "T00:00:00.000", "ret26_pct": 40.0,
            "stage_label": "Stage 2B", "market_benchmark": "SPY", "sector_benchmark": "XLK"}


class LedgerTest(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.days = nyse_days(date(2026, 3, 2), 30)

    def tearDown(self):
        self.temp.cleanup()

    def bundle(self, name, as_of, rows, series):
        catalog = {"id": f"{name}-" + "a" * 40, "as_of": as_of, "source_commit": "a" * 40, "rows": rows}
        return write_bundle(self.root / name, catalog, {row_id: {"daily": daily} for row_id, daily in series.items()})

    def test_repeat_entry_of_the_same_base_and_a_new_base(self):
        first = candidate_row("AAA", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        series = {first["id"]: bars(self.days[:3], [95, 96, 97])}
        ledger, report = st.update(None, self.bundle("1", "2026-03-03T08:00:00+09:00", [first], series),
                                   "2026-03-03T00:00:00+00:00")
        self.assertEqual(report["added"], 1)
        again = dict(first, last_daily_date=self.days[2].isoformat())
        ledger, report = st.update(ledger, self.bundle("2", "2026-03-05T08:00:00+09:00", [again], series),
                                   "2026-03-05T00:00:00+00:00")
        self.assertEqual(report["added"], 0)
        (only,) = ledger["opportunities"].values()
        self.assertEqual(only["candidate_snapshots"], 2)
        self.assertEqual(only["data_date"], self.days[0].isoformat())
        # A different resistance peak is a new opportunity; the older unbroken base is superseded.
        newer = candidate_row("AAA", peak="2026-03-06", resistance=98, close=96, last_daily=self.days[6])
        series = {first["id"]: bars(self.days[:8], [95, 96, 97, 99, 99.5, 97, 96, 97])}
        ledger, report = st.update(ledger, self.bundle("3", "2026-03-11T08:00:00+09:00", [newer], series),
                                   "2026-03-11T00:00:00+00:00")
        self.assertEqual(report["added"], 1)
        statuses = sorted(r["tracking"]["status"] for r in ledger["opportunities"].values())
        self.assertEqual(statuses, ["not_broken", "superseded"])
        ids = {r["opportunity_id"] for r in ledger["opportunities"].values()}
        self.assertEqual(len(ids), 2)

    def test_watch_period_counts_from_the_first_selection_and_is_kept(self):
        days = nyse_days(date(2026, 3, 2), 70)
        row = candidate_row("WWW", peak="2026-02-13", resistance=100, close=95, last_daily=days[0])
        ledger, _ = st.update(None, self.bundle("1", "2026-03-03T08:00:00+09:00", [row],
                                                {row["id"]: bars(days[:1], [95])}), "2026-03-03T00:00:00+00:00")
        # Re-selected two months later: the period is not extended.
        again = dict(row, last_daily_date=days[40].isoformat())
        ledger, _ = st.update(ledger, self.bundle("2", "2026-04-28T08:00:00+09:00", [again],
                                                  {row["id"]: bars(days[:41], [95] * 41)}), "2026-04-28T00:00:00+00:00")
        (entry,) = ledger["opportunities"].values()
        self.assertEqual(entry["tracking"]["watch_end_date"], (days[0] + timedelta(days=91)).isoformat())
        gone = dict(row, study_status="too_far")
        ledger, report = st.update(ledger, self.bundle("3", "2026-06-10T08:00:00+09:00", [gone],
                                                       {row["id"]: bars(days, [95] * 70)}), "2026-06-10T00:00:00+00:00")
        self.assertEqual(entry["tracking"]["status"], "watch_expired")
        self.assertEqual(sum(report["statuses"].values()), report["opportunities"])
        frozen = json.dumps(entry["tracking"], sort_keys=True)
        ledger, report = st.update(ledger, self.bundle("4", "2026-06-11T08:00:00+09:00", [gone],
                                                       {row["id"]: bars(days, [95] * 69 + [130])}),
                                   "2026-06-11T00:00:00+00:00")
        self.assertEqual(json.dumps(entry["tracking"], sort_keys=True), frozen)
        self.assertEqual(report["frozen"], 1)

    def test_listing_that_leaves_the_list_is_kept_and_followed(self):
        row = candidate_row("BBB", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        ledger, _ = st.update(None, self.bundle("1", "2026-03-03T08:00:00+09:00", [row],
                                                {row["id"]: bars(self.days[:1], [95])}), "2026-03-03T00:00:00+00:00")
        gone = dict(row, study_status="already_broken")
        series = {row["id"]: bars(self.days[:5], [95, 98, 103, 104, 105])}
        ledger, report = st.update(ledger, self.bundle("2", "2026-03-09T08:00:00+09:00", [gone], series),
                                   "2026-03-09T00:00:00+00:00")
        (kept,) = ledger["opportunities"].values()
        self.assertEqual(kept["tracking"]["status"], "holding")
        self.assertEqual(kept["tracking"]["breakout_date"], self.days[2].isoformat())
        self.assertEqual(kept["tracking"]["breakout_detected_at"], "2026-03-09T00:00:00+00:00")
        self.assertEqual(kept["registration_source"], "live")
        self.assertTrue(kept["logic_version"].startswith("study-"))

    def test_repeated_runs_do_not_duplicate_or_change_results(self):
        row = candidate_row("CCC", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        bundle = self.bundle("1", "2026-03-20T08:00:00+09:00", [row],
                             {row["id"]: bars(self.days[:14], [95, 99, 101, *range(102, 113)])})
        first, _ = st.update(None, bundle, "2026-03-20T00:00:00+00:00")
        snapshot = json.dumps(first["opportunities"], sort_keys=True)
        second, report = st.update(json.loads(json.dumps(first)), bundle, "2026-03-20T01:00:00+00:00")
        self.assertEqual(report["added"], 0)
        self.assertEqual(json.dumps(second["opportunities"], sort_keys=True), snapshot)
        self.assertEqual(st.decode(st.encode(second)), second)

    def test_confirmed_results_are_preserved(self):
        row = candidate_row("DDD", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        days = nyse_days(self.days[0], 75)
        closes = [95, 101, *([105] * 73)]
        ledger, _ = st.update(None, self.bundle("1", "2026-06-30T08:00:00+09:00", [row],
                                                {row["id"]: bars(days, closes)}), "2026-06-30T00:00:00+00:00")
        (done,) = ledger["opportunities"].values()
        self.assertTrue(done["tracking"]["evaluation_complete"])
        frozen = json.dumps(done["tracking"], sort_keys=True)
        revised = [95, 101, *([80] * 73)]
        ledger, report = st.update(ledger, self.bundle("2", "2026-07-01T08:00:00+09:00", [dict(row, study_status="too_far")],
                                                       {row["id"]: bars(days, revised)}), "2026-07-01T00:00:00+00:00")
        self.assertEqual(json.dumps(done["tracking"], sort_keys=True), frozen)
        self.assertEqual(report["frozen"], 1)

    def test_one_bad_record_does_not_stop_the_update(self):
        good = candidate_row("EEE", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        bad = candidate_row("FFF", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        series = {good["id"]: bars(self.days[:3], [95, 101, 102]), bad["id"]: bars(self.days[:3], [95, 96, 97])}
        ledger, _ = st.update(None, self.bundle("1", "2026-03-05T08:00:00+09:00", [good, bad], series),
                              "2026-03-05T00:00:00+00:00")
        broken = next(r for r in ledger["opportunities"].values() if r["symbol"] == "FFF")
        broken["reference_close"] = 0
        rows = [dict(good, study_status="already_broken"), dict(bad, study_status="too_far")]
        ledger, report = st.update(ledger, self.bundle("2", "2026-03-06T08:00:00+09:00", rows, series),
                                   "2026-03-06T00:00:00+00:00")
        self.assertEqual(report["errors"], 1)
        self.assertEqual(broken["tracking"]["status"], "data_check")
        healthy = next(r for r in ledger["opportunities"].values() if r["symbol"] == "EEE")
        self.assertEqual(healthy["tracking"]["status"], "holding")

    def test_csv_export_has_one_row_per_opportunity(self):
        row = candidate_row("GGG", peak="2026-02-13", resistance=100, close=95, last_daily=self.days[0])
        ledger, _ = st.update(None, self.bundle("1", "2026-03-05T08:00:00+09:00", [row],
                                                {row["id"]: bars(self.days[:3], [95, 101, 102])}),
                              "2026-03-05T00:00:00+00:00")
        lines = st.records_csv(ledger).strip().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn("opportunity_id", lines[0])


class FakeStore:
    def __init__(self, catalogs, available=True):
        self.catalogs = catalogs
        self.available = available

    def generations(self, after=None):
        if not self.available:
            raise LookupError("not released")
        return sorted(gid for gid in self.catalogs if not after or gid > after)

    def catalog(self, generation):
        return self.catalogs[generation]


class BackfillTest(unittest.TestCase):
    def test_retained_catalogs_register_actual_past_candidates_first(self):
        days = nyse_days(date(2026, 3, 2), 10)
        row = candidate_row("HHH", peak="2026-02-13", resistance=100, close=94, last_daily=days[0])
        old = {"as_of": "2026-12-06T08:00:00+09:00", "source_commit": "b" * 40, "rows": [row]}
        noise = {"as_of": "2026-12-06T09:00:00+09:00", "rows": [dict(row, symbol="III", id="operating/NAS:III",
                                                                    study_status="too_far")]}
        store = FakeStore({"1764975600-" + "b" * 40: old, "1764979200-" + "c" * 40: noise})
        ledger = st.empty_ledger()
        later = dict(row, last_daily_date=days[2].isoformat(), close=96)
        st.register(ledger, {"as_of": "2026-12-10T08:00:00+09:00", "rows": [later]}, "live", source="live",
                    now="2026-12-10T00:00:00+00:00")
        state = st.backfill(ledger, store, "1765324800-" + "d" * 40, "2026-12-10T00:00:00+00:00")
        self.assertEqual(state["status"], "complete")
        self.assertEqual(state["processed"], 2)
        (entry,) = ledger["opportunities"].values()
        self.assertEqual(entry["selected_at"], "2026-12-06T08:00:00+09:00")
        self.assertEqual(entry["data_date"], days[0].isoformat())
        self.assertEqual(entry["reference_close"], 94)
        self.assertEqual(entry["registration_source"], "retained_snapshot")
        self.assertEqual(entry["logic_version"], "study-v2")
        # A finished backfill is not repeated.
        self.assertEqual(st.backfill(ledger, store, "1765324800-" + "d" * 40, "x")["processed"], 2)

    def test_backfill_resumes_across_runs(self):
        row = candidate_row("JJJ", peak="2026-02-13", resistance=100, close=94, last_daily=date(2026, 3, 2))
        catalogs = {f"17650000{i:02d}-" + "e" * 40: {"as_of": "2026-12-08T08:00:00+09:00", "rows": [row]}
                    for i in range(5)}
        ledger = st.empty_ledger()
        state = st.backfill(ledger, FakeStore(catalogs), "1765999999-" + "f" * 40, "now", max_generations=3)
        self.assertEqual((state["status"], state["processed"]), ("running", 3))
        state = st.backfill(ledger, FakeStore(catalogs), "1765999999-" + "f" * 40, "now", max_generations=3)
        self.assertEqual((state["status"], state["processed"]), ("complete", 5))
        self.assertEqual(len(ledger["opportunities"]), 1)

    def test_unavailable_history_is_reported(self):
        ledger = st.empty_ledger()
        state = st.backfill(ledger, FakeStore({}, available=False), "1765999999-" + "f" * 40, "now")
        self.assertEqual(state["status"], "unavailable")


class LogicVersionTest(unittest.TestCase):
    def test_versions_follow_merge_times(self):
        self.assertEqual(st.logic_version("2026-12-05T13:00:00+09:00"), "study-v1")
        self.assertEqual(st.logic_version("2026-12-08T08:00:00+09:00"), "study-v3")
        self.assertEqual(st.logic_version("2026-12-10T19:00:00+09:00"), "study-v4")


if __name__ == "__main__":
    unittest.main()
