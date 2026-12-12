"""Screener MTT: condition boundaries, pending inputs, no future data, new qualification, summary and reruns."""
from datetime import date
from tempfile import TemporaryDirectory
from gzip import compress
import json
from pathlib import Path
import unittest

import exchange_calendars as xcals

from sites import mtt
from sites import rs_rating as rs

NYSE = xcals.get_calendar("XNYS")
DAYS = [stamp.date() for stamp in NYSE.sessions_in_range(date(2025, 1, 2), date(2026, 3, 31))]
LAST, PREVIOUS = DAYS[-1], DAYS[-2]
NOW = "2026-04-01T00:00:00+00:00"


def base_values(**changes):
    values = {"close": 130.0, "sma50": 120.0, "sma150": 110.0, "sma200": 100.0, "sma200_before": 99.0,
              "high52": 140.0, "low52": 100.0}
    values.update(changes)
    return values


def bars(days, price=lambda index: 100 + index * 0.2):
    return [[day.isoformat(), price(i), price(i), price(i), price(i), 1000, None, None] for i, day in enumerate(days)]


def actual(sessions):
    """RS actual document: {session: {listing: rating or held reason}} (None = held session)."""
    assets, document = [], {"sessions": {}}
    position = lambda listing: assets.index(listing) if listing in assets else assets.append(listing) or len(assets) - 1
    for session, values in sessions.items():
        if values is None:
            document["sessions"][session.isoformat()] = {"status": "held", "reason": "collection_incomplete"}
            continue
        rated = {k: v for k, v in values.items() if isinstance(v, int)}
        held = {}
        for listing, reason in values.items():
            if isinstance(reason, str):
                held.setdefault(reason, []).append(position(listing))
        document["sessions"][session.isoformat()] = {
            "status": "confirmed", "i": [position(k) for k in rated], "r": list(rated.values()), "held": held}
    document["assets"] = assets
    return document


def row(symbol="AAA", **fields):
    return {"id": "operating/NAS:" + symbol, "symbol": symbol, "exchange": "NAS", "scope": "operating",
            "asset_type_norm": "stock", "data_stale": False, "stage_label": "Stage 2", "last_daily_date": LAST.isoformat(),
            **fields}


class BoundaryTest(unittest.TestCase):
    def test_all_conditions_met_is_formal_and_relaxed(self):
        formal, relaxed = mtt.judge(base_values(), 70)
        self.assertEqual(formal, [True] * 8)
        self.assertEqual(relaxed, [True] * 8)

    def test_rs_rating_boundary(self):
        self.assertTrue(mtt.judge(base_values(), 70)[0][7])
        self.assertFalse(mtt.judge(base_values(), 69)[0][7])

    def test_52_week_low_and_high_boundaries(self):
        exact_low = mtt.judge(base_values(close=125.0, low52=100.0, high52=125.0), 80)[0]
        self.assertTrue(exact_low[5])
        self.assertFalse(mtt.judge(base_values(close=124.99, low52=100.0, high52=125.0), 80)[0][5])
        # Floating noise at the exact boundary does not fail it (1.1 * 1.25 is not exactly 1.375 in binary).
        self.assertTrue(mtt.judge(base_values(close=1.1 * 1.25, low52=1.1, high52=1.4, sma50=1.2, sma150=1.1,
                                              sma200=1.0, sma200_before=0.9), 80)[0][5])
        self.assertTrue(mtt.judge(base_values(close=120.0, high52=160.0), 80)[0][6])
        self.assertFalse(mtt.judge(base_values(close=119.99, high52=160.0), 80)[0][6])

    def test_moving_average_order_is_strict(self):
        formal, _ = mtt.judge(base_values(close=110.0), 80)  # close equals the 150-day SMA
        self.assertFalse(formal[0])
        formal, _ = mtt.judge(base_values(sma50=110.0), 80)  # 50-day equals 150-day
        self.assertFalse(formal[3])
        formal, _ = mtt.judge(base_values(close=120.0), 80)  # close equals the 50-day SMA
        self.assertFalse(formal[4])

    def test_relaxed_150_day_boundary(self):
        formal, relaxed = mtt.judge(base_values(sma150=97.0, close=130.0, sma50=120.0), 80)
        self.assertFalse(formal[1])
        self.assertTrue(relaxed[1])
        _, relaxed = mtt.judge(base_values(sma150=96.99), 80)
        self.assertFalse(relaxed[1])
        formal, _ = mtt.judge(base_values(sma150=100.0), 80)
        self.assertFalse(formal[1])

    def test_200_day_change_boundaries(self):
        formal, relaxed = mtt.judge(base_values(sma200_before=100.0), 80)  # unchanged: not rising
        self.assertFalse(formal[2])
        self.assertTrue(relaxed[2])
        formal, relaxed = mtt.judge(base_values(sma200=99.0, sma200_before=100.0), 80)  # exactly -1%
        self.assertFalse(formal[2])
        self.assertTrue(relaxed[2])
        _, relaxed = mtt.judge(base_values(sma200=98.99, sma200_before=100.0), 80)
        self.assertFalse(relaxed[2])

    def test_relaxed_never_relaxes_the_other_six(self):
        _, relaxed = mtt.judge(base_values(close=105.0), 80)
        self.assertFalse(relaxed[0])
        _, relaxed = mtt.judge(base_values(), 69)
        self.assertFalse(relaxed[7])


class EvaluateTest(unittest.TestCase):
    def evaluate(self, series_bars, sessions, item=None):
        item = item or row()
        return mtt.evaluate_listing(item, mtt.Series(series_bars), mtt.RsLookup({"us": actual(sessions)}), "us")

    def test_rising_stock_is_formal_with_values(self):
        result = self.evaluate(bars(DAYS), {LAST: {"NAS:AAA": 90}, PREVIOUS: {"NAS:AAA": 90}})
        self.assertEqual(result["s"], "formal")
        self.assertEqual(result["d"], LAST.isoformat())
        self.assertEqual(result["f"], [True] * 8)
        self.assertEqual(result["v"]["rs"], 90)
        closes = [100 + i * 0.2 for i in range(len(DAYS))]
        self.assertAlmostEqual(result["v"]["sma200"], round(sum(closes[-200:]) / 200, 6))
        self.assertFalse(result["nf"])  # met on the previous day as well

    def test_short_history_is_pending_not_failed(self):
        result = self.evaluate(bars(DAYS[-199:]), {LAST: {"NAS:AAA": 90}})
        self.assertEqual((result["s"], result["r"]), ("pending", "price_history"))
        # 200 closes but no 200-day average one month earlier.
        result = self.evaluate(bars(DAYS[-210:]), {LAST: {"NAS:AAA": 90}})
        self.assertEqual((result["s"], result["r"]), ("pending", "price_history"))
        self.assertEqual(result["f"], [None] * 8)

    def test_52_week_window_needs_one_year(self):
        # Enough for the 200-day averages (230 sessions) but less than 12 months of history.
        result = self.evaluate(bars(DAYS[-240:]), {LAST: {"NAS:AAA": 90}})
        self.assertEqual((result["s"], result["r"]), ("pending", "price_history"))

    def test_unconfirmed_rs_rating_is_pending_and_not_substituted(self):
        for sessions in ({}, {LAST: None}, {LAST: {"NAS:OTHER": 99}}):
            result = self.evaluate(bars(DAYS), sessions)
            self.assertEqual((result["s"], result["r"]), ("pending", "rs_unconfirmed"), sessions)
            self.assertNotIn("rs", result["v"])
            self.assertIsNone(result["f"][7])
            # Price conditions stay visible while RS is pending.
            self.assertEqual(result["f"][:7], [True] * 7)
        # An earlier confirmed rating is never used for a later session.
        result = self.evaluate(bars(DAYS), {PREVIOUS: {"NAS:AAA": 95}})
        self.assertEqual(result["r"], "rs_unconfirmed")

    def test_rs_held_reasons(self):
        for reason, expected in (("insufficient_history", "rs_history"), ("stale_reference", "rs_history"),
                                 ("price_integrity", "price_error")):
            result = self.evaluate(bars(DAYS), {LAST: {"NAS:AAA": reason}})
            self.assertEqual((result["s"], result["r"]), ("pending", expected))

    def test_stale_and_invalid_prices_are_pending(self):
        result = self.evaluate(bars(DAYS), {LAST: {"NAS:AAA": 90}}, row(data_stale=True))
        self.assertEqual((result["s"], result["r"]), ("pending", "stale_price"))
        broken = bars(DAYS)
        broken[-1][4] = None
        series = mtt.Series(broken)
        values, reason = mtt.price_inputs(series, LAST)
        self.assertEqual((values, reason), (None, "price_error"))
        self.assertEqual(self.evaluate([], {})["r"], "price_history")

    def test_no_future_prices(self):
        series = mtt.Series(bars(DAYS))
        truncated = mtt.Series(bars(DAYS[:-5]))
        session = DAYS[-6]
        self.assertEqual(mtt.price_inputs(series, session), mtt.price_inputs(truncated, session))

    def test_failed_condition_is_none(self):
        falling = bars(DAYS, price=lambda index: 300 - index * 0.2)
        result = self.evaluate(falling, {LAST: {"NAS:AAA": 10}, PREVIOUS: {"NAS:AAA": 10}})
        self.assertEqual(result["s"], "none")
        self.assertFalse(result["f"][0])

    def test_new_qualification(self):
        rising = bars(DAYS)
        # Previous day RS 60 (not met), today 75: formal and relaxed are new.
        result = self.evaluate(rising, {LAST: {"NAS:AAA": 75}, PREVIOUS: {"NAS:AAA": 60}})
        self.assertEqual((result["s"], result["nf"], result["nr"]), ("formal", True, True))
        # Previous day pending (RS unconfirmed): newness unknown.
        result = self.evaluate(rising, {LAST: {"NAS:AAA": 75}})
        self.assertEqual((result["s"], result["nf"], result["nr"]), ("formal", None, None))

    def test_relaxed_only_to_formal_is_new_formal_not_new_relaxed(self):
        lookup = mtt.RsLookup({"us": actual({LAST: {"NAS:AAA": 75}, PREVIOUS: {"NAS:AAA": 75}})})
        calls = iter([("formal", None, [True] * 8, [True] * 8, {}, 75), ("relaxed", None, None, None, None, 75)])
        original = mtt.evaluate
        mtt.evaluate = lambda *args: next(calls)
        try:
            result = mtt.evaluate_listing(row(), mtt.Series(bars(DAYS)), lookup, "us")
        finally:
            mtt.evaluate = original
        self.assertEqual((result["nf"], result["nr"]), (True, False))


class BuildTest(unittest.TestCase):
    def catalog(self):
        rows = [
            row("AAA", stage2_candidate=True, stage_label="Stage 2"),
            row("BBB", stage_label="Stage 1"),
            {**row("AAA"), "id": "us-research/NAS:AAA", "scope": "us-research"},  # same listing: operating wins
            {**row("ETF"), "asset_type_norm": "sector_etf"},
            {**row("CCC"), "broker_tradable": False},
        ]
        for item in rows:
            item.update(benchmark_data_stale=False, price_available=True, breakout_watch_status="insufficient",
                        study_status=None, stage2_candidate=item.get("stage2_candidate", False))
        return {"as_of": "2026-04-01T00:00:00+00:00", "rows": rows}

    def test_universe_summary_and_overlap(self):
        catalog = self.catalog()
        series = {item["id"]: {"daily": bars(DAYS)} for item in catalog["rows"]}
        series["operating/NAS:BBB"] = {"daily": bars(DAYS, price=lambda index: 300 - index * 0.2)}
        documents = {"us": actual({LAST: {"NAS:AAA": 90, "NAS:BBB": 20}, PREVIOUS: {"NAS:AAA": 90, "NAS:BBB": 20}})}
        result = mtt.build("1775000000-" + "a" * 40, catalog, series, documents, NOW)
        self.assertEqual(sorted(result["rows"]), ["operating/NAS:AAA", "operating/NAS:BBB"])
        summary = result["summary"]
        self.assertEqual(summary["markets"]["us"]["formal"], 1)
        self.assertEqual(summary["markets"]["us"]["relaxed_total"], 1)  # formal counts in relaxed too
        self.assertEqual(summary["markets"]["us"]["none"], 1)
        self.assertEqual(summary["stages"]["Stage 2"], {"stocks": 1, "relaxed_total": 1, "formal": 1, "pending": 0})
        self.assertEqual(summary["discovery_overlap"]["confirmed"]["us"],
                         {"candidates": 1, "formal": 1, "relaxed_total": 1, "pending": 0})

    def test_local_run_writes_once(self):
        catalog = self.catalog()
        with TemporaryDirectory() as folder:
            bundle, store_dir = Path(folder) / "bundle", Path(folder) / "store"
            bundle.mkdir()
            store_dir.mkdir()
            (bundle / "catalog.json.gz").write_bytes(compress(json.dumps(catalog).encode()))
            charts = {item["id"]: {"daily": bars(DAYS)} for item in catalog["rows"]}
            (bundle / "bars-00.json.gz").write_bytes(compress(json.dumps(charts).encode()))
            (bundle / "manifest.json").write_text(json.dumps({"id": "1775000000-" + "a" * 40, "files": [
                {"name": "catalog.json.gz"}, {"name": "bars-00.json.gz"}]}))
            (store_dir / rs.object_key("us", "actual")).write_bytes(
                rs.encode(actual({LAST: {"NAS:AAA": 90, "NAS:BBB": 50}})))
            store = mtt.LocalStore(store_dir)
            _, report = mtt.run(bundle, store, NOW)
            self.assertTrue(report["written"])
            saved, _ = store.load(mtt.KEY)
            self.assertEqual(saved["rows"]["operating/NAS:AAA"]["s"], "formal")
            self.assertEqual(saved["rows"]["operating/NAS:BBB"]["s"], "none")
            _, report = mtt.run(bundle, store, "2026-04-01T01:00:00+00:00")
            self.assertFalse(report["written"])
            # Counts only in the public log report.
            self.assertNotIn("NAS:AAA", json.dumps(report))


if __name__ == "__main__":
    unittest.main()
