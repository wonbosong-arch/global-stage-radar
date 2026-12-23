from datetime import datetime, timezone
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import us_regular_close as rule  # noqa: E402

DAY = "2026-12-22"
COLLECTION = datetime(2026, 12, 22, 22, 5, tzinfo=timezone.utc)  # 07:05 KST, 17:05 New York


def minute(time, open_, high, low, last, day="20261222"):
    return {"xymd": day, "xhms": time, "open": str(open_), "high": str(high), "low": str(low), "last": str(last)}


# XMTR on 2026-12-22 as KIS answered it, newest first; the saved close was the after-hours print 87.31.
XMTR = [minute("160000", 119.18, 119.18, 119.18, 119.18), minute("155500", 118.77, 119.23, 118.77, 119.19),
        minute("100000", 120, 123.37, 116.51, 118), minute("093000", 121.7, 122, 120, 120),
        minute("090000", 90, 200, 50, 90), minute("160000", 123.55, 123.55, 123.55, 123.55, "20261221")]


def daily(open_=121.7, high=123.37, low=87.31, close=87.31, volume=490629, day=DAY):
    return pd.DataFrame([
        {"date": "2026-12-21", "symbol": "XMTR", "open": 122.03, "high": 124.0, "low": 120.33, "close": 123.55, "volume": 854881},
        {"date": day, "symbol": "XMTR", "open": open_, "high": high, "low": low, "close": close, "volume": volume}])


class RegularCloseTest(unittest.TestCase):
    def settle(self, bars, rows, now=COLLECTION, exchange="NAS"):
        with patch.object(rule, "intraday_bars", side_effect=rows if callable(rows) else lambda *a: rows) as asked:
            result = rule.settle_latest_bar(None, bars, "XMTR", exchange, now)
        self.asked = asked.call_count
        return result

    def test_after_hours_print_is_replaced_by_the_regular_close(self):
        bars = daily()
        result, status = self.settle(bars, XMTR)
        self.assertEqual(status, "corrected")
        self.assertEqual(result.iloc[1][["open", "high", "low", "close"]].tolist(), [121.7, 123.37, 116.51, 119.18])
        self.assertEqual(result.iloc[0].tolist(), bars.iloc[0].tolist())
        self.assertEqual(bars.iloc[1].close, 87.31)

    def test_a_close_that_intraday_bars_agree_with_is_untouched(self):
        # First price of the closing bar is the official close, its last one is an after-hours trade.
        rows = [minute("160000", 119.18, 119.5, 118, 118.2), *XMTR[1:]]
        result, status = self.settle(daily(low=116.4, close=119.18), rows)
        self.assertEqual(status, "confirmed")
        self.assertEqual(result.iloc[1].low, 116.4)

    def test_a_settled_or_foreign_bar_is_never_asked_about(self):
        for bars, now, exchange in (
            (daily(), datetime(2026, 12, 23, 1, 55, tzinfo=timezone.utc), "NAS"),
            (daily(), datetime(2026, 12, 23, 22, 5, tzinfo=timezone.utc), "NAS"),
            (daily(), COLLECTION, "TSE"), (daily(), COLLECTION, "KRX"),
            (daily(volume=0), COLLECTION, "NAS"),
        ):
            result, status = self.settle(bars, XMTR, now, exchange)
            self.assertIn(status, {"not_needed", "no_trades"})
            self.assertEqual((self.asked, result.iloc[1].close), (0, 87.31))

    def test_kis_failure_or_missing_day_keeps_the_daily_bar(self):
        def fail(*_):
            raise RuntimeError("KIS")

        for rows in (fail, [], [XMTR[-1]], [{"unexpected": 1}]):
            result, status = self.settle(daily(), rows)
            self.assertEqual((status, result.iloc[1].close), ("unconfirmed", 87.31))

    def test_no_trade_at_the_close_uses_the_last_regular_trade(self):
        result, status = self.settle(daily(), XMTR[1:])
        self.assertEqual((status, result.iloc[1].close), ("corrected", 119.19))

    def test_other_us_exchange_code_is_tried_when_the_first_is_empty(self):
        result, _ = self.settle(daily(), lambda client, symbol, venue, day: XMTR if venue == "AMS" else [])
        self.assertEqual(result.iloc[1].close, 119.18)

    def test_early_close_and_daylight_saving(self):
        self.assertEqual(rule.session_close("2026-12-24").hour, 13)
        self.assertIsNone(rule.session_close("2026-12-25"))
        self.assertTrue(rule.unsettled("2026-07-15", datetime(2026, 7, 15, 22, 5, tzinfo=timezone.utc)))
        self.assertFalse(rule.unsettled("2026-07-15", datetime(2026, 7, 16, 0, 50, tzinfo=timezone.utc)))
        self.assertFalse(rule.unsettled(DAY, datetime(2026, 12, 22, 20, 0, tzinfo=timezone.utc)))
        early = [minute("150000", 50, 50, 50, 50, "20261224"), minute("130000", 118, 118, 118, 118, "20261224"),
                 minute("125500", 117, 119, 117, 118.5, "20261224"), minute("093000", 121.7, 122, 116.6, 120, "20261224")]
        result, _ = self.settle(daily(day="2026-12-24"), early, datetime(2026, 12, 24, 22, 5, tzinfo=timezone.utc))
        self.assertEqual(result.iloc[1][["low", "close"]].tolist(), [116.6, 118.0])


class RequestTest(unittest.TestCase):
    class Client:
        app_key = app_secret = "x"

        def _get_token(self):
            return "t"

    def test_asks_for_one_page_ending_at_the_close_and_retries_a_rate_limit_once(self):
        answers = [(None, {"rt_cd": "1", "msg_cd": "EGW00201"}), (None, {"rt_cd": "0", "output2": XMTR})]
        with patch("kis_provider.request_with_token_recovery", side_effect=answers) as ask, patch.object(rule.time, "sleep"):
            self.assertEqual(rule.intraday_bars(self.Client(), "XMTR", "NAS", DAY), XMTR)
        self.assertEqual(ask.call_count, 2)
        self.assertEqual(ask.call_args.args[3]["KEYB"], "20261222160500")


class CollectionWiringTest(unittest.TestCase):
    def test_both_us_collections_confirm_the_close_before_saving(self):
        root = Path(__file__).resolve().parents[1]
        for name in ("refresh_candidate_prices.py", "refresh_daily_prices.py"):
            source = (root / name).read_text(encoding="utf-8")
            self.assertLess(source.index("bars, close_status = settle_latest_bar("), source.index("frames.append(bars)"))
            self.assertIn("us_regular_close_unconfirmed", source)


if __name__ == "__main__":
    unittest.main()
