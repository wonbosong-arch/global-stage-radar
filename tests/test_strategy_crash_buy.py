import unittest

import pandas as pd

from strategy_crash_buy import cycles, view


def closes(values, start="2000-01-03"):
    return pd.Series([float(v) for v in values], pd.bdate_range(start, periods=len(values)))


# A flat year, then falls through the steps of the peak of 100.
CRASH = [100] * 300 + [60, 50, 40, 20]


class CrashBuyTest(unittest.TestCase):
    def test_steps_buy_once_at_the_close_that_reaches_them(self):
        history, _ = cycles(closes(CRASH))
        self.assertEqual(history[0]["reference"], 100)
        self.assertEqual({step: price for step, (_, price) in history[0]["buys"].items()},
                         {.40: 60, .50: 50, .60: 40, .70: 20, .80: 20})

    def test_view_waits_then_runs_with_step_levels(self):
        waiting = view(closes([100] * 300 + [61]))
        self.assertEqual((waiting["state"], waiting["locked"]), ("대기 중", False))
        self.assertEqual([step["price"] for step in waiting["steps"]], [60, 50, 40, 30, 20])
        running = view(closes(CRASH[:-1]))
        self.assertEqual(running["state"], "진행 중")
        self.assertEqual([step["close"] for step in running["steps"]], [60, 50, 40, None, None])
        self.assertEqual(running["first_buy"], running["steps"][0]["date"])
        self.assertEqual([step["weight_pct"] for step in running["steps"]], [20, 10, 10, 10, 10])

    def test_finished_later_cycle_is_measured_on_the_bought_index(self):
        kospi = closes([100] * 300 + [60] * 600, "2015-01-01")
        bought = kospi.copy()
        bought.iloc[300:] = [10.0] + [15.0] * 599
        self.assertEqual(view(kospi)["history"]["cycles"][-1]["added_pct"], 0.0)
        self.assertEqual(view(kospi, target=bought)["history"]["cycles"][-1]["added_pct"], 10.0)

    def test_sells_after_two_years_and_stays_closed_until_a_new_high(self):
        flat = [60] * 600
        data = closes([100] * 300 + flat + [45])
        history, locked = cycles(data)
        self.assertEqual(len(history), 1)
        self.assertGreaterEqual(history[0]["sold"], history[0]["due"])
        self.assertNotIn(.60, history[0]["buys"])
        self.assertFalse(locked)  # the flat level is itself the highest close of the last year
        ended = view(data.iloc[:int(data.index.searchsorted(history[0]["sold"])) + 1])
        self.assertTrue(ended["selling_today"])

    def test_no_second_cycle_without_a_new_high(self):
        # Two years pass while each close stays below the running peak, then a further crash.
        fall = [60 - i * .02 for i in range(600)]
        history, locked = cycles(closes([100] * 300 + fall + [20]))
        self.assertEqual((len(history), locked), (1, True))
        history, _ = cycles(closes([100] * 300 + fall + [70] * 300 + [30]))
        self.assertEqual(len(history), 2)

    def test_history_keeps_fixed_cycles_and_adds_later_ones_from_stored_closes(self):
        record = view(closes(CRASH, "2015-01-01"))["history"]["cycles"]
        self.assertEqual([cycle["year"] for cycle in record[:4]], [1997, 2000, 2003, 2008])
        self.assertEqual((record[4]["invested_pct"], record[4]["added_pct"]), (60, None))
        self.assertEqual(len(view(closes(CRASH, "2000-01-03"))["history"]["cycles"]), 4)

    def test_short_history_shows_nothing_and_unfinished_sessions_are_ignored(self):
        self.assertIsNone(view(closes([100] * 100)))
        data = closes([100] * 300 + [55])
        self.assertEqual(view(data, data.index[-2].strftime("%Y-%m-%d"))["state"], "대기 중")


if __name__ == "__main__":
    unittest.main()
