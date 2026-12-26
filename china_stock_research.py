"""Stage rows for the private CSI 800 and HSCI research universe.

Uses the common stock Stage engine with 510300 (Mainland) or 2800 (Hong Kong)
as the market benchmark and a linked local sector ETF where evidence exists.
"""
import pandas as pd

from china_market_explorer import MAINLAND, mainland_session
from china_stock_universe import (
    CURRENCIES, HK_BENCHMARK, MAINLAND_BENCHMARK, PRICE_FILES, ROSTER, read_prices, read_roster, stock_history, tradable,
)
from hong_kong_etf_research import completed_session
from stage_engine import UNKNOWN_STAGE, weekly_stage_metrics
from trading_calendar import weekly_as_of
from unified_stock_explorer import stock_one_year_returns

HONG_KONG = "홍콩"
SCOPE = "china-stock-research"
HOLD = dict(stage2_new_entry=False, stage2_candidate=False, stage2_rs_new_qualification=False)


def load_private_stocks(store, today):
    """Read the private roster and price shards; (None, empty) before the import."""
    roster = read_roster(store.get(ROSTER, missing_ok=True, legacy_path_ok=True)[0], today)
    if roster is None:
        return None, pd.DataFrame()
    frames = []
    for exchange, key in PRICE_FILES.items():
        payload, _ = store.get(key, missing_ok=True)
        frame = read_prices(payload, exchange, today)
        frames.append(frame.assign(exchange=exchange))
    return roster, pd.concat(frames, ignore_index=True)


def china_research_stocks(roster, prices, benchmarks, sector_names, now):
    """Return (rows, charts). benchmarks maps ETF symbol -> (daily, weekly) saved histories."""
    cutoffs = {"SHS": mainland_session(now), "SZS": mainland_session(now), "HKS": completed_session(now)}
    cutoffs = {exchange: value.date().isoformat() for exchange, value in cutoffs.items()}
    as_of = weekly_as_of(now)  # the same date as the benchmark histories
    weekly_by_symbol, dates = {}, {}
    for symbol, (daily, weekly) in benchmarks.items():
        if weekly is not None and daily is not None and not daily.empty:
            weekly_by_symbol[symbol] = weekly
            dates[symbol] = pd.Timestamp(daily.date.max()).date().isoformat()
    grouped = {(exchange, symbol): series for (exchange, symbol), series in prices.groupby(["exchange", "symbol"])} \
        if not prices.empty else {}
    rows, charts = [], {}
    # Listings a domestic retail investor cannot newly buy are left out entirely; their saved
    # prices stay in the private store but no list, search or candidate sees them.
    for member in tradable(roster):
        exchange, symbol = member["exchange"], member["symbol"]
        mainland = exchange != "HKS"
        market_benchmark = MAINLAND_BENCHMARK if mainland else HK_BENCHMARK
        sector_benchmark = member["sector_etfs"][0] if member["sector_etfs"] else None
        sector = sector_names.get(sector_benchmark) if mainland else member["industry"]
        cutoff = cutoffs[exchange]
        metrics = {"stage_label": "가격 데이터 미확인 · 연구 보류", "close": None, "ma30": None,
                   "last_daily_date": None, "stage_ready": False, "stage2_new_entry": False}
        raw = grouped.get((exchange, symbol))
        history = stock_history(raw.drop(columns="exchange"), exchange, as_of, cutoff) if raw is not None else None
        if history is not None:
            daily, weekly, latest = history
            annual = stock_one_year_returns(daily).get(symbol)
            metrics.update(last_daily_date=latest, ret1y_pct=annual, stage_label="완성 주봉 부족 · 연구 보류")
            if weekly is not None and len(weekly) >= 35:
                weekly, stage = weekly_stage_metrics(
                    symbol, "stock", market_benchmark, sector_benchmark, weekly, weekly_by_symbol,
                    {**dates, symbol: latest}, as_of_date=as_of, include_study=True,
                )
                metrics.update(stage, market_rs_26w_pct=stage["rs_market_26w_pct"],
                               sector_rs_26w_pct=stage["rs_sector_26w_pct"])
                references = [market_benchmark, *([sector_benchmark] if sector_benchmark else [])]
                stale_benchmark = any(dates.get(bench, "") < cutoff for bench in references)
                metrics["benchmark_data_stale"] |= stale_benchmark and not stage["benchmark_data_missing"]
                if latest < cutoff or stale_benchmark or stage["benchmark_data_missing"]:
                    metrics.update(stage_label="가격 또는 비교 기준 확인 · 연구 보류", **HOLD)
                elif pd.isna(annual):
                    metrics.update(stage_label="1년 이력 부족 · 연구 보류", **HOLD)
                else:
                    metrics["stage_ready"] = stage["stage_label"] != UNKNOWN_STAGE
            charts[symbol] = (daily, weekly)
        rows.append({
            "symbol": symbol, "name": member["name"], "market": MAINLAND if mainland else HONG_KONG,
            "exchange": exchange, "currency": CURRENCIES[exchange], "asset_type_norm": "stock",
            "market_benchmark": market_benchmark, "sector_benchmark": sector_benchmark, "sector": sector,
            "native_industry": member["industry"], "theme_etfs": member["sector_etfs"][1:],
            "kis_master_verified": member["kis_master"], "broker_tradable": True, "index_membership": member["index"],
            "research_mapping_source": (
                ("CSI" if mainland else "Hang Seng") + " tracked-index constituents" if sector_benchmark
                else None if mainland else "Hang Seng Industry Classification"),
            **metrics,
        })
    return pd.DataFrame(rows), charts
