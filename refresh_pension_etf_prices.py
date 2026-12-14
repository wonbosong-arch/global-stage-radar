"""Collect the KIS retirement-pension ETF list and KRX ETF closes into private Sites storage.

The official list and the prices stay in the owner-private Site store (never in Git).
ETFs whose full history already exists in tracked ``data/daily_prices.csv`` are not collected again.
"""
from __future__ import annotations

from datetime import datetime
from io import BytesIO
from zlib import crc32
import json
import os
from pathlib import Path
import re
import time
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from candidate_refresh_state import classify_failure
from market_data import PRICE_COLUMNS, completed_bar_cutoff_date, normalize_ohlcv, scheduled_session_date
from pension_etf import COLUMNS, SOURCE_URL, applicable_exclusions, parse_pension_etf_workbook, summarize
from sites.china_store import SiteInputStore

ROOT = Path(__file__).resolve().parent
LIST_KEY = "pension_etf_list.csv"
STATUS_KEY = "pension_etf_status.json"
SHARDS = 8
KEEP_ROWS = 800
LIST_MAX_AGE_DAYS = 7
MIN_LIST_SIZE = 500
NOTICE_URL = os.environ.get("PENSION_ETF_NOTICE_URL", SOURCE_URL)
NOTICE_HOSTS = ("www.truefriend.com", "securities.koreainvestment.com")
MAX_WORKBOOK_BYTES = 5_000_000


def shard_key(symbol: str) -> str:
    return f"pension_etf_prices_{crc32(symbol.encode()) % SHARDS}.csv.gz"


def fetch_workbook(session=None) -> bytes:
    """Download the official attachment linked from the KIS notice page."""
    session = session or requests.Session()
    headers = {"User-Agent": "Mozilla/5.0"}
    path = NOTICE_URL.split("truefriend.com", 1)[-1]
    html = None
    for host in NOTICE_HOSTS:
        try:
            response = session.get("https://" + host + path, headers=headers, timeout=30)
        except requests.RequestException:
            continue
        if response.ok and len(response.content) > 2000:
            html = response.content.decode(response.apparent_encoding or "utf-8", errors="replace")
            break
    if html is None:
        raise RuntimeError("Pension ETF notice page unavailable")
    links = re.findall(r'https://file\.koreainvestment\.com/servlet/Download\?[^"\s<>]*\.xlsx', html)
    if not links:
        raise RuntimeError("Pension ETF attachment link not found")
    response = session.get(links[0].replace("&amp;", "&"), headers=headers, timeout=60)
    response.raise_for_status()
    if len(response.content) > MAX_WORKBOOK_BYTES or response.content[:2] != b"PK":
        raise RuntimeError("Pension ETF attachment is not a valid workbook")
    return response.content


def read_list(store):
    payload, etag = store.get(LIST_KEY, missing_ok=True)
    if payload is None:
        return None, None
    return pd.read_csv(BytesIO(payload), dtype={"symbol": str}), etag


def list_needs_refresh(listing, today) -> bool:
    if listing is None or listing.empty:
        return True
    fetched = pd.to_datetime(listing.get("fetched_on", pd.Series([None])).iloc[0], errors="coerce")
    return pd.isna(fetched) or (pd.Timestamp(today) - fetched).days >= LIST_MAX_AGE_DAYS


def refresh_list(store, listing, etag, now, *, fetch=fetch_workbook):
    """Replace the stored list when the official file is newer; keep the old one on any failure."""
    try:
        fresh = parse_pension_etf_workbook(fetch())
    except Exception as error:  # network/layout failures keep the previous list
        return listing, etag, type(error).__name__
    if len(fresh) < MIN_LIST_SIZE or (listing is not None and len(fresh) < 0.7 * len(listing)):
        return listing, etag, "ListSizeRejected"
    fresh["fetched_on"] = now.date().isoformat()
    body = fresh.to_csv(index=False).encode()
    store.put(LIST_KEY, body, previous=etag)
    stored, new_etag = store.get(LIST_KEY)
    return pd.read_csv(BytesIO(stored), dtype={"symbol": str}), new_etag, ""


def read_prices(store):
    frames, etags = {}, {}
    for index in range(SHARDS):
        key = f"pension_etf_prices_{index}.csv.gz"
        payload, etag = store.get(key, missing_ok=True)
        etags[key] = etag
        if payload is not None:
            frames[key] = pd.read_csv(BytesIO(payload), dtype={"symbol": str}, compression="gzip")
    prices = pd.concat(frames.values(), ignore_index=True) if frames else pd.DataFrame(columns=list(PRICE_COLUMNS))
    return prices, etags


def write_prices(store, histories, etags):
    shards = {f"pension_etf_prices_{index}.csv.gz": [] for index in range(SHARDS)}
    for symbol, frame in histories.items():
        shards[shard_key(symbol)].append(frame)
    for key, frames in shards.items():
        body = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=list(PRICE_COLUMNS))
        body = body.sort_values(["symbol", "date"]).assign(date=lambda f: pd.to_datetime(f.date).dt.strftime("%Y-%m-%d"))
        store.put(key, gzip_bytes(body), previous=etags.get(key))


def gzip_bytes(frame) -> bytes:
    from gzip import compress
    return compress(frame.to_csv(index=False).encode(), mtime=0)


def tracked_symbols(data_dir=ROOT / "data") -> set[str]:
    prices = pd.read_csv(data_dir / "daily_prices.csv", usecols=["symbol"], dtype={"symbol": str})
    return set(prices.symbol)


def collect(store, now, *, client_factory, tracked, fetch=fetch_workbook, page_budget=2400,
            deadline_seconds=1800, sleep=time.sleep, exclusions=None):
    today = now.astimezone(ZoneInfo("Asia/Seoul")).date()
    listing, list_etag = read_list(store)
    list_error = ""
    if list_needs_refresh(listing, today):
        listing, list_etag, list_error = refresh_list(store, listing, list_etag, now, fetch=fetch)
    if listing is None:
        raise RuntimeError("Pension ETF list unavailable: " + list_error)
    symbols = list(listing.symbol)
    # Approved duplicates leave the regular collection; stored prices are kept untouched.
    excluded, held = applicable_exclusions(listing, exclusions)
    target = pd.Timestamp(scheduled_session_date("KRX", now))
    stored, etags = read_prices(store)
    histories = {symbol: frame.copy() for symbol, frame in stored.groupby("symbol")}
    reused = [symbol for symbol in symbols if symbol in tracked]
    todo = [symbol for symbol in symbols if symbol not in tracked and symbol not in excluded]
    stale = [symbol for symbol in todo if symbol in histories and pd.to_datetime(histories[symbol].date).max() < target]
    new = [symbol for symbol in todo if symbol not in histories]
    start = time.monotonic()
    client, pages, failed, collected, changed = None, 0, {}, 0, False
    messages = {}
    for symbol in [*stale, *new]:
        pages_needed = 1 if symbol in histories else 4
        if pages + pages_needed > page_budget or time.monotonic() - start > deadline_seconds:
            break
        client = client or client_factory()
        pages += pages_needed
        try:
            fresh = client.domestic_daily_bars(symbol, end_date=target.strftime("%Y%m%d"),
                                               max_pages=pages_needed, pause_seconds=0.4)
        except Exception as error:
            kind = classify_failure(error)
            if kind in {"authentication_failed"}:
                raise
            failed[symbol] = kind
            note = re.sub(r"\d{4,}", "#", type(error).__name__ + ": " + str(error))[:140]
            messages[note] = messages.get(note, 0) + 1
            continue
        fresh = fresh[pd.to_datetime(fresh.date) <= target] if not fresh.empty else fresh
        if fresh.empty or not fresh.symbol.eq(symbol).all():
            failed[symbol] = "no_prices"
            continue
        fresh = normalize_ohlcv(fresh)
        merged = pd.concat([histories.get(symbol, pd.DataFrame(columns=list(PRICE_COLUMNS))), fresh])
        merged["date"] = pd.to_datetime(merged.date)
        merged = merged.drop_duplicates("date", keep="last").sort_values("date").tail(KEEP_ROWS)
        histories[symbol] = merged[list(PRICE_COLUMNS)]
        collected += 1
        changed = True
    if changed:
        write_prices(store, histories, etags)
    listed = set(symbols)
    priced = {symbol for symbol in listed if symbol in tracked or symbol in histories}
    current = {symbol for symbol in listed - set(tracked) if symbol in histories
               and pd.to_datetime(histories[symbol].date).max() >= target}
    status = {
        "generated_at": now.isoformat(), "session": str(target.date()), "list_error": list_error,
        **summarize(listing, priced), "reused_tracked": len(reused), "collected_this_run": collected,
        "menu_total": len(symbols) - len(excluded), "excluded_applied": len(excluded),
        "excluded_held": dict(sorted(held.items())), "pages_used": pages, "current_through_session": len(current), "failed": dict(sorted(failed.items())),
        "failed_count": len(failed),
        "failure_messages": dict(sorted(messages.items(), key=lambda item: -item[1])[:6]), "remaining": len([s for s in [*stale, *new] if s not in histories
                                                       or pd.to_datetime(histories[s].date).max() < target]),
    }
    body = json.dumps(status, ensure_ascii=False).encode()
    _, status_etag = store.get(STATUS_KEY, missing_ok=True)
    store.put(STATUS_KEY, body, previous=status_etag)
    return status


def main():
    try:
        from kis_domestic_provider import KISDomesticPrices
        now = datetime.now(ZoneInfo("Asia/Seoul"))
        store = SiteInputStore(os.environ, "pension")
        status = collect(store, now, client_factory=lambda: KISDomesticPrices(paper=False),
                         tracked=tracked_symbols())
        causes = {}
        for cause in status["failed"].values():
            causes[cause] = causes.get(cause, 0) + 1
        print(json.dumps({**{k: v for k, v in status.items() if k != "failed"}, "failure_causes": causes},
                         ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({"pension_collection": "failed", "error_type": type(error).__name__}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
