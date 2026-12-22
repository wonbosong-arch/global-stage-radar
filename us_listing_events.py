"""End of trading and venue transfers for specific KIS US stock identities.

Reviewed events live in ``LISTING_ENDS``; the daily check against the official exchange symbol
directory (``us_listing_status.py``) adds events to ``data/us_listing_status.json``. See
docs/us-listing-status.md. Saved prices are never edited here: callers get filtered copies.
"""
from datetime import date
from functools import lru_cache
import json
from pathlib import Path
from typing import NamedTuple

import pandas as pd

STATUS_PATH = Path(__file__).resolve().parent / "data" / "us_listing_status.json"
US_VENUES = ("NAS", "NYS", "AMS")
ENDED_STATUSES = frozenset({"listing_ended", "listing_transferred", "ticker_changed"})


class ListingEnd(NamedTuple):
    name: str
    effective: date
    status: str
    source_url: str
    successor: str = ""
    reason: str = ""


LISTING_ENDS = {
    ("NYS", "ACA"): ListingEnd(
        "ARCOSA INC", date(2026, 10, 23), "listing_ended",
        "https://www.sec.gov/Archives/edgar/data/876661/000087666126000858/ruleprovisionnotice.htm",
    ),
    ("NYS", "ACVA"): ListingEnd(
        "ACV AUCTIONS INC", date(2026, 10, 16), "listing_ended",
        "https://www.sec.gov/Archives/edgar/data/876661/000087666126000841/ruleprovisionnotice.htm",
    ),
    ("NYS", "ATKR"): ListingEnd(
        "ATKORE INC", date(2026, 10, 19), "listing_ended",
        "https://www.sec.gov/Archives/edgar/data/1666138/000166613826000041/atkr-20261019.htm",
    ),
    ("NAS", "PSKY"): ListingEnd(
        "PARAMOUNT SKYDANCE CORP", date(2026, 10, 6), "listing_transferred",
        "https://ir.paramount.com/static-files/7794ee1d-aac9-40d1-8d9b-9716b2cab799",
        "NYS:SKYD",
    ),
    ("NAS", "WBD"): ListingEnd(
        "WARNER BROS DISCOVERY INC", date(2026, 10, 6), "listing_ended",
        "https://www.sec.gov/Archives/edgar/data/1437107/000119312526415055/d200872d8k.htm",
    ),
}


@lru_cache(maxsize=4)
def _read_status(path, mtime_ns, size):
    try:
        document = json.loads(Path(path).read_text(encoding="utf-8"))
        events = {}
        for listing, item in document.get("events", {}).items():
            exchange, symbol = listing.split(":", 1)
            events[exchange, symbol] = ListingEnd(
                item["name"], date.fromisoformat(item["effective_date"]), item["status"],
                item["source_url"], item.get("successor", ""), item.get("reason", ""))
        reused = {symbol: date.fromisoformat(item["effective_date"])
                  for symbol, item in document.get("reused_tickers", {}).items()}
        return events, reused
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # An unreadable status only removes the automatic events; it never stops an analysis.
        return {}, {}


def saved_listing_status():
    """({(exchange, symbol): ListingEnd}, {symbol: first session of the current security})."""
    try:
        info = STATUS_PATH.stat()
    except OSError:
        return {}, {}
    return _read_status(str(STATUS_PATH), info.st_mtime_ns, info.st_size)


def reviewed_listing_end(symbol, exchange, name, asset_type, session_date):
    """Match the ended stock identity; a reused ticker alone is insufficient."""
    key = str(exchange).strip().upper(), str(symbol).strip().upper()
    event = LISTING_ENDS.get(key) or saved_listing_status()[0].get(key)
    if (event and str(asset_type).strip().lower() == "stock"
            and str(name).strip().upper() == event.name and session_date >= event.effective):
        return event
    return None


def apply_listing_transfers(candidates, session_date):
    """Route a stock that only changed venue to its new listing; the registry file is not edited.

    ``previous_listing`` keeps the old identity (favorites, tracking) and ``transfer_effective``
    the first session at the new venue. A separate row of the same security there is merged.
    """
    transfers = {key: event for key, event in saved_listing_status()[0].items()
                 if event.status == "listing_transferred" and event.effective <= session_date
                 and event.successor.split(":", 1)[-1] == key[1]}
    result = candidates.copy()
    result["previous_listing"] = ""
    result["transfer_effective"] = ""
    # Without a name the identity cannot be matched, so nothing moves.
    if not transfers or result.empty or "name" not in result:
        return result
    drop = []
    rows = zip(result.index, result.exchange.astype(str).str.strip().str.upper(),
               result.symbol.astype(str).str.strip().str.upper(), result["name"])
    for index, exchange, symbol, name in list(rows):
        event = transfers.get((exchange, symbol))
        if event is None or str(name).strip().upper() != event.name:
            continue
        venue = event.successor.split(":", 1)[0]
        same = (result.symbol.astype(str).str.strip().str.upper().eq(symbol)
                & result.exchange.astype(str).str.strip().str.upper().eq(venue)
                & result["name"].astype(str).str.strip().str.upper().eq(event.name))
        drop += [other for other in result.index[same] if other != index]
        result.loc[index, ["exchange", "previous_listing", "transfer_effective"]] = [
            venue, f"{exchange}:{symbol}", event.effective.isoformat()]
    return result.drop(index=drop)


def transfer_confirmed(prices, symbol, effective):
    """True once the new venue has a real trade that continues the saved history of the security.

    Stage, RS Rating and alerts stay locked until then (docs/us-listing-status.md).
    """
    real = drop_carried_closes(prices[prices.symbol.eq(symbol)], [symbol])
    real = real.assign(date=pd.to_datetime(real.date))
    real = real[real.volume.gt(0) & real.close.gt(0)].sort_values("date")
    start = pd.Timestamp(effective)
    before, after = real[real.date.lt(start)], real[real.date.ge(start)]
    if before.empty or after.empty:
        return False
    gap = after.date.iloc[0] - before.date.iloc[-1]
    return bool(gap <= pd.Timedelta(days=10) and 0.6 < after.close.iloc[0] / before.close.iloc[-1] < 1.6)


def pending_transfers(candidates, prices):
    """Symbols routed to a new venue whose quotes there are not confirmed yet."""
    moved = candidates[candidates.transfer_effective.ne("")]
    return {str(symbol).strip().upper() for symbol, effective in zip(moved.symbol, moved.transfer_effective)
            if not transfer_confirmed(prices, str(symbol).strip().upper(), effective)}


def drop_carried_closes(prices, symbols):
    """Remove the trailing sessions of `symbols` that only repeat the last close without volume.

    KIS keeps returning such rows for a listing that no longer trades. They are not new closes, so
    the last real session stays the latest date. This says nothing about delisting: a halted or
    thinly traded stock simply shows no close for that day. Rows followed by real trading stay.
    """
    if prices.empty:
        return prices
    frame = prices[["symbol", "date", "open", "high", "low", "close", "volume"]].reset_index(drop=True)
    frame = frame[frame.symbol.isin(set(symbols))].sort_values(["symbol", "date"])
    if frame.empty:
        return prices
    flat = (frame.volume.eq(0) & frame.open.eq(frame.close) & frame.high.eq(frame.close)
            & frame.low.eq(frame.close)
            # KIS sometimes returns the repeated close with fewer decimals.
            & frame.close.sub(frame.groupby("symbol").close.shift()).abs().lt(0.0101))
    traded_later = (~flat)[::-1].groupby(frame.symbol[::-1]).cummax()[::-1]
    keep = pd.Series(True, index=range(len(prices)))
    keep[frame.index[~traded_later]] = False
    return prices.loc[keep.to_numpy()]


def trim_reused_history(prices):
    """Keep only the current security's bars where a ticker passed to another security."""
    reused = saved_listing_status()[1]
    if not reused or prices.empty:
        return prices
    starts = pd.to_datetime(prices.symbol.map({symbol: day.isoformat() for symbol, day in reused.items()}))
    dates = pd.to_datetime(prices.date, errors="coerce")
    return prices.loc[starts.isna() | dates.ge(starts)]
