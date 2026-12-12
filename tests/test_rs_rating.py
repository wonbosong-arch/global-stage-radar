"""RS Rating: formula, populations, daily confirmation, estimates and reruns."""
from datetime import date
from gzip import compress
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import exchange_calendars as xcals

from sites import rs_rating as rs

NYSE = xcals.get_calendar("XNYS")
DAYS = [stamp.date() for stamp in NYSE.sessions_in_range(date(2025, 1, 2), date(2026, 3, 31))]
NOW = "2026-04-01T00:00:00+00:00"
SNAPSHOT = {"id": "1775000000-" + "a" * 40, "source_commit": "a" * 40}


def daily(days, start=100.0, growth=0.001, overrides=None):
    overrides = overrides or {}
    rows, price = [], start
    for day in days:
        price *= 1 + growth
        close = overrides.get(day, price)
        rows.append([day.isoformat(), close, close, close, close, 1000, None, None])
    return rows


def universe_of(series):
    return {listing: rs.Closes(bars) for listing, bars in series.items()}


def market(count=25, days=DAYS, prefix="NAS:S"):
    return {f"{prefix}{i:02d}": daily(days, growth=0.0002 * i) for i in range(count)}


class FormulaTest(unittest.TestCase):
    def test_ratings_cover_1_to_99_and_ties_share_a_rating(self):
        values = {f"L{i}": float(i) for i in range(11)}
        values["TIE"] = 5.0
        result = rs.ratings(values)
        self.assertEqual(result["L0"], 1)
        self.assertEqual(result["L10"], 99)
        self.assertEqual(result["TIE"], result["L5"])
        self.assertTrue(all(1 <= value <= 99 for value in result.values()))
        # Floating noise below the tie precision is the same return.
        self.assertEqual(rs.ratings({"A": 0.1 + 0.2, "B": 0.3, "C": 0.0})["A"], rs.ratings({"A": 0.3, "B": 0.3, "C": 0.0})["B"])

    def test_weighted_quarter_returns(self):
        session = date(2026, 3, 31)
        refs = {rs.months_back(session, 3 * k): price for k, price in ((1, 100.0), (2, 80.0), (3, 80.0), (4, 50.0))}
        bars = [[d.isoformat(), 0, 0, 0, p, 0] for d, p in sorted(refs.items())] + [[session.isoformat(), 0, 0, 0, 110.0, 0]]
        value, reason = rs.evaluate(rs.Closes(bars), session)
        self.assertIsNone(reason)
        self.assertAlmostEqual(value, 0.4 * 0.10 + 0.2 * 0.25 + 0.2 * 0.0 + 0.2 * 0.60)

    def test_holiday_reference_uses_the_prior_close(self):
        # 2025-12-25 is an NYSE holiday: the 3-month reference of 2026-03-25 is 2025-12-24's close.
        session = date(2026, 3, 25)
        self.assertEqual(rs.months_back(session, 3), date(2025, 12, 25))
        closes = rs.Closes(daily(DAYS))
        self.assertEqual(closes.on_or_before(date(2025, 12, 25))[0], date(2025, 12, 24))
        self.assertEqual(rs.months_back(date(2026, 5, 31), 3), date(2026, 2, 28))

    def test_market_holidays_are_not_sessions(self):
        self.assertEqual(rs.market_sessions("us", date(2026, 4, 2), date(2026, 4, 6)), [date(2026, 4, 2), date(2026, 4, 6)])
        self.assertNotIn(date(2026, 10, 1), rs.market_sessions("cn", date(2026, 9, 28), date(2026, 10, 9)))
        self.assertNotIn(date(2026, 12, 25), rs.market_sessions("hk", date(2026, 12, 21), date(2026, 12, 31)))

    def test_future_prices_are_never_used(self):
        session = date(2026, 1, 30)
        base = market()
        changed = {listing: [bar if date.fromisoformat(bar[0]) <= session else [bar[0], 1, 1, 1, 9999.0, 1]
                             for bar in bars] for listing, bars in base.items()}
        first = rs.compute_session("us", session, universe_of(base))
        second = rs.compute_session("us", session, universe_of(changed))
        self.assertEqual(first["weighted"], second["weighted"])
        self.assertEqual(first["ratings"], second["ratings"])

    def test_new_listing_waits_for_twelve_months(self):
        series = market()
        listing_day = date(2025, 6, 2)
        series["NAS:NEW"] = daily([d for d in DAYS if d >= listing_day], growth=0.01)
        early = rs.compute_session("us", date(2026, 3, 2), universe_of(series))
        self.assertEqual(early["held"]["NAS:NEW"], "insufficient_history")
        self.assertEqual(early["status"], "rated")  # a young listing does not hold the market
        later_days = [stamp.date() for stamp in NYSE.sessions_in_range(date(2025, 1, 2), date(2026, 6, 30))]
        series = {k: daily(later_days, growth=0.0002 * i) for i, k in enumerate(market())}
        series["NAS:NEW"] = daily([d for d in later_days if d >= listing_day], growth=0.01)
        joined = rs.compute_session("us", date(2026, 6, 2), universe_of(series))
        self.assertIn("NAS:NEW", joined["ratings"])
        self.assertEqual(joined["ratings"]["NAS:NEW"], 99)

    def test_split_like_jump_and_stale_reference_are_held(self):
        series = market()
        jump_day = date(2025, 11, 3)
        series["NAS:SPLIT"] = [[b[0], *(v / 4 if b[0] >= jump_day.isoformat() else v for v in b[1:5]), b[5]]
                               for b in daily(DAYS)]
        gap = [d for d in DAYS if not (date(2025, 6, 1) <= d <= date(2025, 7, 31))]
        series["NAS:GAP"] = daily(gap)
        result = rs.compute_session("us", date(2026, 3, 2), universe_of(series))
        self.assertEqual(result["held"]["NAS:SPLIT"], "price_integrity")
        self.assertNotIn("NAS:GAP", result["held"])  # 9-month reference 3 days before its target
        self.assertEqual(rs.compute_session("us", date(2026, 3, 20), universe_of(series))["held"]["NAS:GAP"],
                         "stale_reference")


class UniverseTest(unittest.TestCase):
    def test_eligible_stocks_by_market_with_dedup_and_exclusions(self):
        rows = [
            {"id": "operating/NAS:AAA", "scope": "operating", "symbol": "AAA", "exchange": "NAS", "asset_type_norm": "stock"},
            {"id": "us-research/NAS:AAA", "scope": "us-research", "symbol": "AAA", "exchange": "NAS", "asset_type_norm": "stock"},
            {"id": "operating/NAS:QQQ", "scope": "operating", "symbol": "QQQ", "exchange": "NAS", "asset_type_norm": "market_etf"},
            {"id": "operating/CRYPTO:BTC", "scope": "operating", "symbol": "BTC", "exchange": "CRYPTO", "asset_type_norm": "crypto_asset"},
            {"id": "china-stock/HKS:00700", "scope": "china-stock", "symbol": "00700", "exchange": "HKS", "asset_type_norm": "stock"},
            {"id": "china-stock/SZS:300750", "scope": "china-stock", "symbol": "300750", "exchange": "SZS",
             "asset_type_norm": "stock", "broker_tradable": False},
            {"id": "china-stock/SHS:600519", "scope": "china-stock", "symbol": "600519", "exchange": "SHS", "asset_type_norm": "stock"},
        ]
        bars = {"operating/NAS:AAA": {"daily": daily(DAYS[:3])}, "us-research/NAS:AAA": {"daily": daily(DAYS[:5])}}
        universe = rs.eligible_universe({"rows": rows}, bars)
        self.assertEqual(set(universe["us"]), {"NAS:AAA"})
        self.assertEqual(len(universe["us"]["NAS:AAA"].dates), 3)  # operating series wins
        self.assertEqual(set(universe["hk"]), {"HKS:00700"})
        self.assertEqual(set(universe["cn"]), {"SHS:600519"})
        self.assertEqual(universe["kr"], {})


class DailyRecordTest(unittest.TestCase):
    def update(self, documents, series, as_of):
        return rs.update_market("us", documents, universe_of(series), as_of, SNAPSHOT, NOW)

    def test_first_run_splits_actual_and_estimated(self):
        documents = self.update({}, market(), date(2026, 3, 31))
        actual, estimated = documents["actual"], documents["estimated"]
        self.assertEqual(actual["actual_start"], "2026-03-31")
        self.assertEqual(list(actual["sessions"]), ["2026-03-31"])
        self.assertEqual(actual["sessions"]["2026-03-31"]["status"], "confirmed")
        self.assertEqual(estimated["record_type"], "estimated_current_universe")
        self.assertEqual(estimated["start"], "2026-01-02")
        self.assertTrue(all(day < "2026-03-31" for day in estimated["sessions"]))
        self.assertTrue(all(e["status"] == "estimated" for e in estimated["sessions"].values()))
        entry = actual["sessions"]["2026-03-31"]
        self.assertEqual(entry["population_size"], 25)
        self.assertTrue(entry["population_id"].startswith("us:2026-03-31:"))
        self.assertEqual(sorted(entry["r"])[-1], 99)

    def test_rerun_adds_nothing_and_confirmed_records_are_not_rewritten(self):
        series = market()
        first = self.update({}, series, date(2026, 3, 31))
        again = self.update(first, series, date(2026, 3, 31))
        self.assertEqual(rs.encode(first["actual"]), rs.encode(again["actual"]))
        self.assertEqual(rs.encode(first["estimated"]), rs.encode(again["estimated"]))
        revised = {k: [[b[0], b[1], b[2], b[3], b[4] * (3 if k == "NAS:S00" else 1), b[5]] for b in v] for k, v in series.items()}
        rewritten = self.update(first, revised, date(2026, 3, 31))
        self.assertEqual(rewritten["actual"]["sessions"]["2026-03-31"], first["actual"]["sessions"]["2026-03-31"])

    def test_next_sessions_accumulate_once(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market())}
        first = self.update({}, series, date(2026, 3, 27))
        later = self.update(first, market(), date(2026, 3, 31))
        self.assertEqual(sorted(later["actual"]["sessions"]), ["2026-03-27", "2026-03-30", "2026-03-31"])
        self.assertEqual(later["estimated"]["end"], "2026-03-27")
        self.assertEqual(rs.encode(later["estimated"]), rs.encode(first["estimated"]))

    def test_collection_failure_holds_the_session_until_it_is_saved(self):
        days = [d for d in DAYS if d <= date(2026, 3, 30)]
        partial = {k: daily(days if i < 5 else days[:-1], growth=0.0002 * i) for i, k in enumerate(market())}
        # 30 March reaches only 5 of 25 listings; 27 March (the first run's start) is complete.
        first = self.update({}, {k: v[:-1] for k, v in partial.items()}, date(2026, 3, 27))
        held = self.update(first, partial, date(2026, 3, 30))
        entry = held["actual"]["sessions"]["2026-03-30"]
        self.assertEqual((entry["status"], entry["reason"]), ("held", "collection_incomplete"))
        self.assertEqual(entry["coverage"], [5, 25])
        self.assertNotIn("i", entry)
        complete = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market())}
        fixed = self.update(held, complete, date(2026, 3, 30))
        self.assertEqual(fixed["actual"]["sessions"]["2026-03-30"]["status"], "confirmed")
        self.assertEqual(fixed["actual"]["sessions"]["2026-03-30"]["population_size"], 25)

    def test_unsaved_session_becomes_missing_after_five_later_sessions(self):
        start = date(2026, 3, 20)
        gap = date(2026, 3, 23)
        series = {k: daily([d for d in DAYS if d <= start], growth=0.0002 * i) for i, k in enumerate(market())}
        first = self.update({}, series, start)
        later = {k: [b for b in daily(DAYS, growth=0.0002 * i) if b[0] != gap.isoformat()]
                 for i, k in enumerate(market())}
        result = self.update(first, later, date(2026, 3, 31))
        self.assertEqual(result["actual"]["sessions"][gap.isoformat()]["status"], "missing")
        self.assertEqual(result["actual"]["sessions"][gap.isoformat()]["reason"], "collection_incomplete")
        self.assertEqual(result["actual"]["sessions"]["2026-03-24"]["status"], "confirmed")

    def test_listings_that_stopped_updating_hold_only_the_first_failed_session(self):
        # Regression (2026-12-12 operating run): 42 of 501 TOPIX histories stopped updating, which held
        # every later Japan session. Only the session where they stopped is held; later sessions rank
        # the continuing listings and record the others as missing closes.
        start, stop = date(2026, 3, 20), date(2026, 3, 24)
        series = {k: daily([d for d in DAYS if d <= start], growth=0.0002 * i) for i, k in enumerate(market(50))}
        first = self.update({}, series, start)
        later = {k: [b for b in daily(DAYS, growth=0.0002 * i) if i >= 5 or b[0] < stop.isoformat()]
                 for i, k in enumerate(market(50))}
        result = self.update(first, later, date(2026, 3, 31))["actual"]["sessions"]
        self.assertEqual(result["2026-03-23"]["status"], "confirmed")
        # Held, then closed as missing once five later sessions exist.
        self.assertEqual((result["2026-03-24"]["status"], result["2026-03-24"]["reason"]), ("missing", "collection_incomplete"))
        for day in ("2026-03-25", "2026-03-26", "2026-03-27", "2026-03-30", "2026-03-31"):
            self.assertEqual(result[day]["status"], "confirmed", day)
            self.assertEqual(result[day]["population_size"], 45)
            self.assertEqual(len(result[day]["held"]["missing_close"]), 5)

    def test_a_broad_outage_is_held_even_after_the_first_day(self):
        start = date(2026, 3, 20)
        series = {k: daily([d for d in DAYS if d <= start], growth=0.0002 * i) for i, k in enumerate(market(50))}
        first = self.update({}, series, start)
        # From 23 March only 40 of 50 listings (80%) are collected: below the 90% breadth floor.
        later = {k: [b for b in daily(DAYS, growth=0.0002 * i) if i >= 10 or b[0] <= start.isoformat()]
                 for i, k in enumerate(market(50))}
        result = self.update(first, later, date(2026, 3, 27))["actual"]["sessions"]
        self.assertTrue(all(result[day]["status"] == "held" for day in ("2026-03-23", "2026-03-26", "2026-03-27")))

    def test_single_missing_close_is_recorded_without_holding_the_market(self):
        series = market(60)
        series["NAS:S00"] = series["NAS:S00"][:-1]
        documents = self.update({}, series, date(2026, 3, 31))
        entry = documents["actual"]["sessions"]["2026-03-31"]
        self.assertEqual(entry["status"], "confirmed")
        self.assertEqual(entry["population_size"], 59)
        missing = [documents["actual"]["assets"][i] for i in entry["held"]["missing_close"]]
        self.assertEqual(missing, ["NAS:S00"])

    def test_universe_additions_and_removals_are_kept_in_population_history(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market())}
        first = self.update({}, series, date(2026, 3, 27))
        changed = market()
        del changed["NAS:S03"]
        changed["NYS:ADD"] = daily(DAYS)
        result = self.update(first, changed, date(2026, 3, 30))
        event = result["populations"]["actual"][-1]
        self.assertEqual(event["session"], "2026-03-30")
        self.assertEqual(event["added"], ["NYS:ADD"])
        self.assertEqual(event["removed"], [["NAS:S03", "not_in_universe"]])
        self.assertEqual(result["actual"]["sessions"]["2026-03-27"], first["actual"]["sessions"]["2026-03-27"])

    def test_truncated_universe_is_held_until_it_persists(self):
        days = [d for d in DAYS if d <= date(2026, 3, 26)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(40))}
        first = self.update({}, series, date(2026, 3, 26))
        small = dict(list(market(40).items())[:25])
        held = self.update(first, small, date(2026, 3, 27))
        self.assertEqual(held["actual"]["sessions"]["2026-03-27"]["reason"], "universe_drop")
        persisted = self.update(held, small, date(2026, 3, 31))
        self.assertEqual(persisted["actual"]["sessions"]["2026-03-27"]["status"], "confirmed")
        self.assertEqual(persisted["actual"]["sessions"]["2026-03-27"]["population_size"], 25)


class RunTest(unittest.TestCase):
    def test_bundle_run_writes_private_files_once(self):
        with TemporaryDirectory() as folder:
            bundle = Path(folder) / "bundle"
            bundle.mkdir()
            series = market()
            rows = [{"id": "us-research/" + k, "scope": "us-research", "symbol": k.split(":")[1], "exchange": "NAS",
                     "asset_type_norm": "stock"} for k in series]
            catalog = {"as_of": "2026-04-01T09:00:00+09:00", "source_commit": "a" * 40, "rows": rows}
            bars = {"us-research/" + k: {"daily": v, "weekly": []} for k, v in series.items()}
            (bundle / "catalog.json.gz").write_bytes(compress(json.dumps(catalog).encode()))
            (bundle / "bars-00.json.gz").write_bytes(compress(json.dumps(bars).encode()))
            (bundle / "manifest.json").write_text(json.dumps({"id": SNAPSHOT["id"], "files": [{"name": "bars-00.json.gz"}]}))
            store = rs.LocalStore(Path(folder) / "store")
            results, report = rs.run(bundle, store, NOW)
            self.assertEqual(report["markets"]["us"]["written"], ["actual", "estimated", "populations"])
            self.assertEqual(report["markets"]["us"]["rated_latest"], 25)
            self.assertEqual(report["markets"]["kr"]["skipped"], "no_eligible_stocks_in_snapshot")
            _, again = rs.run(bundle, store, "2026-04-01T01:00:00+00:00")
            self.assertEqual(again["markets"]["us"]["written"], [])
            csv = rs.records_csv(results).splitlines()
            self.assertEqual(csv[0].split(",")[:4], ["asset_id", "market", "session", "rs_rating"])
            self.assertTrue(any(",estimated_current_universe" in line for line in csv))
            self.assertTrue(any(line.endswith(",confirmed,actual") for line in csv))
            # Public logs carry counts only.
            self.assertNotIn("NAS:S0", json.dumps(report))


if __name__ == "__main__":
    unittest.main()
