"""GSR RS Rating: daily market-relative strength ratings (1-99) per market.

IBD-style in-house formula, not the official IBD Rating. For each market
session T the four quarter returns of the saved adjusted daily closes are
weighted 40/20/20/20 and ranked within each market's eligible stocks. Only
closes on or before T are used. Actual daily records are confirmed once from
each published snapshot and never rewritten; history restored from current
holdings is stored separately as an estimate. See docs/rs-rating.md.
"""
from argparse import ArgumentParser
from bisect import bisect_right
from calendar import monthrange
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from gzip import compress, decompress
from hashlib import sha256
import json
from math import floor, isfinite
import os
from pathlib import Path
import statistics
import sys
import time

from favorite_assets import asset_id
from us_listing_events import LISTING_ENDS

SCHEMA = "gsr-rs-rating/1"
FORMULA_VERSION = "gsr-rs-v1"
WEIGHTS = (0.4, 0.2, 0.2, 0.2)  # latest quarter first
QUARTER_MONTHS = 3
REFERENCE_TOLERANCE_DAYS = 14  # a reference close older than this before its target date is stale
MIN_POPULATION = 20
COVERAGE_MIN = 0.98  # listings with the previous session's close that must also have this one
BREADTH_MIN = 0.90  # recently active (14 days) rateable listings that must have the session's close
GATE_VERSION = "gate-2"  # confirmation rule; estimates are rebuilt when it changes
RAMP_MIN_GROWTH = 0.10  # a session whose population grows by this share (and >= 20 listings) is a ramp event
MISSING_AFTER_SESSIONS = 5  # a held session is closed as missing once this many later sessions exist
ABSENT_MAX = 0.02  # roster members missing from a snapshot (unverified) tolerated before the market is held
REVISION_REMOVAL_MAX = 0.10  # share of the roster a verified member-list change may remove without review
EVENTS_FILE = "rs_rating_universe_events.json"
STATUS_FILES = ("candidate_daily_prices_status.json", "daily_prices_status.json", "us_listing_status.json")
SPLIT_TOLERANCE = 0.015
TIE_DIGITS = 10
MAX_OBJECT_BYTES = 15 * 1024 * 1024  # the Site writer accepts 16 MiB per object
MARKETS = {  # market code -> (exchanges, trading calendar)
    "us": (("NAS", "NYS", "AMS"), "XNYS"),
    "kr": (("KRX",), "XKRX"),
    "jp": (("TSE",), "XTKS"),
    "cn": (("SHS", "SZS"), "XSHG"),
    "hk": (("HKS",), "XHKG"),
}
EXCHANGE_MARKET = {exchange: market for market, (exchanges, _) in MARKETS.items() for exchange in exchanges}
KINDS = ("actual", "estimated", "populations")
HELD_REASONS = ("insufficient_history", "missing_close", "stale_reference", "price_integrity",
                "history_unavailable", "absent_from_snapshot")


def object_key(market, kind):
    return f"rs_rating_{market}_{kind}.json.gz"


# ---------------------------------------------------------------------------
# Formula


def months_back(day, months):
    """Same calendar day `months` earlier, clamped to that month's last day."""
    index = day.year * 12 + day.month - 1 - months
    year, month = divmod(index, 12)
    month += 1
    return date(year, month, min(day.day, monthrange(year, month)[1]))


def weighted_return(r1, r2, r3, r4):
    return sum(weight * value for weight, value in zip(WEIGHTS, (r1, r2, r3, r4)))


def ratings(values):
    """Map {listing: weighted return} to 1-99 by percentile within the population.

    rating = 1 + floor(98 * below / (N - 1)), where `below` counts strictly lower
    weighted returns. Equal returns share one rating; the lowest gets 1 and the
    highest 99.
    """
    keyed = {listing: round(value, TIE_DIGITS) for listing, value in values.items()}
    ordered = sorted(keyed.values())
    span = len(ordered) - 1
    result = {}
    for listing, value in keyed.items():
        below = bisect_left_value(ordered, value)
        result[listing] = 99 if span == 0 else 1 + floor(98 * below / span)
    return result


def bisect_left_value(ordered, value):
    low, high = 0, len(ordered)
    while low < high:
        middle = (low + high) // 2
        if ordered[middle] < value:
            low = middle + 1
        else:
            high = middle
    return low


def split_like(previous, current):
    """A one-day close ratio within 1.5% of n or 1/n (n = 2..20) looks like an unadjusted split."""
    ratio = current / previous
    return any(abs(ratio / target - 1) <= SPLIT_TOLERANCE
               for n in range(2, 21) for target in (n, 1 / n))


class Closes:
    """Positive saved daily closes of one listing, sorted by date."""

    def __init__(self, daily, unavailable=False, confirmed_moves=(), name=""):
        self.name = str(name or "").strip().upper()  # tells a reused ticker from the ended security
        # `unavailable`: the snapshot has no usable saved history for the listing (it failed the
        # shared history validation, e.g. trading-suspension gaps), distinct from a missing close.
        self.unavailable = unavailable
        closes = {}
        for bar in daily or ():
            try:
                day = date.fromisoformat(str(bar[0])[:10])
                close = float(bar[4])
            except (TypeError, ValueError, IndexError):
                continue
            if isfinite(close) and close > 0:
                closes[day] = close
        self.dates = sorted(closes)
        self.values = [closes[day] for day in self.dates]
        self.lookup = closes
        # A split-like one-day move on a date with a reviewed real-event record is not a data error.
        self.jumps = [self.dates[i] for i in range(1, len(self.dates))
                      if split_like(self.values[i - 1], self.values[i]) and self.dates[i] not in confirmed_moves]

    def on_or_before(self, day):
        """(date, close) of the last saved close at or before `day`; never a later one."""
        index = bisect_right(self.dates, day)
        return (self.dates[index - 1], self.values[index - 1]) if index else (None, None)

    def jump_between(self, start, end):
        """Any split-like jump on a date d with start < d <= end."""
        index = bisect_right(self.jumps, start)
        return index < len(self.jumps) and self.jumps[index] <= end


def evaluate(closes, session):
    """Weighted return of one listing at `session`, or (None, held reason)."""
    if closes.unavailable and not closes.dates:
        return None, "history_unavailable"
    if session not in closes.lookup:
        return None, "missing_close"
    references = [(session, closes.lookup[session])]
    for quarter in range(1, 5):
        target = months_back(session, QUARTER_MONTHS * quarter)
        day, close = closes.on_or_before(target)
        if day is None:
            return None, "insufficient_history"
        if (target - day).days > REFERENCE_TOLERANCE_DAYS:
            return None, "stale_reference"
        references.append((day, close))
    if closes.jump_between(references[-1][0], session):
        return None, "price_integrity"
    prices = [close for _, close in references]
    quarters = [prices[i] / prices[i + 1] - 1 for i in range(4)]
    return weighted_return(*quarters), None


def has_history(closes, session):
    return closes.on_or_before(months_back(session, 12))[0] is not None


def population_id(market, session, members):
    digest = sha256("\n".join(sorted(members)).encode()).hexdigest()[:12]
    return f"{market}:{session.isoformat()}:{digest}"


def compute_session(market, session, universe, absent=()):
    """Rate one market session from a {listing: Closes} universe.

    `universe` must already be the population of that session. `absent` lists
    population members the snapshot has no row for; they count as expected but
    missing, never as exclusions.

    Confirmation gate: the base session is the latest earlier market session on
    which at least 90% of the rateable listings active within 14 days have a
    close. Of the listings with a close on the base session, at least 98% must
    have this session's close (continuity), and at least 90% of the active
    listings must have it (breadth). A listing that stopped updating holds only
    the session where it stopped; afterwards it is recorded as a missing close.
    Returns status `rated` or `held` (with a reason) plus the weighted returns,
    ratings and per-listing held reasons.
    """
    window_start = session - timedelta(days=REFERENCE_TOLERANCE_DAYS)
    weighted, held, rateable = {}, {}, []
    for listing, closes in universe.items():
        recent, _ = closes.on_or_before(session)
        if recent is not None and recent >= window_start and has_history(closes, session):
            rateable.append(closes)
        value, reason = evaluate(closes, session)
        if reason:
            held[listing] = reason
        else:
            weighted[listing] = value
    for listing in absent:
        held[listing] = "absent_from_snapshot"
    active = len(rateable) + len(absent)
    active_present = sum(session in closes.lookup for closes in rateable)
    base = list(rateable)  # no earlier usable session: every active listing is expected
    for earlier in reversed(market_sessions(market, window_start, session - timedelta(days=1))):
        with_close = [closes for closes in rateable if earlier in closes.lookup]
        if len(with_close) >= BREADTH_MIN * len(rateable):
            base = with_close
            break
    expected = len(base) + len(absent)
    present = sum(session in closes.lookup for closes in base)
    result = {"session": session.isoformat(), "expected": expected, "present": present,
              "breadth": [active_present, active], "eligible": len(universe) + len(absent),
              "weighted": weighted, "held": held}
    if (expected == 0 or present / expected < COVERAGE_MIN
            or active == 0 or active_present / active < BREADTH_MIN):
        return {**result, "status": "held", "reason": "collection_incomplete"}
    if len(weighted) < MIN_POPULATION:
        return {**result, "status": "held", "reason": "population_too_small"}
    return {**result, "status": "rated", "reason": None, "ratings": ratings(weighted),
            "population_id": population_id(market, session, weighted)}


@lru_cache(maxsize=None)
def trading_calendar(market):
    from trading_calendar import get_calendar
    return get_calendar(MARKETS[market][1])


# ---------------------------------------------------------------------------
# Universe from the published snapshot


def eligible_universe(catalog, bars, moves=None):
    """{market: {listing: Closes}} for GSR stocks; one series per listing (operating first).

    `moves` maps a listing to the dates of reviewed real price moves (see `price_moves`)."""
    moves = moves or {}
    universe = {market: {} for market in MARKETS}
    for row in sorted(catalog["rows"], key=lambda row: row.get("scope") != "operating"):
        market = EXCHANGE_MARKET.get(str(row.get("exchange") or "").upper())
        if (row.get("asset_type_norm") != "stock" or market is None or row.get("broker_tradable") is False):
            continue
        if row.get("listing_transfer_pending") is True:
            continue  # joins only after a real trade at the new venue continues its history
        listing = asset_id(row)
        if listing in universe[market]:
            continue
        saved = bars.get(row.get("id")) or {}
        universe[market][listing] = Closes(saved.get("daily"), unavailable=row.get("price_available") is False,
                                           confirmed_moves=moves.get(listing, ()), name=row.get("name"))
    return universe


def market_sessions(market, start, end):
    """Calendar sessions start <= day <= end of the market's exchange."""
    if end < start:
        return []
    calendar = trading_calendar(market)
    first = max(start, calendar.first_session.date())
    last = min(end, calendar.last_session.date())
    if last < first:
        return []
    return [stamp.date() for stamp in calendar.sessions_in_range(first, last)]


def latest_data_day(universe, as_of):
    days = [closes.on_or_before(as_of)[0] for closes in universe.values()]
    days = [day for day in days if day]
    return max(days) if days else None


# ---------------------------------------------------------------------------
# Stored documents (columnar: one asset list, per-session index arrays)


def empty_document(market, kind):
    return {"schema": SCHEMA, "market": market, "kind": kind, "formula_version": FORMULA_VERSION,
            "assets": [], "sessions": {}}


def store_session(document, result, extra):
    """Columnar session entry: indices into document['assets'] (appended, never reordered)."""
    index = {listing: position for position, listing in enumerate(document["assets"])}

    def position(listing):
        if listing not in index:
            index[listing] = len(document["assets"])
            document["assets"].append(listing)
        return index[listing]

    entry = {"status": result["status"], "reason": result["reason"],
             "coverage": [result["present"], result["expected"]], "breadth": result.get("breadth"),
             "eligible": result.get("eligible"), **extra}
    if result["status"] in {"confirmed", "estimated"}:
        members = sorted(result["weighted"], key=position)
        entry.update(population_id=result["population_id"], population_size=len(members),
                     i=[position(m) for m in members],
                     r=[result["ratings"][m] for m in members],
                     w=[round(result["weighted"][m] * 100, 6) for m in members])
    held = {}
    for listing, reason in sorted(result["held"].items()):
        held.setdefault(reason, []).append(position(listing))
    entry["held"] = held
    document["sessions"][result["session"]] = entry
    return entry


def members_of(document, entry):
    return {document["assets"][i] for i in entry.get("i", ())}


def population_events(document):
    """Population change history derived from stored sessions (deterministic, rerun-safe)."""
    events, previous = [], None
    for session in sorted(document["sessions"]):
        entry = document["sessions"][session]
        if "i" not in entry:
            continue
        members = members_of(document, entry)
        reasons = {document["assets"][i]: reason for reason, items in entry.get("held", {}).items() for i in items}
        event = {"session": session, "population_id": entry["population_id"], "size": len(members)}
        eligible = entry.get("eligible") or document.get("universe_size")
        if eligible:
            event.update(eligible=eligible, ratio_pct=round(100 * len(members) / eligible, 1))
        if previous is not None:
            event["added"] = sorted(members - previous)
            event["removed"] = [[listing, reasons.get(listing, "not_in_universe")]
                                for listing in sorted(previous - members)]
            if len(members) - len(previous) >= max(20, RAMP_MIN_GROWTH * len(previous)):
                event["ramp"] = True
        events.append(event)
        previous = members
    return events


def populations_document(market, actual, estimated):
    return {"schema": SCHEMA, "market": market, "kind": "populations", "formula_version": FORMULA_VERSION,
            "actual": population_events(actual) if actual else [],
            "estimated": population_events(estimated) if estimated else [],
            "estimated_quality": (estimated or {}).get("quality"),
            "roster_changes": (actual or {}).get("roster_changes", []),
            "pending_revision": (actual or {}).get("revision_pending")}


def encode(document):
    return compress(json.dumps(document, ensure_ascii=False, sort_keys=True, allow_nan=False,
                               separators=(",", ":")).encode(), mtime=0)


# Other private records share the store and its read path; each key has its own schema.
KEY_SCHEMAS = {"mtt_screen.json.gz": "gsr-mtt/1"}


def decode(payload, schema=SCHEMA):
    document = json.loads(decompress(payload))
    if document.get("schema") != schema:
        raise ValueError("Unknown RS Rating schema" if schema == SCHEMA else "Unknown record schema")
    return document


# ---------------------------------------------------------------------------
# Daily update


def status_exclusions(root):
    """`listing_exclusions` entries of the saved collection status files as (key, event) pairs."""
    for name in STATUS_FILES:
        try:
            events = json.loads((Path(root) / "data" / name).read_text(encoding="utf-8")).get("listing_exclusions") or {}
        except (ValueError, OSError, AttributeError):
            continue
        for key, event in events.items():
            try:
                date.fromisoformat(event["effective_date"])
            except (KeyError, TypeError, ValueError):
                continue
            yield key, event


def excluded_listings(key, event, by_symbol):
    """The exact listings an exclusion covers. Entries keyed by ticker alone (older status files) name no
    exchange: it comes from the reviewed listing ends, else the ticker must have a single other listing."""
    if ":" in key:
        return [key]
    if event.get("exchange"):
        return [f"{event['exchange']}:{key}"]
    reviewed = [f"{exchange}:{symbol}" for exchange, symbol in LISTING_ENDS if symbol == key]
    others = [listing for listing in by_symbol.get(key, ()) if listing != event.get("successor")]
    return reviewed or (others if len(others) == 1 else [])


def verified_removals(root, market, listings):
    """Removals backed by an existing verified record: `listing_exclusions` in the saved
    collection status files (listing ended or transferred, with effective date and source).
    Only the ended exchange and ticker is removed, never the same ticker at another venue."""
    found = {}
    if market != "us" or root is None:
        return found
    listings = set(listings)
    by_symbol = {}
    for listing in listings:
        by_symbol.setdefault(listing.split(":", 1)[-1], []).append(listing)
    for key, event in status_exclusions(root):
        for listing in listings.intersection(excluded_listings(key, event, by_symbol)):
            found[listing] = {"effective": event["effective_date"], "name": str(event.get("name") or "").upper(),
                              "source": "listing_exclusions:" + event.get("status", "")}
    return found


def transfer_inclusions(root, market, universe):
    """Verified inclusions of transferred stocks at their new venue, from the transfer date.

    `eligible_universe` leaves out a transfer until its quotes are confirmed, so a listing in
    `universe` is already verified."""
    if market != "us" or root is None:
        return []
    return [{"market": market, "type": "include", "listing": event["successor"], "effective": event["effective_date"],
             "source_url": event["source_url"]}
            for key, event in status_exclusions(root)
            if event.get("status") == "listing_transferred" and event.get("source_url") and event.get("successor") in universe
            and event["successor"].split(":")[-1] == key.split(":")[-1]]


def reviewed_events(root, market):
    """Reviewed universe events of one market from `data/rs_rating_universe_events.json`.

    Entries: {"market", "type": "exclude" | "include" | "accept_removals", "effective" (YYYY-MM-DD),
    "source_url", and "listing" (exclude/include) or "revision" (accept_removals)}.
    """
    path = Path(root) / "data" / EVENTS_FILE if root is not None else None
    if path is None or not path.exists():
        return []
    try:
        entries = json.loads(path.read_text(encoding="utf-8")).get("events") or []
    except (ValueError, OSError):
        return []
    events = []
    for entry in entries:
        try:
            date.fromisoformat(entry["effective"])
            if entry["market"] == market and entry["type"] in {"exclude", "include", "accept_removals"} \
                    and entry["source_url"].startswith("https://"):
                events.append(entry)
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    return events


def price_moves(root):
    """{listing: {dates}} of one-day moves confirmed as real events (reviewed `price_move` entries:
    {"type": "price_move", "listing", "effective" (the session of the move), "source_url", "note"}).

    The exception covers only that session of that listing; the split-like check stays in force
    for every other date and listing."""
    path = Path(root) / "data" / EVENTS_FILE if root is not None else None
    moves = {}
    if path is None or not path.exists():
        return moves
    try:
        entries = json.loads(path.read_text(encoding="utf-8")).get("events") or []
    except (ValueError, OSError):
        return moves
    for entry in entries:
        try:
            if entry["type"] == "price_move" and entry["source_url"].startswith("https://") and ":" in entry["listing"]:
                moves.setdefault(entry["listing"], set()).add(date.fromisoformat(entry["effective"]))
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    return moves


def migrate_roster(document, universe):
    """Roster of {listing: {"periods": [{"from", "until", "source", "closed_by", "kind"}]}}.

    Records written before periods existed ({"from", "until", "source"}) are converted without
    loss; a document without a roster starts with every known listing as an initial member.
    """
    roster = document.get("roster")
    if roster is None:
        known = {document["assets"][i] for entry in document["sessions"].values() if entry.get("status") == "confirmed"
                 for i in entry.get("i", ())}
        roster = {listing: {"periods": [{"from": None, "kind": "initial"}]} for listing in sorted(known | set(universe))}
    for member in roster.values():
        if "periods" not in member:
            period = {"from": member.get("from"), "kind": "initial" if member.get("from") is None else "snapshot"}
            if "until" in member:
                period["until"] = member["until"]
            if "source" in member:  # the earlier format recorded only what closed the membership
                period["closed_by"] = member["source"]
            member.clear()
            member["periods"] = [period]
    document["roster"] = roster
    return roster


def is_open(member):
    return "until" not in member["periods"][-1]


def log_change(document, today, listing, kind, **fields):
    document.setdefault("roster_changes", []).append({"date": today, "listing": listing, "type": kind, **fields})


def close_period(document, today, listing, member, effective, source):
    """Close the open period at `effective` (first session no longer a member)."""
    period = member["periods"][-1]
    if period.get("from") is not None and effective < period["from"]:
        effective = period["from"]  # never before the period began: an empty period
    period.update(until=effective, closed_by=source)
    log_change(document, today, listing, "removed", effective=effective, source=source)


def open_period(document, today, roster, listing, effective, source):
    member = roster.setdefault(listing, {"periods": []})
    member["periods"].append({"from": effective, "kind": "verified_include", "source": source})
    log_change(document, today, listing, "readded" if len(member["periods"]) > 1 else "added",
               effective=effective, source=source)


def update_roster(document, universe, as_of, listed, removals, events):
    """Maintain the population roster with membership periods.

    Additions follow the snapshot. A listing leaves only through a verified record: a reviewed
    listing exclusion or event, or a verified member list (`listed`: the validated stock roster
    of the market) that no longer contains it. A listing missing from a snapshot but still on
    the verified list is a collection gap and stays a member. Without a verified list the roster
    is kept. A closed listing returns only through a verified inclusion (verified list or reviewed
    event), never by reappearing in a snapshot. A verified inclusion (new or re-included) counts
    in the population whether or not collection produced a row or price for it: it is a member
    that is recorded as missing. Every period is kept.
    """
    roster = migrate_roster(document, universe)
    today = as_of.isoformat()
    included = {event["listing"] for event in events if event["type"] == "include" and event["effective"] <= today}
    for listing in sorted(universe):
        if listing not in roster and listing not in included:  # an inclusion opens its own dated period below
            roster[listing] = {"periods": [{"from": today, "kind": "snapshot"}]}
            log_change(document, today, listing, "added", source="snapshot")
    # Reviewed exclusions (records and events). One superseded by a later verified inclusion is ignored.
    exclusions = dict(removals)
    for event in events:
        if event["type"] == "exclude":
            exclusions[event["listing"]] = {"effective": event["effective"], "source": "event:" + event["source_url"]}
    for listing, record in exclusions.items():
        member = roster.get(listing)
        if not member or not is_open(member):
            continue
        period = member["periods"][-1]
        if period["kind"] == "verified_include" and record["effective"] <= period["from"]:
            continue
        # The ticker now belongs to another security: end the old membership, start the new one today.
        reused = bool(listing in universe and record.get("name") and universe[listing].name
                      and universe[listing].name != record["name"])
        if reused and period.get("from") is not None and period["from"] > record["effective"]:
            continue
        close_period(document, today, listing, member, record["effective"], record["source"])
        if reused:
            open_period(document, today, roster, listing, today, "reused_ticker:" + universe[listing].name)
    for event in events:
        if event["type"] != "include" or event["effective"] > today:
            continue
        member = roster.get(event["listing"])
        source = "event:" + event["source_url"]
        if member and (is_open(member) or any(p.get("source") == source and p.get("from") == event["effective"]
                                              for p in member["periods"])):
            continue
        # A verified inclusion does not depend on price collection: without a row it counts as missing.
        open_period(document, today, roster, event["listing"], event["effective"], source)
    document["revision"] = (listed or {}).get("revision", document.get("revision"))
    if listed is None:
        return roster  # no verified member list: the existing population stays
    eligible = set(listed["eligible"])
    revision = listed["revision"]
    for listing in sorted(eligible):
        member = roster.get(listing)
        if member is None:  # newly verified member: in the population even if collection has no row for it yet
            open_period(document, today, roster, listing, today, "roster_list:" + revision)
        elif not is_open(member) and member["periods"][-1].get("closed_by", "").startswith("roster_list:"):
            open_period(document, today, roster, listing, today, "roster_list:" + revision)
    removable = sorted(listing for listing, member in roster.items()
                       if is_open(member) and listing not in universe and listing not in eligible)
    active = sum(is_open(member) for member in roster.values())
    approved = any(e["type"] == "accept_removals" and e["revision"] == revision for e in events)
    if removable and (approved or len(removable) <= REVISION_REMOVAL_MAX * active):
        for listing in removable:
            close_period(document, today, listing, roster[listing], today, "roster_list:" + revision)
        document.pop("revision_pending", None)
    elif removable:
        pending = document.get("revision_pending") or {}
        document["revision_pending"] = {"revision": revision, "removable": len(removable), "active": active,
                                        "seen": pending.get("seen", today) if pending.get("revision") == revision else today}
    else:
        document.pop("revision_pending", None)
    return roster


def members_at(roster, session):
    key = session.isoformat()
    return {listing for listing, member in roster.items()
            if any((period.get("from") is None or period["from"] <= key)
                   and ("until" not in period or key < period["until"]) for period in member["periods"])}


def update_actual(document, market, universe, as_of, snapshot, now, *, listed=None, root=None):
    """Confirm new sessions once; held sessions are retried with their own population."""
    latest = latest_data_day(universe, as_of)
    if latest is None:
        return document
    document.setdefault("actual_start", latest.isoformat())
    start = date.fromisoformat(document["actual_start"])
    document["universe"] = {"size": len(universe)}
    removals = verified_removals(root, market, [*universe, *(document.get("roster") or ())])
    roster = update_roster(document, universe, as_of, listed, removals, [*reviewed_events(root, market), *transfer_inclusions(root, market, universe)])
    calendar = market_sessions(market, start, latest)
    for position, session in enumerate(calendar):
        key = session.isoformat()
        entry = document["sessions"].get(key)
        if entry and entry["status"] in {"confirmed", "missing"}:
            continue  # confirmed history is never rewritten
        later = len(calendar) - position - 1
        members = members_at(roster, session)
        present = {listing: closes for listing, closes in universe.items() if listing in members}
        absent = sorted(members - set(universe))
        result = compute_session(market, session, present, absent)
        extra = {"checked_at": now, "snapshot": snapshot["id"], "source_commit": snapshot.get("source_commit"),
                 "gate_version": GATE_VERSION}
        if absent and len(absent) > ABSENT_MAX * max(result["eligible"], 1):
            result.update(status="held", reason="universe_incomplete")
        if result["status"] == "rated":
            result["status"] = "confirmed"
            extra["confirmed_at"] = now
        elif later >= MISSING_AFTER_SESSIONS:
            result["status"] = "missing"
        if entry and result["status"] == "held" and entry.get("reason") == result["reason"] \
                and entry.get("coverage") == [result["present"], result["expected"]]:
            continue  # nothing new; keep the earlier check
        store_session(document, result, extra)
    return document


def build_estimated(market, universe, end, now, snapshot):
    """Restore sessions before the first actual record from the current universe (estimate)."""
    document = empty_document(market, "estimated")
    document.update(record_type="estimated_current_universe", generated_at=now, snapshot=snapshot["id"],
                    source_commit=snapshot.get("source_commit"), universe_size=len(universe), end=end.isoformat(),
                    gate_version=GATE_VERSION)
    firsts = [closes.dates[0] for closes in universe.values() if closes.dates]
    if not firsts:
        return document
    start = months_back(min(firsts), -12)  # the first session that can have a 12-month reference
    skipped = 0
    for session in market_sessions(market, start, end - timedelta(days=1)):
        result = compute_session(market, session, universe)
        if result["status"] == "rated":
            result["status"] = "estimated"
            store_session(document, result, {})
        elif document["sessions"]:
            store_session(document, {**result, "status": "missing"}, {})
        else:
            skipped += 1  # before the first rateable session: counted, not stored
    document["start"] = min(document["sessions"], default=None)
    document["sessions_before_start"] = skipped
    document["quality"] = estimate_quality(document, len(universe))
    return document


def estimate_quality(document, universe_size):
    """Chart metadata: how far the restored population is from the full eligible set, and where it ramps up."""
    rated = [(session, entry["population_size"]) for session, entry in sorted(document["sessions"].items())
             if entry["status"] == "estimated"]
    ramps, previous = [], None
    for session, size in rated:
        if previous is not None and size - previous >= max(20, RAMP_MIN_GROWTH * previous):
            ramps.append({"session": session, "from_size": previous, "to_size": size,
                          "cause": "saved_history_start"})
        previous = size
    complete = next((session for session, size in rated if size >= 0.9 * universe_size), None)
    return {
        "basis": "current_universe", "membership_history": "unavailable", "survivorship_bias": True,
        "eligible": universe_size, "population_complete_from": complete,
        "first_ratio_pct": round(100 * rated[0][1] / universe_size, 1) if rated else None,
        "ramps": ramps,
        "note": "Sessions before the first complete cohort rank only listings whose saved history already "
                "covered 12 months; they are not comparable with later sessions.",
    }


def update_market(market, documents, universe, as_of, snapshot, now, *, listed=None, root=None):
    """Return updated {kind: document} for one market (inputs unchanged)."""
    actual = documents.get("actual") or empty_document(market, "actual")
    actual.setdefault("record_type", "actual")
    actual = update_actual(json.loads(json.dumps(actual)), market, universe, as_of, snapshot, now,
                           listed=listed, root=root)
    estimated = documents.get("estimated")
    if actual.get("actual_start") and (not estimated or estimated.get("formula_version") != FORMULA_VERSION
                                       or estimated.get("gate_version") != GATE_VERSION
                                       or estimated.get("end") != actual["actual_start"]):
        estimated = build_estimated(market, universe, date.fromisoformat(actual["actual_start"]), now, snapshot)
    if estimated and "quality" not in estimated:  # restored before the metadata existed: derive, never rebuild
        estimated = json.loads(json.dumps(estimated))
        estimated["quality"] = estimate_quality(estimated, estimated.get("universe_size") or len(universe))
    return {"actual": actual, "estimated": estimated,
            "populations": populations_document(market, actual, estimated)}


def summarize(market, documents, universe, sizes=None):
    """Counts only (safe for public logs)."""
    actual, estimated = documents["actual"], documents["estimated"] or {"sessions": {}, "assets": []}
    statuses = {}
    for entry in actual["sessions"].values():
        statuses[entry["status"]] = statuses.get(entry["status"], 0) + 1
    confirmed = [s for s in sorted(actual["sessions"]) if actual["sessions"][s]["status"] == "confirmed"]
    latest = actual["sessions"][confirmed[-1]] if confirmed else None
    rated_days = {}
    population = []
    for document, kind in ((estimated, "estimated"), (actual, "confirmed")):
        for session in sorted(document["sessions"]):
            entry = document["sessions"][session]
            if entry["status"] != kind:
                continue
            population.append((session, entry["population_size"]))
            for i in entry["i"]:
                rated_days[document["assets"][i]] = rated_days.get(document["assets"][i], 0) + 1
    lengths = sorted(rated_days.values())
    held_now = {reason: len(items) for reason, items in (latest or {}).get("held", {}).items()}
    sizes_only = [size for _, size in population]
    report = {
        "eligible": len(universe),
        "rated_latest": latest["population_size"] if latest else 0,
        "latest_confirmed": confirmed[-1] if confirmed else None,
        "actual_start": actual.get("actual_start"),
        "actual_sessions": statuses,
        "estimated_start": estimated.get("start"),
        "estimated_sessions": sum(e["status"] == "estimated" for e in estimated["sessions"].values()),
        "estimated_missing_sessions": sum(e["status"] == "missing" for e in estimated["sessions"].values()),
        "records_estimated": sum(e.get("population_size", 0) for e in estimated["sessions"].values()),
        "records_actual": sum(actual["sessions"][s]["population_size"] for s in confirmed),
        "series_length": ({"listings": len(lengths), "min": lengths[0], "median": statistics.median(lengths),
                           "max": lengths[-1]} if lengths else None),
        "population": ({"first": population[0], "last": population[-1], "min": min(sizes_only),
                        "max": max(sizes_only)} if population else None),
        "held_latest": held_now,
        "not_in_any_population": len(universe) - len(rated_days),
    }
    if report["eligible"]:
        report["rated_latest_pct"] = round(100 * report["rated_latest"] / report["eligible"], 1)
    if sizes:
        report["bytes"] = sizes
    return report


def records_csv(documents_by_market):
    """Flat CSV (one row per listing and session) for portability."""
    import csv
    import io
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(("asset_id", "market", "session", "rs_rating", "weighted_return_pct", "population_size",
                     "population_id", "formula_version", "status", "record_type"))
    for market, documents in sorted(documents_by_market.items()):
        for kind in ("estimated", "actual"):
            document = documents.get(kind)
            if not document:
                continue
            record_type = "estimated_current_universe" if kind == "estimated" else "actual"
            for session in sorted(document["sessions"]):
                entry = document["sessions"][session]
                for i, rating, weighted in zip(entry.get("i", ()), entry.get("r", ()), entry.get("w", ())):
                    writer.writerow((document["assets"][i], market, session, rating, weighted,
                                     entry["population_size"], entry["population_id"],
                                     document["formula_version"], entry["status"], record_type))
                for reason, items in sorted(entry.get("held", {}).items()):
                    for i in items:
                        writer.writerow((document["assets"][i], market, session, "", "", "", "",
                                         document["formula_version"], "held:" + reason, record_type))
    return output.getvalue()


# ---------------------------------------------------------------------------
# Storage


class LocalStore:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)

    def load(self, key):
        path = self.directory / key
        return (decode(path.read_bytes()), "local") if path.exists() else (None, None)

    def save(self, key, payload, previous):
        (self.directory / key).write_bytes(payload)


class SiteStore:
    """Owner-private RS Rating files on the Site writer API (same path family as study tracking)."""

    def __init__(self, credentials):
        from sites.upload import writer_config
        import requests
        self.requests = requests
        self.origin, self.headers = writer_config(credentials)

    def load(self, key):
        response = self.requests.get(self.origin + "/api/ingest/tracking-source/" + key, headers=self.headers,
                                     timeout=(8, 60), allow_redirects=False)
        if response.status_code == 404 and response.json() == {"missing": True}:
            return None, None
        if response.status_code == 400:
            raise LookupError("The Site Worker does not accept the RS Rating path yet")
        if response.status_code != 200 or not response.headers.get("ETag"):
            raise RuntimeError(f"RS Rating read failed (HTTP {response.status_code})")
        return decode(response.content, KEY_SCHEMAS.get(key, SCHEMA)), response.headers["ETag"]

    def save(self, key, payload, previous):
        condition = {"If-Match": previous} if previous else {"If-None-Match": "*"}
        response = self.requests.put(
            self.origin + "/api/ingest/tracking-source/" + key, data=payload, timeout=(8, 120),
            allow_redirects=False, headers={**self.headers, **condition, "X-Radar-SHA256": sha256(payload).hexdigest()})
        if response.status_code != 200 or response.json() != {"stored": True}:
            raise RuntimeError(f"RS Rating write failed (HTTP {response.status_code})")


def read_bundle(path):
    from sites.study_tracking import read_bundle as read
    return read(path)


ROOT = Path(__file__).resolve().parents[1]


def run(bundle, store, now, *, markets=None, root=ROOT):
    started = time.monotonic()
    snapshot_id, catalog, bars = read_bundle(bundle)
    as_of = date.fromisoformat(catalog["as_of"][:10])
    snapshot = {"id": snapshot_id, "source_commit": catalog.get("source_commit")}
    universes = eligible_universe(catalog, bars, price_moves(root))
    rosters = (catalog.get("sources") or {}).get("universe_rosters") or {}
    reports, results = {}, {}
    for market in markets or MARKETS:
        universe = universes[market]
        if not universe:
            reports[market] = {"eligible": 0, "skipped": "no_eligible_stocks_in_snapshot"}
            continue
        market_started = time.monotonic()
        loaded = {kind: store.load(object_key(market, kind)) for kind in KINDS}
        documents = update_market(market, {k: v[0] for k, v in loaded.items()}, universe, as_of, snapshot, now,
                                  listed=rosters.get(market), root=root)
        sizes, written = {}, []
        for kind in KINDS:
            previous, etag = loaded[kind]
            payload = encode(documents[kind])
            sizes[kind] = len(payload)
            if len(payload) > MAX_OBJECT_BYTES:
                raise RuntimeError(f"RS Rating {market}/{kind} is near the 16 MiB private object limit")
            if previous is not None and encode(previous) == payload:
                continue  # rerun on the same snapshot: nothing to write
            store.save(object_key(market, kind), payload, etag)
            written.append(kind)
        results[market] = documents
        reports[market] = {**summarize(market, documents, universe, sizes), "written": written,
                           "seconds": round(time.monotonic() - market_started, 1)}
    return results, {"snapshot_as_of": catalog["as_of"], "formula_version": FORMULA_VERSION,
                     "seconds": round(time.monotonic() - started, 1), "markets": reports}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    location = parser.add_mutually_exclusive_group(required=True)
    location.add_argument("--site", action="store_true", help="Read and write the private Site store")
    location.add_argument("--dir", type=Path, help="Local directory for checks")
    parser.add_argument("--csv", type=Path, help="Also write a flat CSV export (local checks only)")
    args = parser.parse_args()
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    if args.site:
        store = SiteStore(os.environ)
        try:
            store.load(object_key("us", "actual"))
        except LookupError as error:
            # The Worker release that adds the private path follows the merge.
            print(f"::warning::RS Rating skipped: {error}")
            return 0
    else:
        store = LocalStore(args.dir)
    results, report = run(args.bundle, store, now)
    if args.csv:
        args.csv.write_text(records_csv(results), encoding="utf-8")
    # Counts only: the public Actions log never lists private listings.
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
