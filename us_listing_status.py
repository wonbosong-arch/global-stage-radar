"""Daily check of US research listings against the official exchange symbol directory.

Reads saved files plus one public directory download, and writes only data/us_listing_status.json.
Rules and sources: docs/us-listing-status.md.
"""
from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from us_listing_events import LISTING_ENDS, US_VENUES, drop_carried_closes

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
STATUS = DATA / "us_listing_status.json"
EVIDENCE = DATA / "us_listing_evidence.json"
DIRECTORY_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt"
# KIS routes confirmed by collected candidates that trade there: NYSE American (A), NYSE Arca (P),
# Cboe BZX (Z) and TXSE (F) listings come through AMS. Any other code has no route and is never guessed.
VENUES = {"Q": "NAS", "N": "NYS", "A": "AMS", "P": "AMS", "Z": "AMS", "F": "AMS"}
MIN_DIRECTORY_ROWS = 8000
MAX_DIRECTORY_AGE = timedelta(days=5)
CONFIRM_SESSIONS = 3
# One day never ends more listings than this; a larger set means a broken input.
MAX_NEW_EVENTS = 60
SUFFIXES = {"INC", "INCORPORATED", "CORP", "CORPORATION", "CO", "COMPANY", "LTD", "LIMITED", "PLC", "LLC", "LP",
            "HOLDINGS", "HOLDING", "HLDGS", "HLDG", "GROUP", "GRP", "THE", "NV", "SA", "AG", "TRUST"}
CLASS_TEXT = re.compile(r"\b(?:CLASS [A-Z]|SERIES [A-Z]|COMMON|ORDINARY|AMERICAN DEPOSITARY|VOTING|SUBORDINATE)\b")
NON_COMMON = re.compile(r"\b(?:PREFERRED|WARRANTS?|RIGHTS?|UNITS?|NOTES?|DEBENTURES?|DEPOSITARY SHARES)\b")


class DirectoryError(ValueError):
    """The directory is missing, truncated or old; the saved status must stay."""


def parse_directory(text, now):
    """{symbol: {"venue", "name", "common"}} from a complete, recent directory file."""
    lines = text.strip().splitlines()
    footer = re.match(r"File Creation Time: (\d{10}:\d{2})", lines[-1]) if lines else None
    if not footer:
        raise DirectoryError("directory_footer_missing")
    created = datetime.strptime(footer.group(1), "%m%d%Y%H:%M").replace(tzinfo=ZoneInfo("America/New_York"))
    if not timedelta(days=-1) <= now - created <= MAX_DIRECTORY_AGE:
        raise DirectoryError("directory_not_current")
    header = lines[0].split("|")
    listed, counts = {}, Counter()
    for line in lines[1:-1]:
        row = dict(zip(header, line.split("|")))
        try:
            if row["Test Issue"] != "N":
                continue
            symbol, venue, name = row["Symbol"].strip().upper(), row["Listing Exchange"], row["Security Name"].strip()
        except KeyError:
            raise DirectoryError("directory_format_changed") from None
        counts[venue] += 1
        listed[symbol] = {"venue": VENUES.get(venue, ""), "directory_venue": venue, "name": name,
                          "common": not NON_COMMON.search(name.upper())}
    if len(listed) < MIN_DIRECTORY_ROWS or min(counts["Q"], counts["N"]) < 1000:
        raise DirectoryError("directory_incomplete")
    return listed, created


def fetch_directory(now):
    response = requests.get(DIRECTORY_URL, timeout=(10, 60), headers={"User-Agent": "GlobalStageAnalysis/1.0"})
    response.raise_for_status()
    return parse_directory(response.text, now)


def issuer_tokens(name):
    text = str(name).upper().split(" - ")[0]
    match = CLASS_TEXT.search(text)
    if match and match.start():
        text = text[:match.start()]
    tokens = re.findall(r"[A-Z0-9]+", text.replace("'", "").replace(".", ""))
    return [token for token in tokens if token not in SUFFIXES]


def same_issuer(first, second):
    """Equal names after legal suffixes; a truncated KIS name needs two or more matching words."""
    a, b = issuer_tokens(first), issuer_tokens(second)
    if not a or not b:
        return False
    short, long = sorted((a, b), key=len)
    return a == b or (len(short) >= 2 and long[:len(short)] == short)


def unrelated_names(first, second):
    """No shared word once spacing and punctuation differences (Macy's, BorgWarner) are ignored."""
    a, b = issuer_tokens(first), issuer_tokens(second)
    return bool(a and b) and "".join(a)[:4] != "".join(b)[:4] and not set(a) & set(b)


def reviewed_transfer(proof, entry):
    """Official evidence of a venue change for exactly this directory security (name, class and venue)."""
    return bool(entry["common"] and entry["venue"] and proof.get("reason") == "exchange_transfer"
                and str(proof.get("source_url", "")).startswith("https://") and proof.get("effective_date")
                and proof.get("directory_name") == entry["name"]
                and proof.get("directory_venue") == entry["directory_venue"]
                and proof.get("successor") == f"{entry['venue']}:{proof['listing'].split(':', 1)[1]}")


def find_listed(listed, symbol):
    return next((listed[key] for key in (symbol, symbol.replace("/", "."), symbol.replace("-", ".")) if key in listed), None)


def quote_activity(prices, symbols):
    """{symbol: (last traded date, sessions without a trade since then, first such session)}."""
    frame = prices[prices.symbol.isin(set(symbols))]
    real = drop_carried_closes(frame, symbols)
    traded = real[real.volume.gt(0)].groupby("date").symbol.nunique()
    # A session counts once most of the market traded, so one symbol's gap is measured on real days.
    sessions = sorted(traded[traded.gt(traded.tail(20).median() / 2)].index) if len(traded) else []
    result = {}
    for symbol, last in real.groupby("symbol").date.max().items():
        missed = [day for day in sessions if day > last]
        result[symbol] = (last, len(missed), missed[0] if missed else None)
    return result


def compare(registry, listed, prices, previous, evidence, today):
    """Return (events, exceptions). Confirmed events stay until the directory contradicts them."""
    events, exceptions, counts = {}, [], Counter()
    symbols = set(registry.symbol)
    activity = quote_activity(prices, symbols)
    reviewed = {item["listing"]: item for item in evidence.get("events", ())}
    active_names = {}
    for symbol, entry in listed.items():
        if entry["common"]:
            active_names.setdefault(tuple(issuer_tokens(entry["name"])), []).append(symbol)

    # Symbols whose other registry row is at a venue the directory no longer names.
    moved = {row.symbol for row in registry.itertuples(index=False)
             if (entry := find_listed(listed, row.symbol)) and entry["venue"] != row.exchange
             and same_issuer(row.name, entry["name"])}

    def note(row, reason, **detail):
        exceptions.append({"listing": f"{row.exchange}:{row.symbol}", "name": row.name, "reason": reason, **detail})

    for row in registry.itertuples(index=False):
        listing = f"{row.exchange}:{row.symbol}"
        if (row.exchange, row.symbol) in LISTING_ENDS:
            counts["reviewed_before"] += 1
            continue
        entry = find_listed(listed, row.symbol)
        saved = previous.get(listing)
        saved = saved if saved and saved["name"] == row.name else None
        last, missed, first = activity.get(row.symbol, (None, 0, None))
        proof = reviewed.get(listing, {})
        proof = proof if proof.get("name") == row.name else {}
        if entry and entry["venue"] == row.exchange:
            counts["listed"] += 1
            if row.symbol in moved:
                continue  # the row of the same security at its new venue, still holding old-route closes
            if saved and not same_issuer(row.name, entry["name"]):
                events[listing] = saved
                note(row, "ended_ticker_now_used_by_another_security", directory_name=entry["name"])
            elif missed:
                note(row, "no_trade_while_listed", last_trade_date=last, sessions=missed)
            elif unrelated_names(row.name, entry["name"]):
                note(row, "listed_name_differs", directory_name=entry["name"])
            continue
        if entry:
            if saved and saved["status"] == "listing_transferred" and not reviewed_transfer(proof, entry):
                saved = None
            if not entry["venue"]:
                if saved:
                    events[listing] = saved
                note(row, "unsupported_exchange", directory_venue=entry["directory_venue"],
                     directory_name=entry["name"], last_trade_date=last, sessions=missed)
                continue
            if not entry["common"] or not same_issuer(row.name, entry["name"]):
                if saved:
                    events[listing] = saved
                note(row, "other_venue_identity_review", directory_name=entry["name"],
                     venue=entry["venue"], last_trade_date=last, sessions=missed)
                continue
            if saved:
                events[listing] = saved
            elif missed and reviewed_transfer(proof, entry):
                events[listing] = {
                    "name": row.name, "status": "listing_transferred", "reason": "exchange_transfer",
                    "effective_date": proof["effective_date"], "last_trade_date": last,
                    "successor": f"{entry['venue']}:{row.symbol}", "successor_name": entry["name"],
                    "source_url": proof["source_url"], "detected_on": today}
            elif missed:
                # A matching name and price is not proof of the same share class.
                note(row, "transfer_evidence_required", directory_name=entry["name"], venue=entry["venue"],
                     last_trade_date=last, sessions=missed)
            else:
                note(row, "venue_changed_but_old_route_trades", venue=entry["venue"])
            continue
        if saved:
            # A cause reviewed after detection replaces the unreviewed one.
            events[listing] = {**saved, **{key: proof[key] for key in
                               ("reason", "effective_date", "successor", "source_url") if proof.get(key)}}
            if proof.get("reason") == "ticker_change":
                events[listing]["status"] = "ticker_changed"
        elif last is None or not missed:
            note(row, "not_in_directory_but_trading" if last else "not_in_directory_without_prices")
            continue
        elif missed < CONFIRM_SESSIONS:
            note(row, "listing_end_pending", last_trade_date=last, sessions=missed)
            continue
        else:
            renamed = [symbol for symbol in active_names.get(tuple(issuer_tokens(row.name)), ()) if symbol not in symbols]
            reason = proof.get("reason") or ("ticker_change" if len(renamed) == 1 else "unreviewed")
            successor = proof.get("successor") or (
                f"{listed[renamed[0]]['venue']}:{renamed[0]}" if len(renamed) == 1 else "")
            events[listing] = {
                "name": row.name, "status": "ticker_changed" if reason == "ticker_change" else "listing_ended",
                "reason": reason, "effective_date": proof.get("effective_date") or first, "last_trade_date": last,
                "successor": successor, "source_url": proof.get("source_url") or DIRECTORY_URL, "detected_on": today}
        if events[listing]["reason"] == "unreviewed":
            note(row, "end_reason_unreviewed", effective_date=events[listing]["effective_date"])
    for event in events.values():
        counts[event["status"]] += 1
    return events, exceptions, dict(counts)


def read_json(path):
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
        return document if isinstance(document, dict) else {}
    except (OSError, ValueError):
        return {}


def load_registry(data):
    registry = pd.read_csv(data / "stock_universe_candidates.csv", dtype=str, keep_default_na=False)
    for column in ("symbol", "exchange", "name"):
        registry[column] = registry[column].str.strip().str.upper()
    registry = registry[registry.exchange.isin(US_VENUES) & registry.activation_status.eq("pending_review")
                        & registry.asset_type.eq("stock")]
    return registry[["symbol", "exchange", "name"]].drop_duplicates()


def build_status(data, listed, created, now):
    previous = read_json(data / STATUS.name)
    evidence = read_json(data / EVIDENCE.name)
    prices = pd.read_csv(data / "candidate_daily_prices.csv", dtype={"symbol": str})
    today = now.astimezone(ZoneInfo("America/New_York")).date().isoformat()
    before = previous.get("events", {})
    events, exceptions, counts = compare(load_registry(data), listed, prices, before, evidence, today)
    added = sorted(set(events) - set(before))
    if len(added) > MAX_NEW_EVENTS:
        raise DirectoryError(f"too_many_new_events:{len(added)}")
    return {
        "schema_version": 1, "status": "ok", "checked_at_utc": now.isoformat(),
        "directory": {"source_url": DIRECTORY_URL, "created_at": created.isoformat(), "securities": len(listed)},
        "counts": counts, "exception_counts": dict(Counter(item["reason"] for item in exceptions)),
        "new_events": added, "removed_events": sorted(set(before) - set(events)),
        "events": dict(sorted(events.items())),
        # Read by RS Rating to close memberships: exchange, ticker and name identify the ended security.
        "listing_exclusions": {listing: {key: event[key] for key in
                               ("name", "status", "effective_date", "source_url", "successor")}
                               for listing, event in sorted(events.items())},
        "reused_tickers": evidence.get("reused_tickers", {}),
        "exceptions": exceptions,
    }


def write_status(path, document):
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(document, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def main():
    now = datetime.now(timezone.utc)
    try:
        document = build_status(DATA, *fetch_directory(now), now)
    except (requests.RequestException, OSError, ValueError, KeyError) as error:
        # Keep every confirmed event; only record that today's check did not run.
        document = read_json(STATUS)
        reason = str(error) if isinstance(error, DirectoryError) else type(error).__name__
        document.update(status="check_failed", last_error=reason, last_error_at_utc=now.isoformat())
        print(f"::warning::US listing check kept the previous result ({reason})")
        if "events" not in document:
            return 0
    write_status(STATUS, document)
    summary = {key: document.get(key) for key in ("status", "counts", "exception_counts", "new_events", "removed_events")}
    print(json.dumps(summary, ensure_ascii=False))
    if target := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(target, "a", encoding="utf-8") as output:
            output.write("## US listing check\n\n```json\n" + json.dumps(summary, ensure_ascii=False, indent=1) + "\n```\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
