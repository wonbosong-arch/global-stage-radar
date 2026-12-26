"""Record study candidates and follow their first closing breakout.

The ledger is append-only for candidate entries: a listing that leaves the
study list keeps its record. One base (listing + resistance peak week) is one
investment opportunity. Results are recomputed from the saved daily closes in
the published bundle until they are final, then frozen. The selection rule
itself lives in the shared Stage engine and is not changed here; see
docs/study-tracking.md.
"""
from argparse import ArgumentParser
from datetime import date, datetime, timedelta, timezone
from gzip import compress, decompress
from hashlib import sha256
import json
from math import isfinite
import os
from pathlib import Path
import re
import sys
import time

from favorite_assets import asset_id
from operating_stage_snapshot import CALENDARS

SCHEMA = "gsr-study-tracking/1"
LEDGER_KEY = "study_tracking.json.gz"
STOP_LOSS = -0.07
HOLDING_DAYS = 91  # 13 weeks counted in calendar days from the breakout session.
CHECKPOINT_WEEKS = (1, 4, 8, 13)
STALE_SESSIONS = 5
EPSILON = 1e-9
# Selection-logic milestones (merge time of the PR that changed the study rule).
LOGIC_VERSIONS = (
    ("study-v1", "2026-12-05T03:19:42+00:00", "PR #355 leading study candidates"),
    ("study-v2", "2026-12-05T14:01:11+00:00", "PR #356 narrowed study candidates"),
    ("study-v3", "2026-12-07T12:32:10+00:00", "PR #369 3-week base, high-based breakout, top 20%"),
    ("study-v4", "2026-12-10T00:34:25+00:00", "PR #390 market-only RS without a sector ETF"),
)
VENUE_CALENDARS = {**CALENDARS, "TSE": "XTKS", "SHS": "XSHG", "SZS": "XSHG", "HKS": "XHKG"}
FINAL = {"stopped", "expired", "superseded", "watch_expired"}
# Statuses that end an unbroken base for good.
CLOSED_WITHOUT_BREAKOUT = {"superseded", "watch_expired"}


def logic_version(as_of):
    moment = datetime.fromisoformat(as_of)
    label = None
    for name, start, _ in LOGIC_VERSIONS:
        if moment >= datetime.fromisoformat(start):
            label = name
    return label or "study-pre-v1"


def is_tracked_candidate(row):
    """Stocks counted as study candidates by the published snapshot."""
    from sites.snapshot import is_study_candidate
    try:
        return row.get("asset_type_norm") == "stock" and is_study_candidate(row)
    except KeyError:
        return False


def _day(value):
    if not value:
        return None
    return date.fromisoformat(str(value)[:10])


def _moment(value):
    return datetime.fromisoformat(value)


def _number(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if isfinite(number) else None


def opportunity_ids(listing, peak_week):
    base = f"{listing}:{peak_week}"
    return base, "SO-" + sha256(base.encode()).hexdigest()[:12]


# ---------------------------------------------------------------------------
# Price series and sessions


class Series:
    """Sorted daily bars (date, high, low, close) at or before the as-of date."""

    def __init__(self, daily, as_of=None):
        bars = {}
        for bar in daily or ():
            day = _day(bar[0])
            close = _number(bar[4])
            if day is None or close is None or close <= 0 or (as_of and day > as_of):
                continue
            high, low = _number(bar[2]), _number(bar[3])
            bars[day] = (high if high else close, low if low else close, close)
        self.dates = sorted(bars)
        self.bars = bars

    def __bool__(self):
        return bool(self.dates)

    @property
    def last(self):
        return self.dates[-1] if self.dates else None

    def close(self, day):
        return self.bars[day][2] if day in self.bars else None

    def close_on_or_before(self, day):
        prior = [d for d in self.dates if d <= day]
        return (prior[-1], self.bars[prior[-1]][2]) if prior else (None, None)

    def between(self, start, end):
        """Dates with start < date <= end."""
        return [d for d in self.dates if start < d and (end is None or d <= end)]


def calendar_name(row):
    if row.get("asset_type_norm") == "crypto_asset":
        return "CRYPTO"
    return VENUE_CALENDARS.get(str(row.get("exchange") or "").upper())


def sessions(calendar, start, end):
    """Expected sessions with start < day <= end, or None when unknown."""
    if end <= start:
        return []
    if calendar == "CRYPTO":
        return [start + timedelta(days=offset) for offset in range(1, (end - start).days + 1)]
    if not calendar:
        return None
    import exchange_calendars as xcals
    from trading_calendar import get_calendar
    try:
        days = get_calendar(calendar).sessions_in_range(start + timedelta(days=1), end)
    except (ValueError, KeyError, xcals.errors.DateOutOfBounds):  # pragma: no cover - outside calendar range
        return None
    return [stamp.date() for stamp in days]


def last_session_on_or_before(calendar, start, target):
    expected = sessions(calendar, start, target)
    if expected is None:
        return None
    return expected[-1] if expected else start


def corporate_action_jump(previous, current):
    """A one-day close ratio near 1/n or n (n=2..20) suggests an unadjusted split."""
    ratio = current / previous
    for n in range(2, 21):
        for target in (1 / n, n):
            if abs(ratio / target - 1) <= 0.03:
                return True
    return False


# ---------------------------------------------------------------------------
# Evaluation of one opportunity


def _pct(value):
    return None if value is None else round(value * 100, 4)


def evaluate(record, series, as_of, *, calendar=None, benchmarks=None, scan_until=None, watch_deadline=True):
    """Return tracking fields computed from closes known at as_of.

    Breakout: first daily close strictly above the fixed resistance after the
    selection data date and on or before data date + 91 days (watch period).
    Without one the base ends as `watch_expired` once that period's last
    session is saved, or `superseded` when a newer base comes first. Entry is that close. Exit: first close at or below
    -7% (that close), else the last session on or before breakout + 91 days.
    """
    benchmarks = benchmarks or {}
    result = {"status": "not_broken", "status_reason": None, "valuation_date": None, "current_price": None}
    data_date = _day(record["data_date"])
    if not series:
        return {**result, "status": "data_check", "status_reason": "history_unavailable"}
    result.update(valuation_date=series.last.isoformat(), current_price=series.close(series.last))

    reference = series.close(data_date)
    if reference is None:
        return {**result, "status": "data_check", "status_reason": "selection_close_missing"}
    factor = reference / record["reference_close"]
    if abs(factor - 1) <= 0.005:
        factor = 1.0
    resistance = record["resistance_price"] * factor
    result.update(adjustment_factor=round(factor, 8), adjusted_resistance=resistance)

    def check_gaps(start, end):
        expected = sessions(calendar, start, end)
        if expected is None:
            return False
        return any(day not in series.bars for day in expected)

    def jump_in(days, prior_day):
        previous = series.close(prior_day)
        for day in days:
            current = series.close(day)
            if corporate_action_jump(previous, current):
                return True
            previous = current
        return False

    watch_end = data_date + timedelta(days=HOLDING_DAYS)
    result["watch_end_date"] = watch_end.isoformat()
    deadline = watch_end if watch_deadline else None
    superseding = scan_until is not None and (deadline is None or scan_until <= deadline)
    limit = scan_until if superseding else min(deadline, series.last) if deadline else series.last
    candidates = series.between(data_date, limit)
    breakout = next((day for day in candidates if series.close(day) > resistance + EPSILON * resistance), None)
    scanned_to = breakout or min(limit, series.last)
    if check_gaps(data_date, scanned_to):
        return {**result, "status": "data_check", "status_reason": "missing_sessions_before_breakout"}
    if jump_in(series.between(data_date, scanned_to), data_date):
        return {**result, "status": "data_check", "status_reason": "possible_unadjusted_corporate_action"}
    if breakout is None:
        if superseding:
            return {**result, "status": "superseded", "status_reason": "newer_base_before_breakout"}
        if deadline is not None:
            last_watch = last_session_on_or_before(calendar, data_date, deadline)
            ended = (last_watch in series.bars) if last_watch is not None else series.last > deadline
            if ended:
                return {**result, "status": "watch_expired", "status_reason": "no_closing_breakout_within_91_days"}
        expected = sessions(calendar, series.last, as_of)
        if expected is not None and len(expected) > STALE_SESSIONS:
            return {**result, "status": "data_check", "status_reason": "stale_or_delisted"}
        return result

    entry = series.close(breakout)
    end = breakout + timedelta(days=HOLDING_DAYS)
    window = series.between(breakout, end)
    result.update(breakout_date=breakout.isoformat(), entry_price=entry, holding_end_date=end.isoformat())

    stop = next((day for day in window if series.close(day) / entry - 1 <= STOP_LOSS + EPSILON), None)
    final_session = last_session_on_or_before(calendar, breakout, end)
    if final_session is None:
        # Unknown calendar: the period is final once a later session is saved.
        final_session = window[-1] if window and series.last > end else None
    exit_day, reason = None, None
    if stop is not None:
        exit_day, reason = stop, "stop_loss"
    elif final_session is not None and final_session in series.bars:
        exit_day, reason = final_session, "max_holding_13w"
    evaluated_to = exit_day or min(end, series.last)
    if check_gaps(breakout, evaluated_to):
        return {**result, "status": "data_check", "status_reason": "missing_sessions_after_breakout"}
    if jump_in(series.between(breakout, evaluated_to), breakout):
        return {**result, "status": "data_check", "status_reason": "possible_unadjusted_corporate_action"}
    expected_now = sessions(calendar, series.last, as_of)
    if exit_day is None and expected_now is not None and len(expected_now) > STALE_SESSIONS:
        return {**result, "status": "data_check", "status_reason": "stale_or_delisted"}

    path = [breakout, *series.between(breakout, evaluated_to)]
    closes = [series.close(day) for day in path]
    highs = [series.bars[day][0] for day in path[1:]] or [entry]
    lows = [series.bars[day][1] for day in path[1:]] or [entry]
    peak, drawdown = entry, 0.0
    for close in closes:
        peak = max(peak, close)
        drawdown = min(drawdown, close / peak - 1)
    final_close = series.close(exit_day) if exit_day else series.close(series.last)
    final_return = final_close / entry - 1

    checkpoints = {}
    for weeks in CHECKPOINT_WEEKS:
        target = breakout + timedelta(weeks=weeks)
        session = last_session_on_or_before(calendar, breakout, target)
        if session is None:
            later = series.between(target, None)
            session = series.close_on_or_before(target)[0] if later else None
        observed = session is not None and session in series.bars and not check_gaps(breakout, session)
        checkpoints[f"{weeks}w"] = _pct(series.close(session) / entry - 1) if observed else None

    def excess(ticker, start, finish, own):
        bench = benchmarks.get(ticker) if ticker else None
        if not bench:
            return None
        _, first = bench.close_on_or_before(start)
        last_day, last = bench.close_on_or_before(finish)
        if first is None or last is None or last_day < start:
            return None
        return _pct(own - (last / first - 1))

    stopped = reason == "stop_loss"
    status = "stopped" if stopped else "expired" if exit_day else "holding"
    finish = exit_day or series.last
    result.update(
        status=status,
        exit_date=exit_day.isoformat() if exit_day else None,
        exit_price=final_close if exit_day else None,
        exit_reason=reason,
        stopped=stopped,
        holding_sessions=len(path) - 1,
        holding_days=(finish - breakout).days,
        returns=checkpoints,
        final_return_pct=_pct(final_return),
        unstopped_13w_return_pct=checkpoints["13w"],
        max_gain_close_pct=_pct(max(closes) / entry - 1),
        max_gain_high_pct=_pct(max(highs) / entry - 1),
        max_adverse_close_pct=_pct(min(closes) / entry - 1),
        max_adverse_low_pct=_pct(min(lows) / entry - 1),
        max_drawdown_close_pct=_pct(drawdown),
        reached_20pct_close=max(closes) / entry - 1 >= 0.2 - EPSILON,
        market_excess_pct=excess(record.get("market_benchmark"), breakout, finish, final_return),
        sector_excess_pct=excess(record.get("sector_benchmark"), breakout, finish, final_return),
        market_excess_13w_pct=None if checkpoints["13w"] is None else excess(
            record.get("market_benchmark"), breakout, last_session_on_or_before(calendar, breakout, end) or end,
            checkpoints["13w"] / 100),
        evaluation_complete=bool(exit_day) and checkpoints["13w"] is not None,
    )
    return result


# ---------------------------------------------------------------------------
# Ledger update


def empty_ledger():
    return {"schema": SCHEMA, "updated_at": None, "last_snapshot": None,
            "backfill": {"status": "pending"}, "opportunities": {}}


def register(ledger, catalog, snapshot_id, *, source, now):
    """Add new study-candidate bases from one published catalog."""
    as_of = catalog["as_of"]
    version = logic_version(as_of)
    added, seen = 0, set()
    rows = sorted(catalog.get("rows", ()), key=lambda row: row.get("scope") != "operating")
    for row in rows:
        if not is_tracked_candidate(row):
            continue
        # A venue transfer continues the record of the first listing.
        listing = row.get("previous_listing") or asset_id(row)
        peak = _day(row.get("study_peak_date"))
        resistance = _number(row.get("study_breakout_price"))
        close = _number(row.get("close"))
        data_date = _day(row.get("last_daily_date"))
        if peak is None or resistance is None or close is None or data_date is None or listing in seen:
            continue
        seen.add(listing)
        base_id, opportunity_id = opportunity_ids(listing, peak.isoformat())
        existing = ledger["opportunities"].get(opportunity_id)
        if existing:
            if _moment(as_of) < _moment(existing["selected_at"]) and not existing.get("tracking", {}).get("evaluation_complete"):
                # An earlier retained record of the same base is the actual first selection.
                existing.update(selected_at=as_of, selected_snapshot=snapshot_id, data_date=data_date.isoformat(),
                                resistance_price=resistance, reference_close=close,
                                selection_gap_pct=_number(row.get("study_breakout_gap_pct")),
                                ret26_pct=_number(row.get("ret26_pct")), stage_label=row.get("stage_label"),
                                logic_version=version, source_commit=catalog.get("source_commit"),
                                registration_source=source)
            if _moment(as_of) > _moment(existing["last_candidate_at"]):
                existing["last_candidate_at"] = as_of
            if snapshot_id not in (existing.get("selected_snapshot"), existing.get("last_candidate_snapshot")):
                # A re-run of the same snapshot is not another observation.
                existing["candidate_snapshots"] = existing.get("candidate_snapshots", 1) + 1
                existing["last_candidate_snapshot"] = snapshot_id
            continue
        ledger["opportunities"][opportunity_id] = {
            "opportunity_id": opportunity_id, "base_id": base_id, "asset_id": listing, "row_id": row.get("id"),
            "scope": row.get("scope"), "symbol": row.get("symbol"), "name": row.get("display_name") or row.get("name"),
            "exchange": row.get("exchange"), "market": row.get("market"), "currency": row.get("currency"),
            "calendar": calendar_name(row),
            "selected_at": as_of, "selected_snapshot": snapshot_id, "data_date": data_date.isoformat(),
            "resistance_peak_week": peak.isoformat(), "resistance_price": resistance, "reference_close": close,
            "selection_gap_pct": _number(row.get("study_breakout_gap_pct")), "ret26_pct": _number(row.get("ret26_pct")),
            "stage_label": row.get("stage_label"), "market_benchmark": row.get("market_benchmark") or None,
            "sector_benchmark": row.get("suggested_sector_benchmark") or row.get("sector_benchmark") or None,
            "logic_version": version, "source_commit": catalog.get("source_commit"),
            "registration_source": source, "registered_at": now, "last_candidate_at": as_of,
            "candidate_snapshots": 1, "tracking": {"status": "not_broken"},
        }
        added += 1
    return added


def series_index(catalog, bars, as_of):
    """Daily series by row ID plus benchmark series by ticker (operating first)."""
    by_id, by_symbol = {}, {}
    # Ended listings are no longer candidates, but open records keep their final prices.
    rows = sorted([*catalog["rows"], *catalog.get("ended_listings", ())], key=lambda row: row.get("scope") != "operating")
    for row in rows:
        saved = bars.get(row.get("id"))
        if not saved:
            continue
        series = Series(saved.get("daily"), as_of)
        if series:
            by_id[row["id"]] = series
            by_symbol.setdefault(str(row.get("symbol")), series)
    return by_id, by_symbol


def track(ledger, catalog, bars, now):
    """Recompute open opportunities; frozen results are never rewritten."""
    as_of = _day(catalog["as_of"])
    by_id, by_symbol = series_index(catalog, bars, as_of)
    by_listing = {}
    for record in ledger["opportunities"].values():
        by_listing.setdefault(record["asset_id"], []).append(record)
    counts = {"evaluated": 0, "frozen": 0, "errors": 0}
    for records in by_listing.values():
        records.sort(key=lambda record: (record["data_date"], record["selected_at"]))
        for index, record in enumerate(records):
            state = record.get("tracking") or {}
            if state.get("evaluation_complete") or state.get("status") in CLOSED_WITHOUT_BREAKOUT:
                counts["frozen"] += 1
                continue
            newer = [r for r in records[index + 1:] if r["data_date"] > record["data_date"]]
            try:
                series = by_id.get(record["row_id"])
                if series is None:
                    missing = state.get("history_missing_since") or now
                    record["tracking"] = {**state, "history_missing_since": missing}
                    if (datetime.fromisoformat(now) - datetime.fromisoformat(missing)).days >= 7:
                        record["tracking"].update(status="data_check", status_reason="history_unavailable")
                    continue
                benchmarks = {ticker: by_symbol[ticker]
                              for ticker in (record.get("market_benchmark"), record.get("sector_benchmark"))
                              if ticker and ticker in by_symbol}
                result = evaluate(record, series, as_of, calendar=record.get("calendar"), benchmarks=benchmarks,
                                  scan_until=_day(newer[0]["data_date"]) if newer else None,
                                  # A breakout already recorded is never re-judged by the watch period.
                                  watch_deadline=not state.get("breakout_date"))
            except (ArithmeticError, KeyError, TypeError, ValueError) as error:
                # One malformed record never stops the rest of the ledger.
                counts["errors"] += 1
                record["tracking"] = {**state, "status": "data_check", "status_reason": f"error:{type(error).__name__}"}
                continue
            counts["evaluated"] += 1
            detected = state.get("breakout_detected_at")
            if result.get("breakout_date"):
                if state.get("breakout_date") == result["breakout_date"] and detected:
                    result["breakout_detected_at"] = detected
                else:
                    result["breakout_detected_at"] = now
            if state.get("exit_date") and state.get("status") in FINAL and result.get("exit_date") != state["exit_date"]:
                # A confirmed exit is preserved; a later price revision is flagged, not applied.
                record["tracking"] = {**state, "revision_conflict": True,
                                      "unstopped_13w_return_pct": result.get("unstopped_13w_return_pct"),
                                      "returns": result.get("returns", state.get("returns"))}
                if result.get("returns", {}).get("13w") is not None:
                    record["tracking"]["evaluation_complete"] = True
                continue
            record["tracking"] = result
    return counts


def summarize(ledger):
    statuses = {}
    for record in ledger["opportunities"].values():
        status = record["tracking"].get("status", "not_broken")
        statuses[status] = statuses.get(status, 0) + 1
    total = sum(statuses.values())
    if total != len(ledger["opportunities"]):  # pragma: no cover - every record has exactly one status
        raise ValueError("Status counts do not add up to the record count")
    return {"opportunities": len(ledger["opportunities"]), "status_total": total,
            "statuses": dict(sorted(statuses.items()))}


def records_csv(ledger):
    """Flat CSV export (one row per opportunity) for portability."""
    import csv
    import io
    fields = ("opportunity_id", "base_id", "asset_id", "symbol", "name", "market", "exchange", "currency",
              "selected_at", "data_date", "resistance_peak_week", "resistance_price", "ret26_pct", "stage_label",
              "market_benchmark", "sector_benchmark", "logic_version", "source_commit", "registration_source")
    tracking = ("status", "status_reason", "breakout_date", "breakout_detected_at", "entry_price",
                "valuation_date", "current_price", "holding_sessions", "holding_days", "final_return_pct",
                "unstopped_13w_return_pct", "max_gain_close_pct", "max_gain_high_pct", "max_adverse_close_pct",
                "max_adverse_low_pct", "max_drawdown_close_pct", "reached_20pct_close", "market_excess_pct",
                "sector_excess_pct", "stopped", "exit_date", "exit_price", "exit_reason", "evaluation_complete")
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow([*fields, *tracking, *(f"return_{weeks}w_pct" for weeks in CHECKPOINT_WEEKS)])
    for key in sorted(ledger["opportunities"]):
        record = ledger["opportunities"][key]
        state = record["tracking"]
        writer.writerow([*(record.get(name) for name in fields), *(state.get(name) for name in tracking),
                         *((state.get("returns") or {}).get(f"{weeks}w") for weeks in CHECKPOINT_WEEKS)])
    return output.getvalue()


def encode(ledger):
    return compress(json.dumps(ledger, ensure_ascii=False, sort_keys=True, allow_nan=False,
                               separators=(",", ":")).encode(), mtime=0)


def decode(payload):
    ledger = json.loads(decompress(payload))
    if ledger.get("schema") != SCHEMA:
        raise ValueError("Unknown study tracking schema")
    return ledger


# ---------------------------------------------------------------------------
# Bundle and Site I/O


def read_bundle(path):
    """Catalog and daily bars of a written snapshot bundle."""
    manifest = json.loads((path / "manifest.json").read_text(encoding="utf-8"))
    catalog = json.loads(decompress((path / "catalog.json.gz").read_bytes()))
    bars = {}
    for file in manifest["files"]:
        if file["name"].startswith("bars-"):
            bars.update(json.loads(decompress((path / file["name"]).read_bytes())))
    return manifest["id"], catalog, bars


class SiteTrackingStore:
    """Owner-private ledger and retained published catalogs on the Site writer API."""

    def __init__(self, credentials):
        from sites.upload import writer_config
        import requests
        self.requests = requests
        self.origin, self.headers = writer_config(credentials)

    def _get(self, path, *, timeout=40):
        return self.requests.get(self.origin + path, headers=self.headers, timeout=(8, timeout),
                                 allow_redirects=False)

    def load(self):
        response = self._get("/api/ingest/tracking-source/" + LEDGER_KEY)
        if response.status_code == 404 and response.json() == {"missing": True}:
            return None, None
        if response.status_code == 400:
            raise LookupError("The Site Worker does not accept the tracking path yet")
        if response.status_code != 200 or not response.headers.get("ETag"):
            raise RuntimeError(f"Tracking ledger read failed (HTTP {response.status_code})")
        return decode(response.content), response.headers["ETag"]

    def save(self, payload, previous):
        condition = {"If-Match": previous} if previous else {"If-None-Match": "*"}
        response = self.requests.put(
            self.origin + "/api/ingest/tracking-source/" + LEDGER_KEY, data=payload, timeout=(8, 40),
            allow_redirects=False, headers={**self.headers, **condition, "X-Radar-SHA256": sha256(payload).hexdigest()})
        if response.status_code != 200 or response.json() != {"stored": True}:
            raise RuntimeError(f"Tracking ledger write failed (HTTP {response.status_code})")

    def generations(self, after=None):
        """Published snapshot IDs retained on the Site, oldest first."""
        ids, cursor = [], None
        while True:
            query = "?" + "&".join(f"{k}={v}" for k, v in (("after", after), ("cursor", cursor)) if v)
            response = self._get("/api/ingest/snapshots" + (query if query != "?" else ""))
            if response.status_code != 200:
                raise LookupError(f"Retained snapshot list unavailable (HTTP {response.status_code})")
            page = response.json()
            ids.extend(page["ids"])
            cursor = page.get("cursor")
            if not cursor:
                return sorted(ids)

    def catalog(self, generation):
        response = self._get(f"/api/ingest/{generation}/catalog.json.gz", timeout=60)
        if response.status_code == 404:
            return None
        if response.status_code != 200:
            raise RuntimeError(f"Retained catalog read failed (HTTP {response.status_code})")
        return json.loads(decompress(response.content))


def backfill(ledger, store, current_id, now, *, budget_seconds=240, max_generations=60):
    """Register candidates from catalogs that were actually published earlier.

    Retained catalogs are the record of what the Site showed at that time;
    nothing is recomputed with the current rule or later prices.
    """
    state = ledger.setdefault("backfill", {"status": "pending"})
    if state.get("status") in {"complete", "unavailable"}:
        return state
    started = time.monotonic()
    try:
        pending = [gid for gid in store.generations(state.get("cursor")) if gid < current_id]
    except LookupError as error:
        state.update(status="unavailable", note=str(error), checked_at=now)
        return state
    state.setdefault("processed", 0)
    state.setdefault("restored", 0)
    state.setdefault("unreadable", 0)
    state["status"] = "running"
    finished = True
    for index, generation in enumerate(pending):
        if index >= max_generations or time.monotonic() - started > budget_seconds:
            finished = False
            break
        catalog = store.catalog(generation)
        if catalog is None or not isinstance(catalog.get("rows"), list):
            state["unreadable"] += 1
        else:
            state.setdefault("first_generation", generation)
            state["restored"] += register(ledger, catalog, generation, source="retained_snapshot", now=now)
        state["processed"] += 1
        state["cursor"] = generation
    if finished:
        state["status"] = "complete"
    state["checked_at"] = now
    return state


def update(ledger, bundle, now, *, store=None):
    snapshot_id, catalog, bars = read_bundle(bundle)
    ledger = ledger or empty_ledger()
    if store is not None:
        backfill(ledger, store, snapshot_id, now)
    added = register(ledger, catalog, snapshot_id, source="live", now=now)
    counts = track(ledger, catalog, bars, now)
    ledger.update(updated_at=now, last_snapshot={"id": snapshot_id, "as_of": catalog["as_of"],
                                                 "source_commit": catalog.get("source_commit")})
    return ledger, {"added": added, **counts, **summarize(ledger)}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    location = parser.add_mutually_exclusive_group(required=True)
    location.add_argument("--site", action="store_true", help="Read and write the ledger on the private Site")
    location.add_argument("--ledger", type=Path, help="Local ledger file (.json.gz) for checks")
    parser.add_argument("--csv", type=Path, help="Also write a flat CSV export")
    args = parser.parse_args()
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    store, etag, ledger = None, None, None
    if args.site:
        store = SiteTrackingStore(os.environ)
        try:
            ledger, etag = store.load()
        except LookupError as error:
            # The Worker release that adds the private path follows the merge.
            print(f"::warning::Study tracking skipped: {error}")
            return 0
    elif args.ledger.exists():
        ledger = decode(args.ledger.read_bytes())
    ledger, report = update(ledger, args.bundle, now, store=store)
    payload = encode(ledger)
    if args.site:
        store.save(payload, etag)
    else:
        args.ledger.write_bytes(payload)
    if args.csv:
        args.csv.write_text(records_csv(ledger), encoding="utf-8")
    # Counts only: the public Actions log never lists private listings.
    print(json.dumps({**report, "backfill": {k: v for k, v in ledger["backfill"].items() if k != "cursor"}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
