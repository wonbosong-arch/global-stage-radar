from datetime import date, datetime, timedelta
from unittest.mock import Mock, call
from zoneinfo import ZoneInfo

import exchange_calendars as xcals
import pandas as pd

from japan_sector_research import (
    JAPAN_PRIVATE_INPUT, japan_research_sectors, japan_sector_representatives, read_private_japan_prices,
)
from refresh_japan_candidate_prices import refresh_private


def make_prices(symbol, start, end):
    sessions = xcals.get_calendar("XTKS").sessions_in_range(start, end).tz_localize(None)
    close = pd.Series(range(len(sessions)), dtype=float) + 100
    return pd.DataFrame({
        "date": sessions, "symbol": symbol, "open": close, "high": close + 1,
        "low": close - 1, "close": close, "volume": 1000,
    })


def test_japan_sector_representatives_preserve_other_markets_and_missing_representatives():
    rows = pd.DataFrame({
        "symbol": ["1615", "1631", "213A", "2644", "1615"],
        "market": ["Japan", "Japan", "Japan", "Japan", "Other"],
    })
    assert japan_sector_representatives(rows).symbol.tolist() == ["1631", "2644", "1615"]
    assert japan_sector_representatives(rows.iloc[[0, 2]]).symbol.tolist() == ["1615", "213A"]
    assert len(rows) == 5


def test_japan_research_sectors_use_topix_and_hold_short_or_invalid_data():
    cutoff = date(2026, 11, 26)
    start = cutoff - timedelta(weeks=42)
    benchmark = make_prices("1306", start, cutoff)
    comparable = make_prices("2626", start, cutoff)
    short = make_prices("513A", cutoff - timedelta(weeks=20), cutoff)
    duplicate = make_prices("2638", start, cutoff)
    gap = make_prices("2639", start, cutoff).drop(index=42)
    prices = pd.concat([benchmark, comparable, short, duplicate, duplicate.iloc[[0]], gap])

    rows, charts = japan_research_sectors(prices, cutoff + timedelta(days=1), cutoff)
    rows = rows.set_index("symbol")

    assert rows.market_benchmark.eq("1306").all()
    assert rows.asset_type.eq("research_sector_etf").all()
    assert rows.loc["2626", "rs_market_26w_pct"] == 0
    assert len(charts["2626"][1]) >= 35
    assert rows.loc["513A", "stage_label"] == "완성 주봉 부족 · 연구 보류"
    assert set(charts) == {"2626", "513A"}
    for symbol in ("2638", "2639"):
        assert rows.loc[symbol, "stage_label"] == "가격 검증 실패 · 연구 보류"
    assert rows.loc["2847", "stage_label"] == "가격 데이터 미확인 · 연구 보류"




def test_japan_games_and_metals_use_topix_for_stage_and_returns():
    cutoff = date(2026, 11, 27)
    start = cutoff - timedelta(weeks=65)
    prices = pd.concat([
        make_prices("1306", start, cutoff),
        make_prices("2640", start, cutoff),
        make_prices("2646", start, cutoff),
    ])
    rows, charts = japan_research_sectors(prices, cutoff + timedelta(days=1), cutoff)
    selected = rows.set_index("symbol").loc[["2640", "2646"]]
    assert selected.sector.tolist() == ["게임·애니메이션", "금속·소재"]
    assert selected.market_benchmark.eq("1306").all()
    assert selected.asset_type_norm.eq("research_sector_etf").all()
    assert selected.price_available.all()
    assert selected.last_daily_date.eq(cutoff.isoformat()).all()
    assert selected.rs_market_26w_pct.eq(0).all()
    assert selected.ret26_pct.gt(0).all()
    assert selected.ret1y_pct.gt(0).all()
    assert selected.stage_label.notna().all()
    for symbol in selected.index:
        daily, weekly, last_date = charts[symbol]
        assert len(weekly) >= 35
        assert len(daily) > len(weekly)
        assert last_date == cutoff.isoformat()


def test_private_collection_backfills_games_and_only_adds_missing_metal_sessions():
    target = "2026-11-30"
    now = datetime(2026, 11, 30, 16, 30, tzinfo=ZoneInfo("Asia/Seoul"))
    baseline = make_prices("2646", "2025-08-01", "2026-11-25")
    others = make_prices("2645", "2025-08-01", "2026-11-25")
    public = pd.concat([baseline, others], ignore_index=True)
    public["date"] = public.date.dt.strftime("%Y-%m-%d")
    client = Mock()
    store = Mock()
    store.get.return_value = None, None
    metals = make_prices("2646", "2025-08-01", target)
    metals.loc[metals.date.le("2026-11-25"), ["open", "high", "low", "close"]] += 1
    client.daily_bars.side_effect = [make_prices("2640", "2025-08-01", target), metals]

    assert refresh_private(store, now, target, target, public, client_factory=lambda: client) == []
    assert client.daily_bars.call_args_list == [
        call("2640", exchange="TSE", end_date="20261130", max_pages=3),
        call("2646", exchange="TSE", end_date="20261130", max_pages=1),
    ]
    key, payload = store.put.call_args.args
    assert key == JAPAN_PRIVATE_INPUT
    private = read_private_japan_prices(payload, now.date(), target)
    assert set(private.symbol) == {"2640", "2646"}
    assert private.groupby("symbol").date.max().eq(target).all()
    old_prices = private.loc[private.symbol.eq("2646") & private.date.le("2026-11-25")]
    pd.testing.assert_frame_equal(old_prices.reset_index(drop=True), public.iloc[:len(baseline)])
    store.get.return_value = payload, '"verified"'
    store.put.reset_mock()
    client.daily_bars.reset_mock()

    assert refresh_private(store, now, target, target, public, client_factory=lambda: client) == []
    store.put.assert_not_called()
    client.daily_bars.assert_not_called()
