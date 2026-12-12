"""Stage 1+ and valid prior highs after a remembered Stage 4 (owner request 2026-12-12)."""
import unittest

import numpy as np
import pandas as pd

from sites.snapshot import discovery_counts
from stage_engine import (
    ADVANCING_STAGES, BREAKOUT_WATCH_STAGES, STAGE_1_PLUS, STAGE_ORDER,
    breakout_watch_history, classify_stage_history,
)

DECLINE = list(np.linspace(200, 100, 50))
# A rally above the 30-week SMA tops at week 57 (high 126.25), then a pullback
# below the average and a slow recovery. Index 57 is the valid prior high.
RALLY = list(np.linspace(102, 125, 8))
PULLBACK = [118, 115, 112, 110, 112, 114, 116, 118, 117, 119]
BASE = DECLINE + RALLY + PULLBACK
LINE = 125 * 1.01
PEAK = 57


def frame(closes, highs=None):
    closes = np.asarray(closes, dtype=float)
    highs = closes * 1.01 if highs is None else np.asarray(highs, dtype=float)
    return pd.DataFrame({"date": pd.date_range("2022-01-07", periods=len(closes), freq="W-FRI"),
                         "close": closes, "high": highs, "low": closes * .99})


def labels(history, start=len(BASE)):
    return list(history.stage_label.iloc[start:])


class ValidPriorHighTests(unittest.TestCase):
    def test_long_base_is_stage_1_plus_until_a_close_above_the_valid_high(self):
        history = classify_stage_history(frame(BASE + [120, 121, 122, 121, 123, 124, 126, 128, 129]))
        self.assertEqual(labels(history), ["Stage 1/3"] * 4 + [STAGE_1_PLUS] * 3 + ["Stage 2A", "Stage 2"])
        # The line survived closes below the 30-week SMA (weeks 58-63) and time.
        self.assertTrue(history.stage_ma30.iloc[58:64].gt(history.close.iloc[58:64]).all())
        self.assertEqual(history.valid_high.iloc[PEAK + 3], LINE)
        self.assertEqual(history.prior_resistance.iloc[-2], LINE)
        # Weeks in Stage count from 2A; Stage 1+ has no age.
        self.assertEqual(list(history.stage_weeks.iloc[-3:]), [pd.NA, 1, 2])

    def test_lower_rebound_highs_never_lower_the_line(self):
        # Rebound to 121 (high 122.21) over three lower bars, then back down.
        closes = BASE + [121, 119, 118, 117, 119, 121, 120, 119, 118]
        history = classify_stage_history(frame(closes))
        self.assertTrue(history.next_resistance.iloc[PEAK + 3:].eq(LINE).all())
        self.assertTrue(history.resistance_basis.iloc[PEAK + 3:].eq("valid_high").all())

    def test_higher_confirmed_high_raises_the_line(self):
        # An intraday high above the line with a close below it is not a breakout.
        closes = BASE + [123, 122, 121, 122, 123]
        highs = np.asarray(closes) * 1.01
        highs[len(BASE)] = 130
        history = classify_stage_history(frame(closes, highs))
        self.assertNotIn("Stage 2A", labels(history))
        self.assertEqual(list(history.prior_resistance.iloc[len(BASE):len(BASE) + 4]), [LINE] * 4)
        self.assertEqual(history.next_resistance.iloc[len(BASE) + 3], 130)

    def test_direct_rise_without_a_pullback_keeps_the_fifteen_week_rule(self):
        closes = DECLINE + list(np.linspace(101, 180, 30))
        history = classify_stage_history(frame(closes))
        self.assertNotIn(STAGE_1_PLUS, list(history.stage_label))
        self.assertTrue(history.resistance_basis.eq("range_high").all())
        first = history.stage_label.eq("Stage 2A").idxmax()
        prior = history.high.shift().rolling(15).max()
        self.assertGreater(history.close[first], prior[first])
        self.assertTrue(history.close[len(DECLINE):first].le(prior[len(DECLINE):first]).any())

    def test_breakout_close_before_the_ma_test_becomes_2a_when_the_ma_rises(self):
        history = classify_stage_history(frame(BASE + [127, 127.5, 128, 128.5, 129]))
        self.assertEqual(labels(history), ["Stage 1/3"] * 3 + ["Stage 2A", "Stage 2"])
        self.assertEqual(list(history.breakout_pending.iloc[len(BASE):len(BASE) + 3]), [True] * 3)
        twoa = len(BASE) + 3
        # The 15-week high (week 70's 129.28) was not closed above; the valid
        # high was, before the average turned up.
        self.assertLess(history.close[twoa], history.high.iloc[twoa - 15:twoa].max())
        self.assertGreater(history.stage_slope4_pct[twoa], .5)
        self.assertLessEqual(history.stage_slope4_pct[twoa - 1], .5)
        self.assertEqual(history.stage_weeks[twoa], 1)
        watch = breakout_watch_history(history, market_required=False, is_stock=False)
        self.assertEqual(list(watch.breakout_watch_status.iloc[len(BASE):twoa]), ["breakout_pending"] * 3)

    def test_failed_breakout_close_hands_the_line_to_the_failed_high(self):
        closes = BASE + [127, 121, 120, 121, 122, 123, 124, 125, 127, 129]
        history = classify_stage_history(frame(closes))
        start = len(BASE)
        self.assertEqual(list(history.breakout_pending.iloc[start:start + 2]), [True, False])
        self.assertEqual(history.next_resistance.iloc[start + 3], 127 * 1.01)
        self.assertEqual(labels(history), ["Stage 1/3"] * 5 + [STAGE_1_PLUS] * 4 + ["Stage 2A"])
        self.assertEqual(history.prior_resistance.iloc[-1], 127 * 1.01)

    def test_decline_resumption_below_the_preceding_low_clears_the_line(self):
        closes = BASE + [110, 100, 95, 92, 90, 88, 95, 100, 105, 110, 115, 118, 120, 122]
        history = classify_stage_history(frame(closes))
        reset = len(BASE) + 2  # Close 95 below the 99 base low in a downtrend.
        self.assertEqual(history.resistance_basis[reset - 1], "valid_high")
        self.assertTrue(history.resistance_basis.iloc[reset:].eq("range_high").all())
        self.assertNotIn(STAGE_1_PLUS, labels(history))
        self.assertEqual(history.stage_label.iloc[-1], "Stage 2A")

    def test_moving_average_loss_alone_does_not_clear_the_line(self):
        closes = BASE + [110, 104, 103, 105, 112, 118, 122, 124, 126, 128]
        history = classify_stage_history(frame(closes))
        self.assertTrue(history.resistance_basis.iloc[PEAK + 3:-1].eq("valid_high").all())

    def test_classification_uses_no_future_bars(self):
        closes = BASE + [127, 121, 120, 121, 122, 123, 124, 125, 127, 129, 110, 100, 95]
        full = classify_stage_history(frame(closes))
        columns = ["stage_label", "prior_resistance", "next_resistance", "resistance_basis", "breakout_pending"]
        for end in range(40, len(closes) + 1):
            prefix = classify_stage_history(frame(closes[:end])).iloc[-1][columns]
            pd.testing.assert_series_equal(prefix, full.iloc[end - 1][columns], check_names=False)

    def test_downward_transitions_are_unchanged(self):
        closes = list(np.linspace(100, 200, 50)) + [205, 207, 206, 204, 203] + list(np.linspace(200, 120, 20))
        history = classify_stage_history(frame(closes))
        prior_low = history.low.shift().rolling(15).min()
        self.assertIn("Stage 4A", list(history.stage_label))
        first = history.stage_label.eq("Stage 4A").idxmax()
        self.assertLess(history.close[first], prior_low[first])
        self.assertNotIn(STAGE_1_PLUS, list(history.stage_label))


class StageOnePlusLinkTests(unittest.TestCase):
    def test_stage_1_plus_is_ordered_but_never_stage_2(self):
        self.assertIn(STAGE_1_PLUS, STAGE_ORDER)
        self.assertNotIn(STAGE_1_PLUS, ADVANCING_STAGES)
        self.assertIn(STAGE_1_PLUS, BREAKOUT_WATCH_STAGES)

    def test_stage_1_plus_watch_uses_the_valid_high(self):
        history = classify_stage_history(frame(BASE + [120, 121, 122, 121, 123, 124]))
        watch = breakout_watch_history(history, market_required=False, is_stock=False)
        self.assertEqual(history.stage_label.iloc[-1], STAGE_1_PLUS)
        self.assertEqual(watch.breakout_watch_status.iloc[-1], "watch")
        self.assertEqual(watch.breakout_price.iloc[-1], LINE)

    def test_snapshot_counts_stage_1_plus_watch_but_not_confirmed(self):
        row = {"scope": "operating", "data_stale": False, "benchmark_data_stale": False, "price_available": True,
               "stage_label": STAGE_1_PLUS, "breakout_watch_status": "watch", "stage2_candidate": False,
               "stage2_new_entry": False, "breakout_watch_new_entry": False, "study_new_entry": False,
               "study_status": "no_peak", "asset_type_norm": "market_etf"}
        counts = discovery_counts([row])
        self.assertEqual((counts["stage2_watch_total"], counts["stage2_confirmed_total"]), (1, 0))


if __name__ == "__main__":
    unittest.main()
