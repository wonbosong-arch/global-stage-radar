from datetime import datetime
from pathlib import Path
import unittest
from zoneinfo import ZoneInfo

import pandas as pd

from pension_etf_stage import pension_stage_rows

DATA = Path(__file__).resolve().parents[1] / "data"
NOW = datetime(2026, 12, 7, 10, 0, tzinfo=ZoneInfo("Asia/Seoul"))


class PensionStageTests(unittest.TestCase):
    def test_tracked_history_is_reused_without_a_benchmark(self):
        prices = pd.read_csv(DATA / "daily_prices.csv", dtype={"symbol": str})
        listing = pd.DataFrame({
            "symbol": ["069500", "091160", "999999"], "name": ["KODEX 200", "KODEX 반도체", "없는 ETF"],
            "country": ["대한민국", "대한민국", "미국"], "sector": ["시장", "반도체", "시장"],
            "limit_pct": [70, 70, 100],
        })
        rows, histories = pension_stage_rows((listing, pd.DataFrame(columns=prices.columns)), prices, NOW)
        self.assertEqual(set(rows.symbol), {"069500", "091160"})
        self.assertEqual(set(histories), {"069500", "091160"})
        row = rows.set_index("symbol").loc["069500"]
        self.assertEqual(row.asset_type_norm, "pension_etf")
        self.assertEqual(row.pension_limit, 70)
        self.assertTrue(pd.isna(row.rs_market_26w_pct))
        self.assertIn("Stage", row.stage_label)

    def test_no_private_input_yields_no_rows(self):
        rows, histories = pension_stage_rows(None, pd.DataFrame(), NOW)
        self.assertTrue(rows.empty)
        self.assertEqual(histories, {})


if __name__ == "__main__":
    unittest.main()
