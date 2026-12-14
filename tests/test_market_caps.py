from datetime import datetime, timezone
from pathlib import Path
import tempfile
import time
import unittest

import pandas as pd

from sites import market_caps as caps


def answer(cap, shares, last, curr="USD", code="0"):
    return {"rt_cd": code, "msg_cd": "MCA00000" if code == "0" else "EGW00201",
            "output": {"tomv": str(cap), "shar": str(shares), "last": str(last), "curr": curr}}


class ClassifyTests(unittest.TestCase):
    def test_ok_requires_currency_and_price_times_shares(self):
        status, values = caps.classify("NAS", answer(2_000_000_000, 100_000_000, 20))
        self.assertEqual(status, "ok")
        self.assertEqual((values["currency"], float(values["market_cap"])), ("USD", 2e9))
        self.assertEqual(caps.classify("TSE", answer(5e11, 1e8, 5000, "JPY"))[0], "ok")
        self.assertEqual(caps.classify("HKS", answer(5e11, 1e8, 5000, "USD"))[0], "currency_mismatch")
        self.assertEqual(caps.classify("NAS", answer(2e9, 1e8, 2000))[0], "unit_mismatch")

    def test_empty_zero_and_transient_answers(self):
        for empty in (answer("", "", ""), answer(0, 0, 5), {"rt_cd": "0", "output": {}}):
            self.assertEqual(caps.classify("NYS", empty), ("empty", None))
        self.assertEqual(caps.classify("NYS", answer(1, 1, 1, code="1")), ("error", None))
        self.assertEqual(caps.classify("NYS", None), ("error", None))


class TableTests(unittest.TestCase):
    def setUp(self):
        self.table = {}
        caps.apply(self.table, "NAS", "AAA", "ok", {"currency": "USD", "market_cap": "2e9", "shares": "1e8"},
                   "2026-12-06", "2026-12-06T00:40:00+00:00")

    def test_failure_keeps_last_good_value_and_date(self):
        for status in ("empty", "error", "unit_mismatch"):
            caps.apply(self.table, "NAS", "AAA", status, None, "2026-12-13", "2026-12-13T01:00:00+00:00")
            row = self.table["NAS", "AAA"]
            self.assertEqual((row["market_cap"], row["collected_at"]), ("2e9", "2026-12-06T00:40:00+00:00"))
        self.assertEqual(row["last_status"], "unit_mismatch")
        self.assertEqual(row["asof"], "")

    def test_error_does_not_mark_the_cycle_so_a_rerun_retries(self):
        caps.apply(self.table, "NAS", "AAA", "error", None, "2026-12-13", "x")
        self.assertEqual(caps.select([("NAS", "AAA")], self.table, "2026-12-13", "full"), [("NAS", "AAA")])
        caps.apply(self.table, "NAS", "AAA", "empty", None, "2026-12-13", "x")
        self.assertEqual(caps.select([("NAS", "AAA")], self.table, "2026-12-13", "full"), [])

    def test_new_mode_takes_only_never_collected_stocks(self):
        universe = [("NAS", "AAA"), ("NYS", "BBB")]
        self.assertEqual(caps.select(universe, self.table, "c", "new"), [("NYS", "BBB")])

    def test_round_trip_and_snapshot_attachment(self):
        table = caps.read_table(caps.write_table(self.table))
        self.assertEqual(table["NAS", "AAA"]["basis"], caps.BASIS)
        rows = [{"exchange": "NAS", "symbol": "AAA", "asset_type_norm": "stock", "currency": "USD", "market_cap_usd": 1e9},
                {"exchange": "NAS", "symbol": "AAA", "asset_type_norm": "sector_etf", "currency": "USD"},
                {"exchange": "TSE", "symbol": "7203", "asset_type_norm": "stock", "currency": "JPY"},
                {"exchange": "NAS", "symbol": "AAA", "asset_type_norm": "stock", "currency": None, "scope": "us-research"},
                {"exchange": "NAS", "symbol": "AAA", "asset_type_norm": "stock", "currency": "KRW"}]
        self.assertEqual(caps.apply_market_caps(rows, table), 2)  # US rows without a currency column still match
        self.assertEqual(rows[3]["market_cap_local"], 2e9)
        self.assertNotIn("market_cap_local", rows[4])  # a conflicting currency is never attached
        self.assertEqual((rows[0]["market_cap_local"], rows[0]["market_cap_source"], rows[0]["market_cap_asof"]), (2e9, "kis", None))
        self.assertEqual(rows[0]["market_cap_usd"], 1e9)  # the screening value is untouched
        self.assertNotIn("market_cap_local", rows[1])
        self.assertNotIn("market_cap_local", rows[2])


class CollectTests(unittest.TestCase):
    universe = [("NAS", f"S{i:02d}") for i in range(6)] + [("TSE", "7203"), ("SHS", "600519"), ("HKS", "00700")]

    def fetch_ok(self, exchange, symbol):
        currency = caps.CURRENCY[exchange]
        return answer(2e9, 1e8, 20, currency)

    def run_collect(self, table, fetch, **kwargs):
        saved = []
        attempted, stopped = caps.collect(self.universe, table, cycle="2026-12-13", mode="full", fetch=fetch,
                                          save=lambda value: saved.append(len(value)), deadline=time.monotonic() + 60,
                                          sleep=lambda seconds: None, **kwargs)
        return attempted, stopped, saved

    def test_full_run_and_statistics_per_market(self):
        table = {}
        attempted, stopped, _ = self.run_collect(table, self.fetch_ok)
        self.assertEqual((attempted, stopped), (9, None))
        stats = caps.statistics(self.universe, table, "2026-12-13", "s", 5, True, "full")
        self.assertEqual({m: (r["targets"], r["stored_values"], r["coverage_pct"]) for m, r in stats["markets"].items()},
                         {"US": (6, 6, 100.0), "JP": (1, 1, 100.0), "CN": (1, 1, 100.0), "HK": (1, 1, 100.0)})
        self.assertEqual(caps.below_target(stats), [])

    def test_interrupted_run_resumes_without_repeating_answered_stocks(self):
        table = {}
        calls = []

        def flaky(exchange, symbol):
            calls.append(symbol)
            if len(calls) > 3:
                raise ConnectionError("down")
            return self.fetch_ok(exchange, symbol)

        _, stopped, _ = self.run_collect(table, flaky)
        self.assertEqual(stopped, None)  # isolated failures are not an outage
        self.assertEqual(sum(row["last_status"] == "ok" for row in table.values()), 3)
        calls.clear()
        attempted, stopped, _ = self.run_collect(table, lambda e, s: calls.append(s) or self.fetch_ok(e, s))
        self.assertEqual(attempted, 6)
        self.assertNotIn("S00", calls)
        self.assertEqual(sum(row["last_status"] == "ok" for row in table.values()), 9)

    def test_outage_stops_and_keeps_stored_values(self):
        table = {}
        caps.apply(table, "NAS", "S00", "ok", {"currency": "USD", "market_cap": "7e9", "shares": "1"}, "old", "old-time")

        def down(exchange, symbol):
            raise ConnectionError("down")

        universe = [("NAS", f"S{i:02d}") for i in range(40)]
        saved = []
        attempted, stopped = caps.collect(universe, table, cycle="c", mode="full", fetch=down, save=saved.append,
                                          deadline=time.monotonic() + 60, sleep=lambda seconds: None)
        self.assertEqual((attempted, stopped), (caps.MAX_CONSECUTIVE_ERRORS, "outage"))
        self.assertEqual((table["NAS", "S00"]["market_cap"], table["NAS", "S00"]["collected_at"]), ("7e9", "old-time"))

    def test_time_budget_stops_cleanly(self):
        attempted, stopped = caps.collect(self.universe, {}, cycle="c", mode="full", fetch=self.fetch_ok, save=lambda t: None,
                                          deadline=time.monotonic() - 1, sleep=lambda seconds: None)
        self.assertEqual((attempted, stopped), (0, "time_budget"))

    def test_checkpoints_are_saved_while_running(self):
        universe = [("NAS", f"S{i:03d}") for i in range(caps.FLUSH_EVERY + 5)]
        saved = []
        caps.collect(universe, {}, cycle="c", mode="full", fetch=self.fetch_ok, save=lambda t: saved.append(len(t)),
                     deadline=time.monotonic() + 60, sleep=lambda seconds: None)
        self.assertEqual(saved, [caps.FLUSH_EVERY])

    def test_missing_reasons_and_below_target(self):
        table = {}
        for symbol in ("S00", "S01"):
            caps.apply(table, "NAS", symbol, "empty", None, "c", "x")
        stats = caps.statistics([("NAS", "S00"), ("NAS", "S01"), ("NAS", "S02")], table, "c", "s", 1, True, "full")
        us = stats["markets"]["US"]
        self.assertEqual(us["missing_reasons"], {"empty": 2, "not_attempted": 1})
        self.assertEqual(caps.below_target(stats), ["US"])
        self.assertEqual(caps.status_entry(stats)["error_count"], 1)


class UniverseAndCycleTests(unittest.TestCase):
    def test_us_universe_takes_candidates_and_master_stocks_only(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            pd.DataFrame({"symbol": ["AAA", "KRX1"], "exchange": ["NYS", "KRX"]}).to_csv(data / "stock_universe_candidates.csv", index=False)
            pd.DataFrame({
                "listing_exchange": ["NAS", "NAS", "NAS", "AMS", "NYS"],
                "symbol": ["BBB", "BBBW", "CCCU", "ETFX", "AAA"],
                "english_name": ["B CORP", "B CORP C/WTS 2027", "C ACQUISITION UNIT", "SOME ETF", "A CORP"],
                "master_security_type": ["2", "2", "2", "3", "2"],
            }).to_csv(data / "unranked_us_stock_master.csv", index=False)
            self.assertEqual(caps.us_universe(data), [("NAS", "BBB"), ("NYS", "AAA")])

    def test_scheduled_slot_is_sunday_0930_kst_only(self):
        self.assertEqual(caps.cycle_for("2026-12-13T00:30:00Z"), "2026-12-13")
        for bad in ("2026-12-14T00:30:00Z", "2026-12-13T00:31:00Z", "2026-12-13T22:00:00Z"):
            with self.assertRaises(ValueError):
                caps.cycle_for(bad)
        self.assertTrue(caps.cycle_for("").startswith("manual-"))


if __name__ == "__main__":
    unittest.main()
