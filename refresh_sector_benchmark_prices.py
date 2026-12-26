"""Refresh KIS price history for provisional Korean sector ETF benchmarks.

This is a separate review-only snapshot. It never adds ETFs to the active universe
or approves any candidate-to-benchmark mapping.
"""
from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd

from automation.check_scheduled_daily_prices import read_status, saved_closes, write_step_outputs
from candidate_refresh_state import classify_failure, validate_prices
from data_providers import KISKoreaProvider
from market_data import completed_bar_cutoff_date, scheduled_session_date
from kis_domestic_provider import KISDomesticPrices

ROOT = Path(__file__).resolve().parent
REGISTRY = ROOT / "data" / "korean_sector_benchmark_candidates.csv"
PRICES = ROOT / "data" / "sector_benchmark_candidate_prices.csv"
STATUS = ROOT / "data" / "sector_benchmark_candidate_prices_status.json"


def merge_snapshot(fresh: pd.DataFrame, previous_path: Path = PRICES) -> pd.DataFrame:
    """Merge new rows with saved history; current response wins duplicate dates."""
    frames = []
    if previous_path.exists():
        try:
            old = pd.read_csv(previous_path, dtype={"symbol": str})
            if not old.empty:
                frames.append(old)
        except (OSError, ValueError, pd.errors.ParserError):
            pass
    if not fresh.empty:
        frames.append(fresh)
    if not frames:
        return pd.DataFrame(columns=["date", "symbol", "open", "high", "low", "close", "volume"])
    combined = pd.concat(frames, ignore_index=True, sort=False)
    combined["symbol"] = combined["symbol"].astype(str).str.strip().str.upper()
    combined["date"] = pd.to_datetime(combined["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    combined = combined.dropna(subset=["date"]).drop_duplicates(["symbol", "date"], keep="last")
    return combined.sort_values(["symbol", "date"]).reset_index(drop=True)


def main() -> int:
    key, secret = os.environ.get("KIS_APP_KEY", ""), os.environ.get("KIS_APP_SECRET", "")
    if not key or not secret:
        raise RuntimeError("Repository secrets KIS_APP_KEY and KIS_APP_SECRET are required.")
    registry = pd.read_csv(REGISTRY, dtype={"symbol": str}).fillna("")
    provider = KISKoreaProvider(KISDomesticPrices(app_key=key, app_secret=secret))
    frames, errors, observations = [], [], []
    now_kst = datetime.now(ZoneInfo("Asia/Seoul"))
    cutoff_date = completed_bar_cutoff_date("KRX", now_kst=now_kst)
    saved_status = read_status(STATUS)
    record = saved_status.get("domestic_close", {})
    # Set only by the Korean-only run: it records the slot and retries just the unsaved closes.
    slot = os.environ.get("BENCHMARK_DOMESTIC_SLOT", "")
    completed, expected = set(), ""
    if slot:
        expected = scheduled_session_date("KRX", datetime.fromisoformat(slot))
        if PRICES.exists():
            # An unreadable file stops the run here instead of being replaced by a partial response.
            pd.read_csv(PRICES, dtype={"symbol": str})
        if record.get("scheduled_slot") == slot:
            completed = set(record.get("completed_symbols", [])) & (
                saved_closes(PRICES, saved_status, expected) or set())
    symbols = [str(value).strip().upper() for value in registry["symbol"]]
    rows = [row for row, symbol in zip(registry.itertuples(index=False), symbols) if symbol not in completed]
    for i, row in enumerate(rows):
        symbol = str(row.symbol).strip().upper()
        try:
            bars = provider.fetch_daily(
                symbol, market="South Korea", asset_type="sector_etf",
                exchange="KRX", max_pages=5,
            )
            if bars.empty:
                errors.append({"symbol": symbol, "error": "empty_response"})
            else:
                bars = bars.copy()
                bars["date"] = pd.to_datetime(bars["date"], errors="coerce")
                bars = bars[bars["date"].dt.strftime("%Y-%m-%d") <= cutoff_date].copy()
                if bars.empty:
                    errors.append({"symbol": symbol, "error": "no_completed_daily_bars_yet"})
                    continue
                bars["symbol"] = symbol
                if slot:
                    bars = validate_prices(bars, symbol=symbol)
                    if bars["date"].eq(expected).any():
                        completed.add(symbol)
                    else:
                        errors.append({"symbol": symbol, "error": "scheduled_close_unavailable"})
                frames.append(bars)
                dates = pd.to_datetime(bars.get("date", pd.Series(dtype=str)), errors="coerce")
                observations.append({
                    "symbol": symbol,
                    "response_rows": int(dates.nunique()),
                    "latest_response_date": dates.max().strftime("%Y-%m-%d") if dates.notna().any() else None,
                    "observation_scope": "KIS_price_response_only_not_mapping_approval",
                })
        except Exception as exc:
            errors.append({"symbol": symbol, "category": classify_failure(exc),
                           "error": f"{type(exc).__name__}: {str(exc)[:200]}"})
        if i + 1 < len(rows):
            time.sleep(0.75)
    fresh = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(
        columns=["date", "symbol", "open", "high", "low", "close", "volume"]
    )
    combined = merge_snapshot(fresh)
    if not combined.empty:
        combined_dates = pd.to_datetime(combined["date"], errors="coerce").dt.strftime("%Y-%m-%d")
        combined = combined.loc[combined_dates.le(cutoff_date)].reset_index(drop=True)
    prices_tmp = PRICES.with_suffix(PRICES.suffix + ".tmp")
    combined.to_csv(prices_tmp, index=False)
    os.replace(prices_tmp, PRICES)
    coverage = []
    for symbol, group in combined.groupby("symbol"):
        dates = pd.to_datetime(group["date"], errors="coerce").dropna()
        coverage.append({
            "symbol": symbol,
            "rows": int(dates.nunique()),
            "first_date": dates.min().strftime("%Y-%m-%d") if not dates.empty else None,
            "latest_date": dates.max().strftime("%Y-%m-%d") if not dates.empty else None,
        })
    now = datetime.now(timezone.utc)
    status = {
        "updated_at_utc": now.isoformat(),
        "updated_at_kst": now.astimezone(ZoneInfo("Asia/Seoul")).isoformat(),
        "requested_symbols": int(len(registry)),
        "fresh_data_symbol_count": len({x["symbol"] for x in observations}),
        "fresh_data_symbols": sorted({x["symbol"] for x in observations}),
        "failed_symbols": sorted({x["symbol"] for x in errors}),
        "error_count": len(errors),
        "errors": errors,
        "per_symbol_coverage": coverage,
        "provider_observations": observations,
        "data_note": "Separate KIS price-response snapshot for provisional sector benchmarks; does not prove identity, index fit, mapping approval, or active-universe eligibility.",
    }
    status["snapshot_sha256"] = hashlib.sha256(PRICES.read_bytes()).hexdigest()
    if slot:
        unsupported = {e["symbol"] for e in errors if e.get("category") == "unsupported_symbol"}
        status["domestic_close"] = {
            "scheduled_slot": slot, "updated_at_utc": now.isoformat(), "requested_symbols": len(symbols),
            "completed_symbols": sorted(completed), "errors": errors,
            "complete": set(symbols) <= completed | unsupported,
        }
        if not status["domestic_close"]["complete"]:
            write_step_outputs(incomplete="true")
    elif record:
        status["domestic_close"] = record
    status_tmp = STATUS.with_suffix(STATUS.suffix + ".tmp")
    status_tmp.write_text(json.dumps(status, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(status_tmp, STATUS)
    print(json.dumps({k: v for k, v in status.items() if k != "errors"}, ensure_ascii=False))
    if errors:
        print("Per-symbol errors:", json.dumps(errors, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
