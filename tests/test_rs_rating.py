"""RS Rating: formula, populations, daily confirmation, estimates and reruns."""
from datetime import date
from gzip import compress
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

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


class ConfirmedMoveTest(unittest.TestCase):
    JUMP = date(2025, 11, 3)

    def crashed(self, extra=None):
        # One genuine halving on JUMP (no later correction) and, optionally, another on a second date.
        scale = {d: 1.0 for d in DAYS}
        for day in DAYS:
            if day >= self.JUMP:
                scale[day] = 0.5
            if extra and day >= extra:
                scale[day] *= 0.5
        return [[b[0], *(v * scale[date.fromisoformat(b[0])] for v in b[1:5]), b[5]] for b in daily(DAYS)]

    def rate(self, moves=None, **kwargs):
        series = market()
        series["NAS:CRASH"] = self.crashed(**kwargs)
        universe = {k: rs.Closes(v, confirmed_moves=(moves or {}).get(k, ())) for k, v in series.items()}
        return rs.compute_session("us", date(2026, 3, 2), universe)

    def test_a_split_like_drop_is_held_unless_a_reviewed_real_event_covers_that_session(self):
        self.assertEqual(self.rate()["held"]["NAS:CRASH"], "price_integrity")
        confirmed = self.rate({"NAS:CRASH": {self.JUMP}})
        self.assertIn("NAS:CRASH", confirmed["ratings"])
        self.assertEqual(confirmed["ratings"]["NAS:CRASH"], 1)  # the crash counts fully in the weighted return

    def test_the_exception_covers_only_its_listing_and_date(self):
        other_date = self.rate({"NAS:CRASH": {self.JUMP}}, extra=date(2025, 12, 15))
        self.assertEqual(other_date["held"]["NAS:CRASH"], "price_integrity")
        other_listing = self.rate({"NAS:S01": {self.JUMP}})
        self.assertEqual(other_listing["held"]["NAS:CRASH"], "price_integrity")

    def test_reviewed_moves_are_read_from_the_events_file_and_malformed_entries_are_ignored(self):
        with TemporaryDirectory() as folder:
            root = events_root(folder, [
                {"type": "price_move", "listing": "NAS:CRASH", "effective": "2025-11-03", "source_url": "https://example.test/a"},
                {"type": "price_move", "listing": "NAS:BAD", "effective": "2025-11-03", "source_url": "http://example.test/a"},
                {"type": "price_move", "listing": "NODATE", "effective": "x", "source_url": "https://example.test/a"},
                {"type": "exclude", "market": "us", "listing": "NAS:S01", "effective": "2025-11-03", "source_url": "https://example.test/a"}])
            self.assertEqual(rs.price_moves(root), {"NAS:CRASH": {date(2025, 11, 3)}})
            self.assertEqual(rs.price_moves(None), {})


class CatalogRosterTest(unittest.TestCase):
    def test_catalog_lists_the_verified_members_of_each_stock_roster(self):
        from sites.snapshot import universe_rosters
        member = lambda exchange, symbol, **kw: {"exchange": exchange, "symbol": symbol, "connect_buy": True,
                                                 "kis_master": True, **kw}
        roster = {"as_of": {"csi800": "2026-12-01", "connect": {"SHS": "2026-12-05"}, "hsci": "2026-12-02"},
                  "members": [member("SHS", "600519"), member("SZS", "300750"), member("HKS", "00700"),
                              member("HKS", "09999", kis_master=False)]}
        topix = {"as_of": "2026-11-30", "members": [{"symbol": "7203"}, {"symbol": "110A"}]}
        rosters = universe_rosters(topix, (roster,))
        self.assertEqual(rosters["cn"]["eligible"], ["SHS:600519"])  # ChiNext 30xxxx is not buyable
        self.assertEqual(rosters["hk"]["eligible"], ["HKS:00700"])  # no KIS listing: not buyable
        self.assertIn("TSE:110A", rosters["jp"]["eligible"])
        self.assertEqual(rosters["jp"]["revision"], "2026-11-30")
        self.assertNotEqual(rosters["cn"]["revision"], rosters["hk"]["revision"])
        self.assertEqual(universe_rosters(None, None), {})
        self.assertEqual(universe_rosters(None, (None,)), {})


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
        self.assertEqual(actual["roster"]["NYS:ADD"]["periods"][0]["from"], "2026-03-30")
        self.assertTrue(rs.is_open(actual["roster"]["NAS:S03"]))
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
        self.assertTrue(all(rs.is_open(member) for member in later["actual"]["roster"].values()))
        # The full snapshot returning confirms the held sessions with the full population.
        restored = self.update(later, market(40), date(2026, 3, 31))
        for day in ("2026-03-27", "2026-03-30", "2026-03-31"):
            self.assertEqual(restored["actual"]["sessions"][day]["status"], "confirmed", day)
            self.assertEqual(restored["actual"]["sessions"][day]["population_size"], 40)

    def test_a_held_session_is_recomputed_with_its_own_population(self):
        days = [d for d in DAYS if d <= date(2026, 3, 26)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(30))}
        first = self.update({}, series, date(2026, 3, 26))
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
        self.assertEqual(later["actual"]["roster"]["NYS:NEW"]["periods"][0]["from"], "2026-03-30")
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


def events_root(folder, events, exclusions=None):
    root = Path(folder)
    (root / "data").mkdir(exist_ok=True)
    (root / "data" / rs.EVENTS_FILE).write_text(json.dumps({"events": events}))
    if exclusions is not None:
        (root / "data" / "candidate_daily_prices_status.json").write_text(json.dumps({"listing_exclusions": exclusions}))
    return root


def roster_list(revision, universe_keys):
    return {"revision": revision, "eligible": sorted(universe_keys)}


SOURCE = "https://example.test/evidence"


class RosterPeriodTest(unittest.TestCase):
    def step(self, documents, series, as_of, **options):
        return rs.update_market("us", documents, universe_of(series), as_of, SNAPSHOT, NOW, **options)

    def sizes(self, documents):
        return {day: entry.get("population_size") for day, entry in documents["actual"]["sessions"].items()}

    def test_include_exclude_reinclude_reexclude_keeps_every_period(self):
        days = [d for d in DAYS if d <= date(2026, 3, 18)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        with TemporaryDirectory() as folder:
            def root(events):
                return events_root(folder, events)
            exclude = {"market": "us", "type": "exclude", "listing": "NAS:S03", "effective": "2026-03-20", "source_url": SOURCE}
            include = {"market": "us", "type": "include", "listing": "NAS:S03", "effective": "2026-03-25", "source_url": SOURCE}
            exclude2 = {"market": "us", "type": "exclude", "listing": "NAS:S03", "effective": "2026-03-30", "source_url": SOURCE + "/2"}
            docs = self.step({}, series, date(2026, 3, 18), root=root([]))
            series = market(50)
            docs = self.step(docs, series, date(2026, 3, 31), root=root([exclude]))
            self.assertEqual(self.sizes(docs)["2026-03-19"], 50)
            self.assertEqual(self.sizes(docs)["2026-03-20"], 49)
            self.assertEqual(self.sizes(docs)["2026-03-24"], 49)
            confirmed = rs.encode({"s": docs["actual"]["sessions"]["2026-03-19"]})
            docs = self.step(docs, series, date(2026, 3, 31), root=root([exclude, include]))
            docs = self.step(docs, series, date(2026, 3, 31), root=root([exclude, include, exclude2]))
            periods = docs["actual"]["roster"]["NAS:S03"]["periods"]
            self.assertEqual([(p.get("from"), p.get("until")) for p in periods],
                             [(None, "2026-03-20"), ("2026-03-25", "2026-03-30")])
            # Sessions already confirmed keep their population; later sessions follow the periods.
            self.assertEqual(rs.encode({"s": docs["actual"]["sessions"]["2026-03-19"]}), confirmed)
            self.assertEqual(self.sizes(docs)["2026-03-24"], 49)
            self.assertEqual(self.sizes(docs)["2026-03-31"] if "2026-03-31" in self.sizes(docs) else 49, 49)
            kinds = [c["type"] for c in docs["actual"]["roster_changes"] if c["listing"] == "NAS:S03"]
            self.assertEqual(kinds, ["removed", "readded", "removed"])
            self.assertEqual(rs.members_at(docs["actual"]["roster"], date(2026, 3, 27)) >= {"NAS:S03"}, True)
            self.assertEqual("NAS:S03" in rs.members_at(docs["actual"]["roster"], date(2026, 3, 31)), False)
            # Running again changes nothing (no duplicate periods or changes).
            again = self.step(docs, series, date(2026, 3, 31), root=root([exclude, include, exclude2]))
            self.assertEqual(rs.encode(again["actual"]), rs.encode(docs["actual"]))

    def test_reappearing_in_the_snapshot_does_not_release_a_verified_exclusion(self):
        days = [d for d in DAYS if d <= date(2026, 3, 18)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        with TemporaryDirectory() as folder:
            root = events_root(folder, [], {"S03": {"status": "listing_ended", "effective_date": "2026-03-20",
                                                    "source_url": SOURCE}})
            docs = self.step({}, series, date(2026, 3, 18), root=root)
            docs = self.step(docs, market(50), date(2026, 3, 31), root=root)  # S03 keeps appearing with fresh closes
            self.assertEqual(self.sizes(docs)["2026-03-31"], 49)
            self.assertFalse(rs.is_open(docs["actual"]["roster"]["NAS:S03"]))
            self.assertEqual(len(docs["actual"]["roster"]["NAS:S03"]["periods"]), 1)

    def test_transfer_replaces_only_the_old_venue_and_joins_from_its_first_session(self):
        early = [d for d in DAYS if d <= date(2026, 3, 18)]
        old = {k: daily(early, growth=0.0002 * i) for i, k in enumerate(market(50))}
        old["NYS:S03"] = old.pop("NAS:S03")
        event = {"name": "MOVED INC", "status": "listing_transferred", "effective_date": "2026-03-20",
                 "successor": "NAS:S03", "source_url": SOURCE}
        for key in ("NYS:S03", "S03"):  # the current file and an older file keyed by ticker alone
            with self.subTest(key=key), TemporaryDirectory() as folder:
                docs = self.step({}, old, date(2026, 3, 18), root=events_root(folder, []))
                root = events_root(folder, [], {key: event})
                # Unconfirmed new venue: neither listing is in the population, and nothing is counted as missing.
                locked = {k: v for k, v in market(50).items() if k != "NAS:S03"}
                pending = self.step(docs, locked, date(2026, 3, 24), root=root)
                self.assertNotIn("NAS:S03", pending["actual"]["roster"])
                self.assertEqual(self.sizes(pending)["2026-03-24"], 49)
                # Confirmed: the new listing is a member from the transfer date; confirmed sessions stay as they were.
                done = self.step(pending, market(50), date(2026, 3, 31), root=root)
                roster = done["actual"]["roster"]
                self.assertEqual([(p.get("from"), p.get("until")) for p in roster["NYS:S03"]["periods"]], [(None, "2026-03-20")])
                self.assertEqual([(p.get("from"), p.get("until"), p["kind"]) for p in roster["NAS:S03"]["periods"]],
                                 [("2026-03-20", None, "verified_include")])
                last = done["actual"]["sessions"]["2026-03-31"]
                self.assertEqual(last["population_size"], 50)
                self.assertIn("NAS:S03", rs.members_of(done["actual"], last))
                self.assertEqual(done["actual"]["sessions"]["2026-03-24"], pending["actual"]["sessions"]["2026-03-24"])
                self.assertEqual(done["actual"]["sessions"]["2026-03-18"], docs["actual"]["sessions"]["2026-03-18"])
                # Same 50 return series: the ranks equal those of a stock that never moved.
                never = self.step({}, market(50), date(2026, 3, 31))["actual"]
                rank = lambda doc: dict(zip((doc["assets"][i] for i in doc["sessions"]["2026-03-31"]["i"]),
                                            doc["sessions"]["2026-03-31"]["r"]))
                self.assertEqual(rank(done["actual"]), rank(never))
                again = self.step(done, market(50), date(2026, 3, 31), root=root)
                self.assertEqual(rs.encode(again["actual"]), rs.encode(done["actual"]))

    def test_pending_transfer_stays_out_of_the_universe(self):
        row = {"id": "us-research/NYS:GM", "symbol": "GM", "exchange": "NAS", "asset_type_norm": "stock", "name": "GM CO",
               "price_available": True, "previous_listing": "NYS:GM"}
        bars = {row["id"]: {"daily": daily(DAYS)}}
        pending = rs.eligible_universe({"rows": [{**row, "listing_transfer_pending": True}]}, bars)
        ready = rs.eligible_universe({"rows": [{**row, "listing_transfer_pending": False}]}, bars)
        self.assertEqual((list(pending["us"]), list(ready["us"])), ([], ["NAS:GM"]))

    def test_ambiguous_ticker_only_record_removes_nothing_and_reviewed_ends_name_the_exchange(self):
        with TemporaryDirectory() as folder:
            ended = {"status": "listing_ended", "effective_date": "2026-03-20", "source_url": SOURCE}
            root = events_root(folder, [], {"S03": ended, "ACA": ended})
            found = rs.verified_removals(root, "us", ["NAS:S03", "NYS:S03", "NYS:ACA", "NAS:ACA"])
            self.assertEqual(list(found), ["NYS:ACA"])

    def test_ticker_reused_by_another_security_starts_a_new_membership(self):
        early = {k: daily([d for d in DAYS if d <= date(2026, 3, 18)], growth=0.0002 * i) for i, k in enumerate(market(50))}
        with TemporaryDirectory() as folder:
            docs = self.step({}, early, date(2026, 3, 18), root=events_root(folder, []))
            root = events_root(folder, [], {"NAS:S03": {"name": "OLD INC", "status": "listing_ended",
                                                        "effective_date": "2026-03-20", "source_url": SOURCE}})
            universe = universe_of(market(50))
            universe["NAS:S03"].name = "NEW INC"
            for _ in range(2):
                docs = rs.update_market("us", docs, universe, date(2026, 3, 30), SNAPSHOT, NOW, root=root)
            self.assertEqual([(p.get("from"), p.get("until")) for p in docs["actual"]["roster"]["NAS:S03"]["periods"]],
                             [(None, "2026-03-20"), ("2026-03-30", None)])

    def test_held_session_uses_the_membership_of_its_own_date_across_periods(self):
        days = [d for d in DAYS if d <= date(2026, 3, 18)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        with TemporaryDirectory() as folder:
            exclude = {"market": "us", "type": "exclude", "listing": "NAS:S03", "effective": "2026-03-20", "source_url": SOURCE}
            include = {"market": "us", "type": "include", "listing": "NAS:S03", "effective": "2026-03-25", "source_url": SOURCE}
            docs = self.step({}, series, date(2026, 3, 18), root=events_root(folder, []))
            # 24 March is incomplete (20 of 50 listings collected), so it stays held while later days confirm.
            upto = [d for d in DAYS if d <= date(2026, 3, 27)]
            gap = {k: [b for b in daily(upto, growth=0.0002 * i) if not (i < 20 and b[0] == "2026-03-24")]
                   for i, k in enumerate(market(50))}
            docs = self.step(docs, gap, date(2026, 3, 27), root=events_root(folder, [exclude, include]))
            self.assertEqual(docs["actual"]["sessions"]["2026-03-24"]["status"], "held")
            full = {k: daily(upto, growth=0.0002 * i) for i, k in enumerate(market(50))}
            fixed = self.step(docs, full, date(2026, 3, 27), root=events_root(folder, [exclude, include]))
            entry = fixed["actual"]["sessions"]["2026-03-24"]
            self.assertEqual((entry["status"], entry["population_size"]), ("confirmed", 49))  # excluded on 24 March
            self.assertEqual(fixed["actual"]["sessions"]["2026-03-26"]["population_size"], 50)  # included again

    def test_legacy_roster_and_history_migrate_without_loss(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        docs = self.step({}, series, date(2026, 3, 27))
        legacy = json.loads(json.dumps(docs))
        # The earlier format: one {"from", "until", "source"} record per listing.
        legacy["actual"]["roster"] = {k: {"from": None} for k in legacy["actual"]["roster"]}
        legacy["actual"]["roster"]["NAS:S03"] = {"from": None, "until": "2026-03-26", "source": "listing_exclusions:listing_ended"}
        legacy["actual"]["roster"]["NAS:S04"] = {"from": "2026-03-20"}
        before = rs.encode({"sessions": legacy["actual"]["sessions"], "assets": legacy["actual"]["assets"]})
        migrated = self.step(legacy, market(50), date(2026, 3, 27))["actual"]
        self.assertEqual(migrated["roster"]["NAS:S03"]["periods"],
                         [{"from": None, "kind": "initial", "until": "2026-03-26", "closed_by": "listing_exclusions:listing_ended"}])
        self.assertEqual(migrated["roster"]["NAS:S04"]["periods"], [{"from": "2026-03-20", "kind": "snapshot"}])
        self.assertEqual(rs.members_at(migrated["roster"], date(2026, 3, 27)), set(migrated["roster"]) - {"NAS:S03"})
        self.assertNotIn("NAS:S04", rs.members_at(migrated["roster"], date(2026, 3, 19)))
        for day, entry in docs["actual"]["sessions"].items():
            self.assertEqual(migrated["sessions"][day], entry)
        self.assertEqual(before, rs.encode({"sessions": legacy["actual"]["sessions"], "assets": legacy["actual"]["assets"]}))

    def test_member_list_change_and_a_collection_gap_at_the_same_time(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(80))}
        docs = self.step({}, series, date(2026, 3, 27), listed=roster_list("r1", series))
        # r2: S03 leaves the index (not on the list); S04 is still on the list but its row is missing.
        snapshot = market(80)
        del snapshot["NAS:S03"], snapshot["NAS:S04"]
        listed = roster_list("r2", [k for k in market(80) if k != "NAS:S03"])
        docs = self.step(docs, snapshot, date(2026, 3, 30), listed=listed)
        roster = docs["actual"]["roster"]
        self.assertFalse(rs.is_open(roster["NAS:S03"]))
        self.assertEqual(roster["NAS:S03"]["periods"][-1]["closed_by"], "roster_list:r2")
        self.assertTrue(rs.is_open(roster["NAS:S04"]))
        entry = docs["actual"]["sessions"]["2026-03-30"]
        self.assertEqual(entry["population_size"], 78)
        absent = [docs["actual"]["assets"][i] for i in entry["held"]["absent_from_snapshot"]]
        self.assertEqual(absent, ["NAS:S04"])

    def test_a_changed_reference_date_or_missing_rows_alone_remove_nothing(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        docs = self.step({}, series, date(2026, 3, 27), listed=roster_list("r1", series))
        snapshot = market(50)
        del snapshot["NAS:S03"]
        # New reference date, but the verified list still contains S03: a collection gap.
        docs = self.step(docs, snapshot, date(2026, 3, 30), listed=roster_list("r2", market(50)))
        self.assertTrue(rs.is_open(docs["actual"]["roster"]["NAS:S03"]))
        # No verified list at all: the population is kept however long rows are missing.
        docs = self.step(docs, snapshot, date(2026, 3, 31), listed=None)
        self.assertTrue(rs.is_open(docs["actual"]["roster"]["NAS:S03"]))

    def test_large_list_loss_is_pending_recovers_or_needs_a_reviewed_acceptance(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        docs = self.step({}, series, date(2026, 3, 27), listed=roster_list("r1", series))
        small = dict(list(market(50).items())[:30])
        listed = roster_list("r2", small)
        docs = self.step(docs, small, date(2026, 3, 30), listed=listed)
        self.assertEqual(docs["actual"]["sessions"]["2026-03-30"]["status"], "held")
        self.assertEqual(docs["populations"]["pending_revision"]["removable"], 20)
        self.assertTrue(all(rs.is_open(member) for member in docs["actual"]["roster"].values()))
        # Recovery: the full snapshot returns with the full list; the pending change disappears.
        recovered = self.step(docs, market(50), date(2026, 3, 31), listed=roster_list("r3", market(50)))
        self.assertNotIn("revision_pending", recovered["actual"])
        self.assertEqual(recovered["actual"]["sessions"]["2026-03-30"]["status"], "confirmed")
        self.assertEqual(recovered["actual"]["sessions"]["2026-03-30"]["population_size"], 50)
        # Release: a reviewed acceptance for that exact revision applies the removals.
        with TemporaryDirectory() as folder:
            accept = {"market": "us", "type": "accept_removals", "revision": "r2", "effective": "2026-03-30",
                      "source_url": SOURCE}
            accepted = self.step(docs, small, date(2026, 3, 31), listed=listed, root=events_root(folder, [accept]))
            self.assertNotIn("revision_pending", accepted["actual"])
            self.assertEqual(accepted["actual"]["sessions"]["2026-03-31"]["population_size"], 30)
            wrong = {**accept, "revision": "other"}
            blocked = self.step(docs, small, date(2026, 3, 31), listed=listed, root=events_root(folder, [wrong]))
            self.assertIn("revision_pending", blocked["actual"])

    def test_a_removed_listing_returns_only_through_a_verified_list(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(50))}
        docs = self.step({}, series, date(2026, 3, 27), listed=roster_list("r1", series))
        snapshot = market(50)
        del snapshot["NAS:S03"]
        docs = self.step(docs, snapshot, date(2026, 3, 30), listed=roster_list("r2", snapshot))
        self.assertFalse(rs.is_open(docs["actual"]["roster"]["NAS:S03"]))
        # Back in the rows but not on the verified list: still closed.
        docs = self.step(docs, market(50), date(2026, 3, 31), listed=roster_list("r2", snapshot))
        self.assertFalse(rs.is_open(docs["actual"]["roster"]["NAS:S03"]))
        # Back on the verified list: a new period starts that day; the old one is kept.
        docs = self.step(docs, market(50), date(2026, 3, 31), listed=roster_list("r3", market(50)))
        periods = docs["actual"]["roster"]["NAS:S03"]["periods"]
        self.assertEqual(len(periods), 2)
        self.assertEqual((periods[0]["until"], periods[1]["from"]), ("2026-03-30", "2026-03-31"))

    def test_verified_new_member_counts_even_when_collection_has_no_row_for_it(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(80))}
        docs = self.step({}, series, date(2026, 3, 27), listed=roster_list("r1", series))
        before = rs.encode({"s": docs["actual"]["sessions"]["2026-03-27"]})
        listed = roster_list("r2", [*market(80), "NAS:NEW"])  # verified addition, price collection failed
        docs = self.step(docs, market(80), date(2026, 3, 30), listed=listed)
        entry = docs["actual"]["sessions"]["2026-03-30"]
        self.assertEqual(entry["status"], "confirmed")
        self.assertEqual((entry["eligible"], entry["population_size"]), (81, 80))  # member counted, close missing
        absent = [docs["actual"]["assets"][i] for i in entry["held"]["absent_from_snapshot"]]
        self.assertEqual(absent, ["NAS:NEW"])
        self.assertEqual(rs.encode({"s": docs["actual"]["sessions"]["2026-03-27"]}), before)  # earlier day untouched
        # The row arrives later: it is the same member (no second period) and later sessions rate it.
        later = {**market(80), "NAS:NEW": daily([d for d in DAYS if d <= date(2026, 3, 31)])}
        docs = self.step(docs, later, date(2026, 3, 31), listed=listed)
        self.assertEqual(len(docs["actual"]["roster"]["NAS:NEW"]["periods"]), 1)
        self.assertEqual(docs["actual"]["sessions"]["2026-03-30"]["eligible"], 81)

    def test_verified_reinclusion_and_include_event_do_not_wait_for_a_row(self):
        days = [d for d in DAYS if d <= date(2026, 3, 27)]
        series = {k: daily(days, growth=0.0002 * i) for i, k in enumerate(market(120))}
        docs = self.step({}, series, date(2026, 3, 27), listed=roster_list("r1", series))
        snapshot = market(120)
        del snapshot["NAS:S03"], snapshot["NAS:S04"]
        listed = [k for k in market(120) if k not in {"NAS:S03", "NAS:S04"}]
        docs = self.step(docs, snapshot, date(2026, 3, 30), listed=roster_list("r2", listed))
        self.assertFalse(rs.is_open(docs["actual"]["roster"]["NAS:S03"]))
        self.assertEqual(docs["actual"]["sessions"]["2026-03-30"]["eligible"], 118)
        # S03 is back on the verified list, S04 returns by a reviewed event; neither has a row yet.
        with TemporaryDirectory() as folder:
            include = {"market": "us", "type": "include", "listing": "NAS:S04", "effective": "2026-03-31",
                       "source_url": SOURCE}
            docs = self.step(docs, snapshot, date(2026, 3, 31), listed=roster_list("r3", [*listed, "NAS:S03", "NAS:S04"]),
                             root=events_root(folder, [include]))
        entry = docs["actual"]["sessions"]["2026-03-31"]
        self.assertEqual(entry["eligible"], 120)
        absent = sorted(docs["actual"]["assets"][i] for i in entry["held"]["absent_from_snapshot"])
        self.assertEqual(absent, ["NAS:S03", "NAS:S04"])
        self.assertEqual(docs["actual"]["sessions"]["2026-03-30"]["eligible"], 118)  # confirmed day kept
        self.assertEqual(len(docs["actual"]["roster"]["NAS:S03"]["periods"]), 2)  # exclusion period preserved


class SiteStoreReadTest(unittest.TestCase):
    def store(self, document):
        from gzip import compress
        reply = Mock(status_code=200, headers={"ETag": '"v1"'}, content=compress(json.dumps(document).encode()))
        store = rs.SiteStore.__new__(rs.SiteStore)
        store.origin, store.headers = "https://site.invalid", {}
        store.requests = Mock(get=Mock(return_value=reply))
        return store

    def test_other_private_records_in_the_store_are_read_with_their_own_schema(self):
        # The MTT screen record shares the store; reading it must not fail on the RS Rating schema.
        mtt = self.store({"schema": "gsr-mtt/1", "summary": {}})
        document, etag = mtt.load("mtt_screen.json.gz")
        self.assertEqual((document["schema"], etag), ("gsr-mtt/1", '"v1"'))
        with self.assertRaises(ValueError):
            mtt.load("rs_rating_us_actual.json.gz")  # an RS Rating file keeps its own schema check
        document, _ = self.store({"schema": rs.SCHEMA, "sessions": {}}).load("rs_rating_us_actual.json.gz")
        self.assertEqual(document["schema"], rs.SCHEMA)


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
