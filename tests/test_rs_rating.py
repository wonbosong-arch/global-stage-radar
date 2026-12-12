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

    def test_additions_follow_the_snapshot_and_unverified_removals_are_never_assumed(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        first = self.update({}, series, date(2026, 3, 27))
        changed = market(50)
        changed["NYS:ADD"] = daily(DAYS)
        del changed["NAS:S03"]  # missing from the snapshot, no verified record: stays a member
        result = self.update(first, changed, date(2026, 3, 30))
        actual = result["actual"]
        entry = actual["sessions"]["2026-03-30"]
        self.assertEqual(entry["status"], "confirmed")
        self.assertEqual(entry["population_size"], 50)  # 49 old + NYS:ADD, S03 absent
        self.assertEqual(actual["roster"]["NYS:ADD"]["from"], "2026-03-30")
        self.assertNotIn("until", actual["roster"]["NAS:S03"])
        absent = [actual["assets"][i] for i in entry["held"]["absent_from_snapshot"]]
        self.assertEqual(absent, ["NAS:S03"])
        self.assertEqual(result["actual"]["sessions"]["2026-03-27"], first["actual"]["sessions"]["2026-03-27"])

    def test_a_truncated_snapshot_is_held_and_never_accepted_as_exclusions(self):
        days = [d for d in DAYS if d <= date(2026, 3, 26)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(40))}
        first = self.update({}, series, date(2026, 3, 26))
        small = dict(list(market(40).items())[:25])
        held = self.update(first, small, date(2026, 3, 27))
        self.assertEqual(held["actual"]["sessions"]["2026-03-27"]["reason"], "universe_incomplete")
        # The smaller snapshot persisting for days is still not an exclusion.
        later = self.update(held, small, date(2026, 3, 31))
        for day in ("2026-03-27", "2026-03-30", "2026-03-31"):
            self.assertEqual(later["actual"]["sessions"][day]["status"], "held", day)
        self.assertTrue(all("until" not in member for member in later["actual"]["roster"].values()))
        # The full snapshot returning confirms the held sessions with the full population.
        restored = self.update(later, market(40), date(2026, 3, 31))
        for day in ("2026-03-27", "2026-03-30", "2026-03-31"):
            self.assertEqual(restored["actual"]["sessions"][day]["status"], "confirmed", day)
            self.assertEqual(restored["actual"]["sessions"][day]["population_size"], 40)

    def test_verified_exclusion_removes_the_listing_from_its_effective_date(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "data").mkdir()
            (root / "data" / "candidate_daily_prices_status.json").write_text(json.dumps({"listing_exclusions": {
                "S03": {"status": "listing_ended", "effective_date": "2026-03-30", "source_url": "https://example.test"}}}))
            days = [d for d in DAYS if d <= date(2026, 3, 27)]
            series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
            first = rs.update_market("us", {}, universe_of(series), date(2026, 3, 27), SNAPSHOT, NOW, root=root)
            changed = {k: v for k, v in market(50).items()}
            result = rs.update_market("us", first, universe_of(changed), date(2026, 3, 31), SNAPSHOT, NOW, root=root)
            actual = result["actual"]
            self.assertEqual(actual["roster"]["NAS:S03"]["until"], "2026-03-30")
            self.assertEqual(actual["sessions"]["2026-03-27"]["population_size"], 50)
            self.assertEqual(actual["sessions"]["2026-03-30"]["population_size"], 49)
            self.assertNotIn("NAS:S03", [actual["assets"][i] for i in actual["sessions"]["2026-03-31"]["i"]])
            self.assertTrue(any(c["type"] == "removed" and c["listing"] == "NAS:S03" for c in actual["roster_changes"]))
            # Nothing but the exclusion explains the smaller population in the history file.
            event = result["populations"]["actual"][-2]
            self.assertEqual((event["session"], event["removed"]), ("2026-03-30", [["NAS:S03", "not_in_universe"]]))

    def test_a_verified_index_revision_accepts_removals_but_not_a_large_loss(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        first = rs.update_market("jp", {}, universe_of(series), date(2026, 3, 27), SNAPSHOT, NOW, revision="r1")
        small_loss = market(50)
        del small_loss["NAS:S03"]
        revised = rs.update_market("jp", first, universe_of(small_loss), date(2026, 3, 30), SNAPSHOT, NOW, revision="r2")
        self.assertEqual(revised["actual"]["roster"]["NAS:S03"]["source"], "universe_revision:r2")
        self.assertEqual(revised["actual"]["sessions"]["2026-03-30"]["population_size"], 49)
        big_loss = dict(list(market(50).items())[:30])
        held = rs.update_market("jp", first, universe_of(big_loss), date(2026, 3, 30), SNAPSHOT, NOW, revision="r2")
        self.assertEqual(held["actual"]["sessions"]["2026-03-30"]["status"], "held")
        self.assertTrue(all("until" not in member for member in held["actual"]["roster"].values()))
        self.assertEqual(held["populations"]["pending_revision"]["absent"], 20)

    def test_a_held_session_is_recomputed_with_its_own_population(self):
        days = [d for d in DAYS if d <= date(2026, 3, 26)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(30))}
        first = self.update({}, series, date(2026, 3, 26))
        # 27 March is incomplete (5 of 30 collected).
        partial = {k: daily([d for d in DAYS if d <= date(2026, 3, 27)] if i < 5 else days, growth=0.0002 * i)
                   for i, k in enumerate(market(30))}
        held = self.update(first, partial, date(2026, 3, 27))
        self.assertEqual(held["actual"]["sessions"]["2026-03-27"]["status"], "held")
        # Collection is repaired in a later snapshot that also adds a listing: 27 March is confirmed without it.
        repaired = {k: daily([d for d in DAYS if d <= date(2026, 3, 30)], growth=0.0002 * i)
                    for i, k in enumerate(market(30))}
        repaired["NYS:NEW"] = daily([d for d in DAYS if d <= date(2026, 3, 30)], growth=0.01)
        later = self.update(held, repaired, date(2026, 3, 30))
        sessions = later["actual"]["sessions"]
        self.assertEqual(sessions["2026-03-27"]["status"], "confirmed")
        self.assertEqual(sessions["2026-03-27"]["population_size"], 30)
        self.assertEqual(later["actual"]["roster"]["NYS:NEW"]["from"], "2026-03-30")
        self.assertEqual(sessions["2026-03-30"]["population_size"], 31)

    def test_confirmed_history_keeps_its_population_after_later_changes(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(30))}
        first = self.update({}, series, date(2026, 3, 27))
        before = rs.encode({"s": first["actual"]["sessions"]["2026-03-27"]})
        changed = market(30)
        changed["NYS:NEW"] = daily(DAYS)
        later = self.update(first, changed, date(2026, 3, 30))
        self.assertEqual(rs.encode({"s": later["actual"]["sessions"]["2026-03-27"]}), before)

    def test_listings_without_usable_history_are_not_a_collection_failure(self):
        series = market(50)
        universe = universe_of(series)
        universe["HKS:SUSP"] = rs.Closes([], unavailable=True)
        result = rs.compute_session("us", date(2026, 3, 31), universe)
        self.assertEqual(result["held"]["HKS:SUSP"], "history_unavailable")
        self.assertEqual(result["status"], "rated")
        self.assertEqual(result["expected"], 50)

    def test_restored_history_carries_quality_metadata(self):
        documents = self.update({}, market(50), date(2026, 3, 31))
        late = {k: daily([d for d in DAYS if d >= date(2025, 2, 3)], growth=0.0002 * i)
                for i, k in enumerate(market(45, prefix="NAS:L"))}
        early = {k: daily(DAYS, growth=0.0002 * i) for i, k in enumerate(market(25, prefix="NAS:E"))}
        documents = self.update({}, {**early, **late}, date(2026, 3, 31))
        quality = documents["estimated"]["quality"]
        self.assertEqual((quality["basis"], quality["survivorship_bias"]), ("current_universe", True))
        self.assertEqual(quality["eligible"], 70)
        self.assertTrue(quality["ramps"])
        ramp = quality["ramps"][0]
        self.assertEqual((ramp["from_size"], ramp["to_size"]), (25, 70))
        self.assertEqual(quality["population_complete_from"], ramp["session"])
        events = documents["populations"]["estimated"]
        self.assertEqual(events[0]["ratio_pct"], round(100 * 25 / 70, 1))
        self.assertTrue(any(event.get("ramp") for event in events))
        self.assertEqual(documents["populations"]["estimated_quality"], quality)
        self.assertEqual(documents["actual"]["sessions"]["2026-03-31"]["eligible"], 70)

    def test_estimates_without_metadata_get_it_without_being_rebuilt(self):
        series = market(50)
        first = self.update({}, series, date(2026, 3, 31))
        legacy = json.loads(json.dumps(first["estimated"]))
        legacy.pop("quality")
        again = rs.update_market("us", {"actual": first["actual"], "estimated": legacy}, universe_of(series),
                                 date(2026, 3, 31), SNAPSHOT, NOW)
        self.assertIn("quality", again["estimated"])
        self.assertEqual(again["estimated"]["generated_at"], legacy["generated_at"])
        self.assertEqual(again["estimated"]["sessions"], legacy["sessions"])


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
