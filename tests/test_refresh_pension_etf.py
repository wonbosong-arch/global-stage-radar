from datetime import datetime
import unittest
from zoneinfo import ZoneInfo

import pandas as pd

import refresh_pension_etf_prices as module
from pension_etf import COLUMNS


class FakeStore:
    def __init__(self):
        self.objects = {}

    def get(self, key, *, missing_ok=False, legacy_path_ok=False):
        if key not in self.objects:
            if missing_ok:
                return None, None
            raise RuntimeError("missing")
        body, version = self.objects[key]
        return body, f'"{version}"'

    def put(self, key, payload, *, previous=None):
        current = self.objects.get(key)
        if (previous is None) != (current is None) or (current and previous != f'"{current[1]}"'):
            raise RuntimeError("conflict")
        self.objects[key] = (payload, (current[1] + 1) if current else 1)


class FakeClient:
    def __init__(self, fail=()):
        self.calls = []
        self.fail = set(fail)

    def domestic_daily_bars(self, symbol, end_date, max_pages, pause_seconds):
        self.calls.append((symbol, max_pages))
        if symbol in self.fail:
            raise ValueError("unsupported route")
        dates = pd.bdate_range(end=pd.Timestamp(end_date), periods=30)
        return pd.DataFrame({"date": dates, "symbol": symbol, "open": 100.0, "high": 101.0, "low": 99.0,
                             "close": 100.0, "volume": 1000.0})


def listing(symbols):
    rows = [{**dict.fromkeys(COLUMNS, ""), "symbol": s, "name": s, "limit_pct": 70, "country": "미국",
             "base_date": "2026-09-30"} for s in symbols]
    return pd.DataFrame(rows)


NOW = datetime(2026, 12, 8, 18, 0, tzinfo=ZoneInfo("Asia/Seoul"))


class PensionCollectionTests(unittest.TestCase):
    def setUp(self):
        self.store = FakeStore()
        self.symbols = [f"{n:06d}" for n in range(1, 6)]
        self.fetch = lambda: b"unused"
        self.original = module.parse_pension_etf_workbook
        module.parse_pension_etf_workbook = lambda payload: listing(self.symbols).assign(
            **{"listing_date": "2020-01-01", "source": "test"})
        module.MIN_LIST_SIZE = 3

    def tearDown(self):
        module.parse_pension_etf_workbook = self.original
        module.MIN_LIST_SIZE = 500

    def run_collect(self, client, tracked=frozenset()):
        return module.collect(self.store, NOW, client_factory=lambda: client, tracked=set(tracked), fetch=self.fetch)

    def test_new_symbols_collected_tracked_reused_and_failures_counted(self):
        client = FakeClient(fail={"000003"})
        status = self.run_collect(client, tracked={"000001"})
        self.assertNotIn("000001", [call[0] for call in client.calls])
        self.assertEqual(status["total"], 5)
        self.assertEqual(status["reused_tracked"], 1)
        self.assertEqual(status["collected_this_run"], 3)
        self.assertEqual(status["failed"], {"000003": "unsupported_symbol"})
        self.assertEqual(status["priced"], 4)
        self.assertEqual(status["failure_messages"], {"ValueError: unsupported route": 1})
        self.assertTrue(all(pages == 4 for _, pages in client.calls))

    def test_second_run_is_incremental_and_skips_current_symbols(self):
        self.run_collect(FakeClient())
        client = FakeClient()
        status = self.run_collect(client)
        self.assertEqual(client.calls, [])
        self.assertEqual(status["remaining"], 0)

    def test_list_refresh_failure_keeps_previous_list(self):
        self.run_collect(FakeClient())
        module.parse_pension_etf_workbook = lambda payload: (_ for _ in ()).throw(ValueError("layout"))
        stored, _ = module.read_list(self.store)
        stored["fetched_on"] = "2020-01-01"
        self.store.put(module.LIST_KEY, stored.to_csv(index=False).encode(), previous=self.store.get(module.LIST_KEY)[1])
        status = self.run_collect(FakeClient())
        self.assertEqual(status["list_error"], "ValueError")
        self.assertEqual(status["total"], 5)

    def test_page_budget_stops_collection_and_reports_remaining(self):
        client = FakeClient()
        status = module.collect(self.store, NOW, client_factory=lambda: client, tracked=set(),
                                fetch=self.fetch, page_budget=8)
        self.assertEqual(status["collected_this_run"], 2)
        self.assertEqual(status["remaining"], 3)


if __name__ == "__main__":
    unittest.main()
