import unittest

import numpy as np
import pandas as pd

from provisional_candidate_stage import build_provisional_stage_report


def daily(symbol, start, periods, growth):
    dates = pd.bdate_range(start=start, periods=periods)
    close = 100 * np.exp(np.arange(periods) * growth)
    return pd.DataFrame({
        "date": dates, "symbol": symbol, "open": close * 0.995,
        "high": close * 1.01, "low": close * 0.99, "close": close,
        "volume": np.full(periods, 1000),
    })


class ProvisionalCandidateStageTests(unittest.TestCase):
    def test_listing_end_applies_to_coverage_report_schema(self):
        prices = pd.concat([
            daily("ACA", "2025-01-01", 490, 0.004),
            daily("SPY", "2025-01-01", 490, 0.001),
            daily("XLI", "2025-01-01", 490, 0.002),
        ], ignore_index=True)
        candidates = pd.DataFrame([{
            "symbol": "ACA", "name": "ARCOSA INC", "exchange": "NYS",
            "proposed_asset_type": "stock", "proposed_sector": "Industrials",
            "proposed_market_benchmark": "SPY", "proposed_sector_benchmark": "XLI",
        }])
        result = build_provisional_stage_report(candidates, prices).iloc[0]
        self.assertEqual(result["data_status"], "listing_ended")
        self.assertEqual(result["provisional_stage_label"], "상장 종료 · 판정 보류")
        self.assertEqual(result["candidate_latest_daily_date"], prices.date.max().date().isoformat())

    def test_pending_candidate_gets_provisional_stage_without_activation(self):
        prices = pd.concat([
            daily("CAND", "2024-01-01", 420, 0.004),
            daily("SPY", "2024-01-01", 420, 0.001),
            daily("XLK", "2024-01-01", 420, 0.002),
        ], ignore_index=True)
        candidates = pd.DataFrame([{
            "symbol": "CAND", "name": "Candidate",
            "proposed_sector": "Technology",
            "proposed_market_benchmark": "SPY",
            "suggested_sector_benchmark": "XLK",
            "activation_status": "pending_review",
        }])
        result = build_provisional_stage_report(
            candidates, prices
        )
        self.assertEqual(len(result), 1)
        self.assertEqual(result.iloc[0]["symbol"], "CAND")
        self.assertEqual(result.iloc[0]["activation_status"], "pending_review_not_activated")
        self.assertNotEqual(result.iloc[0]["provisional_stage_label"], "데이터 부족 · 예비 판정 불가")
        self.assertGreater(result.iloc[0]["weekly_bars"], 35)

    def test_missing_market_benchmark_prices_withholds_candidate(self):
        prices = daily("CAND", "2024-01-01", 300, 0.002)
        candidates = pd.DataFrame([{
            "symbol": "CAND", "name": "Candidate",
            "proposed_sector": "Technology",
            "proposed_market_benchmark": "SPY",
            "suggested_sector_benchmark": np.nan,
        }])
        result = build_provisional_stage_report(candidates, prices)
        self.assertEqual(result.iloc[0]["provisional_stage_label"], "Stage 2")
        self.assertFalse(result.iloc[0]["stage2_candidate"])
        self.assertEqual(result.iloc[0]["activation_status"], "pending_review_not_activated")
        self.assertEqual(result.iloc[0]["suggested_sector_benchmark"], "")
        self.assertEqual(result.iloc[0]["data_status"], "market_benchmark_stale")

    def test_unlinked_sector_etf_uses_market_relative_strength_only(self):
        prices = pd.concat([
            daily("CAND", "2024-01-01", 420, 0.004),
            daily("SPY", "2024-01-01", 420, 0.001),
        ], ignore_index=True)
        candidates = pd.DataFrame([{
            "symbol": "CAND", "name": "Candidate", "proposed_sector": "",
            "proposed_market_benchmark": "SPY", "suggested_sector_benchmark": np.nan,
        }])
        row = build_provisional_stage_report(candidates, prices).iloc[0]
        self.assertTrue(row["stage2_candidate"])
        self.assertGreater(row["market_rs_26w_pct"], 0)
        self.assertTrue(pd.isna(row["sector_rs_26w_pct"]))
        self.assertEqual(row["data_status"], "fresh")
        self.assertIn("업종 ETF 미연결", row["review_note"])
        self.assertEqual(row["activation_status"], "pending_review_not_activated")

    def test_linked_sector_etf_without_prices_stays_on_hold(self):
        prices = pd.concat([
            daily("CAND", "2024-01-01", 420, 0.004),
            daily("SPY", "2024-01-01", 420, 0.001),
        ], ignore_index=True)
        candidates = pd.DataFrame([{
            "symbol": "CAND", "name": "Candidate", "proposed_sector": "Technology",
            "proposed_market_benchmark": "SPY", "suggested_sector_benchmark": "XLK",
        }])
        row = build_provisional_stage_report(candidates, prices).iloc[0]
        self.assertFalse(row["stage2_candidate"])
        self.assertEqual(row["data_status"], "sector_benchmark_stale")

    def test_short_history_is_reported_as_insufficient_not_missing_prices(self):
        prices = pd.concat([
            daily("SHORT", "2026-06-01", 90, 0.002),
            daily("SPY", "2024-01-01", 420, 0.001),
            daily("XLK", "2024-01-01", 420, 0.002),
        ], ignore_index=True)
        candidates = pd.DataFrame([{
            "symbol": "SHORT", "name": "Short history",
            "proposed_sector": "Technology",
            "proposed_market_benchmark": "SPY",
            "suggested_sector_benchmark": "XLK",
            "activation_status": "pending_review",
        }])
        result = build_provisional_stage_report(candidates, prices)
        row = result.iloc[0]
        self.assertGreater(row["weekly_bars"], 0)
        self.assertLess(row["weekly_bars"], 35)
        self.assertEqual(row["provisional_stage_label"], "완료 주봉 35개 미만 · 판정 보류")
        self.assertNotEqual(row["data_status"], "candidate_price_or_history_missing")
        self.assertIn("주봉 35개 미만", row["review_note"])


if __name__ == "__main__":
    unittest.main()
