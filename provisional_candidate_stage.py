"""Compute a review-only Stage snapshot for pending stock candidates.

This report never approves or activates a candidate. It uses suggested benchmark
mappings solely to help identify missing data and inspect possible Stage labels.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

from operating_stage_snapshot import CALENDARS
from stage_engine import stage_data_freshness_status, weekly_bars, weekly_stage_metrics
from us_listing_events import (
    US_VENUES, apply_listing_transfers, drop_carried_closes, pending_transfers, reviewed_listing_end,
    trim_reused_history,
)

ROOT = Path(__file__).resolve().parent
DEFAULT_REPORT = ROOT / "data" / "stock_candidate_coverage_report.csv"
DEFAULT_ACTIVE_PRICES = ROOT / "data" / "daily_prices.csv"
DEFAULT_CANDIDATE_PRICES = ROOT / "data" / "candidate_daily_prices.csv"
DEFAULT_SECTOR_PRICES = ROOT / "data" / "sector_benchmark_candidate_prices.csv"
DEFAULT_OUTPUT = ROOT / "data" / "provisional_candidate_stage_report.csv"
PRICE_COLUMNS = {"date", "symbol", "open", "high", "low", "close", "volume"}


def _load_prices(paths: list[Path]) -> pd.DataFrame:
    frames = []
    for path in paths:
        if path.exists() and path.stat().st_size:
            frame = pd.read_csv(path, dtype={"symbol": str})
            frame.columns = [str(c).strip().lower() for c in frame.columns]
            if PRICE_COLUMNS.issubset(frame.columns) and not frame.empty:
                frames.append(frame[list(PRICE_COLUMNS)].copy())
    if not frames:
        return pd.DataFrame(columns=sorted(PRICE_COLUMNS))
    # Active-universe prices are last and take precedence for overlapping symbols.
    prices = pd.concat(frames, ignore_index=True)
    prices["symbol"] = prices["symbol"].astype(str).str.strip().str.upper()
    prices["date"] = pd.to_datetime(prices["date"], errors="coerce")
    for col in ("open", "high", "low", "close", "volume"):
        prices[col] = pd.to_numeric(prices[col], errors="coerce")
    prices = prices.dropna(subset=["date", "close"])
    prices = prices.drop_duplicates(["symbol", "date"], keep="last")
    return prices.sort_values(["symbol", "date"]).reset_index(drop=True)


def _clean_text(value) -> str:
    """Convert missing CSV cells to an empty string instead of the literal 'NAN'."""
    if value is None or pd.isna(value):
        return ""
    return str(value).strip()


def build_provisional_stage_report(
    candidates: pd.DataFrame,
    prices: pd.DataFrame,
    as_of_date=None,
) -> pd.DataFrame:
    """Return one provisional row per candidate; all results remain review-only."""
    output_columns = [
        "symbol", "name", "proposed_sector", "market_benchmark",
        "suggested_sector_benchmark", "candidate_latest_daily_date",
        "completed_weekly_date", "weekly_bars", "close", "ma30",
        "ma30_slope_4w_pct", "market_rs_26w_pct", "sector_rs_26w_pct",
        "volume_context", "provisional_stage_label", "stage2_candidate", "data_status", "review_note",
        "activation_status",
    ]
    if candidates.empty or prices.empty or not PRICE_COLUMNS.issubset(prices.columns):
        return pd.DataFrame(columns=output_columns)

    frame = prices.copy()
    frame["symbol"] = frame["symbol"].astype(str).str.strip().str.upper()
    frame["date"] = pd.to_datetime(frame["date"], errors="coerce")
    as_of = pd.Timestamp(as_of_date).normalize() if as_of_date is not None else frame["date"].max().normalize()
    unverified_transfers = set()
    if "exchange" in candidates and "name" in candidates:
        candidates = apply_listing_transfers(candidates, as_of.date())
        us_symbols = candidates.loc[candidates.exchange.isin(US_VENUES), "symbol"].astype(str).str.strip().str.upper()
        unverified_transfers = pending_transfers(candidates, frame)
        frame = trim_reused_history(drop_carried_closes(frame, us_symbols))
    latest_dates = frame.groupby("symbol")["date"].max().to_dict()
    daily_by_symbol = {
        str(symbol): group.sort_values("date").copy()
        for symbol, group in frame.dropna(subset=["date", "close"]).groupby("symbol")
    }
    # A benchmark follows the exchange calendar of the candidates compared with it.
    calendars = {}
    for candidate in candidates.to_dict("records"):
        name = CALENDARS.get(_clean_text(candidate.get("exchange", "")).upper())
        for column in ("symbol", "proposed_market_benchmark", "market_benchmark",
                       "suggested_sector_benchmark", "proposed_sector_benchmark"):
            calendars.setdefault(_clean_text(candidate.get(column, "")).upper(), name)
    weekly_by_symbol = {}
    for symbol, daily in daily_by_symbol.items():
        weekly = weekly_bars(daily, as_of_date=as_of, calendar_name=calendars.get(symbol), min_bars=1)
        if weekly is not None and not weekly.empty:
            weekly_by_symbol[symbol] = weekly

    rows = []
    for _, candidate in candidates.iterrows():
        symbol = _clean_text(candidate.get("symbol", "")).upper()
        if not symbol:
            continue
        market_benchmark = _clean_text(
            candidate.get("proposed_market_benchmark", candidate.get("market_benchmark", ""))
        ).upper()
        sector_benchmark = _clean_text(
            candidate.get("suggested_sector_benchmark", candidate.get("proposed_sector_benchmark", ""))
        ).upper()
        asset_weekly = weekly_by_symbol.get(symbol)
        daily = daily_by_symbol.get(symbol)
        result = {
            "symbol": symbol,
            "name": candidate.get("name", ""),
            "proposed_sector": _clean_text(candidate.get("proposed_sector", candidate.get("sector", ""))),
            "market_benchmark": market_benchmark,
            "suggested_sector_benchmark": sector_benchmark,
            "candidate_latest_daily_date": latest_dates.get(symbol, pd.NaT),
            "completed_weekly_date": pd.NaT,
            "weekly_bars": 0 if asset_weekly is None else len(asset_weekly),
            "close": np.nan, "ma30": np.nan, "ma30_slope_4w_pct": np.nan,
            "market_rs_26w_pct": np.nan, "sector_rs_26w_pct": np.nan,
            "volume_context": "거래량 데이터 부족",
            "provisional_stage_label": "데이터 부족 · 예비 판정 불가",
            "stage2_candidate": False,
            "data_status": "candidate_price_or_history_missing",
            "review_note": "후보 종목의 가격 이력 부족: 원자료 갱신 확인 필요",
            "activation_status": "pending_review_not_activated",
        }
        listing_end = reviewed_listing_end(
            symbol, candidate.get("exchange"), candidate.get("name"),
            candidate.get("asset_type", candidate.get("proposed_asset_type")), as_of.date()
        )
        if listing_end:
            result.update(provisional_stage_label="상장 종료 · 판정 보류",
                          data_status=listing_end.status, review_note=listing_end.source_url)
            rows.append(result)
            continue
        if symbol in unverified_transfers:
            result.update(provisional_stage_label="거래소 이전 확인 중 · 판정 보류", data_status="listing_transfer_unverified",
                          review_note="새 거래소의 실제 거래와 기존 가격 연속성 확인 전")
            rows.append(result)
            continue
        if asset_weekly is None or daily is None:
            rows.append(result)
            continue

        _, metrics = weekly_stage_metrics(
            symbol, "stock", market_benchmark, sector_benchmark,
            asset_weekly, weekly_by_symbol, latest_dates, as_of_date=as_of,
        )
        market_rs, sector_rs = metrics["rs_market_26w_pct"], metrics["rs_sector_26w_pct"]
        freshness = stage_data_freshness_status(
            symbol, "stock", market_benchmark, sector_benchmark, latest_dates, as_of,
        )
        label = metrics["stage_label"]
        review_note = ""
        if not market_benchmark:
            review_note = "시장 벤치마크 미지정: 시장 대비 상대강도 계산 불가"
        elif freshness == "asset_stale":
            review_note = "종목 가격 데이터가 오래됨"
        elif freshness == "market_benchmark_stale":
            review_note = "시장 벤치마크 데이터가 오래됨"
        elif freshness == "sector_benchmark_stale":
            review_note = "업종 벤치마크 데이터가 오래됨"
        elif pd.isna(market_rs):
            review_note = "시장 대비 상대강도 계산에 필요한 데이터 부족"
        elif sector_benchmark and pd.isna(sector_rs):
            review_note = "업종 대비 상대강도 계산에 필요한 데이터 부족"
        elif not sector_benchmark:
            # Not linked is not a data error: market RS alone, sector stays unknown.
            review_note = "업종 ETF 미연결: 시장 상대강도만 적용 (업종 상대강도 미확인)"
        if len(asset_weekly) < 35:
            label = "완료 주봉 35개 미만 · 판정 보류"
            review_note = "완료된 주봉 35개 미만: 추세 판정에 필요한 이력 부족"
        result.update({
            "completed_weekly_date": metrics["last_date"],
            "weekly_bars": len(asset_weekly),
            "close": metrics["close"], "ma30": metrics["ma30"],
            "ma30_slope_4w_pct": metrics["slope4_pct"],
            "market_rs_26w_pct": market_rs, "sector_rs_26w_pct": sector_rs,
            "volume_context": metrics["volume_confirmation"],
            "provisional_stage_label": label,
            "stage2_candidate": len(asset_weekly) >= 35 and metrics["stage2_candidate"],
            "data_status": freshness if market_benchmark else "benchmark_mapping_missing",
            "review_note": review_note,
        })
        rows.append(result)
    report = pd.DataFrame(rows, columns=output_columns)
    for col in ("candidate_latest_daily_date", "completed_weekly_date"):
        report[col] = pd.to_datetime(report[col], errors="coerce").dt.strftime("%Y-%m-%d")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidates", type=Path, default=DEFAULT_REPORT)
    parser.add_argument("--active-prices", type=Path, default=DEFAULT_ACTIVE_PRICES)
    parser.add_argument("--candidate-prices", type=Path, default=DEFAULT_CANDIDATE_PRICES)
    parser.add_argument("--sector-prices", type=Path, default=DEFAULT_SECTOR_PRICES)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    candidates = pd.read_csv(args.candidates, dtype={"symbol": str}) if args.candidates.exists() else pd.DataFrame()
    # Keep this order: sector proxy snapshot, candidate snapshot, then active prices.
    prices = _load_prices([args.sector_prices, args.candidate_prices, args.active_prices])
    report = build_provisional_stage_report(candidates, prices)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    report.to_csv(args.output, index=False)
    print(f"Provisional Stage report: {len(report)} candidates -> {args.output}")
    if not report.empty:
        print(report["provisional_stage_label"].value_counts(dropna=False).to_string())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
