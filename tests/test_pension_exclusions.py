from datetime import datetime
import unittest
from zoneinfo import ZoneInfo

import pandas as pd

import pension_etf
import pension_etf_stage
from pension_etf import COLUMNS, applicable_exclusions, load_exclusions
from tests.test_refresh_pension_etf import FakeClient, FakeStore, NOW, listing
import refresh_pension_etf_prices as module


def exclusions(*rows):
    return pd.DataFrame(rows, columns=list(pension_etf.EXCLUSION_COLUMNS))


def row(symbol, rep, group="G"):
    return (symbol, rep, group, "basis", "test", "0")


class ApprovedFileTests(unittest.TestCase):
    def test_approved_file_counts_and_codes(self):
        frame = load_exclusions()
        self.assertEqual(len(frame), 160)
        self.assertEqual(frame.source.value_counts().to_dict(), {"stock_round1_2026-12-14": 105, "bond_review_2026-12-14": 55})
        self.assertEqual(int(frame.other_menu_use.astype(int).sum()), 1)  # KODEX 헬스케어 stays collected elsewhere
        self.assertIn("266420", set(frame.symbol))
        # leading zeros and letters survive as text
        self.assertTrue(frame.symbol.str.fullmatch(r"[0-9A-Z]{6}").all())
        self.assertTrue(frame.symbol.str.startswith("0").any())
        self.assertFalse(set(frame.representative_symbol) & set(frame.symbol))

    def test_invalid_files_are_rejected(self):
        for bad in (exclusions(row("1", "000002")), exclusions(row("000001", "000001")),
                    exclusions(row("000001", "000002"), row("000002", "000003"))):
            with self.assertRaises(ValueError):
                pension_etf.EXCLUSIONS_PATH.parent  # path exists
                bad.to_csv("/tmp/_bad_excl.csv", index=False)
                load_exclusions("/tmp/_bad_excl.csv")


class AppliedExclusionTests(unittest.TestCase):
    def test_hold_when_representative_missing_or_limit_differs(self):
        frame = listing(["000001", "000002", "000003", "000004"])
        frame.loc[frame.symbol == "000003", "limit_pct"] = 100
        ex = exclusions(row("000001", "000002"), row("000003", "000002"), row("000004", "000009"), row("000008", "000002"))
        applied, held = applicable_exclusions(frame, ex)
        self.assertEqual(applied, {"000001"})
        self.assertEqual(held, {"000003": "limit_differs", "000004": "representative_missing"})

    def test_collection_skips_excluded_but_keeps_stored_prices(self):
        store, symbols = FakeStore(), ["000001", "000002", "000003"]
        original, module.MIN_LIST_SIZE = module.parse_pension_etf_workbook, 2
        module.parse_pension_etf_workbook = lambda payload: listing(symbols).assign(listing_date="2020-01-01", source="test")
        try:
            first = FakeClient()
            module.collect(store, NOW, client_factory=lambda: first, tracked=set(), fetch=lambda: b"x")
            self.assertEqual({call[0] for call in first.calls}, set(symbols))
            later = datetime(2026, 12, 9, 18, 0, tzinfo=ZoneInfo("Asia/Seoul"))
            second = FakeClient()
            status = module.collect(store, later, client_factory=lambda: second, tracked=set(), fetch=lambda: b"x",
                                    exclusions=exclusions(row("000002", "000001")))
            self.assertEqual({call[0] for call in second.calls}, {"000001", "000003"})
            self.assertEqual((status["menu_total"], status["excluded_applied"]), (2, 1))
            stored, _ = module.read_prices(store)
            self.assertIn("000002", set(stored.symbol))  # existing data is never deleted
        finally:
            module.parse_pension_etf_workbook, module.MIN_LIST_SIZE = original, 500

    def test_stage_rows_drop_excluded_but_keep_representative(self):
        frame = listing(["000001", "000002"])
        dates = pd.bdate_range(end="2026-12-08", periods=200)
        prices = pd.concat([pd.DataFrame({"date": dates, "symbol": s, "open": 100.0, "high": 101.0, "low": 99.0,
                                          "close": 100.0 + i * 0.1, "volume": 1000.0}) for i, s in enumerate(frame.symbol)])
        rows, _ = pension_etf_stage.pension_stage_rows((frame, prices), prices.iloc[0:0], NOW,
                                                       exclusions=exclusions(row("000002", "000001")))
        self.assertEqual(set(rows.symbol), {"000001"})
        both, _ = pension_etf_stage.pension_stage_rows((frame, prices), prices.iloc[0:0], NOW, exclusions=exclusions())
        self.assertEqual(set(both.symbol), {"000001", "000002"})


if __name__ == "__main__":
    unittest.main()
