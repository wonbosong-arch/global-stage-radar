"""Read-only US dashboard inputs from saved KIS prices and approved classification.

No collection, activation, CSV writes or Nasdaq market-cap screening. Research
ETF proposals reuse the existing exact taxonomy/identity/conflict rules.
"""
from datetime import datetime, timezone
import json

import numpy as np
import pandas as pd
import requests

from market_data import completed_bar_cutoff_date, scheduled_session_date
from nasdaq_github_store import BRANCH, CSV_PATH, RECEIPT_PATH, REPO, verified_dates
from nasdaq_local_csv_review import read_table
from nasdaq_single_source import mapping_packets
from us_etf_subindustry_review import find_etf_alternative, verified_specialist_etf
from stage_engine import relative_return_difference, volume_confirmation
from us_kis_evidence_readiness import assess_candidates, unverified_candidate_symbols, with_candidate_master
from us_listing_events import (
    apply_listing_transfers, drop_carried_closes, pending_transfers, reviewed_listing_end, trim_reused_history,
)
from us_research_chart_identity import REVIEWED_ADR_CHART_SIZE_SOURCES, reviewed_chart_identity
from us_research_chart_review import chart_price_review
from us_stage_connection_plan import (
    MIN_COMPLETED_WEEKLY_BARS, MIN_VALID_DAILY_BARS, OfflineStageReplay, text,
)

US_VENUES = {"NAS", "NYS", "AMS"}
PRICE_COLS = ["date", "symbol", "open", "high", "low", "close", "volume"]


def research_identities(registry, existing_report):
    """Bridge venue-keyed intake to symbol-keyed saved prices without guessing.

    Only entirely equal records can coalesce. Any remaining symbol collision
    (including other venues/types/statuses) is quarantined before symbol joins.
    Saved reports have no venue key, so conflicting saved rows also stay held.
    Neither input is modified and no identity is resolved from price presence.
    """
    registry = registry.copy()
    for column in ("symbol", "exchange"):
        registry[column] = registry[column].fillna("").astype(str).str.strip().str.upper()
    registry = registry.drop_duplicates()
    us = registry[registry.exchange.isin(US_VENUES)
                  & registry.activation_status.eq("pending_review")].copy()
    requested = set(us.symbol)
    report = existing_report.copy()
    report["symbol"] = report.symbol.fillna("").astype(str).str.strip().str.upper()
    report = report[report.symbol.isin(requested)].drop_duplicates()
    registry_conflicts = set(registry.loc[registry.symbol.duplicated(False), "symbol"]) & requested
    report_conflicts = set(report.loc[report.symbol.duplicated(False), "symbol"])
    held = {s: ", ".join(reason for condition, reason in (
        (s in registry_conflicts, "candidate_identity_conflict"),
        (s in report_conflicts, "saved_report_identity_conflict")) if condition)
        for s in registry_conflicts | report_conflicts}
    # Do not pass ambiguous legacy report records into set_index/to_dict either.
    return us[~us.symbol.isin(held)].copy(), report[~report.symbol.isin(held)].copy(), held


LINK_ERRORS = {"stored_proxy_conflict", "curated_proxy_conflict", "sector_etf_metadata_conflict"}


def approved_classification():
    """Anonymous, bounded reads of the existing user-approved public CSV only."""
    def read(path, limit):
        url = f"https://raw.githubusercontent.com/{REPO}/{BRANCH}/{path}"
        with requests.get(url, timeout=(5, 15), stream=True, allow_redirects=False) as response:
            response.raise_for_status()
            body = bytearray()
            for chunk in response.iter_content(65536):
                body.extend(chunk)
                if len(body) > limit:
                    raise ValueError("Classification input exceeds limit")
            return bytes(body)
    receipt = json.loads(read(RECEIPT_PATH, 10000))
    raw = read(CSV_PATH, 2_000_000)
    verified_dates(raw, receipt, datetime.now(timezone.utc))
    return raw, receipt


def size_screen(row, master_rows, supplement_rows=None):
    """KIS USD caps first; saved Yahoo supplement only if KIS has no value.

    Observation/effective-date differences never trigger another provider call.
    Nasdaq capitalization is deliberately absent from this function.
    """
    values = []
    if len(master_rows) == 1:
        values.append((master_rows.iloc[0].get("market_cap_usd"), "KIS master"))
    if text(row.get("discovery_source")) == "KIS market-cap ranking":
        values.append((row.get("discovery_market_cap_usd"), "KIS ranking"))
    for value, source in values:
        value = pd.to_numeric(value, errors="coerce")
        if pd.notna(value) and np.isfinite(value) and value > 0:
            return float(value), source
    if supplement_rows is not None and len(supplement_rows) == 1:
        observation = supplement_rows.iloc[0]
        value = pd.to_numeric(observation.get("market_cap_usd_b_secondary"), errors="coerce") * 1e9
        if (observation.get("source") == "Yahoo Finance" and observation.get("quote_type") == "EQUITY"
                and observation.get("observation_status") == "observed_usd"
                and pd.notna(value) and np.isfinite(value) and value > 0):
            return float(value), "Yahoo saved supplement"
    source = text(row.get("market_cap_source_url"))
    if "finance.yahoo.com/" in source:
        value = pd.to_numeric(row.get("market_cap_usd_b_secondary"), errors="coerce") * 1e9
        if pd.notna(value) and np.isfinite(value) and value > 0:
            return float(value), "Yahoo saved supplement"
    return np.nan, "시총 미확보"


def identity_provenance(identity, before):
    """Which saved evidence decided the identity, and what it was without the candidate master."""
    used = identity["master_rows"]
    joined = lambda key: "; ".join(dict.fromkeys(str(r[key]) for r in used if r.get(key)))
    return {
        "identity_basis": identity["identity_basis"], "identity_source": identity["source"],
        "identity_review_reasons": ", ".join(identity["review_reasons"]),
        "identity_basis_before": before["identity_basis"],
        "identity_review_reasons_before": ", ".join(before["review_reasons"]),
        "identity_master_row": "; ".join(
            f"{r.get('listing_exchange')}|{r.get('english_name')}|{r.get('master_security_type')}" for r in used),
        **{f"identity_{key}": joined(key) for key in (
            "source_url", "observed_at", "collection_status", "source_sha256", "source_bytes",
            "reviewed_source")},
    }


def build_research(registry, master, universe, candidate_prices, active_prices,
                   existing_report, *, raw=None, receipt=None, supplement=None, as_of=None, now=None,
                   include_study=False, completed_week=False, candidate_master=None):
    """Return report + chart prices. Every row stays pending and read-only."""
    now = now or datetime.now(timezone.utc)
    as_of = pd.Timestamp(as_of or now.date()).normalize()
    if completed_week and "discovered_at" in registry:
        discovered = pd.to_datetime(registry.discovered_at, utc=True, errors="coerce", format="mixed")
        registry = registry.loc[~discovered.gt(now)].copy()
    if completed_week and supplement is not None and "fetched_at_utc" in supplement:
        observed = pd.to_datetime(supplement.fetched_at_utc, utc=True, errors="coerce", format="mixed")
        supplement = supplement.loc[~observed.gt(now)]
    registry = apply_listing_transfers(registry, as_of.date())
    us, existing_report, held = research_identities(registry, existing_report)
    before = {p["symbol"]: p for p in assess_candidates(us, master, {})}
    master = with_candidate_master(us, master, candidate_master)
    identities = {p["symbol"]: p for p in assess_candidates(us, master, {})}
    unverified = unverified_candidate_symbols(candidate_master)
    packets = {}
    if raw is not None:
        verified_dates(raw, receipt, now)
        _, columns, rows = read_table(raw)
        # Market Cap is an existing parser contract, never used as size evidence.
        packets = {p["symbol"]: p for p in mapping_packets(
            rows, columns, us, master, universe, {}, identities=identities)}
    old = existing_report.set_index("symbol").to_dict("index")
    metadata = universe.set_index("symbol").to_dict("index")
    groups = {s: g for s, g in master.groupby("symbol")}
    supplements = {s: g for s, g in supplement.groupby("symbol")} if supplement is not None else {}
    mappings, needed = {}, set(us.symbol)
    for row in us.to_dict("records"):
        saved = old.get(row["symbol"], {})
        mapping = {"market": "United States", "asset_type": "stock",
                   "sector": text(saved.get("proposed_sector")),
                   "market_benchmark": text(saved.get("market_benchmark")) or "SPY",
                   "sector_benchmark": text(saved.get("suggested_sector_benchmark"))}
        packet = packets.get(row["symbol"], {})
        basis = "저장 제안 · 미승인"
        if not mapping["sector_benchmark"] and packet.get("batch_mapping"):
            mapping = packet["batch_mapping"].copy()
            basis = "Nasdaq Sector/Industry · 연구 ETF 제안"
        mappings[row["symbol"]] = mapping, basis, packet
        needed.update([mapping["market_benchmark"], mapping["sector_benchmark"]])
    # Only saved KIS prices. Active KIS benchmarks take precedence at overlap.
    active_symbols = set(active_prices.symbol)
    frames = [candidate_prices[~candidate_prices.symbol.isin(active_symbols)][PRICE_COLS],
              active_prices[PRICE_COLS]]
    prices = pd.concat(frames, ignore_index=True)
    prices = prices[prices.symbol.isin(needed) & ~prices.symbol.isin(held)].copy()
    exchanges = dict(zip(us.symbol, us.exchange))
    exchanges.update({s: m.get("exchange", "") for s, m in metadata.items()})
    prices["date"] = pd.to_datetime(prices["date"], errors="coerce")
    # All US venues share the existing completed-session contract. Apply its
    # per-venue cutoff vectorially rather than scanning 700k rows per ticker.
    cutoffs = {v: pd.Timestamp(completed_bar_cutoff_date(v, now_kst=now))
               for v in set(exchanges.values()) if v in US_VENUES}
    limits = prices.symbol.map(exchanges).map(cutoffs)
    prices = prices[limits.isna() | prices.date.le(limits)].copy()
    for column in PRICE_COLS[2:]:
        prices[column] = pd.to_numeric(prices[column], errors="coerce")
    # Conflicting duplicates within an input still fail the replay validator.
    prices = prices.drop_duplicates(PRICE_COLS)
    unverified_transfers = pending_transfers(us, prices)
    latest_saved = prices.groupby("symbol").date.max()
    prices = trim_reused_history(drop_carried_closes(prices, us.symbol))
    # The provider's last rows only repeated an old close: there is no valid quote for those days.
    carried_quotes = set(latest_saved.index[latest_saved.gt(prices.groupby("symbol").date.max().reindex(latest_saved.index))])
    replay = OfflineStageReplay(
        prices, as_of, required_session=scheduled_session_date("NAS", now) if completed_week else None,
    )
    valid = prices[prices.symbol.isin(replay.daily)].copy()
    daily_groups = {s: g.sort_values("date") for s, g in valid.groupby("symbol")}
    rows = []
    chart_symbols = set()
    for row in us.to_dict("records"):
        symbol = row["symbol"]
        mapping, basis, packet = mappings[symbol]
        preferred_etf = find_etf_alternative(packet, mapping["sector_benchmark"], universe)
        run = replay.replay(symbol, mapping, include_study=include_study, allow_market_only=True)
        reasons = list(run["reasons"])
        listing_end = reviewed_listing_end(
            symbol, row["exchange"], row["name"], row.get("asset_type"), as_of.date()
        )
        if listing_end:
            reasons.insert(0, listing_end.status)
        if symbol in unverified_transfers:
            reasons.insert(0, "listing_transfer_unverified")
        master_rows = groups.get(symbol, master.iloc[:0])
        cap, cap_source = size_screen(row, master_rows, supplements.get(symbol))
        size_pass = pd.notna(cap) and cap >= 1e9
        if not size_pass:
            reasons.append("market_cap_below_1b_or_missing")
        identity = identities[symbol]
        # The exchange directory confirmed the same stock at its new venue; only a missing (never a
        # conflicting) KIS master row is covered by that evidence.
        identity_pass = identity["identity_basis"] == "kis_master_consistent" or bool(
            row["previous_listing"] and identity["identity_basis"] == "missing_kis_master")
        if not identity_pass:
            reasons.append("kis_identity_review_required")
            if symbol in unverified:
                reasons.append("kis_candidate_master_unverified")
        # A blank sector ETF is "not linked" (market-only RS); an assigned one must be valid.
        # A proposed ETF rejected for conflicting or invalid metadata is a data problem, not "not linked".
        if not mapping["sector_benchmark"] and LINK_ERRORS.intersection(packet.get("mapping_reasons") or ()):
            reasons.append("sector_benchmark_metadata_missing")
        for kind in ("market", "sector") if mapping["sector_benchmark"] else ("market",):
            bench = metadata.get(mapping[kind + "_benchmark"], {})
            if (bench.get("provider") != "KIS" or str(bench.get("active")).lower() != "true"
                    or bench.get("asset_type") != kind + "_etf"
                    or (kind == "sector" and bench.get("sector") != mapping["sector"])):
                reasons.append(kind + "_benchmark_metadata_missing")
        daily = daily_groups.get(symbol, valid.iloc[:0])
        moves = daily.close.pct_change()
        large_moves = moves[moves.abs().gt(.5)]
        # The existing Stage hold also applies when a market move is chartable.
        if not large_moves.empty:
            reasons.append("price_anomaly_review_required")
        reviewed_identity = (
            not identity_pass and symbol not in active_symbols
            and reviewed_chart_identity(row, identity, master_rows)
        )
        chart_size_pass = size_pass or (
            pd.isna(cap) and reviewed_identity
            and (row["exchange"], symbol) in REVIEWED_ADR_CHART_SIZE_SOURCES
        )
        if not daily.empty and chart_size_pass and (identity_pass or reviewed_identity):
            chart_hold = chart_price_review(daily, row["exchange"], symbol, large_moves)
            if not chart_hold:
                chart_symbols.add(symbol)
            elif chart_hold not in reasons:
                reasons.append(chart_hold)
        weekly_count = run["completed_weeks"][symbol]
        price_history_short = not daily.empty and (
            len(daily) < MIN_VALID_DAILY_BARS or weekly_count < MIN_COMPLETED_WEEKLY_BARS)
        weekly = replay.weekly.get(symbol)
        last = weekly.iloc[-1] if weekly is not None and not weekly.empty else pd.Series(dtype=float)
        rs = run["relative_strength"]
        if not rs:
            for kind in ("market", "sector"):
                bw = replay.weekly.get(mapping[kind + "_benchmark"])
                rs.append(relative_return_difference(weekly, bw, 26).iloc[-1]
                          if weekly is not None and not weekly.empty and bw is not None and not bw.empty else np.nan)
        rows.append({"symbol": symbol, "name": row["name"], "exchange": row["exchange"],
            **identity_provenance(identity, before[symbol]),
            "identity_candidate_master_unverified": symbol in unverified,
            "previous_listing": row["previous_listing"],
            "listing_transfer_pending": symbol in unverified_transfers, "quote_carried": symbol in carried_quotes,
            "proposed_sector": mapping["sector"], "market_benchmark": mapping["market_benchmark"],
            "suggested_sector_benchmark": mapping["sector_benchmark"],
            "verified_specialist_etf": verified_specialist_etf(packet, market_cap_usd=cap, has_price=not daily.empty),
            "native_sector": packet.get("native_sector") if packet.get("native_classification_join_pass") else "",
            "native_industry": packet.get("native_industry") if packet.get("native_classification_join_pass") else "",
            "classification_basis": basis, "market_cap_usd": cap, "cap_source": cap_source,
            "preferred_sector_etf_review": preferred_etf.get("preferred_sector_etf_review", ""),
            "preferred_etf_official_source": preferred_etf.get("preferred_etf_official_source", ""),
            "preferred_etf_fit_note": preferred_etf.get("preferred_etf_fit_note", ""),
            "preferred_etf_review_status": preferred_etf.get("preferred_etf_review_status", ""),
            "candidate_latest_daily_date": replay.latest.get(symbol),
            "completed_weekly_date": last.get("date"), "weekly_bars": weekly_count,
            "price_history_short": price_history_short,
            "close": last.get("close"), "ma30": last.get("ma30"),
            "ret13_pct": last.get("ret13_pct"), "ret26_pct": last.get("ret26_pct"),
            "vol_ratio": last.get("vol_ratio"),
            "ma30_slope_4w_pct": last.get("slope4_pct"),
            "market_rs_26w_pct": rs[0], "sector_rs_26w_pct": rs[1],
            "volume_context": volume_confirmation(last.get("vol_ratio", np.nan)),
            "provisional_stage_label": run["review_only_stage_label"] if not reasons else "연구 판정 보류",
            "breakout_watch_status": run["breakout_watch_status"] if not reasons else None,
            "breakout_price": run["breakout_price"] if not reasons else None,
            "breakout_gap_pct": run["breakout_gap_pct"] if not reasons else None,
            **({key: run.get(key) if not reasons else None for key in (
                "study_status", "study_breakout_price", "study_breakout_gap_pct", "study_peak_date",
                "study_rs_observed",
            )} if include_study else {}),
            "stage2_candidate": not reasons and run["stage2_candidate"],
            "previous_stage_label": run["previous_stage_label"] if not reasons else None,
            "stage2_new_entry": not reasons and run["stage2_new_entry"],
            "stage2_rs_new_qualification": not reasons and run["stage2_rs_new_qualification"],
            "stage_weeks": run["stage_weeks"] if not reasons else None,
            "research_eligible": not reasons,
            "data_status": listing_end.status if listing_end else run["engine_freshness"],
            "review_note": ", ".join(dict.fromkeys(reasons)),
            "activation_status": "pending_review_not_activated"})
    # One explicit held record replaces all ambiguous legacy rows in the UI.
    # Blank mapping/venue fields deliberately avoid adopting either identity.
    for symbol, reason in sorted(held.items()):
        rows.append({"symbol": symbol, "name": "신원 충돌 · 검토 필요", "exchange": "",
            "proposed_sector": "", "market_benchmark": "", "suggested_sector_benchmark": "",
            "verified_specialist_etf": "", "native_sector": "", "native_industry": "", "classification_basis": "신원 검토 보류",
            "preferred_sector_etf_review": "", "preferred_etf_official_source": "",
            "preferred_etf_fit_note": "", "preferred_etf_review_status": "",
            "candidate_latest_daily_date": None, "completed_weekly_date": None,
            "weekly_bars": 0, "price_history_short": False,
            "research_eligible": False, "data_status": "identity_conflict",
            "provisional_stage_label": "연구 판정 보류", "review_note": reason,
            "activation_status": "pending_review_not_activated",
            **{column: np.nan for column in ("market_cap_usd", "close", "ma30", "ret13_pct",
                "ret26_pct", "vol_ratio", "ma30_slope_4w_pct", "market_rs_26w_pct", "sector_rs_26w_pct")},
            "cap_source": "", "volume_context": ""})
    report = pd.DataFrame(rows)
    if report.empty:
        report = pd.DataFrame(columns=["symbol", "research_eligible", "review_note",
            "proposed_sector", "suggested_sector_benchmark", "candidate_latest_daily_date",
            "completed_weekly_date", "provisional_stage_label", "market_benchmark",
            "name", "exchange", "preferred_sector_etf_review",
            "preferred_etf_official_source", "preferred_etf_fit_note",
            "preferred_etf_review_status", "close", "ma30", "ret13_pct", "ret26_pct", "vol_ratio",
            "ma30_slope_4w_pct", "market_rs_26w_pct", "sector_rs_26w_pct", "volume_context"])
    for column in ("candidate_latest_daily_date", "completed_weekly_date"):
        report[column] = pd.to_datetime(report[column]).dt.strftime("%Y-%m-%d")
    return report, valid[valid.symbol.isin(chart_symbols)].copy()


def comparison_rows(report):
    """Adapt eligible research rows to the existing comparison UI only.

    No rows enter the operational screen, universe or favorite catalog.
    Stored reports without prior Stage evidence carry no transition signal.
    """
    rows = report[report.research_eligible.eq(True)].copy()
    rows = rows.rename(columns={
        "proposed_sector": "sector", "suggested_sector_benchmark": "sector_benchmark",
        "provisional_stage_label": "stage_label", "ma30_slope_4w_pct": "slope4_pct",
        "market_rs_26w_pct": "rs_market_26w_pct", "sector_rs_26w_pct": "rs_sector_26w_pct",
        "completed_weekly_date": "last_date", "candidate_latest_daily_date": "last_daily_date",
        "volume_context": "volume_confirmation"})
    rows["market"] = "United States"
    rows["asset_type_norm"] = rows["asset_type"] = "stock"
    rows["provider"] = "KIS"
    if "previous_stage_label" not in rows:
        rows["previous_stage_label"] = "이전 주 데이터 부족"
    if "stage2_new_entry" not in rows:
        rows["stage2_new_entry"] = False
    return rows
