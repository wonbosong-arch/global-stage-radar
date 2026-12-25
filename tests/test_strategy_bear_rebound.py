from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pandas as pd

import refresh_korea_index_prices as collector
from strategy_bear_rebound import index_frames, run, signals, view


def bars(closes, symbol="KOSPI200", volumes=None, start="2000-01-03"):
    dates = pd.bdate_range(start, periods=len(closes)).strftime("%Y-%m-%d")
    opens = [closes[0], *closes[:-1]]
    return pd.DataFrame({
        "date": dates, "symbol": symbol, "open": opens,
        "high": [max(pair) for pair in zip(opens, closes)],
        "low": [min(pair) for pair in zip(opens, closes)],
        "close": closes, "volume": volumes or [100] * len(closes),
    })


def both(closes):
    return pd.concat([bars(closes), bars(closes, "KOSPI")])


# A flat year, then a crash that lands 25% below the peak and well under the 20-day average.
CRASH = [100.0] * 300 + [75.0]


class FakeResponse:
    ok, status_code = True, 200

    def __init__(self, rows):
        self.rows = rows

    def json(self):
        return {"rt_cd": "0", "msg_cd": "MCA00000", "output2": self.rows}


class BearReboundTest(unittest.TestCase):
    def test_gap_entry_waits_for_the_next_open(self):
        k2, ks = index_frames(both(CRASH))
        trades, state = run(k2, ks)
        assert trades == []
        assert (state["상태"], state["자리"], state["비중"]) == ("다음 날 시가 매수", "이격도", .25)


    def test_deeper_fall_uses_the_larger_weight(self):
        k2, ks = index_frames(both([100.0] * 300 + [55.0]))
        assert run(k2, ks)[1]["비중"] == .40


    def test_stop_sells_at_the_following_open(self):
        k2, ks = index_frames(both(CRASH + [75.0, 68.0, 68.0]))
        trades, state = run(k2, ks)
        assert [(t["자리"], t["매수가"], t["이유"], t["매도가"]) for t in trades] == [("이격도", 75.0, "손절", 68.0)]
        self.assertAlmostEqual(trades[0]["수익"], 68 * .9985 / (75 * 1.0015) - 1)


    def test_average_exit_needs_an_earlier_close_above_it(self):
        # Below the average since entry: no exit until it has closed above once, then two closes below.
        k2, ks = index_frames(both(CRASH + [75.0] * 3))
        assert run(k2, ks)[1]["상태"] == "보유 중"
        k2, ks = index_frames(both(CRASH + [75.0, 110.0, 76.0, 76.0]))
        state = run(k2, ks)[1]
        assert (state["상태"], state["이유"]) == ("다음 날 시가 매도", "20일선 이틀 이탈")


    def test_no_entry_outside_a_bear_market(self):
        k2, ks = index_frames(both([100.0] * 300 + [85.0]))
        assert not signals(k2, ks)[["이격도", "20일선 돌파", "신저가 멈춤"]].any().any()
        assert run(k2, ks)[1] == {"상태": "쉬는 중"}


    def test_view_reports_position_levels_and_ignores_unfinished_sessions(self):
        prices = both(CRASH + [75.0, 1.0])
        last_complete = prices.date.drop_duplicates().sort_values().iloc[-2]
        result = view(prices, last_complete)
        assert result["as_of"] == last_complete and not result["stale"]
        assert result["market"]["weight_pct"] == 25
        position = result["position"]
        assert (position["state"], position["buy_price"], position["stop_price"]) == ("보유 중", 75.0, 69.0)
        assert view(prices, "2099-01-01")["stale"]
        assert view(both([100.0] * 100), None) is None


    def test_refresh_backfills_then_merges_completed_sessions_only(self):
        days = ["20261222", "20261223", "20261224", "20261228"]
        requests_seen = []

        def fake(client, api_path, headers, params, pause_seconds, *, allow_refresh):
            requests_seen.append(dict(params))
            inside = [d for d in days if params["FID_INPUT_DATE_1"] <= d <= params["FID_INPUT_DATE_2"]]
            rows = [{"stck_bsop_date": d, "bstp_nmix_oprc": "800", "bstp_nmix_hgpr": "810", "bstp_nmix_lwpr": "790",
                     "bstp_nmix_prpr": "805", "acml_vol": "1000"} for d in inside[-2:]]
            return FakeResponse(rows or [{}]), FakeResponse(rows or [{}]).json()

        class Client:
            app_key = app_secret = "test"

            def _get_token(self):
                return "token"

        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        patcher = patch.object(collector, "request_with_token_recovery", fake)
        patcher.start()
        self.addCleanup(patcher.stop)
        path = Path(directory.name) / "index.csv"
        noon = datetime(2026, 12, 28, 12, tzinfo=ZoneInfo("Asia/Seoul"))
        result = collector.refresh(Client(), path, noon)
        assert result["KOSPI200"] == ("2026-12-22", "2026-12-24", 3)
        assert requests_seen[0]["FID_INPUT_DATE_1"] == collector.BACKFILL_START
        requests_seen.clear()
        result = collector.refresh(Client(), path, noon.replace(hour=17))
        assert result["KOSPI"] == ("2026-12-22", "2026-12-28", 4)
        assert requests_seen[0]["FID_INPUT_DATE_1"] == "20261210"


if __name__ == "__main__":
    unittest.main()
