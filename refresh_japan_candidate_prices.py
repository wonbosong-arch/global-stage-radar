"""Fetch Japan-listed sector/theme ETF candidates in an isolated research snapshot.

This observes route/data availability only. It never activates candidates or writes
to the active monitoring-universe price snapshot.
"""
from __future__ import annotations

from collections import Counter
from gzip import compress
from io import BytesIO
import json
import os
import re
import sys
from time import monotonic
from datetime import datetime, timezone

import exchange_calendars as xcals
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from automation.check_scheduled_daily_prices import write_step_outputs
from candidate_refresh_state import classify_failure
from data_providers import KISUSProvider
from japan_sector_research import (
    JAPAN_PRIVATE_INPUT, JAPAN_PRIVATE_RESEARCH_ETFS, append_japan_prices, japan_price_pages,
    japan_etf_history, overlay_private_japan_prices, read_private_japan_prices,
)
from japan_stock_research import (
    BACKFILL_PAGES, JAPAN_STOCK_INPUT, JAPAN_STOCKS, approved_symbols, fetch_master_symbols, history_evidence,
)
from japan_topix500 import (
    BATCH_SIZE, JPX_FILE, RosterError, TOPIX_PRICES, TOPIX_ROSTER, build_roster, merge_stock_prices, read_roster,
    read_topix_prices, sector_mapping, stored_roster,
)
from market_data import completed_bar_cutoff_date, scheduled_session_date
from kis_provider import KISError, KISOverseasPrices
from sites.china_store import SiteInputStore

ROOT = Path(__file__).resolve().parent
PRICES_PATH = ROOT / "data" / "japan_candidate_prices.csv"
STATUS_PATH = ROOT / "data" / "japan_candidate_prices_status.json"
CANDIDATES = {
    "221A": "Japan semiconductor sector ETF",
    "2626": "Japan digital innovation theme ETF",
    "2638": "Japan robotics and AI theme ETF",
    "2639": "Japan biotechnology and medtech theme ETF",
    "2645": "Japan leisure and entertainment theme ETF",
    "2854": "Japan technology leaders theme ETF",
}
# TOPIX benchmark is included in the isolated snapshot so candidate relative
# strength can be computed without depending on the active daily snapshot file.
BENCHMARKS = {"1306": "Japan TOPIX market benchmark"}
HISTORY_PAGES = 3
TOPIX_FIRST_PASS_SECONDS = 500
TOPIX_RESUME_SECONDS = 350
# A scheduled close saves after this many new histories, so a stopped runner keeps its progress.
TOPIX_CHECKPOINT = 50
# Outcomes another bounded run of the same slot can resolve. Everything else is a hold.
TOPIX_RETRYABLE = frozenset({
    "time_budget_deferred", "not_attempted", "rate_limited", "temporary_server_error",
    "empty_response", "missing_completed_session", "token_unavailable",
})
# Neither a hold nor a reason to skip the symbol when the same slot runs again.
TOPIX_NOT_HELD = TOPIX_RETRYABLE | {"authentication_failed", "restated_adjusted_history", "history_ready"}
# Token issuance failures which say nothing about the credentials.
TRANSIENT_TOKEN_FAILURE = re.compile(
    r"token request failed(?:: (?:network error \((?:connect_timeout|read_timeout|dns|connection|proxy)\)"
    r"|(?:shared )?refresh (?:temporarily deferred|is in cooldown)"
    r"|shared store (?:read|write) unavailable)| \(HTTP 5\d\d)"
)
COLUMNS = ["date", "symbol", "open", "high", "low", "close", "volume"]


def refresh_private(store, now, cutoff, target, existing, *, client_factory=KISOverseasPrices):
    payload, previous = store.get(JAPAN_PRIVATE_INPUT, missing_ok=True)
    private = read_private_japan_prices(payload, now.date(), cutoff)
    seed = existing.loc[existing.symbol.isin(JAPAN_PRIVATE_RESEARCH_ETFS)]
    saved = overlay_private_japan_prices(seed, private)
    changed = set(saved.symbol) != set(private.symbol)
    pending = []
    frames = []
    client = None
    for symbol in JAPAN_PRIVATE_RESEARCH_ETFS:
        history = saved.loc[saved.symbol.eq(symbol)]
        latest = history.date.max() if not history.empty else ""
        if latest < target:
            if client is None:
                client = client_factory()
            try:
                fresh = client.daily_bars(symbol, exchange="TSE", end_date=target.replace("-", ""),
                                          max_pages=japan_price_pages(latest, target))
            except KISError as error:
                if classify_failure(error) in {"authentication_failed", "validation_error"}:
                    raise
                fresh = pd.DataFrame()
            history = append_japan_prices(history, fresh, symbol, now.date(), target)
            if history.empty or history.date.max() < target:
                pending.append(symbol)
            changed |= not history.empty and history.date.max() > latest
        frames.append(history)
    if changed:
        combined = pd.concat(frames, ignore_index=True).loc[:, COLUMNS]
        output = combined.to_csv(index=False).encode()
        read_private_japan_prices(output, now.date(), cutoff)
        store.put(JAPAN_PRIVATE_INPUT, output, previous=previous)
    return pending


def topix_failure(error):
    if TRANSIENT_TOKEN_FAILURE.search(str(error)):
        return "token_unavailable"
    return classify_failure(error)


def refresh_private_stocks(store, now, cutoff, target, symbols, *,
                           client_factory=KISOverseasPrices, master_loader=fetch_master_symbols,
                           topix=False, legacy=None, deadline=None, admitted_only=False, audit=None, refusals=None,
                           held=None, on_holds=None):
    key = TOPIX_PRICES if topix else JAPAN_STOCK_INPUT
    payload, previous = store.get(key, missing_ok=True)
    if topix:
        saved = read_topix_prices(payload, now.date(), cutoff)
    else:
        saved = read_private_japan_prices(payload, now.date(), cutoff, symbols=JAPAN_STOCKS)
    available = merge_stock_prices(saved, legacy) if legacy is not None else saved
    histories = {symbol: series for symbol, series in available.groupby("symbol", sort=False)}
    latest = {symbol: series.date.max() for symbol, series in histories.items()}
    pending = sorted(
        (symbol for symbol in symbols if (symbol in latest or not admitted_only)
         and latest.get(symbol, "") < target),
        key=lambda symbol: latest.get(symbol, ""),
    )
    # Holds already found for this slot are reported again without another request.
    results = {symbol: held[symbol] for symbol in pending if symbol in held} if held else {}
    pending = [symbol for symbol in pending if symbol not in results]
    if not pending:
        return results
    # Saved histories already passed the master gate at admission.
    master = master_loader() if any(symbol not in latest for symbol in pending) else set()
    updates = {}
    client = None

    def commit():
        nonlocal saved
        combined = pd.concat([saved.loc[~saved.symbol.isin(updates)], *updates.values()], ignore_index=True)
        output = combined.loc[:, COLUMNS].to_csv(index=False).encode()
        if topix:
            output = compress(output, mtime=0)
            saved = read_topix_prices(output, now.date(), cutoff)
        else:
            read_private_japan_prices(output, now.date(), cutoff, symbols=JAPAN_STOCKS)
        store.put(key, output, previous=previous)
        if audit is not None:
            audit["histories_written"] += len(updates)
        updates.clear()
        return output

    def record_holds():
        # A hold with unsaved progress is recorded only after that progress is committed.
        if on_holds is not None:
            on_holds({symbol: status for symbol, status in results.items()
                      if status not in TOPIX_NOT_HELD and symbol not in updates})

    def request_failed(error, index, symbol):
        """Record a failed KIS request; True when no further request should be sent."""
        category = topix_failure(error) if topix else classify_failure(error)
        if not topix and category in {"authentication_failed", "validation_error"}:
            raise error
        results[symbol] = category
        if category not in {"authentication_failed", "rate_limited", "token_unavailable"}:
            return False
        results.update(dict.fromkeys(pending[index + 1:], "not_attempted"))
        return True

    for index, symbol in enumerate(pending):
        record_holds()
        if topix and len(updates) >= TOPIX_CHECKPOINT:
            written = commit()
            stored, previous = store.get(key)
            if stored != written:
                raise RuntimeError("Private TOPIX prices changed during collection")
        if deadline is not None and monotonic() >= deadline:
            results.update(dict.fromkeys(pending[index:], "time_budget_deferred"))
            break
        old = histories.get(symbol, available.iloc[:0])
        if old.empty and symbol not in master:
            results[symbol] = "master_unverified"
            continue
        if client is None:
            try:
                client = client_factory()
            except KISError:
                if not topix:
                    raise
                # Missing credentials or token store settings; another run cannot repair them.
                results[symbol] = "authentication_failed"
                results.update(dict.fromkeys(pending[index + 1:], "not_attempted"))
                break
        try:
            fresh = client.daily_bars(
                symbol, exchange="TSE", end_date=target.replace("-", ""),
                max_pages=japan_price_pages(latest[symbol], target) if symbol in latest else BACKFILL_PAGES,
            )
        except KISError as error:
            if request_failed(error, index, symbol):
                break
            continue
        if fresh.empty:
            results[symbol] = "empty_response"
            continue
        try:
            compared = old.merge(fresh.assign(date=pd.to_datetime(fresh.date).dt.strftime("%Y-%m-%d")),
                                 on="date", suffixes=("_saved", "_new"))
            if topix and not old.empty and compared.empty:
                results[symbol] = "retained_no_price_overlap"
                continue
            if not compared.close_saved.eq(compared.close_new).all():
                why = []
                restated = restated_history(client, old, fresh, symbol, now.date(), target,
                                            japan_price_pages(latest[symbol], target) if symbol in latest else BACKFILL_PAGES, why)
                if restated is not None:
                    # KIS restated adjusted history (dividend or split). Two adjustment bases are
                    # never spliced: the complete fresh window replaces the saved history.
                    updates[symbol] = restated
                    results[symbol] = "restated_adjusted_history"
                    continue
                results[symbol] = "retained_adjustment_conflict"
                if refusals is not None:
                    refusals[why[0] if why else "unknown"] += 1
                if audit is not None:
                    ratios = compared.close_new / compared.close_saved
                    # An approximately constant ratio is a triage clue, not evidence of
                    # a corporate action or permission to splice differently adjusted bars.
                    pattern = "too_few_common_sessions"
                    if len(ratios) >= 5 and ratios.min() > 0:
                        pattern = ("stable_ratio_pattern" if ratios.max() / ratios.min() - 1 <= 0.002
                                   else "varying_ratio_pattern")
                    audit[pattern] += 1
                continue
            combined = append_japan_prices(old, fresh, symbol, now.date(), target)
        except KISError as error:
            # The full adjusted window is a second request with the same failure rules.
            if not topix:
                raise
            if request_failed(error, index, symbol):
                break
            continue
        except (ValueError, KeyError, AttributeError, TypeError):
            if not topix:
                raise
            results[symbol] = "invalid_history"
            continue
        observed = fresh if old.empty and combined.empty else combined
        evidence = history_evidence(japan_etf_history(observed, symbol, now.date(), target), symbol, target)
        if evidence["status"] != "history_ready":
            results[symbol] = evidence["status"]
        # Keep valid incremental progress. Initial admissions need full history.
        if len(combined) > len(old) and (not old.empty or evidence["status"] == "history_ready"):
            updates[symbol] = combined
    if updates:
        commit()
    record_holds()
    return results


def restated_history(client, old, fresh, symbol, as_of_date, target, pages, why=None):
    """The full fresh adjusted window when it can safely replace `old`, else None.

    It must be a valid, history-ready (at least one year) series. Like the China stock
    close, the complete fresh window then replaces the saved history even when it is
    shorter: bars on the old adjustment base are never spliced or kept. `why` (a list)
    receives the reason for a refusal, for count-only audit lines.
    """
    why = [] if why is None else why
    window = fresh if pages >= BACKFILL_PAGES else client.daily_bars(
        symbol, exchange="TSE", end_date=target.replace("-", ""), max_pages=BACKFILL_PAGES)
    if window is None or window.empty:
        why.append("empty_window")
        return None
    window = window.assign(date=pd.to_datetime(window.date).dt.strftime("%Y-%m-%d"))
    try:
        combined = append_japan_prices(old.iloc[:0], window, symbol, as_of_date, target)
        evidence = history_evidence(japan_etf_history(combined, symbol, as_of_date, target), symbol, target)
    except (ValueError, KeyError, AttributeError, TypeError):
        why.append("invalid_window")
        return None
    if evidence["status"] != "history_ready" or combined.empty:
        why.append("window_" + str(evidence["status"]))
        return None
    return combined


def private_target(now):
    cutoff = completed_bar_cutoff_date("TSE", now)
    scheduled = os.environ.get("SCHEDULED_SLOT", "")
    target = (datetime.fromisoformat(scheduled).date().isoformat()
              if scheduled else scheduled_session_date("TSE", now))
    return cutoff, target


def main_private_stocks():
    try:
        symbols = approved_symbols(os.environ.get("JAPAN_STOCK_RESEARCH_SYMBOLS", ""))
        if not symbols:
            return 0
        now = datetime.now(ZoneInfo("Asia/Seoul"))
        cutoff, target = private_target(now)
        if not xcals.get_calendar("XTKS").is_session(target):
            return 0
        if target > cutoff:
            raise ValueError("Japan private collection requires a completed session")
        pending = refresh_private_stocks(SiteInputStore(os.environ, "japan"), now, cutoff, target, symbols)
    except Exception as error:
        print(f"::error::Japan private stock close failed ({type(error).__name__})")
        return 1
    if pending:
        print("::warning::Japan stock review pending: " + json.dumps(pending, sort_keys=True))
    return 0


def prepare_topix(store, today, expected_date):
    """Import a single explicitly dated official list and KIS master match."""
    payload, previous = store.get(TOPIX_ROSTER, missing_ok=True)
    existing = read_roster(payload, today)
    response = requests.get(JPX_FILE, timeout=30, allow_redirects=False)
    if response.status_code != 200:
        raise RosterError(f"Official JPX workbook unavailable (HTTP {response.status_code})")
    frame = pd.read_excel(BytesIO(response.content), dtype=str, engine="openpyxl")
    roster = build_roster(frame, response.content, JPX_FILE, fetch_master_symbols(None), today)
    if roster["as_of"] != expected_date or (existing and roster["as_of"] < existing["as_of"]):
        raise RosterError("Official JPX roster date differs from the requested date")
    if existing and roster["as_of"] == existing["as_of"]:
        roster["scheduled"] = existing["scheduled"]
        if "slot_holds" in existing:
            roster["slot_holds"] = existing["slot_holds"]
    if roster != existing:
        store.put(TOPIX_ROSTER, json.dumps(roster).encode(), previous=previous)
    members = roster["members"]
    print(json.dumps({
        "as_of": roster["as_of"], "members": len(members),
        "size_counts": Counter(row["tier"] for row in members),
        "kis_master_verified": sum(row["kis_master"] for row in members),
        "official_sector_mapped": sum(bool(sector_mapping(row)) for row in members),
    }))


def set_topix_schedule(store, today, enabled):
    payload, previous = store.get(TOPIX_ROSTER)
    roster = read_roster(payload, today)
    if roster["scheduled"] != enabled:
        roster["scheduled"] = enabled
        store.put(TOPIX_ROSTER, json.dumps(roster).encode(), previous=previous)
    print(json.dumps({"jpx_as_of": roster["as_of"], "scheduled_collection_enabled": enabled}))


def refresh_topix(store, now, cutoff, target, batch, deadline):
    roster = stored_roster(store, now.date())
    if roster is None and batch:
        raise ValueError("JPX roster has not been prepared")
    if roster is None or (not batch and not roster["scheduled"]):
        return
    payload, _ = store.get(JAPAN_STOCK_INPUT, missing_ok=True)
    legacy = read_private_japan_prices(payload, now.date(), cutoff, symbols=JAPAN_STOCKS)
    members = roster["members"]
    if batch:
        offset = (batch - 1) * BATCH_SIZE
        if offset < 0 or offset >= len(members):
            raise ValueError("Invalid TOPIX backfill batch")
        members = members[offset:offset + BATCH_SIZE]
    else:
        legacy_setting = os.environ.get("JAPAN_STOCK_RESEARCH_SYMBOLS", "")
        legacy_active = approved_symbols(legacy_setting) if legacy_setting != "disabled" else ()
        members = [row for row in members if row["symbol"] not in legacy_active]
    eligible = {row["symbol"] for row in members if row["kis_master"]}
    reused = eligible.intersection(legacy.symbol) if batch else set()
    audit, refusals = Counter(), Counter()
    client = None

    def get_client():
        nonlocal client
        if client is None:
            client = KISOverseasPrices()
        return client

    options = dict(topix=True, legacy=legacy, master_loader=lambda: eligible,
                   admitted_only=not batch, client_factory=get_client, audit=audit, refusals=refusals)
    if not batch:
        # Kept inside the private roster so a same-slot continuation or retry can read it.
        slot = os.environ.get("SCHEDULED_SLOT") or target
        record = roster.get("slot_holds") or {}
        holds = dict(record.get("holds", {})) if record.get("slot") == slot else {}

        def save_holds(found):
            if all(holds.get(symbol) == status for symbol, status in found.items()):
                return
            holds.update(found)
            payload, previous = store.get(TOPIX_ROSTER)
            current = read_roster(payload, now.date())
            current["slot_holds"] = {"slot": slot, "holds": holds}
            store.put(TOPIX_ROSTER, json.dumps(current).encode(), previous=previous)

        options.update(held=holds, on_holds=save_holds)
    outcome = refresh_private_stocks(store, now, cutoff, target, sorted(eligible - reused),
                                     deadline=deadline, **options)
    deferred = [symbol for symbol, status in outcome.items() if status == "time_budget_deferred"]
    resumed = 0
    if not batch and deferred and monotonic() < deadline + TOPIX_RESUME_SECONDS:
        # The first invocation has already committed its safe progress. The second
        # re-reads storage and attempts only the symbols untouched by the first.
        resumed = len(deferred)
        followup = refresh_private_stocks(store, now, cutoff, target, deferred,
                                          deadline=deadline + TOPIX_RESUME_SECONDS, **options)
        for symbol in deferred:
            del outcome[symbol]
        outcome.update(followup)
    counts = Counter(outcome.values())
    histories_written = audit.pop("histories_written", 0)
    retryable = sum(number for status, number in counts.items() if status in TOPIX_RETRYABLE)
    print(json.dumps({
        "jpx_as_of": roster["as_of"], "session": target, "batch": batch,
        "selected": len(members), "master_unverified": len(members) - len(eligible),
        "reused_legacy": len(reused), "continuation_selected": resumed,
        "histories_written": histories_written, "outcomes": counts, "retryable": retryable,
        "adjustment_conflict_patterns": audit,
        "restatement_refused": refusals,
    }))
    if not batch:
        if histories_written:
            write_step_outputs(changed="true")
        # Authentication failures would repeat, so they never ask for another run.
        if retryable and "authentication_failed" not in counts:
            write_step_outputs(retry="true")
        # Retained adjustment conflicts are known holds: the saved history is protected and
        # reported, but they alone do not make the scheduled close incomplete.
        held = counts.get("retained_adjustment_conflict", 0)
        if sum(counts.values()) - held - counts.get("restated_adjusted_history", 0):
            write_step_outputs(incomplete="true")
            print(f"::warning::TOPIX 500 {target}: {sum(counts.values())} symbol(s) not fully updated; "
                  "validated progress preserved.")
        elif held:
            print(f"::notice::TOPIX 500 {target}: {held} symbol(s) held for adjustment conflict; "
                  "saved history preserved.")
    if "authentication_failed" in outcome.values():
        if batch:
            raise ValueError("KIS authentication failed during TOPIX collection")
        print("::error::KIS authentication failed during TOPIX collection; no continuation attempted.")


def main_topix():
    started = monotonic()
    try:
        now = datetime.now(ZoneInfo("Asia/Seoul"))
        store = SiteInputStore(os.environ, "japan")
        expected_date = os.environ.get("JAPAN_TOPIX500_IMPORT_DATE")
        if expected_date:
            prepare_topix(store, now.date(), expected_date)
            return 0
        action = os.environ.get("JAPAN_TOPIX500_ACTION", "")
        if action in {"enable", "disable"}:
            set_topix_schedule(store, now.date(), action == "enable")
            return 0
        cutoff, target = private_target(now)
        if not xcals.get_calendar("XTKS").is_session(target):
            return 0
        if target > cutoff:
            raise ValueError("Japan private collection requires a completed session")
        if action and action not in {"1", "2", "3", "4", "5", "6", "7"}:
            raise ValueError("Invalid TOPIX action")
        batch = int(action or 0)
        refresh_topix(store, now, cutoff, target, batch, started + (660 if batch else TOPIX_FIRST_PASS_SECONDS))
        if not batch:
            write_step_outputs(finished="true")
    except RosterError as error:
        print(f"::error::{error}")
        return 1
    except Exception as error:
        print(f"::error::Private TOPIX 500 operation failed ({type(error).__name__})")
        return 1
    print(json.dumps({"elapsed_seconds": round(monotonic() - started, 1)}))
    return 0


def main_private():
    now = datetime.now(ZoneInfo("Asia/Seoul"))
    cutoff, target = private_target(now)
    if not xcals.get_calendar("XTKS").is_session(target):
        return 0
    if target > cutoff:
        raise ValueError("Japan private collection requires a completed session")
    existing = pd.read_csv(PRICES_PATH, dtype={"symbol": str})
    try:
        pending = refresh_private(SiteInputStore(os.environ, "japan"), now, cutoff, target, existing)
    except Exception as error:
        # A provider exception may carry an upstream response. Only report its type.
        print(f"::error::Japan private close failed ({type(error).__name__})")
        return 1
    if pending:
        print("::warning::Missing completed Japan ETF prices: " + ", ".join(pending))
    else:
        print(f"Japan private research prices saved through {target}: 2640, 2646")
    return 0


def merge_prices(
    existing: pd.DataFrame,
    fresh: pd.DataFrame,
    as_of_date: str | None = None,
) -> pd.DataFrame:
    """Merge observations, retain history, and reject future-dated bars."""
    frames = [frame for frame in (existing, fresh) if not frame.empty]
    if not frames:
        return pd.DataFrame(columns=COLUMNS)
    combined = pd.concat(frames, ignore_index=True, sort=False)
    combined["symbol"] = combined["symbol"].astype(str).str.strip().str.upper()
    combined["date"] = pd.to_datetime(combined["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    combined = combined.dropna(subset=["date"])
    cutoff = as_of_date or datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat()
    combined = combined[combined["date"] <= cutoff]
    return combined.drop_duplicates(["symbol", "date"], keep="last").sort_values(
        ["symbol", "date"]
    ).reset_index(drop=True)


def main() -> int:
    key = os.environ.get("KIS_APP_KEY", "")
    secret = os.environ.get("KIS_APP_SECRET", "")
    if not key or not secret:
        raise RuntimeError("Set KIS_APP_KEY and KIS_APP_SECRET as GitHub Actions secrets.")

    provider = KISUSProvider(KISOverseasPrices(app_key=key, app_secret=secret))
    existing = pd.read_csv(PRICES_PATH, dtype={"symbol": str}) if PRICES_PATH.exists() else pd.DataFrame()
    now_kst = datetime.now(ZoneInfo("Asia/Seoul"))
    as_of_date = now_kst.date().isoformat()
    completed_cutoff = completed_bar_cutoff_date("TSE", now_kst=now_kst)
    scheduled_slot = os.environ.get("SCHEDULED_SLOT", "")
    target = datetime.fromisoformat(scheduled_slot).date().isoformat() if scheduled_slot else None
    if target and not xcals.get_calendar("XTKS").is_session(target):
        print(json.dumps({"scheduled_slot": scheduled_slot, "closed": True}))
        return 0
    saved_latest = merge_prices(existing, pd.DataFrame(), as_of_date=completed_cutoff)
    saved_latest = saved_latest.groupby("symbol")["date"].max().to_dict()
    frames, errors, observations = [], [], []
    requested = {**CANDIDATES, **BENCHMARKS}
    for symbol, scope in sorted(requested.items()):
        if target and saved_latest.get(symbol, "") >= target:
            continue
        try:
            bars = provider.fetch_daily(
                symbol, market="Japan",
                asset_type="market_etf" if symbol in BENCHMARKS else "sector_etf",
                exchange="TSE", max_pages=HISTORY_PAGES,
            )
            if bars.empty:
                errors.append({"symbol": symbol, "exchange": "TSE", "error": "empty_response"})
                observations.append({"symbol": symbol, "scope": scope, "result": "empty_response", "rows_received": 0})
                continue
            bars["symbol"] = symbol
            bars["date"] = pd.to_datetime(bars["date"], errors="coerce")
            bars = bars[bars["date"].dt.strftime("%Y-%m-%d") <= completed_cutoff].copy()
            if bars.empty:
                errors.append({"symbol": symbol, "exchange": "TSE", "error": "no_rows_on_or_before_as_of_date"})
                observations.append({"symbol": symbol, "scope": scope, "result": "no_eligible_rows", "rows_received": 0})
                continue
            frames.append(bars)
            latest = pd.to_datetime(bars["date"], errors="coerce").max()
            if target and latest.date().isoformat() < target:
                errors.append({"symbol": symbol, "exchange": "TSE", "error": "scheduled_close_unavailable"})
            observations.append({
                "symbol": symbol, "scope": scope, "result": "bars_received",
                "rows_received": int(len(bars)),
                "latest_date": str(latest.date()) if pd.notna(latest) else None,
            })
        except Exception as exc:
            errors.append({"symbol": symbol, "exchange": "TSE", "error": f"{type(exc).__name__}: {str(exc)[:250]}"})
            observations.append({"symbol": symbol, "scope": scope, "result": "request_error", "rows_received": 0})

    fresh = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()
    merged = merge_prices(existing, fresh, as_of_date=completed_cutoff)
    merged.to_csv(PRICES_PATH, index=False)
    now = datetime.now(timezone.utc)
    status = {
        "updated_at_utc": now.isoformat(),
        "updated_at_kst": now.astimezone(ZoneInfo("Asia/Seoul")).isoformat(),
        "as_of_date_kst": as_of_date,
        "purpose": "Isolated automated price-route observation for inactive Japan-listed sector/theme ETF candidates.",
        "does_not_activate_candidates": True,
        "does_not_modify_active_daily_snapshot": True,
        "requested_symbols": len(CANDIDATES),
        "requested_benchmark_symbols": sorted(BENCHMARKS),
        "symbols_with_saved_data": int(merged[merged["symbol"].isin(CANDIDATES)]["symbol"].nunique()) if not merged.empty else 0,
        "benchmark_symbols_with_saved_data": sorted(set(merged["symbol"].astype(str).str.upper()).intersection(BENCHMARKS)) if not merged.empty else [],
        "fresh_data_symbols": sorted(set(fresh["symbol"].astype(str).str.upper())) if not fresh.empty else [],
        "fresh_data_symbol_count": int(fresh["symbol"].nunique()) if not fresh.empty else 0,
        "missing_symbols": sorted(set(CANDIDATES) - (set(merged["symbol"].astype(str).str.upper()) if not merged.empty else set())),
        "missing_benchmark_symbols": sorted(set(BENCHMARKS) - (set(merged["symbol"].astype(str).str.upper()) if not merged.empty else set())),
        "error_count": len(errors),
        "observations": observations,
        "errors": errors,
        "data_note": "Returned bars confirm only a successful response for this request; they do not establish full history, sector-index fit, data-use rights, or activation readiness.",
    }
    if target:
        latest_by_symbol = merged.groupby("symbol")["date"].max().to_dict()
        status["expected_session"] = target
        status["missing_session_symbols"] = sorted(symbol for symbol in requested
                                                   if latest_by_symbol.get(symbol, "") < target)
        if not status["missing_session_symbols"]:
            status["last_completed_scheduled_slot"] = scheduled_slot
    STATUS_PATH.write_text(json.dumps(status, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if target and status["missing_session_symbols"]:
        write_step_outputs(incomplete="true")
    print(json.dumps({k: v for k, v in status.items() if k != "errors"}, ensure_ascii=False))
    if errors:
        print("Per-symbol errors:", json.dumps(errors, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    command = main_private if sys.argv[1:] == ["--private"] else main
    if sys.argv[1:] == ["--private-stocks"]:
        command = main_private_stocks
    if sys.argv[1:] == ["--topix500"]:
        command = main_topix
    raise SystemExit(command())
