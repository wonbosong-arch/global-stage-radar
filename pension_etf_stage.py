"""Stage rows for the retirement-pension ETF menu, built with the shared operating Stage engine."""
from __future__ import annotations

from io import BytesIO

import pandas as pd

from analysis_controls import analysis_metrics
from market_data import PRICE_COLUMNS, completed_bar_cutoff_date, normalize_ohlcv
from operating_stage_snapshot import operating_stage
from pension_etf import applicable_exclusions

PENSION_ASSET_TYPE = "pension_etf"


def read_private_pension(store):
    """Return (list, prices, status) from the private store, or None when nothing is collected yet."""
    payload, _ = store.get("pension_etf_list.csv", missing_ok=True)
    if payload is None:
        return None
    listing = pd.read_csv(BytesIO(payload), dtype={"symbol": str})
    frames = []
    for index in range(8):
        shard, _ = store.get(f"pension_etf_prices_{index}.csv.gz", missing_ok=True)
        if shard is not None:
            frames.append(pd.read_csv(BytesIO(shard), dtype={"symbol": str}, compression="gzip"))
    prices = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=list(PRICE_COLUMNS))
    return listing, prices


def pension_universe(listing):
    frame = pd.DataFrame({
        "symbol": listing.symbol, "name": listing.name, "display_name": listing.name,
        "market": listing.country, "sector": listing.sector, "asset_type": PENSION_ASSET_TYPE,
        "exchange": "KRX", "currency": "KRW", "country": listing.country,
        "market_benchmark": "", "sector_benchmark": "", "market_cap_usd": float("nan"),
        "pension_limit": pd.to_numeric(listing.limit_pct, errors="coerce"),
        "pension_country": listing.country, "pension_sector": listing.sector,
    })
    return frame.drop_duplicates("symbol").reset_index(drop=True)


def pension_stage_rows(private, tracked_prices, now, *, include_study=False, exclusions=None):
    """Run the production Stage functions. No benchmark is assigned to any ETF."""
    if private is None:
        return pd.DataFrame(), {}
    listing, collected = private
    excluded, _ = applicable_exclusions(listing, exclusions)
    universe = pension_universe(listing[~listing.symbol.isin(excluded)])
    cutoff = completed_bar_cutoff_date("KRX", now)
    tracked = tracked_prices[tracked_prices.symbol.isin(universe.symbol)]
    collected = collected[collected.symbol.isin(universe.symbol) & ~collected.symbol.isin(tracked.symbol)]
    prices = normalize_ohlcv(pd.concat([tracked, collected], ignore_index=True)[list(PRICE_COLUMNS)])
    prices = prices[prices.date.le(pd.Timestamp(cutoff))]
    if prices.empty:
        return pd.DataFrame(), {}
    universe = universe[universe.symbol.isin(prices.symbol)].copy()
    as_of = now.astimezone(__import__("zoneinfo").ZoneInfo("UTC")).date().isoformat()
    screen, weekly, _ = operating_stage(universe, prices, as_of, include_study=include_study)
    if screen.empty:
        return screen, {}
    screen["asset_type_norm"] = PENSION_ASSET_TYPE
    histories = {symbol: (daily, weekly.get(symbol)) for symbol, daily in prices.groupby("symbol", sort=False)}
    return analysis_metrics(screen), histories
