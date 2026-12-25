"""Fetch the curated monitoring universe once per scheduled run and persist daily bars."""
from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd

from automation.check_scheduled_daily_prices import completed_symbols, read_status, write_step_outputs
from data_providers import KISUSProvider, KISKoreaProvider
from us_regular_close import settle_latest_bar
from market_data import completed_bar_cutoff_date, scheduled_session_date
from kis_domestic_provider import KISDomesticPrices
from refresh_korea_index_prices import refresh as refresh_korea_index
from refresh_us_strategy_prices import refresh as refresh_us_strategy
from universe import read_universe

ROOT = Path(__file__).resolve().parent
UNIVERSE_PATH = ROOT / "data" / "monitoring_universe.csv"
PRICES_PATH = ROOT / "data" / "daily_prices.csv"
STATUS_PATH = ROOT / "data" / "daily_prices_status.json"
MIN_HISTORY_BARS = 250  # ~one year of trading days, well beyond the 30-week trend window
FULL_HISTORY_PAGES = 3  # 3 KIS pages are enough for ~300 bars; continue backfill on later runs if needed
LATEST_UPDATE_PAGES = 1


def merge_daily_snapshots(
    existing: pd.DataFrame,
    fresh: pd.DataFrame,
    as_of_date: str | None = None,
) -> pd.DataFrame:
    """Merge KIS bars, prefer fresh duplicates, and reject future-dated rows."""
    if existing.empty:
        combined = fresh.copy()
    elif fresh.empty:
        combined = existing.copy()
    else:
        combined = pd.concat([existing, fresh], ignore_index=True, sort=False)
    if combined.empty:
        return combined
    combined["date"] = pd.to_datetime(combined["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    combined["symbol"] = combined["symbol"].astype(str).str.strip().str.upper()
    combined = combined.dropna(subset=["date"])
    combined = combined[combined["symbol"].ne("")]
    cutoff = as_of_date or datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat()
    combined = combined[combined["date"] <= cutoff]
    combined = combined.drop_duplicates(["date", "symbol"], keep="last").sort_values(
        ["symbol", "date"]
    ).reset_index(drop=True)
    return adjust_unadjusted_splits(combined)


SPLIT_FACTORS = (2, 3, 4, 5, 6, 8, 10, 15, 20)
SPLIT_TOLERANCE = 0.12  # one-day price ratio may differ this much from 1/n (real move on split day)


def adjust_unadjusted_splits(prices: pd.DataFrame) -> pd.DataFrame:
    """Restate pre-split history of ETFs whose older rows were saved before a forward split.

    Incremental refreshes fetch only recent bars, so rows saved before a split keep
    their old (unadjusted) prices while new rows are split-adjusted, leaving a single
    huge one-day drop. A one-day close ratio near 1/n (n = 2,3,4,...) is treated as an
    n-for-1 split: earlier prices are divided by n and earlier volume multiplied by n.
    This daily_prices.csv holds ETFs only, where a >=50% one-day price drop is not real.
    """
    if prices.empty or not {"symbol", "date", "close"}.issubset(prices.columns):
        return prices
    out = prices.copy()
    price_cols = [c for c in ("open", "high", "low", "close") if c in out.columns]
    for col in price_cols + (["volume"] if "volume" in out.columns else []):
        out[col] = pd.to_numeric(out[col], errors="coerce")
    for symbol, idx in out.groupby("symbol").groups.items():
        rows = out.loc[idx].sort_values("date")
        close = rows["close"]
        ratio = close / close.shift(1)
        for position in ratio.index[ratio.lt(0.55).fillna(False)]:
            r = float(ratio.loc[position])
            n = min(SPLIT_FACTORS, key=lambda f: abs(r * f - 1))
            if abs(r * n - 1) > SPLIT_TOLERANCE:
                continue
            earlier = rows.index[rows["date"] < rows.loc[position, "date"]]
            out.loc[earlier, price_cols] = out.loc[earlier, price_cols] / n
            if "volume" in out.columns:
                out.loc[earlier, "volume"] = (out.loc[earlier, "volume"] * n).round()
            rows = out.loc[idx].sort_values("date")
    return out


def filter_active_universe(universe: pd.DataFrame) -> pd.DataFrame:
    """Exclude explicitly inactive research candidates from scheduled price requests.

    Older universe files without an active column remain backward-compatible and
    are treated as active; when the column exists, only explicit true-like values
    are eligible for the routine snapshot.
    """
    if "active" not in universe.columns:
        return universe.copy()
    active = universe["active"].fillna("").astype(str).str.strip().str.lower()
    return universe[active.isin({"true", "1", "yes", "y"})].copy()


def pages_needed(existing_rows: int) -> int:
    """Use one recent page for established symbols; backfill more for short histories."""
    return LATEST_UPDATE_PAGES if existing_rows >= MIN_HISTORY_BARS else FULL_HISTORY_PAGES


def preserved_symbols_from_errors(existing: pd.DataFrame, errors: list[dict]) -> list[str]:
    """List symbols whose failed refresh leaves previously stored history in place."""
    if existing.empty or "symbol" not in existing.columns:
        return []
    existing_symbols = set(existing["symbol"].astype(str).str.strip().str.upper())
    return sorted({
        str(item.get("symbol", "")).strip().upper()
        for item in errors
        if str(item.get("symbol", "")).strip().upper() in existing_symbols
    })


def build_snapshot_status(universe: pd.DataFrame, fresh_prices: pd.DataFrame,
                          prices: pd.DataFrame, existing: pd.DataFrame, errors: list[dict],
                          updated_at: datetime | None = None) -> dict:
    """Summarize requested, freshly fetched, and actually available symbols separately."""
    requested = sorted(set(universe["symbol"].astype(str).str.strip().str.upper()))
    fresh = sorted(set(fresh_prices["symbol"].astype(str).str.strip().str.upper())) if not fresh_prices.empty and "symbol" in fresh_prices.columns else []
    available = sorted(set(prices["symbol"].astype(str).str.strip().str.upper())) if not prices.empty and "symbol" in prices.columns else []
    requested_set = set(requested)
    available_requested = sorted(requested_set.intersection(available))
    fresh_requested = sorted(requested_set.intersection(fresh))
    latest_dates = {}
    if not prices.empty and {"symbol", "date"}.issubset(prices.columns):
        snapshot = prices[prices["symbol"].astype(str).str.strip().str.upper().isin(requested_set)].copy()
        snapshot["date"] = pd.to_datetime(snapshot["date"], errors="coerce")
        snapshot["symbol"] = snapshot["symbol"].astype(str).str.strip().str.upper()
        latest_dates = {
            str(symbol): date.strftime("%Y-%m-%d")
            for symbol, date in snapshot.dropna(subset=["date"]).groupby("symbol")["date"].max().items()
        }
    now = updated_at or datetime.now(timezone.utc)
    return {
        "updated_at_utc": now.isoformat(),
        "updated_at_kst": now.astimezone(__import__("zoneinfo").ZoneInfo("Asia/Seoul")).isoformat(),
        "requested_symbols": len(requested),
        "requested_symbol_list": requested,
        "symbols_with_data": len(available_requested),
        "fresh_data_symbols": fresh_requested,
        "missing_symbols": sorted(requested_set.difference(available_requested)),
        "latest_date_by_symbol": latest_dates,
        "symbols_preserved_from_previous_snapshot": preserved_symbols_from_errors(existing, errors),
        "error_count": len(errors),
        "errors": errors,
        "data_note": "Latest available daily bars from KIS; market holidays may leave the last bar date unchanged.",
    }


def write_status_atomically(path: Path, payload: dict) -> None:
    """Replace a complete JSON document in a single filesystem operation."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as stream:
            temporary = Path(stream.name)
            json.dump(payload, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def refresh_strategy_index(client) -> None:
    """KOSPI index bars for the strategy menu; a failure leaves ETF closes and the saved bars as they are."""
    try:
        print(json.dumps({"korea_index": refresh_korea_index(client)}))
    except Exception as exc:
        print(f"::warning::Korea index bars not updated ({type(exc).__name__}: {str(exc)[:200]})")


def refresh_strategy_us(client) -> None:
    """SPY bars without dividend adjustment for the strategy menu; a failure keeps the saved bars."""
    try:
        print(json.dumps({"us_strategy": refresh_us_strategy(client)}))
    except Exception as exc:
        print(f"::warning::US strategy bars not updated ({type(exc).__name__}: {str(exc)[:200]})")


def main() -> int:
    key = os.environ.get("KIS_APP_KEY", "")
    secret = os.environ.get("KIS_APP_SECRET", "")
    if not key or not secret:
        raise RuntimeError("Set KIS_APP_KEY and KIS_APP_SECRET as GitHub Actions secrets.")
    universe = filter_active_universe(read_universe(UNIVERSE_PATH))
    # Crypto uses its own 24/7 provider and snapshot workflow, never KIS endpoints.
    universe = universe[~universe["exchange"].astype(str).str.upper().eq("CRYPTO")].copy()
    existing = pd.read_csv(PRICES_PATH) if PRICES_PATH.exists() else pd.DataFrame()
    japan_close = os.environ.get("JAPAN_CLOSE") == "true"
    korea_close = os.environ.get("KOREA_CLOSE") == "true"
    status_path = STATUS_PATH
    if japan_close:
        status_path = STATUS_PATH.with_name("japan_operating_prices_status.json")
    elif korea_close:
        status_path = STATUS_PATH.with_name("korea_operating_prices_status.json")
    # A retry must remain possible after a partial failure; do not gate on the
    # previous run date. Merge by (date, symbol) to make publication idempotent.
    now_kst = datetime.now(ZoneInfo("Asia/Seoul"))
    as_of_date = now_kst.date().isoformat()
    existing_counts = (
        existing.groupby(existing["symbol"].astype(str).str.upper()).size().to_dict()
        if not existing.empty and "symbol" in existing.columns else {}
    )
    scheduled_slot = os.environ.get("SCHEDULED_SLOT", "")
    previous_status = read_status(status_path) if scheduled_slot else {}
    completed = completed_symbols(previous_status, scheduled_slot)
    slot = datetime.fromisoformat(scheduled_slot) if scheduled_slot else None
    if japan_close:
        if slot is None:
            raise ValueError("Japan operating prices require a scheduled Japan close")
        target = slot.date().isoformat()
        if scheduled_session_date("TSE", slot) != target:
            print(json.dumps({"scheduled_slot": scheduled_slot, "closed": True}))
            write_step_outputs(closed="true")
            return 0
        universe = universe[universe["exchange"].eq("TSE")]
    elif korea_close:
        if slot is None:
            raise ValueError("Korea operating prices require a scheduled Korea close")
        if scheduled_session_date("KRX", slot) != slot.date().isoformat():
            print(json.dumps({"scheduled_slot": scheduled_slot, "closed": True}))
            write_step_outputs(closed="true")
            return 0
        universe = universe[universe["exchange"].eq("KRX")]
    else:
        # Korean ETFs are collected only by the after-close Korea workflow.
        universe = universe[~universe["exchange"].astype(str).str.upper().eq("KRX")]
    expected_by_exchange = {
        exchange: scheduled_session_date(str(exchange), slot) for exchange in universe["exchange"].unique()
    } if slot else {}
    saved_latest = (
        existing.groupby(existing["symbol"].astype(str).str.upper())["date"].max().astype(str).to_dict()
        if slot and not existing.empty else {}
    )
    client = KISDomesticPrices(app_key=key, app_secret=secret)
    us_provider, kr_provider = KISUSProvider(client), KISKoreaProvider(client)
    frames, errors, regular_closes = [], [], {}
    for row in universe.itertuples(index=False):
        if slot and row.exchange == "TSE" and saved_latest.get(str(row.symbol).upper(), "") >= expected_by_exchange["TSE"]:
            completed.add(row.symbol)
            continue
        if row.symbol in completed and str(row.symbol).upper() in existing_counts:
            continue
        provider = kr_provider if str(row.exchange).upper() == "KRX" else us_provider
        try:
            bars = provider.fetch_daily(
                row.symbol, market=row.market, asset_type=row.asset_type,
                exchange=row.exchange,
                max_pages=pages_needed(int(existing_counts.get(str(row.symbol).upper(), 0))),
            )
            if bars.empty:
                errors.append({"symbol": row.symbol, "exchange": row.exchange, "error": "empty_response"})
                continue
            bars = bars.copy()
            bars["date"] = pd.to_datetime(bars["date"], errors="coerce")
            # KIS may expose an in-progress daily candle for Asian local listings.
            # Keep only completed sessions so Stage/RS calculations never use partial OHLCV.
            cutoff_date = completed_bar_cutoff_date(row.exchange, now_kst=now_kst)
            bars = bars[bars["date"].dt.strftime("%Y-%m-%d") <= cutoff_date].copy()
            if bars.empty:
                errors.append({"symbol": row.symbol, "exchange": row.exchange, "error": "no_rows_on_or_before_as_of_date"})
                continue
            bars, close_status = settle_latest_bar(client, bars, row.symbol, row.exchange)
            regular_closes.setdefault(close_status, []).append(row.symbol)
            frames.append(bars)
            if slot and bars["date"].max().date().isoformat() < expected_by_exchange[row.exchange]:
                errors.append({"symbol": row.symbol, "exchange": row.exchange, "error": "scheduled_close_unavailable"})
            elif slot:
                completed.add(row.symbol)
        except Exception as exc:
            errors.append({
                "symbol": row.symbol, "exchange": row.exchange,
                "error": f"{type(exc).__name__}: {str(exc)[:250]}",
            })
    if not frames and (not slot or existing.empty):
        raise RuntimeError("No price data was returned; preserving the previous snapshot.")
    fresh_prices = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()
    prices = merge_daily_snapshots(existing, fresh_prices, as_of_date=as_of_date)
    # Remove any same-day partial Asian candles that may have been saved by an older run.
    exchange_by_symbol = {
        str(row.symbol).strip().upper(): str(row.exchange).strip().upper()
        for row in universe.itertuples(index=False)
    }
    if not prices.empty:
        price_dates = pd.to_datetime(prices["date"], errors="coerce").dt.strftime("%Y-%m-%d")
        allowed = pd.Series(True, index=prices.index)
        for symbol, exchange in exchange_by_symbol.items():
            cutoff = completed_bar_cutoff_date(exchange, now_kst=now_kst)
            mask = prices["symbol"].astype(str).str.strip().str.upper().eq(symbol)
            allowed.loc[mask] = price_dates.loc[mask].le(cutoff)
        prices = prices.loc[allowed].reset_index(drop=True)
    prices.to_csv(PRICES_PATH, index=False)
    status = build_snapshot_status(universe, fresh_prices, prices, existing, errors)
    status["as_of_date_kst"] = as_of_date
    status["us_regular_close"] = {name: len(symbols) for name, symbols in sorted(regular_closes.items())}
    status["us_regular_close_unconfirmed"] = sorted(regular_closes.get("unconfirmed", []))
    if slot:
        status["scheduled_slot"] = scheduled_slot
        status["scheduled_completed_symbols"] = sorted(completed)
        if set(universe["symbol"]) <= completed and not errors:
            status["last_completed_scheduled_slot"] = scheduled_slot
    write_status_atomically(status_path, status)
    if korea_close:
        refresh_strategy_index(client)
    elif not japan_close:
        refresh_strategy_us(client)
    if slot and errors:
        write_step_outputs(incomplete="true")
    print(json.dumps({k: v for k, v in status.items() if k != "errors"}, ensure_ascii=False))
    if errors:
        print("Per-symbol errors:", json.dumps(errors, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
