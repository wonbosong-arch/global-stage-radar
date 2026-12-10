"""Import the official CSI 800/HSCI roster and collect KIS adjusted closes privately.

Actions (environment CHINA_STOCK_ACTION, one at a time):
  import        download the official lists, verify KIS masters and save the roster
  1..N          initial history for one bounded batch; reruns skip completed sessions
  enable        add stored histories to the 18:30 Mainland/Hong Kong collection
  disable       stop the scheduled stock refresh only
  (empty)       scheduled refresh of admitted histories, oldest first, within a time budget
Logs contain counts and status categories only.
"""
from collections import Counter
from datetime import datetime
from gzip import compress
import json
import os
from time import monotonic
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from automation.check_scheduled_daily_prices import write_step_outputs
from candidate_refresh_state import classify_failure, validate_prices
from china_stock_universe import (
    BATCH_SIZE, CONNECT_LISTS, CSI800, CSI_CONS, HK_SECTOR_SERIES, HSCI, HSI_COUNT, HSI_DOWNLOAD,
    HSI_REPORTS, KIS_MASTERS, MAINLAND_SECTOR_INDEXES, PRICE_FILES, ROSTER, RosterError, build_roster,
    collectable, keep_verified_connect, master_symbols, parse_connect_list, parse_csi_constituents, parse_hsi_constituents,
    read_prices, read_roster, roster_summary, source_digest, stock_history,
)
from japan_sector_research import japan_price_pages
from kis_provider import KISError, KISOverseasPrices
from market_data import PRICE_COLUMNS
from refresh_china_hong_kong_prices import target_sessions
from sites.china_store import SiteChinaStore

HEADERS = {"User-Agent": "Mozilla/5.0 (research collector)"}
BACKFILL_PAGES = 3
SCHEDULED_SECONDS = 1800
BATCH_SECONDS = 1500
FLUSH_EVERY = 100


def _download(url, **params):
    response = requests.get(url, params=params or None, headers=HEADERS, timeout=60, allow_redirects=False)
    if response.status_code != 200 or not response.content:
        raise RosterError(f"Official source unavailable (HTTP {response.status_code})")
    return response.content


def hsi_report(series):
    reports = json.loads(_download(HSI_REPORTS.format(series=series)))
    entries = [entry for group in reports for report in group["reportList"]
               if report["reportType"] == "con-pdf-1" for entry in report["reportDate"]]
    if not entries:
        raise RosterError("Hang Seng constituent report missing")
    latest = max(entries, key=lambda entry: entry["date"])
    payload = _download(HSI_DOWNLOAD, resource=latest["url"])
    return latest["date"], payload


def prepare(store, today):
    """Download official evidence, verify KIS masters and save the private roster."""
    payload, previous = store.get(ROSTER, missing_ok=True)
    existing = read_roster(payload, today)
    sources = {}

    def fetch(name, url, **params):
        content = _download(url, **params)
        sources[name] = source_digest(content)
        return content

    csi = parse_csi_constituents(fetch("csi800", CSI_CONS.format(code=CSI800)))
    connect = {exchange: parse_connect_list(fetch("connect_" + exchange.lower(), url))
               for exchange, url in CONNECT_LISTS.items()}
    hsci_date, hsci_pdf = hsi_report(HSCI)
    sources["hsci"] = source_digest(hsci_pdf)
    hsci = (hsci_date, parse_hsi_constituents(hsci_pdf))
    count = json.loads(_download(HSI_COUNT.format(series=HSCI)))["data"]["numOfConsList"][0]["count"]
    sectors = {}
    for index in sorted(set(MAINLAND_SECTOR_INDEXES.values())):
        try:
            as_of, held = parse_csi_constituents(fetch("csi_" + index.lower(), CSI_CONS.format(code=index)),
                                                 other_venues_ok=True)
        except RosterError as error:
            raise RosterError(f"CSI index {index}: {error}") from error
        sectors[index] = (as_of, set(held))
    for series in sorted(set(HK_SECTOR_SERIES.values())):
        as_of, report = hsi_report(series)
        sources["hsi_" + series] = source_digest(report)
        sectors[series] = (as_of, {("HKS", code) for code in parse_hsi_constituents(report)})
    symbols = {"SHS": set(), "SZS": set(), "HKS": set(hsci[1])}
    for exchange, symbol in csi[1]:
        symbols.setdefault(exchange, set()).add(symbol)
    masters, kinds = {}, {}
    for exchange, url in KIS_MASTERS.items():
        masters[exchange], kinds[exchange] = master_symbols(exchange, fetch("kis_" + exchange.lower(), url),
                                                            symbols[exchange])
    roster = build_roster(csi=csi, connect=connect, hsci=hsci, hsci_count=count, sectors=sectors,
                          masters=masters, sources=sources, today=today)
    if existing and roster["as_of"]["csi800"] < existing["as_of"]["csi800"]:
        raise RosterError("Official CSI 800 list is older than the saved roster")
    if existing:
        roster["scheduled"] = existing["scheduled"]
    kept_connect = keep_verified_connect(roster, existing)
    if kept_connect:
        print("::warning::HKEX Stock Connect lists dropped many buyable listings; the last verified lists were kept.")
    summary = roster_summary(roster)
    summary["connect_previous_list_kept"] = kept_connect
    summary["hsci_report_vs_live_count"] = [roster["official_counts"]["HSCI"], roster.get("hsci_live_count")]
    summary["kis_master_kind_codes"] = {exchange: dict(counter) for exchange, counter in kinds.items()}
    print(json.dumps(summary, sort_keys=True))
    supported = summary["mainland"]["kis_supported"] + summary["hong_kong"]["kis_supported"]
    if supported < 0.8 * len(roster["members"]):
        raise RosterError("KIS master matched fewer than 80% of official listings; roster not saved")
    if roster != existing:
        store.put(ROSTER, json.dumps(roster).encode(), previous=previous)


def set_schedule(store, today, enabled):
    payload, previous = store.get(ROSTER)
    roster = read_roster(payload, today)
    if roster["scheduled"] != enabled:
        roster["scheduled"] = enabled
        store.put(ROSTER, json.dumps(roster).encode(), previous=previous)
    print(json.dumps({"scheduled_collection_enabled": enabled}))


class Shards:
    """Private per-venue price files with conditional writes and periodic flushes."""

    def __init__(self, store, today):
        self.store, self.today = store, today
        self.frames, self.etags, self.updates = {}, {}, {}
        self.written = 0

    def load(self, exchange):
        if exchange not in self.frames:
            payload, etag = self.store.get(PRICE_FILES[exchange], missing_ok=True)
            self.frames[exchange] = read_prices(payload, exchange, self.today)
            self.etags[exchange] = etag
            self.updates[exchange] = {}
        return self.frames[exchange]

    def update(self, exchange, symbol, history):
        self.updates[exchange][symbol] = history
        if len(self.updates[exchange]) >= FLUSH_EVERY:
            self.flush(exchange)

    def flush(self, exchange=None):
        for venue in [exchange] if exchange else list(self.updates):
            updates = self.updates[venue]
            if not updates:
                continue
            saved = self.frames[venue]
            combined = pd.concat([saved.loc[~saved.symbol.isin(updates)], *updates.values()], ignore_index=True)
            combined = combined.loc[:, list(PRICE_COLUMNS)].sort_values(["symbol", "date"])
            output = compress(combined.to_csv(index=False).encode(), mtime=0)
            read_prices(output, venue, self.today)
            self.store.put(PRICE_FILES[venue], output, previous=self.etags[venue])
            self.written += len(updates)
            # Re-read so the next conditional write uses the stored version.
            payload, self.etags[venue] = self.store.get(PRICE_FILES[venue])
            self.frames[venue] = read_prices(payload, venue, self.today)
            self.updates[venue] = {}


def _normalized(fresh, symbol, target):
    checked = validate_prices(fresh, symbol)
    return checked.loc[checked.date.le(target)].sort_values("date").reset_index(drop=True)


def refresh(store, roster, now, targets, *, batch=0, deadline, client_factory=KISOverseasPrices):
    """Collect missing completed sessions. Returns (outcome counts, histories written)."""
    today = now.astimezone(ZoneInfo("Asia/Shanghai")).date()
    targets = {**targets, **({"SZS": targets["SHS"]} if "SHS" in targets else {})}
    members = collectable(roster)
    if batch:
        offset = (batch - 1) * BATCH_SIZE
        if offset < 0 or offset >= len(members):
            raise ValueError("Invalid China stock backfill batch")
        members = members[offset:offset + BATCH_SIZE]
    shards = Shards(store, today)
    latest = {}
    for exchange in sorted({row["exchange"] for row in members} & targets.keys()):
        frame = shards.load(exchange)
        latest.update({(exchange, symbol): dates.max() for symbol, dates in frame.groupby("symbol").date})
    pending = sorted(
        ((row["exchange"], row["symbol"]) for row in members if row["exchange"] in targets
         and ((row["exchange"], row["symbol"]) in latest or batch)
         and latest.get((row["exchange"], row["symbol"]), "") < targets[row["exchange"]].date().isoformat()),
        key=lambda key: (latest.get(key, ""), key),
    )
    outcome = Counter()
    client = None
    for index, (exchange, symbol) in enumerate(pending):
        if monotonic() >= deadline:
            outcome["time_budget_deferred"] += len(pending) - index
            break
        target = targets[exchange].date().isoformat()
        saved = shards.frames[exchange]
        old = saved.loc[saved.symbol.eq(symbol)].sort_values("date").reset_index(drop=True)
        pages = japan_price_pages(latest.get((exchange, symbol), ""), target)
        if client is None:
            client = client_factory()

        def fetch(page_count):
            return _normalized(client.daily_bars(symbol, exchange=exchange, end_date=target.replace("-", ""),
                                                 max_pages=page_count), symbol, target)
        try:
            fresh = fetch(pages)
            if fresh.empty:
                outcome["empty_response"] += 1
                continue
            history, changed = fresh, True
            if not old.empty:
                common = old.merge(fresh, on="date", suffixes=("_saved", "_new"))
                if common.empty:
                    outcome["retained_no_price_overlap"] += 1
                    continue
                if (common.close_saved - common.close_new).abs().gt(1e-6 * common.close_saved.abs()).any():
                    # KIS restated adjusted history (dividend or split). Splicing two
                    # adjustment bases is invalid, so the complete fresh window replaces it.
                    history = fetch(BACKFILL_PAGES) if pages < BACKFILL_PAGES else fresh
                    outcome["restated_adjusted_history"] += 1
                else:
                    added = fresh.loc[fresh.date.gt(old.date.max())]
                    history, changed = pd.concat([old, added], ignore_index=True), not added.empty
        except KISError as error:
            category = classify_failure(error)
            outcome[category] += 1
            if category in {"authentication_failed", "rate_limited"}:
                outcome["not_attempted"] += len(pending) - index - 1
                break
            continue
        except (ValueError, KeyError, TypeError, AttributeError):
            outcome["invalid_history"] += 1
            continue
        checked = stock_history(history, exchange, today, target)
        if checked is None:
            outcome["invalid_history"] += 1
            continue
        if checked[2] < target:
            outcome["missing_completed_session"] += 1
        if changed:
            shards.update(exchange, symbol, history.loc[:, list(PRICE_COLUMNS)])
    shards.flush()
    return outcome, shards.written


def main():
    started = monotonic()
    action = os.environ.get("CHINA_STOCK_ACTION", "").strip()
    try:
        now = datetime.now(ZoneInfo("Asia/Seoul"))
        store = SiteChinaStore(os.environ)
        if action == "import":
            prepare(store, now.date())
            return 0
        if action in {"enable", "disable"}:
            set_schedule(store, now.date(), action == "enable")
            return 0
        if action and not action.isdecimal():
            raise ValueError("Invalid China stock action")
        batch = int(action or 0)
        # Before the Sites Worker allows the stock paths, the scheduled job is a no-op.
        roster = read_roster(store.get(ROSTER, missing_ok=True, legacy_path_ok=not batch)[0], now.date())
        if roster is None:
            if batch:
                raise ValueError("China stock roster has not been prepared")
            return 0
        if not batch and not roster["scheduled"]:
            return 0
        scheduled = os.environ.get("SCHEDULED_AT", "")
        targets = target_sessions(now, scheduled)
        budget = BATCH_SECONDS if batch else SCHEDULED_SECONDS
        outcome, written = refresh(store, roster, now, targets, batch=batch, deadline=started + budget)
    except RosterError as error:
        print(f"::error::{error}")
        return 1
    except Exception as error:
        print(f"::error::Private China stock operation failed ({type(error).__name__})")
        return 1
    print(json.dumps({
        "sessions": {exchange: str(target.date()) for exchange, target in targets.items()},
        "batch": batch, "histories_written": written, "outcomes": outcome,
        "elapsed_seconds": round(monotonic() - started, 1),
    }, sort_keys=True))
    if not batch:
        write_step_outputs(changed="true" if written else "false",
                           incomplete="true" if sum(outcome.values()) - outcome["restated_adjusted_history"] else "false")
    if outcome["authentication_failed"]:
        print("::error::KIS authentication failed during China stock collection.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
