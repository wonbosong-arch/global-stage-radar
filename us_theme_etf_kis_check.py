"""Read-only KIS check for the owner-approved US theme and industry ETFs.

For each registered row of data/us_theme_industry_etf_review.csv this reads the
public KIS US security master (venue, ETP type, English name) and, with
--execute and KIS credentials, one bounded daily-history request on the master
venue. Logs carry only symbols, venues, counts and dates: never OHLCV, returns,
Stage labels or secrets. Nothing is saved; the scheduled 07:00 collection stores
the real history through the existing path.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import time
from pathlib import Path

import pandas as pd

REVIEW_PATH = Path(__file__).resolve().parent / "data" / "us_theme_industry_etf_review.csv"
STOCK_REVIEW_PATH = Path(__file__).resolve().parent / "data" / "us_theme_etf_us_candidate_review.csv"
MIN_WEEKS = 35  # GSR minimum completed weekly bars for Stage (README)


def registered(path: Path = REVIEW_PATH) -> pd.DataFrame:
    review = pd.read_csv(path, dtype=str).fillna("")
    return review[review.decision.eq("registered")].reset_index(drop=True)


def added_stocks(path: Path = STOCK_REVIEW_PATH) -> pd.DataFrame:
    """US-listed ETF holdings added as review candidates (same check, stock master type)."""
    review = pd.read_csv(path, dtype=str).fillna("")
    review = review[review.decision.eq("add")].rename(columns={"exchange": "kis_exchange"})
    return review.reset_index(drop=True)


def master_venues(master: pd.DataFrame, symbols) -> dict:
    """Map symbol -> list of (venue, security type, English name) from the KIS master."""
    rows = master.copy()
    rows["symbol"] = rows.symbol.astype(str).str.strip().str.upper()
    found = {}
    for symbol in symbols:
        hits = rows[rows.symbol.eq(symbol)]
        found[symbol] = [
            (str(hit.listing_exchange), str(hit.master_security_type), str(hit.english_name).strip())
            for hit in hits.itertuples()
        ]
    return found


def assess(review: pd.DataFrame, venues: dict, security_type: str = "3") -> list[dict]:
    details = []
    for row in review.itertuples():
        hits = venues.get(row.symbol, [])
        etp = [hit for hit in hits if hit[1] == security_type]
        status = ("master_missing" if not hits else ("master_not_etp" if security_type == "3" else "master_not_stock") if not etp
                  else "master_ambiguous" if len(etp) > 1
                  else "master_venue_matches" if etp[0][0] == row.kis_exchange
                  else "master_venue_differs")
        details.append({
            "symbol": row.symbol, "configured_exchange": row.kis_exchange,
            "master_venue": etp[0][0] if len(etp) == 1 else None,
            "master_name": etp[0][2] if len(etp) == 1 else None, "master_status": status,
        })
    return details


def history(client, details, now, max_pages, pause_seconds):
    from candidate_refresh_state import validate_prices
    from market_data import completed_bar_cutoff_date
    from stage_engine import weekly_bars

    for item in details:
        venue = item["master_venue"] or item["configured_exchange"]
        started = time.monotonic()
        try:
            raw = client.daily_bars(item["symbol"], exchange=venue, max_pages=max_pages,
                                    pause_seconds=pause_seconds)
            if raw.empty:
                item.update(price_status="empty_response", daily_rows=0, completed_weeks=0)
                continue
            cutoff = pd.Timestamp(completed_bar_cutoff_date(venue, now_kst=now))
            clean = validate_prices(raw, item["symbol"])
            clean["date"] = pd.to_datetime(clean["date"], errors="coerce")
            clean = clean[clean["date"].le(cutoff)]
            weekly = weekly_bars(clean, as_of_date=cutoff, min_bars=1)
            weeks = 0 if weekly is None else len(weekly)
            item.update(
                price_venue=venue, daily_rows=int(len(clean)), completed_weeks=int(weeks),
                first_session=clean["date"].min().date().isoformat() if len(clean) else None,
                latest_session=clean["date"].max().date().isoformat() if len(clean) else None,
                price_status="stage_history_sufficient" if weeks >= MIN_WEEKS else "history_short",
            )
        except Exception as exc:  # noqa: BLE001 - report per-symbol, never the payload
            item.update(price_status=f"error_{type(exc).__name__}", daily_rows=0, completed_weeks=0)
        item["request_seconds"] = round(time.monotonic() - started, 2)
    return details


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true", help="also query KIS daily history")
    parser.add_argument("--max-pages", type=int, default=3)
    parser.add_argument("--pause-seconds", type=float, default=1.0)
    parser.add_argument("--stocks", action="store_true", help="check the added ETF-holding stocks instead")
    args = parser.parse_args()
    from kis_universe import fetch_us_security_master

    review = added_stocks() if args.stocks else registered()
    details = assess(review, master_venues(fetch_us_security_master(), review.symbol), "2" if args.stocks else "3")
    if args.execute:
        from kis_provider import KISOverseasPrices
        details = history(KISOverseasPrices(), details, datetime.now(timezone.utc),
                          args.max_pages, args.pause_seconds)
    print(json.dumps({
        "requested": len(details),
        "master": dict(Counter(item["master_status"] for item in details)),
        "prices": dict(Counter(item.get("price_status", "not_queried") for item in details)),
        "history_request_seconds": round(sum(item.get("request_seconds", 0) for item in details), 1),
        "details": details, "prices_saved": False,
    }, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
