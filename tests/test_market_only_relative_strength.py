"""Stocks without a linked sector ETF use market RS alone (common to every market)."""
import unittest

import numpy as np
import pandas as pd

from stage_engine import stage_data_freshness_status, weekly_bars, weekly_stage_metrics
from tests.test_stage_engine import weekly_frame

RISE = [*np.linspace(80, 80, 40), *np.linspace(80, 160, 45)]


def run(sector_benchmark, *, sector_closes=None, market_closes=None, include_market=True):
    raw = weekly_frame(RISE)
    day = raw.date.max() + pd.Timedelta(days=1)

    def bars(closes):
        return weekly_bars(weekly_frame(closes), as_of_date=day, min_bars=1)
    stock = bars(RISE)
    weekly = {"ASSET": stock}
    dates = {"ASSET": raw.date.max()}
    if include_market:
        weekly["MKT"] = bars(market_closes or [100 + i * 0.1 for i in range(len(RISE))])
        dates["MKT"] = raw.date.max()
    if sector_closes is not None:
        weekly["SEC"] = bars(sector_closes)
        dates["SEC"] = raw.date.max()
    return weekly_stage_metrics("ASSET", "stock", "MKT", sector_benchmark, stock, weekly, dates,
                                as_of_date=day, include_study=True)[1]


class MarketOnlyRelativeStrengthTests(unittest.TestCase):
    def test_unlinked_sector_etf_uses_market_rs_and_keeps_sector_unknown(self):
        for blank in (None, "", "  ", np.nan):
            with self.subTest(sector_benchmark=blank):
                result = run(blank)
                self.assertTrue(result["stage_label"].startswith("Stage 2"))
                self.assertFalse(result["benchmark_data_missing"])
                self.assertFalse(result["benchmark_data_stale"])
                self.assertTrue(result["stage2_candidate"])
                self.assertGreater(result["rs_market_26w_pct"], 0)
                self.assertTrue(pd.isna(result["rs_sector_26w_pct"]))
                self.assertEqual(result["rs_basis"], "market_only")

    def test_linked_sector_etf_keeps_market_and_sector_rules(self):
        strong = run("SEC", sector_closes=[100 + i * 0.1 for i in range(len(RISE))])
        self.assertTrue(strong["stage2_candidate"])
        self.assertEqual(strong["rs_basis"], "market_sector")
        self.assertGreater(strong["rs_sector_26w_pct"], 0)
        # A sector ETF that outran the stock still blocks the candidate.
        weak = run("SEC", sector_closes=[*np.linspace(40, 40, 40), *np.linspace(40, 200, 45)])
        self.assertLess(weak["rs_sector_26w_pct"], 0)
        self.assertFalse(weak["stage2_candidate"])
        self.assertEqual(weak["stage_label"], strong["stage_label"])

    def test_linked_sector_etf_with_missing_prices_is_a_data_hold(self):
        result = run("SEC")
        self.assertTrue(result["benchmark_data_missing"])
        self.assertFalse(result["stage2_candidate"])
        self.assertNotEqual(result.get("breakout_watch_status"), "watch")
        self.assertNotEqual(result.get("study_status"), "candidate")
        self.assertEqual(
            stage_data_freshness_status("ASSET", "stock", "MKT", "SEC", {"ASSET": pd.Timestamp("2026-12-04"),
                                        "MKT": pd.Timestamp("2026-12-04")}, as_of_date="2026-12-07"),
            "sector_benchmark_stale",
        )

    def test_missing_market_etf_still_holds_unlinked_stocks(self):
        result = run(None, include_market=False)
        self.assertTrue(result["benchmark_data_missing"])
        self.assertFalse(result["stage2_candidate"])
        self.assertEqual(
            stage_data_freshness_status("ASSET", "stock", "MKT", None, {"ASSET": pd.Timestamp("2026-12-04"),
                                        "MKT": pd.Timestamp("2026-12-04")}, as_of_date="2026-12-07"),
            "fresh",
        )


if __name__ == "__main__":
    unittest.main()
