import unittest

import numpy as np
import pandas as pd

from stage_engine import classify_stage_history, study_candidate_history, weekly_stage_metrics


class StudyCandidatesTests(unittest.TestCase):
    @staticmethod
    def weekly():
        prices = [100] * 36 + list(range(104, 144, 4)) + [144, 129, 124, 121, 127, 131]
        prices += [131, 130, 128, 131, 129, 130, 131, 130, 132, 133, 134, 135, 134, 137, 142, 147]
        weekly = pd.DataFrame({"date": pd.date_range("2024-01-05", periods=len(prices), freq="W-FRI"),
                               "close": prices, "high": np.array(prices) + 1, "low": np.array(prices) - 1})
        # The last pullback week traded above the swing but closed below it.
        weekly.loc[len(weekly) - 2, "high"] = 146
        return weekly

    @staticmethod
    def signals(weekly, *, requires_rs=False):
        return study_candidate_history(classify_stage_history(weekly),
                                       market_required=requires_rs, is_stock=requires_rs)

    def test_retains_major_high_until_completed_close_breaks_it(self):
        source = self.weekly()
        peak = 46
        signals = self.signals(source)
        self.assertTrue(signals.iloc[:peak + 3].study_status.ne("candidate").all())
        self.assertEqual(signals.iloc[51].study_status, "too_far")
        self.assertEqual(signals.iloc[65].study_status, "candidate")
        self.assertEqual(signals.iloc[65].study_peak_date, source.iloc[peak].date)
        self.assertAlmostEqual(signals.iloc[65].study_breakout_gap_pct, (145 / 137 - 1) * 100)
        self.assertGreater(len(source) - peak, 15)
        self.assertEqual(signals.iloc[-2].study_breakout_price, 145)
        self.assertEqual(signals.iloc[-1].study_status, "already_broken")
        self.assertTrue(pd.isna(signals.iloc[-1].study_breakout_price))

    def test_elapsed_time_alone_does_not_discard_a_resistance(self):
        weekly = self.weekly().iloc[:-1]
        end = pd.DataFrame({"date": pd.date_range(weekly.date.iloc[-1] + pd.Timedelta(weeks=1),
                                                  periods=44, freq="W-FRI"),
                            "close": 137, "low": 136, "high": 138})
        series = pd.concat([weekly, end], ignore_index=True)
        result = self.signals(series)
        self.assertEqual(result.iloc[-1].study_breakout_price, 145)
        self.assertEqual(result.iloc[-1].study_peak_date, series.iloc[46].date)

        series.loc[series.index[-8:], ["close", "low", "high"]] = [110, 109, 111]
        self.assertTrue(pd.isna(self.signals(series).iloc[-1].study_breakout_price))

    def test_replay_matches_every_prefix_and_requires_aligned_benchmarks(self):
        source = self.weekly()
        result = self.signals(source)
        for count in range(1, len(source) + 1):
            pd.testing.assert_series_equal(result.iloc[count - 1], self.signals(source.iloc[:count]).iloc[-1])
        self.assertEqual(self.signals(source, requires_rs=True).iloc[65].study_status, "weak_rs")
        source["rs_market_26w_pct"] = -3
        source["rs_sector_26w_pct"] = -3
        source.loc[65, ["rs_market_26w_pct", "rs_sector_26w_pct"]] = -1
        self.assertEqual(self.signals(source, requires_rs=True).iloc[65].study_status, "candidate")

    def test_distance_cap_accepts_exactly_ten_percent(self):
        weekly = self.weekly()
        for delta, status in [(0, "candidate"), (-.001, "too_far")]:
            observed = weekly.astype({"close": float})
            observed.loc[51, "close"] = 145 / 1.10 + delta
            self.assertEqual(self.signals(observed).iloc[51].study_status, status)

    def test_study_projection_is_opt_in_and_keeps_existing_metrics(self):
        weekly = self.weekly().iloc[:66].assign(volume=100)
        weekly["ma30"] = weekly.close.rolling(30).mean()
        weekly["slope4_pct"] = weekly.ma30.pct_change(4) * 100
        weekly["ret13_pct"] = weekly.close.pct_change(13) * 100
        weekly["ret26_pct"] = weekly.close.pct_change(26) * 100
        weekly["vol_ratio"] = 1.0
        last = weekly.date.iloc[-1]
        args = ("AAA", "market_etf", "AAA", "AAA", weekly, {}, {"AAA": last})
        date = last + pd.Timedelta(days=1)
        _, before = weekly_stage_metrics(*args, as_of_date=date)
        _, with_study = weekly_stage_metrics(*args, as_of_date=date, include_study=True)
        self.assertNotIn("study_status", before)
        self.assertEqual(with_study["study_status"], "candidate")
        pd.testing.assert_series_equal(pd.Series(before), pd.Series(with_study).reindex(before))

    def test_missing_week_resets_moving_average_and_anchor(self):
        source = self.weekly().drop(index=49)
        result = self.signals(source)
        self.assertEqual(result.loc[51, "study_status"], "insufficient")
        self.assertFalse(result.loc[50:].study_status.eq("candidate").any())


if __name__ == "__main__":
    unittest.main()
