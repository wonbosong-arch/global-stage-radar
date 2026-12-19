"""Minervini Trend Template (MTT) for the Sites screener, formal and relaxed.

Runs after the daily RS Rating step on the same published snapshot bundle. Each
stock is judged on its latest completed daily close with saved closes on or
before that session only and the confirmed GSR RS Rating of that session. A
missing input (short price history, unconfirmed RS Rating, a price error) is a
pending judgement, never a failure, and nothing is substituted. The result is
one owner-private file that the Worker adds to the screener catalog. Stage,
discovery and study tracking rules are untouched. See docs/mtt.md.
"""
from argparse import ArgumentParser
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from gzip import compress, decompress
import json
from math import isfinite
import os
from pathlib import Path
import sys

from favorite_assets import asset_id
from sites.rs_rating import EXCHANGE_MARKET, MARKETS, object_key, months_back, trading_calendar

SCHEMA = "gsr-mtt/1"
VERSION = "mtt-v1"
KEY = "mtt_screen.json.gz"
RS_MIN = 70
LOW_RISE = 1.25  # close >= 125% of the 52-week low
HIGH_FLOOR = 0.75  # close within 25% of the 52-week high
RELAXED_SMA150 = 0.97  # relaxed: 150-day SMA at least 97% of the 200-day SMA
RELAXED_SMA200_CHANGE = 0.99  # relaxed: 200-day SMA one month change of -1% or better
REFERENCE_TOLERANCE_DAYS = 14  # same tolerance as the RS Rating references
DIGITS = 10  # ratios are compared at 10 decimals so exact boundaries are not lost to float noise
CONDITIONS = (
    "price_above_sma150_sma200", "sma150_above_sma200", "sma200_rising", "sma50_above_sma150_sma200",
    "price_above_sma50", "above_52w_low", "near_52w_high", "rs_rating",
)
PENDING_REASONS = ("stale_price", "price_error", "price_history", "rs_history", "rs_unconfirmed")
RS_PENDING = {  # RS Rating held reason of a confirmed session -> MTT pending reason
    "insufficient_history": "rs_history", "stale_reference": "rs_history",
    "price_integrity": "price_error", "missing_close": "price_error",
    "history_unavailable": "price_history", "absent_from_snapshot": "price_error",
}


# 13-week RS Line high (screener `13주 RS 최고`): same benchmark as the chart RS Line (sites/worker/app.js rsBenchmarks).
RS_BENCHMARKS = {"NAS": "SPY", "NYS": "SPY", "AMS": "SPY", "TSE": "1306", "SHS": "510300", "SZS": "510300", "HKS": "02800"}
RS_HIGH_WEEKS = 13
RS_HIGH_TOLERANCE = 1e-12  # relative; only float noise, never display rounding


def _number(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if isfinite(number) else None


class Series:
    """Positive saved daily closes of one listing with the day's high and low (close when missing)."""

    def __init__(self, daily):
        bars = {}
        self.errors = set()
        for bar in daily or ():
            try:
                day = date.fromisoformat(str(bar[0])[:10])
            except (TypeError, ValueError, IndexError):
                continue
            close = _number(bar[4]) if len(bar) > 4 else None
            if close is None or close <= 0:
                self.errors.add(day)
                continue
            high, low = (_number(bar[2]) if len(bar) > 2 else None), (_number(bar[3]) if len(bar) > 3 else None)
            high = max(high, close) if high and high > 0 else close
            low = min(low, close) if low and low > 0 else close
            bars[day] = (close, high, low)
        self.dates = sorted(bars)
        self.closes = [bars[day][0] for day in self.dates]
        self.highs = [bars[day][1] for day in self.dates]
        self.lows = [bars[day][2] for day in self.dates]

    def count_through(self, day):
        return bisect_right(self.dates, day)

    def sma(self, end, size):
        """Average of the `size` closes ending at index `end` (exclusive), or None."""
        return sum(self.closes[end - size:end]) / size if end >= size else None


def ratio(a, b):
    return round(a / b, DIGITS)


def price_inputs(series, session):
    """Moving averages and 52-week range at `session`, or (None, reason)."""
    if session in series.errors:
        return None, "price_error"
    end = series.count_through(session)
    if not end or series.dates[end - 1] != session:
        return None, "price_error"
    close = series.closes[end - 1]
    sma50, sma150, sma200 = (series.sma(end, size) for size in (50, 150, 200))
    target = months_back(session, 1)
    reference_end = series.count_through(target)
    if (sma200 is None or not reference_end
            or (target - series.dates[reference_end - 1]).days > REFERENCE_TOLERANCE_DAYS):
        return None, "price_history"
    sma200_before = series.sma(reference_end, 200)
    year_back = months_back(session, 12)
    start = series.count_through(year_back)
    if sma200_before is None or not start:
        return None, "price_history"
    return {
        "close": close, "sma50": sma50, "sma150": sma150, "sma200": sma200, "sma200_before": sma200_before,
        "high52": max(series.highs[start:end]), "low52": min(series.lows[start:end]),
    }, None


def judge(values, rs):
    """Formal and relaxed results of the eight conditions (values complete, rs an int)."""
    close, sma50, sma150, sma200 = (values[key] for key in ("close", "sma50", "sma150", "sma200"))
    change = ratio(sma200, values["sma200_before"])
    formal = [
        ratio(close, sma150) > 1 and ratio(close, sma200) > 1,
        ratio(sma150, sma200) > 1,
        change > 1,
        ratio(sma50, sma150) > 1 and ratio(sma50, sma200) > 1,
        ratio(close, sma50) > 1,
        ratio(close, values["low52"]) >= LOW_RISE,
        ratio(close, values["high52"]) >= HIGH_FLOOR,
        rs >= RS_MIN,
    ]
    relaxed = list(formal)
    relaxed[1] = ratio(sma150, sma200) >= RELAXED_SMA150
    relaxed[2] = change >= RELAXED_SMA200_CHANGE
    return formal, relaxed


class RsLookup:
    """Confirmed RS Rating of a listing on a session from the actual records of its market."""

    def __init__(self, documents):
        self.documents = documents
        self.cache = {}

    def session(self, market, session):
        key = market, session
        if key not in self.cache:
            document = self.documents.get(market) or {}
            entry = (document.get("sessions") or {}).get(session.isoformat())
            assets = document.get("assets") or []
            if not entry or entry.get("status") != "confirmed":
                self.cache[key] = None
            else:
                ratings = {assets[i]: r for i, r in zip(entry.get("i", ()), entry.get("r", ()))}
                held = {assets[i]: reason for reason, items in (entry.get("held") or {}).items() for i in items}
                self.cache[key] = ratings, held
        return self.cache[key]

    def rating(self, market, listing, session):
        """(rating, None) or (None, pending reason)."""
        found = self.session(market, session)
        if found is None:
            return None, "rs_unconfirmed"
        ratings, held = found
        if listing in ratings:
            return int(ratings[listing]), None
        return None, RS_PENDING.get(held.get(listing), "rs_unconfirmed")


def evaluate(series, session, rs, market, listing):
    """Status, pending reason, formal and relaxed flags (None when unknown) and values."""
    values, price_reason = price_inputs(series, session)
    rating, rs_reason = rs.rating(market, listing, session)
    formal = relaxed = None
    if values is not None and rating is not None:
        formal, relaxed = judge(values, rating)
    reason = price_reason or rs_reason
    if reason:
        status = "pending"
    elif all(formal):
        status = "formal"
    elif all(relaxed):
        status = "relaxed"
    else:
        status = "none"
    return status, reason, formal, relaxed, values, rating


def _round(value, digits=6):
    return None if value is None else round(value, digits)


def evaluate_listing(row, series, rs, market):
    listing = asset_id(row)
    if row.get("data_stale") is True:
        # The listing missed its market's latest completed session: no judgement on an older day.
        session = series.dates[-1] if series.dates else None
        return {"d": session.isoformat() if session else None, "s": "pending", "r": "stale_price",
                "f": [None] * 8, "x": [None, None], "nf": None, "nr": None, "v": {}}
    if not series.dates:
        return {"d": None, "s": "pending", "r": "price_history", "f": [None] * 8, "x": [None, None],
                "nf": None, "nr": None, "v": {}}
    session = series.dates[-1]
    status, reason, formal, relaxed, values, rating = evaluate(series, session, rs, market, listing)
    new_formal = new_relaxed = None
    if status != "pending" and len(series.dates) > 1:
        before, _, *_ = evaluate(series, series.dates[-2], rs, market, listing)
        if before != "pending":
            new_formal = status == "formal" and before != "formal"
            new_relaxed = status in {"formal", "relaxed"} and before == "none"
    shown = {}
    if values:
        shown = {
            "close": _round(values["close"]), "sma50": _round(values["sma50"]), "sma150": _round(values["sma150"]),
            "sma200": _round(values["sma200"]),
            "sma200_1m_pct": _round((values["sma200"] / values["sma200_before"] - 1) * 100, 4),
            "low52": _round(values["low52"]), "high52": _round(values["high52"]),
            "from_low_pct": _round((values["close"] / values["low52"] - 1) * 100, 4),
            "from_high_pct": _round((values["close"] / values["high52"] - 1) * 100, 4),
        }
    if rating is not None:
        shown["rs"] = rating
    if values and rating is None:
        # Price conditions are shown even while the RS Rating is pending; RS stays unknown.
        formal, relaxed = judge(values, RS_MIN)
        formal[7] = relaxed[7] = None
    return {"d": session.isoformat(), "s": status, "r": reason,
            "f": formal or [None] * 8, "x": [relaxed[1], relaxed[2]] if relaxed else [None, None],
            "nf": new_formal, "nr": new_relaxed, "v": shown}


def week_value(series, bench, monday):
    """RS Line ratio of the week starting `monday`, as the weekly chart bar: the last saved daily close of the week
    over the benchmark close of that same day. None when the stock has no close that week or the benchmark lacks the day."""
    first = series.count_through(monday - timedelta(days=1))
    last = series.count_through(monday + timedelta(days=6))
    if last <= first:
        return None
    day = series.dates[last - 1]
    position = bisect_right(bench.dates, day)
    if not position or bench.dates[position - 1] != day:
        return None
    return series.closes[last - 1] / bench.closes[position - 1]


def rs_high_13(series, bench, market):
    """RS Line high of the latest completed weekly bar over the 13 completed weeks ending with it.

    Returns {"d": last session of that week, "h": True/False/None, "r": reason when None}. A week is completed once the
    benchmark has every session the market calendar lists for it. Ties with the highest value count as highest.
    Unrounded ratios; fewer than 13 valid weeks is unknown, never a failure."""
    if not bench.dates:
        return {"d": None, "h": None, "r": "no_benchmark"}
    latest = bench.dates[-1]
    calendar = trading_calendar(market)
    monday = latest - timedelta(days=latest.weekday())
    while True:  # latest completed week: its last calendar session is not after the benchmark's latest session
        sessions = calendar.sessions_in_range(monday, monday + timedelta(days=6))
        if len(sessions) and sessions[-1].date() <= latest:
            week_end = sessions[-1].date()
            break
        monday -= timedelta(days=7)
    values, cursor = [], monday
    for _ in range(RS_HIGH_WEEKS + 8):  # skip weeks without any session (closed markets)
        if len(values) == RS_HIGH_WEEKS:
            break
        if len(calendar.sessions_in_range(cursor, cursor + timedelta(days=6))):
            values.append(week_value(series, bench, cursor))
        cursor -= timedelta(days=7)
    if len(values) < RS_HIGH_WEEKS or any(value is None for value in values):
        return {"d": week_end.isoformat(), "h": None, "r": "rs_history"}
    top = max(values)
    return {"d": week_end.isoformat(), "h": values[0] >= top * (1 - RS_HIGH_TOLERANCE), "r": None}


def benchmark_series(catalog, bars):
    """{(symbol, currency): Series} of the chart RS Line benchmarks (non-stock rows with saved prices, operating first)."""
    cache = {}

    def find(symbol, currency):
        key = symbol, currency
        if key not in cache:
            matches = [row for row in catalog["rows"]
                       if row.get("symbol") == symbol and row.get("price_available") is True
                       and row.get("asset_type_norm") != "stock"
                       and (not row.get("currency") or not currency or row.get("currency") == currency)]
            matches.sort(key=lambda row: row.get("scope") != "operating")
            cache[key] = Series((bars.get(matches[0]["id"]) or {}).get("daily")) if matches else None
        return cache[key]
    return find


def evaluate_rs_high(row, series, market, find_benchmark):
    symbol = RS_BENCHMARKS.get(str(row.get("exchange") or "").upper())
    if row.get("data_stale") is True:
        return {"d": None, "h": None, "r": "stale_price"}
    if symbol is None or symbol == row.get("symbol"):
        return {"d": None, "h": None, "r": "no_benchmark"}
    bench = find_benchmark(symbol, row.get("currency"))
    if bench is None:
        return {"d": None, "h": None, "r": "no_benchmark"}
    return rs_high_13(series, bench, market)


def screen_universe(catalog, bars):
    """{row id: (row, Series, market)} for GSR stocks, one row per listing (operating first), as RS Rating."""
    chosen, seen = {}, set()
    for row in sorted(catalog["rows"], key=lambda row: row.get("scope") != "operating"):
        market = EXCHANGE_MARKET.get(str(row.get("exchange") or "").upper())
        if row.get("asset_type_norm") != "stock" or market is None or row.get("broker_tradable") is False:
            continue
        listing = asset_id(row)
        if listing in seen:
            continue
        seen.add(listing)
        chosen[row["id"]] = row, Series((bars.get(row["id"]) or {}).get("daily")), market
    return chosen


def build(snapshot_id, catalog, bars, rs_documents, now):
    rs = RsLookup(rs_documents)
    rows = {}
    find_benchmark = benchmark_series(catalog, bars)
    for row_id, (row, series, market) in screen_universe(catalog, bars).items():
        result = evaluate_listing(row, series, rs, market)
        result["m"] = market
        result["rh"] = evaluate_rs_high(row, series, market, find_benchmark)
        rows[row_id] = result
    return {"schema": SCHEMA, "version": VERSION, "snapshot_id": snapshot_id,
            "snapshot_as_of": catalog.get("as_of"), "generated_at": now,
            "summary": summarize(catalog, rows), "rows": rows}


def summarize(catalog, results):
    """Counts only: per market, per Stage, overlap with the discovery modes and pending causes."""
    from sites.snapshot import DISCOVERY_MODES

    by_id = {row["id"]: row for row in catalog["rows"]}
    markets = defaultdict(Counter)
    stages = defaultdict(Counter)
    overlap = {mode: defaultdict(Counter) for mode in DISCOVERY_MODES}
    for row_id, result in results.items():
        row, market = by_id[row_id], result["m"]
        status = result["s"]
        item = markets[market]
        item["stocks"] += 1
        item[status] += 1
        item["relaxed_total"] += status in {"formal", "relaxed"}
        if status == "pending":
            item["pending_" + result["r"]] += 1
        item["new_formal"] += result["nf"] is True
        item["new_relaxed"] += result["nr"] is True
        stage = stages[row.get("stage_label") or "판정 보류"]
        stage["stocks"] += 1
        stage["formal"] += status == "formal"
        stage["relaxed_total"] += status in {"formal", "relaxed"}
        stage["pending"] += status == "pending"
        for mode, qualifies in DISCOVERY_MODES.items():
            if qualifies(row):
                counter = overlap[mode][market]
                counter["candidates"] += 1
                counter["formal"] += status == "formal"
                counter["relaxed_total"] += status in {"formal", "relaxed"}
                counter["pending"] += status == "pending"
    return {
        "markets": {market: dict(counts) for market, counts in sorted(markets.items())},
        "stages": {stage: dict(counts) for stage, counts in sorted(stages.items())},
        "discovery_overlap": {mode: {market: dict(counts) for market, counts in sorted(items.items())}
                              for mode, items in overlap.items()},
    }


def encode(document):
    return compress(json.dumps(document, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode(),
                    mtime=0)


def decode(payload):
    return json.loads(decompress(payload))


class LocalStore:
    def __init__(self, directory):
        self.directory = Path(directory)

    def load(self, key):
        path = self.directory / key
        return (decode(path.read_bytes()), "local") if path.exists() else (None, None)

    def save(self, key, payload, previous):
        self.directory.mkdir(parents=True, exist_ok=True)
        (self.directory / key).write_bytes(payload)


def site_store(credentials):
    from sites.rs_rating import SiteStore
    return SiteStore(credentials)


def run(bundle, store, now):
    from sites.study_tracking import read_bundle
    snapshot_id, catalog, bars = read_bundle(bundle)
    documents = {market: store.load(object_key(market, "actual"))[0] for market in MARKETS}
    result = build(snapshot_id, catalog, bars, documents, now)
    previous, etag = store.load(KEY)
    payload = encode(result)
    unchanged = previous is not None and {**previous, "generated_at": None} == {
        **json.loads(json.dumps(result)), "generated_at": None}
    if not unchanged:
        store.save(KEY, payload, etag)
    return result, {"snapshot_as_of": catalog.get("as_of"), "version": VERSION, "written": not unchanged,
                    "bytes": len(payload), **result["summary"]}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    location = parser.add_mutually_exclusive_group(required=True)
    location.add_argument("--site", action="store_true", help="Read RS Rating and write the result to the private Site store")
    location.add_argument("--dir", type=Path, help="Local directory with RS Rating files (checks)")
    args = parser.parse_args()
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    if args.site:
        store = site_store(os.environ)
        try:
            store.load(KEY)
        except LookupError:
            # The Worker release that accepts the private path follows the merge.
            print("::warning::MTT skipped: the Site Worker does not accept the MTT path yet")
            return 0
    else:
        store = LocalStore(args.dir)
    _, report = run(args.bundle, store, now)
    # Counts only: the public Actions log never lists private listings.
    print(json.dumps(report, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
