"""Price transitions and candidate screening through the production metrics path."""
import unittest

import numpy as np
import pandas as pd

from stage_engine import (
    UNKNOWN_STAGE, breakout_watch_history, classify_stage_history, weekly_bars, weekly_stage_metrics,
)
from tests.test_stage_engine import weekly_frame


def reversal(down_first=True):
    if down_first:
        return [*np.linspace(180, 80, 48), *[80] * 24, *np.linspace(95, 220, 45)]
    return [*np.linspace(80, 180, 48), *[180] * 24, *np.linspace(159, 65, 45)]


def metrics(prices, benchmark=None, *, asset_type="stock", as_of=None):
    day = prices.date.max() + pd.Timedelta(days=1)
    calendar = "CRYPTO" if asset_type == "crypto_asset" else None
    w = weekly_bars(prices, as_of_date=day, calendar_name=calendar, min_bars=1)
    market = "BENCH" if benchmark is not None else "ASSET"
    benchmarks = {}
    dates = {"ASSET": prices.date.max()}
    if benchmark is not None:
        benchmarks[market] = weekly_bars(benchmark, as_of_date=day, calendar_name=calendar, min_bars=1)
        dates[market] = benchmark.date.max()
    return weekly_stage_metrics(
        "ASSET", asset_type, market, market, w, benchmarks, dates,
        as_of_date=as_of or day,
    )[1]


class Stage2NewEntryRegressionTests(unittest.TestCase):
    def test_breakout_watch_uses_next_weeks_ceiling_without_future_prices(self):
        base = [*np.linspace(180, 80, 48), *[80] * 34]
        prices = weekly_frame([*base, 95, 98])
        history = classify_stage_history(prices)
        watch = breakout_watch_history(history, market_required=False, is_stock=False)
        expected = metrics(prices.iloc[:len(base)], asset_type="market_etf")
        self.assertEqual(expected["stage_label"], "Stage 1/3")
        self.assertEqual(expected["breakout_watch_status"], "watch")
        self.assertAlmostEqual(expected["breakout_price"], 80.8)
        self.assertAlmostEqual(expected["breakout_gap_pct"], 1.0)
        self.assertEqual(watch.iloc[len(base) - 1].to_dict(), {
            key: expected[key] for key in ("breakout_watch_status", "breakout_price", "breakout_gap_pct")
        })
        self.assertEqual(watch.iloc[len(base)].breakout_watch_status, "already_broken")
        self.assertEqual(metrics(prices, asset_type="market_etf",
                                 as_of=prices.date.max() + pd.Timedelta(days=11))
                         ["breakout_watch_status"], "stale")
        top = metrics(weekly_frame([*np.linspace(80, 180, 48), *[180] * 34]), asset_type="market_etf")
        self.assertEqual(top["breakout_watch_status"], "stage3")
        self.assertTrue(pd.isna(top["breakout_price"]))

    def test_first_reversals_and_39_week_boundary_in_both_directions(self):
        for down_first, direction, pullback in ((True, "2", 197), (False, "4", 83)):
            with self.subTest(direction=direction):
                history = classify_stage_history(weekly_frame([*reversal(down_first), pullback]))
                starts = history.index[history.stage_label.eq(f"Stage {direction}A")]
                self.assertEqual(len(starts), 1)
                start = starts[0]
                self.assertEqual(history.at[start, "stage_weeks"], 1)
                self.assertEqual(history.at[start - 1, "stage_label"], "Stage 1/3")
                self.assertEqual(history.at[start + 37, "stage_label"], f"Stage {direction}")
                self.assertEqual(history.at[start + 38, "stage_label"], f"Stage {direction}B")
                self.assertEqual(history.iloc[-1].stage_label, f"Stage {direction}B-")

    def test_top_and_resumption_never_create_a_fresh_breakout(self):
        prices = weekly_frame([*np.linspace(75, 135, 48), *[135] * 32, 150, 155, 160])
        history = classify_stage_history(prices)
        self.assertEqual(history.iloc[-5].stage_label, "Stage 1/3")
        self.assertEqual(history.iloc[-1].stage_label, "Stage 2")
        self.assertTrue(history.stage_weeks.isna().all())
        self.assertNotIn("Stage 2A", set(history.stage_label))

    def test_stage_is_independent_of_relative_strength_and_missing_benchmarks(self):
        prices = weekly_frame(reversal())
        labels = classify_stage_history(prices).stage_label
        last = labels[labels.eq("Stage 2A")].index[0]
        prices = prices.iloc[:last + 1]
        strong = weekly_frame(np.linspace(20, 1000, len(prices)) ** 2)
        weak = weekly_frame([100] * len(prices))
        excluded = metrics(prices, strong)
        qualified = metrics(prices, weak)
        self.assertEqual(excluded["stage_label"], qualified["stage_label"])
        self.assertEqual(qualified["stage_label"], "Stage 2A")
        self.assertFalse(excluded["stage2_candidate"])
        self.assertTrue(qualified["stage2_candidate"])
        self.assertTrue(excluded["stage2_new_entry"])
        self.assertTrue(qualified["stage2_new_entry"])

        missing_prior = metrics(prices, weak.drop(index=last - 1))
        self.assertEqual(missing_prior["stage_label"], "Stage 2A")
        self.assertFalse(missing_prior["stage2_new_entry"])
        self.assertFalse(missing_prior["stage2_rs_new_qualification"])

    def test_rs_crossing_does_not_create_new_price_stage(self):
        prices = weekly_frame(np.linspace(100, 180, 70))
        benchmark = weekly_frame([*np.linspace(15, 210, 69), 130])
        result = metrics(prices, benchmark)
        self.assertEqual(result["stage_label"], "Stage 2")
        self.assertTrue(result["stage2_candidate"])
        self.assertTrue(result["stage2_rs_new_qualification"])
        self.assertFalse(result["stage2_new_entry"])

    def test_gap_staleness_and_short_history_withhold_transition(self):
        prices = weekly_frame(reversal())
        last = classify_stage_history(prices).query("stage_label == 'Stage 2A'").index[0]
        prices = prices.iloc[:last + 1]
        gap = metrics(prices.drop(index=last - 1), asset_type="market_etf")
        self.assertEqual(gap["stage_label"], UNKNOWN_STAGE)
        self.assertFalse(gap["stage2_new_entry"])
        stale = metrics(prices, asset_type="market_etf", as_of=prices.date.max() + pd.Timedelta(days=11))
        self.assertTrue(stale["data_stale"])
        self.assertFalse(stale["stage2_candidate"])
        self.assertFalse(stale["stage2_new_entry"])
        short = metrics(prices.iloc[-30:], asset_type="market_etf")
        self.assertEqual(short["stage_label"], UNKNOWN_STAGE)

    def test_exchange_holiday_preserves_history_but_missing_sessions_reset_it(self):
        import exchange_calendars as xcals

        calendar = xcals.get_calendar("XSHG")
        self.assertTrue(calendar.sessions_in_range("2026-02-16", "2026-02-20").empty)
        dates = calendar.sessions_in_range("2025-06-02", "2026-02-27").tz_localize(None)
        close = np.linspace(100, 180, len(dates))
        daily = pd.DataFrame(dict(date=dates, open=close, high=close + 1,
                                  low=close - 1, close=close, volume=1000))
        kept = weekly_bars(daily, as_of_date="2026-02-28", calendar_name="XSHG")
        self.assertEqual(classify_stage_history(kept).iloc[-1].stage_label, "Stage 2")
        missing = daily[~daily.date.between("2026-02-09", "2026-02-13")]
        broken = weekly_bars(missing, as_of_date="2026-02-28", calendar_name="XSHG")
        self.assertEqual(classify_stage_history(broken).iloc[-1].stage_label, UNKNOWN_STAGE)

    def test_future_rows_and_shuffled_input_do_not_change_past_weekly_signals(self):
        prices = weekly_frame(reversal())
        day = prices.date.iloc[75] + pd.Timedelta(days=1)
        kept = weekly_bars(prices.iloc[:76], as_of_date=day)
        full = weekly_bars(prices.sample(frac=1, random_state=42), as_of_date=day)
        pd.testing.assert_frame_equal(kept, full)
        all_history = classify_stage_history(prices)
        pd.testing.assert_frame_equal(classify_stage_history(full)[["stage_label", "stage_weeks"]],
                                      all_history.iloc[:76][["stage_label", "stage_weeks"]])
