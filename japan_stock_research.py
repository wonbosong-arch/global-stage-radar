"""Japan-listed stock candidates and read-only evidence for private research."""
import json
import os
from datetime import datetime
from io import BytesIO
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from candidate_refresh_state import classify_failure
from japan_sector_research import (
    JAPAN_MARKET_BENCHMARK, JAPAN_RESEARCH_ETFS, japan_etf_history,
)
from japan_topix500 import LOCAL_CODE, sector_mapping
from kis_provider import KISError, KISOverseasPrices
from market_data import scheduled_session_date
from stage_engine import UNKNOWN_STAGE, weekly_stage_metrics
from unified_stock_explorer import stock_one_year_returns

JAPAN_STOCK_INPUT = "japan_stock_prices.csv"
TSE_MASTER_URL = "https://new.real.download.dws.co.kr/common/master/tsemst.cod.zip"
GAMES_BENCHMARK = "2640"
# This is the user-selected candidate list, independent of the approved collection list.
JAPAN_STOCKS = {
    "9766": ("Konami Group", GAMES_BENCHMARK),
    "7832": ("Bandai Namco Holdings", GAMES_BENCHMARK),
    "6758": ("Sony Group", GAMES_BENCHMARK),
    "9697": ("Capcom", GAMES_BENCHMARK),
    "3659": ("Nexon", GAMES_BENCHMARK),
    "7974": ("Nintendo", GAMES_BENCHMARK),
    "9602": ("Toho", GAMES_BENCHMARK),
    "9684": ("Square Enix Holdings", GAMES_BENCHMARK),
    "8136": ("Sanrio", GAMES_BENCHMARK),
    "4816": ("Toei Animation", GAMES_BENCHMARK),
    "6460": ("Sega Sammy Holdings", GAMES_BENCHMARK),
    "3635": ("Koei Tecmo Holdings", GAMES_BENCHMARK),
}
BACKFILL_PAGES = 3


def approved_symbols(value):
    symbols = tuple(part.strip() for part in value.split(",")) if value.strip() else ()
    if set(symbols).difference(JAPAN_STOCKS) or len(symbols) != len(set(symbols)):
        raise ValueError("Invalid Japan stock research allowlist")
    return symbols


def master_stock_symbols(payload, symbols=JAPAN_STOCKS):
    """Accept only unambiguous TSE common-stock rows in JPY for this roster."""
    with ZipFile(BytesIO(payload)) as archive:
        members = [member for member in archive.namelist() if member.lower() == "tsemst.cod"]
        if len(members) != 1:
            raise ValueError("Expected one TSE master member")
        raw = archive.read(members[0])
    rows = {} if symbols is None else {symbol: [] for symbol in symbols}
    for line in raw.decode("cp949").splitlines():
        fields = line.split("\t")
        if len(fields) <= 4:
            continue
        symbol = fields[4]
        if (symbols is None and LOCAL_CODE.fullmatch(symbol)) or symbol in rows:
            rows.setdefault(symbol, []).append(fields)

    return {
        symbol for symbol, records in rows.items()
        if len(records) == 1 and len(records[0]) == 24
        and tuple(records[0][index] for index in (0, 2, 5, 8, 9))
        == ("JP", "TSE", f"TSE{symbol}", "2", "JPY")
    }


def fetch_master_symbols(symbols=JAPAN_STOCKS):
    response = requests.get(TSE_MASTER_URL, timeout=25)
    response.raise_for_status()
    return master_stock_symbols(response.content, symbols)


def history_evidence(history, symbol, target):
    if history is None:
        return {"status": "invalid_history"}
    daily, weekly, latest = history
    annual = stock_one_year_returns(daily).get(symbol)
    weeks = len(weekly) if weekly is not None else 0
    has_year = bool(pd.notna(annual))
    status = "history_ready"
    if latest < target:
        status = "missing_completed_session"
    elif weeks < 35:
        status = "insufficient_completed_weeks"
    elif not has_year:
        status = "insufficient_one_year_history"
    return {"status": status, "daily_sessions": len(daily), "completed_weeks": weeks,
            "one_year_available": has_year}


def observe_stock_histories(client, as_of, target, master):
    """Observe each route in memory and return counts and status codes only."""
    report = {}
    for symbol in JAPAN_STOCKS:
        row = {"master_verified": symbol in master, "status": "master_unverified"}
        report[symbol] = row
        if symbol not in master:
            continue
        try:
            fresh = client.daily_bars(symbol, exchange="TSE", end_date=target.replace("-", ""),
                                      max_pages=BACKFILL_PAGES)
        except KISError as error:
            category = classify_failure(error)
            row["status"] = category
            if category in {"authentication_failed", "rate_limited"}:
                # Further calls share the same credentials and quota.
                report.update({
                    remaining: {"master_verified": remaining in master, "status": "not_attempted"}
                    for remaining in JAPAN_STOCKS if remaining not in report
                })
                break
            continue
        if fresh.empty:
            row["status"] = "empty_response"
        else:
            row.update(history_evidence(japan_etf_history(fresh, symbol, as_of, target), symbol, target))
    return report


def japan_research_stocks(prices, benchmarks, as_of, cutoff, *, topix=None, include_study=False):
    """Compute Stage using the same stock rules as the rest of the dashboard."""
    roster = {
        symbol: {"name": name, "sector": JAPAN_RESEARCH_ETFS[etf][1], "sector_benchmark": etf,
                 "research_mapping_source": "2640 ETF research roster"}
        for symbol, (name, etf) in JAPAN_STOCKS.items()
    }
    if topix:
        for member in topix["members"]:
            symbol = member["symbol"]
            theme_etfs = [JAPAN_STOCKS[symbol][1]] if symbol in JAPAN_STOCKS else []
            roster[symbol] = {
                "name": member["name"], "topix_size": member["tier"],
                "kis_master_verified": member["kis_master"], "theme_etfs": theme_etfs,
                "research_mapping_source": "JPX listed issues",
                **sector_mapping(member),
            }
    benchmark_symbols = {JAPAN_MARKET_BENCHMARK, *(row.get("sector_benchmark") for row in roster.values())}
    benchmark_histories = {
        symbol: japan_etf_history(raw, symbol, as_of, cutoff)
        for symbol, raw in benchmarks.groupby("symbol") if symbol in benchmark_symbols
    }
    weekly_by_symbol = {symbol: history[1] for symbol, history in benchmark_histories.items()
                        if history is not None and history[1] is not None}
    dates = {symbol: history[2] for symbol, history in benchmark_histories.items() if history is not None}
    histories = {
        symbol: japan_etf_history(raw, symbol, as_of, cutoff)
        for symbol, raw in prices.groupby("symbol") if symbol in roster
    }
    rows, charts = [], {}
    for symbol, listing in roster.items():
        sector_benchmark = listing.get("sector_benchmark")
        metrics = {
            "stage_label": "가격 데이터 미확인 · 연구 보류",
            "close": None, "ma30": None, "last_daily_date": None,
            "stage_ready": False, "stage2_new_entry": False,
        }
        history = histories.get(symbol)
        if history is not None:
            daily, weekly, latest = history
            annual = stock_one_year_returns(daily).get(symbol)
            metrics.update(last_daily_date=latest, ret1y_pct=annual,
                           stage_label="완성 주봉 부족 · 연구 보류")
            if weekly is not None and len(weekly) >= 35:
                weekly, stage = weekly_stage_metrics(
                    symbol, "stock", JAPAN_MARKET_BENCHMARK, sector_benchmark,
                    weekly, weekly_by_symbol, {**dates, symbol: latest}, as_of_date=as_of, include_study=include_study,
                )
                metrics.update(stage, market_rs_26w_pct=stage["rs_market_26w_pct"],
                               sector_rs_26w_pct=stage["rs_sector_26w_pct"])
                # An unlinked sector ETF is not a stale input (market-only RS).
                stale_benchmark = any(dates.get(bench, "") < cutoff
                                      for bench in (JAPAN_MARKET_BENCHMARK, sector_benchmark) if bench)
                metrics["benchmark_data_stale"] |= stale_benchmark and not stage["benchmark_data_missing"]
                if latest < cutoff or stale_benchmark or stage["benchmark_data_missing"]:
                    metrics.update(stage_label="가격 또는 비교 기준 확인 · 연구 보류", stage2_new_entry=False,
                                   stage2_candidate=False, stage2_rs_new_qualification=False)
                elif listing.get("kis_master_verified") is False:
                    metrics.update(stage_label="KIS 종목 확인 · 연구 보류", stage2_new_entry=False,
                                   stage2_candidate=False, stage2_rs_new_qualification=False)
                elif pd.isna(annual):
                    metrics.update(stage_label="1년 이력 부족 · 연구 보류", stage2_new_entry=False,
                                   stage2_candidate=False, stage2_rs_new_qualification=False)
                else:
                    metrics["stage_ready"] = stage["stage_label"] != UNKNOWN_STAGE
            charts[symbol] = (daily, weekly, latest)
        rows.append({
            "symbol": symbol, "market": "Japan", "exchange": "TSE", "currency": "JPY",
            "asset_type_norm": "stock", "market_benchmark": JAPAN_MARKET_BENCHMARK,
            **listing,
            **metrics,
        })
    return pd.DataFrame(rows), charts


def main():
    now = datetime.now(ZoneInfo("Asia/Seoul"))
    target = scheduled_session_date("TSE", now)
    try:
        master = fetch_master_symbols()
        report = observe_stock_histories(KISOverseasPrices(), now.date(), target, master)
    except Exception as error:
        print(f"Japan stock research probe failed ({type(error).__name__})")
        return 1
    output = json.dumps({"session": target, "symbols": report})
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print("::notice title=Japan stock KIS evidence::" + output)
    else:
        print(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
