"""Minimum base and traded-high breakout rules for breakout watch and study candidates."""
from collections import defaultdict
from datetime import date, timedelta
from itertools import groupby
import unittest

import numpy as np
import pandas as pd

from sites.snapshot import add_histories, apply_discovery_entries, apply_market_leader_rank, is_study_candidate
from stage_engine import (
    breakout_watch_history, classify_stage_history, study_candidate_history, weekly_bars,
)

# A run-up to a 145 swing high (index 46) after a flat base.
STUDY_BASE = [100] * 36 + list(range(104, 144, 4)) + [144]
STUDY_PEAK = len(STUDY_BASE) - 1
# A completed decline, then a flat range with 101 highs.
WATCH_BASE = list(np.linspace(150, 100, 40)) + [100] * 30


def frame(closes, highs=None, start="2024-01-05"):
    closes = np.asarray(closes, dtype=float)
    highs = closes + 1 if highs is None else np.asarray(highs, dtype=float)
    return pd.DataFrame({"date": pd.date_range(start, periods=len(closes), freq="W-FRI"),
                         "close": closes, "high": highs, "low": closes - 1})


def study(weekly):
    return study_candidate_history(classify_stage_history(weekly), market_required=False, is_stock=False)


def watch(weekly):
    return breakout_watch_history(classify_stage_history(weekly), market_required=False, is_stock=False)


class MinimumBaseTests(unittest.TestCase):
    def test_study_requires_three_completed_bars_after_the_swing(self):
        two = study(frame(STUDY_BASE + [136, 137]))
        self.assertEqual(two.iloc[-1].study_status, "short_base")
        three = study(frame(STUDY_BASE + [136, 137, 138]))
        self.assertEqual(three.iloc[-1].study_status, "candidate")
        self.assertEqual(three.iloc[-1].study_breakout_price, 145)
        self.assertEqual(three.iloc[-1].study_peak_date, frame(STUDY_BASE).date.iloc[STUDY_PEAK])

    def test_watch_requires_three_completed_bars_after_resistance(self):
        # 103 sets a 104 high; the following bars stay below it.
        two = watch(frame(WATCH_BASE + [103, 100, 101]))
        self.assertEqual(two.breakout_watch_status.iloc[-1], "short_base")
        three = watch(frame(WATCH_BASE + [103, 100, 101, 102]))
        self.assertEqual(three.breakout_watch_status.iloc[-1], "watch")
        self.assertEqual(three.breakout_price.iloc[-1], 104)

    def test_consecutive_new_highs_are_excluded(self):
        rising = watch(frame(WATCH_BASE + [101, 102, 103, 104]))
        self.assertTrue(rising.breakout_watch_status.iloc[-4:].eq("already_broken").all())
        climbing = study(frame(STUDY_BASE + [146, 148, 150, 152]))
        self.assertTrue(climbing.study_status.iloc[-4:].ne("candidate").all())

    def test_consecutive_gains_below_an_old_resistance_are_allowed(self):
        after_base = study(frame(STUDY_BASE + [136, 137, 138, 139]))
        self.assertEqual(list(after_base.study_status.iloc[-2:]), ["candidate", "candidate"])
        under_line = watch(frame(WATCH_BASE + [103, 99, 100, 101, 102]))
        self.assertEqual(list(under_line.breakout_watch_status.iloc[-2:]), ["watch", "watch"])

    def test_completed_upper_wick_above_resistance_is_excluded(self):
        closes = STUDY_BASE + [136, 137, 138, 139]
        highs = np.asarray(closes, dtype=float) + 1
        highs[-1] = 146  # Traded above 145, closed at 139.
        self.assertEqual(study(frame(closes, highs)).iloc[-1].study_status, "already_broken")
        closes = WATCH_BASE + [103, 100, 101, 102]
        highs = np.asarray(closes, dtype=float) + 1
        highs[-1] = 104.5  # Traded above 104, closed at 102.
        result = watch(frame(closes, highs))
        self.assertEqual(result.breakout_watch_status.iloc[-1], "already_broken")
        self.assertTrue(pd.isna(result.breakout_price.iloc[-1]))

    def test_a_failed_breakout_needs_a_new_three_bar_base(self):
        # The wick bar becomes the new resistance; the old line is not reused.
        closes = STUDY_BASE + [136, 137, 138, 141, 138, 141, 143]
        highs = np.asarray(closes, dtype=float) + 1
        highs[STUDY_PEAK + 4] = 147
        result = study(frame(closes, highs))
        statuses = list(result.study_status.iloc[STUDY_PEAK + 4:])
        self.assertEqual(statuses, ["already_broken", "no_peak", "short_base", "candidate"])
        self.assertEqual(result.study_breakout_price.iloc[-1], 147)

        closes = WATCH_BASE + [103, 100, 101, 102, 101, 100, 101, 102]
        highs = np.asarray(closes, dtype=float) + 1
        highs[len(WATCH_BASE) + 4] = 105  # Failed intraday breakout above 104.
        result = watch(frame(closes, highs))
        statuses = list(result.breakout_watch_status.iloc[len(WATCH_BASE) + 3:])
        # After a remembered Stage 4, the watch follows the Stage 2A line: the
        # confirmed valid high (104) stays until the higher wick (105) has its
        # own three lower bars, because an intraday break is not a close break.
        self.assertEqual(statuses, ["watch", "already_broken", "watch", "watch", "watch"])
        self.assertEqual(list(result.breakout_price.iloc[len(WATCH_BASE) + 5:]), [104, 104, 105])

    def test_missing_weeks_do_not_count_as_a_base(self):
        weekly = frame(WATCH_BASE + [103, 100, 101, 102, 101])
        gapped = weekly.drop(index=len(WATCH_BASE) + 2).reset_index(drop=True)
        self.assertNotEqual(watch(gapped).breakout_watch_status.iloc[-1], "watch")
        weekly = frame(STUDY_BASE + [136, 137, 138, 139])
        gapped = weekly.drop(index=STUDY_PEAK + 2).reset_index(drop=True)
        self.assertNotEqual(study(gapped).study_status.iloc[-1], "candidate")

    def test_forming_week_is_not_a_base_bar_and_republishing_is_consistent(self):
        weekly = frame(STUDY_BASE + [136, 137])
        days = []
        for _, bar in weekly.iterrows():
            for offset in range(4, -1, -1):
                days.append({"date": bar.date - pd.Timedelta(days=offset), "open": bar.close,
                             "high": bar.high, "low": bar.low, "close": bar.close, "volume": 1})
        daily = pd.DataFrame(days)
        friday = weekly.date.iloc[-1]
        forming = pd.DataFrame([{"date": friday + pd.Timedelta(days=d), "open": 137, "high": 138.5,
                                 "low": 137, "close": 138, "volume": 1} for d in (3, 4)])
        results = []
        for extra in (daily, pd.concat([daily, forming.iloc[:1]]), pd.concat([daily, forming])):
            bars = weekly_bars(extra, as_of_date=friday + pd.Timedelta(days=5), min_bars=1)
            self.assertEqual(bars.date.iloc[-1], friday)
            results.append(study(bars[["date", "open", "high", "low", "close"]]).iloc[-1].to_dict())
        self.assertEqual(results[0]["study_status"], "short_base")
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], results[2])

    def test_stage_labels_and_breakout_confirmation_are_unchanged(self):
        closes = [*np.linspace(180, 80, 48), *[80] * 24, *np.linspace(95, 220, 45), 205, 210, 200]
        highs = np.asarray(closes) + 1
        highs[60], highs[118] = 90, 230
        result = classify_stage_history(frame(closes, highs, start="2023-01-06"))
        # Recorded with the integration engine before this change.
        self.assertEqual([(label, len(list(run))) for label, run in groupby(result.stage_label)], [
            ("판정 보류 · 주봉 이력 부족", 34), ("Stage 4", 38), ("Stage 1/3", 2), ("Stage 2A", 1),
            ("Stage 2", 37), ("Stage 2B", 5), ("Stage 2B-", 1), ("Stage 2B", 1), ("Stage 2B-", 1),
        ])
        self.assertEqual(list(result.stage_weeks.dropna().astype(int).iloc[-5:]), [42, 43, 44, 45, 46])


class FormingWeekBreakoutTests(unittest.TestCase):
    source = pd.DataFrame([{
        "symbol": "AAA", "exchange": "NAS", "stage_label": "Stage 1/3", "last_date": pd.Timestamp("2026-02-06"),
        "study_status": "candidate", "study_breakout_price": 100.0, "study_breakout_gap_pct": 5.0,
        "study_peak_date": pd.Timestamp("2026-01-02"),
        "breakout_watch_status": "watch", "breakout_price": 100.0, "breakout_gap_pct": 4.0,
    }])

    def export(self, sessions):
        daily = pd.DataFrame([{"date": pd.Timestamp("2026-02-06"), "high": 99.5, "close": 96.0}, *sessions])
        row = add_histories(defaultdict(dict), "operating", self.source, {"AAA": (daily, None)})
        return row.to_dict("records")[0]

    def test_intraday_breakout_that_closes_lower_is_excluded(self):
        row = self.export([{"date": pd.Timestamp("2026-02-09"), "high": 100.5, "close": 97.0}])
        self.assertEqual((row["study_status"], row["breakout_watch_status"]), ("already_broken", "already_broken"))
        self.assertFalse(is_study_candidate(row))

    def test_early_week_breakout_that_fades_by_week_end_is_excluded(self):
        row = self.export([
            {"date": pd.Timestamp("2026-02-09"), "high": 101.0, "close": 99.0},
            {"date": pd.Timestamp("2026-02-11"), "high": 98.0, "close": 96.0},
            {"date": pd.Timestamp("2026-02-13"), "high": 97.0, "close": 95.0},
        ])
        self.assertEqual((row["study_status"], row["breakout_watch_status"]), ("already_broken", "already_broken"))

    def test_touching_the_line_or_completed_week_sessions_keep_the_row(self):
        row = self.export([{"date": pd.Timestamp("2026-02-09"), "high": 100.0, "close": 99.0}])
        self.assertEqual((row["study_status"], row["breakout_watch_status"]), ("candidate", "watch"))
        self.assertTrue(is_study_candidate(row))


class MarketLeaderRankTests(unittest.TestCase):
    def test_watch_and_study_leave_and_reenter_the_top_fifth(self):
        first = date(2026, 11, 27)
        second, third = first + timedelta(weeks=1), first + timedelta(weeks=2)
        crypto = third - timedelta(days=5)

        def ranked(week, returns):
            rows = [{
                "id": symbol, "symbol": symbol, "asset_type_norm": "stock", "scope": "operating",
                "last_date": week.isoformat(), "price_available": True, "stage_label": "Stage 1/3",
                "data_stale": False, "benchmark_data_stale": False, "benchmark_data_missing": False,
                "study_rs_observed": True, "study_status": "candidate", "breakout_watch_status": "watch",
                "breakout_price": 10.0, "breakout_gap_pct": 2.0,
                "ret26_pct": ret, "market": "United States", "exchange": "NAS",
            } for symbol, ret in zip("ABCDE", returns)]
            apply_market_leader_rank(rows)
            return {item["id"]: item for item in rows}

        weeks = [ranked(first, [20, 10, 8, 5, 2]), ranked(second, [9, 10, 8, 5, 2]),
                 ranked(third, [20, 10, 8, 5, 2])]
        self.assertEqual(weeks[0]["A"]["breakout_watch_status"], "watch")
        self.assertEqual(weeks[1]["A"]["breakout_watch_status"], "outside_market_leaders")
        self.assertIsNone(weeks[1]["A"]["breakout_price"])
        self.assertEqual(weeks[1]["A"]["study_status"], "outside_market_leaders")
        rows = [dict(item) for item in weeks[2].values()]
        apply_discovery_entries(rows, {"equity": third, "crypto": crypto}, {
            ("equity", third): weeks[2], ("equity", second): weeks[1],
            ("crypto", crypto): {}, ("crypto", crypto - timedelta(weeks=1)): {},
        })
        for field in ("breakout_watch_new_entry", "study_new_entry"):
            self.assertEqual([item["id"] for item in rows if item[field]], ["A"])

    def test_non_stock_rows_are_not_ranked(self):
        rows = [{"id": "X", "symbol": "X", "asset_type_norm": kind, "scope": "operating", "market": "United States",
                 "exchange": "AMS", "price_available": True, "stage_label": "Stage 1/3", "data_stale": False,
                 "benchmark_data_stale": False, "study_status": "candidate", "breakout_watch_status": "watch",
                 "ret26_pct": -50} for kind in ("market_etf", "sector_etf", "commodity_etf")]
        apply_market_leader_rank(rows)
        self.assertTrue(all(row["breakout_watch_status"] == "watch" for row in rows))


if __name__ == "__main__":
    unittest.main()
