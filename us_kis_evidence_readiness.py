"""Read-only KIS evidence assessment; no registry transitions or live calls.

KIS listing/type evidence can satisfy an offline identity basis without an
external issuer lookup. It never writes verified/supported/approved/active.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re

import pandas as pd

from audit_us_stage_readiness import build_audit
from kis_universe import normalize_market_cap_candidates, read_candidate_us_master
from us_listing_events import apply_listing_transfers
from us_listing_status import same_issuer
from us_research_chart_identity import reviewed_listing

CANDIDATE_MASTER_NAME = "us_candidate_kis_master.csv"
TYPE_CODES = {"stock": "2", "etp": "3", "index": "1", "warrant": "4"}
# Columns that carry a used row's provenance into the audit and research reports.
EVIDENCE_COLUMNS = (
    "listing_exchange", "english_name", "master_security_type", "master_dr_flag", "source_url",
    "observed_at", "collection_status", "source_sha256", "source_bytes", "reviewed_source",
)

# KIS abbreviates these issuer names. A pair counts only while the registry row is still the
# SEC-reviewed listing (issuer, class, venue) in us_research_chart_identity; anything else stays held.
REVIEWED_KIS_NAMES = {
    ("NYS", "IBM"): "INTERNATIONAL BUS MACH CORP",
    ("NYS", "MCD"): "MCDONALD S CORPORATION",
    ("NAS", "PLTR"): "PALANTIR TECH INC",
    ("NYS", "TJX"): "TJX COS INC",
}


def _cut_ranking_name(record, kis_name):
    """The KIS ranking cuts long names at 48 characters; that registry name is a literal prefix."""
    name = record.get("name", "").strip().upper()
    return (record.get("discovery_source") == "KIS market-cap ranking" and len(name) >= 47
            and str(kis_name).strip().upper().startswith(name))


def unverified_candidate_symbols(candidate_master):
    """Symbols whose saved KIS master row cannot be verified."""
    if candidate_master is None or "collection_status" not in candidate_master:
        return set()
    rows = candidate_master[candidate_master.collection_status.eq("unverified")]
    return set(rows.symbol.fillna("").astype(str).str.strip().str.upper()) - {""}


def with_candidate_master(registry, master, candidate_master):
    """Add the saved KIS master rows of candidates that the unranked inventory leaves out.

    The unranked inventory drops every (venue, symbol) in the market-cap ranking, so a candidate
    registered before it ranked has no KIS identity evidence in either file. Every current row is
    added, so venue, duplicate, type and fund checks in assess_candidates see it. A KIS name that
    does not match the registered issuer may be a reused ticker: it is marked as a conflict, which
    also keeps the older ranking discovery from answering instead. A depositary receipt keeps its
    separate review: a clean row changes nothing there, only a conflicting one is added.
    Unverified rows never support an identity: they are added only when they show a conflict, so
    another saved path cannot pass over it; otherwise the symbol is judged without them.
    """
    if candidate_master is None or candidate_master.empty:
        return master
    clean = lambda values: values.fillna("").astype(str).str.strip().str.upper()
    records = registry.fillna("").astype(str)
    records = records.assign(symbol=clean(records.symbol), exchange=clean(records.exchange))
    records = {row["symbol"]: row for row in records.to_dict("records")}
    rows = candidate_master.copy()
    rows["symbol"] = clean(rows.symbol)
    rows["listing_exchange"] = clean(rows.listing_exchange)
    saved = set(zip(clean(master.listing_exchange), clean(master.symbol)))
    used, conflicts, sources, guarded = [], [], [], {}
    unverified = unverified_candidate_symbols(candidate_master)
    for row in rows.to_dict("records"):
        record = records.get(row["symbol"])
        if record is None or (row["listing_exchange"], row["symbol"]) in saved:
            used.append(False)
            continue
        listing = reviewed_listing(record) if row["listing_exchange"] == record["exchange"] else None
        reviewed = listing is not None and \
            REVIEWED_KIS_NAMES.get((row["listing_exchange"], row["symbol"])) == row["english_name"]
        # "ADR" and "SPON ADS EACH REP ..." describe the receipt, not the issuer.
        issuer, listed = record["name"].strip(), row["english_name"]
        if "adr" in record.get("instrument_type", "").lower():
            issuer, listed = (re.sub(r"\s+(SPON\w*\s+)?AD[RS]\b.*$", "", str(name).strip(), flags=re.IGNORECASE)
                              for name in (issuer, listed))
        matched = reviewed or same_issuer(issuer, listed) \
            or _cut_ranking_name(record, row["english_name"])
        used.append(True)
        conflicts.append("" if matched else "Y")
        sources.append(listing[2] if reviewed else "")
        if "adr" in record.get("instrument_type", "").lower() or row["symbol"] in unverified:
            # A blank field is missing evidence, not a conflict.
            kind = str(row.get("master_security_type", "")).strip()
            guarded.setdefault(row["symbol"], []).append(
                bool(row["english_name"].strip()) and not matched
                or row["listing_exchange"] not in ("", record["exchange"])
                or kind not in ("", "2"))
    # Depositary receipts (separate review) and unverified rows are used only to expose a conflict.
    counts = clean(master.symbol).value_counts()
    silent = {symbol for symbol, found in guarded.items()
              if not any(found) and len(found) + counts.get(symbol, 0) == 1}
    rows = rows[used].assign(issuer_conflict=conflicts, reviewed_source=sources,
                             evidence_source=CANDIDATE_MASTER_NAME)
    rows = rows[~rows.symbol.isin(silent)]
    return pd.concat([master, rows], ignore_index=True).fillna("") if not rows.empty else master


def assess_candidates(registry, master, dimensions):
    """Assess stored KIS master rows and existing audit dimensions independently.

    Missing evidence is not a conflict. Duplicate ticker/master keys fail closed
    per row; ordinary candidates with coherent KIS evidence need no external ID.
    The saved unranked master is partial: absence says nothing about delisting.
    """
    registry, master = registry.copy(), master.copy()
    for frame in (registry, master):
        for col in ("symbol",):
            frame[col] = frame[col].fillna("").astype(str).str.strip().str.upper()
    master["listing_exchange"] = master.listing_exchange.str.strip().str.upper()
    registry["exchange"] = registry.exchange.str.strip().str.upper()
    registry = registry[registry.exchange.isin(["NAS", "NYS", "AMS"])]
    master_counts = master.symbol.value_counts()
    unique_master = master.loc[~master.symbol.duplicated(False)].set_index("symbol").to_dict("index")
    duplicate = set(registry.loc[registry.symbol.duplicated(False), "symbol"])
    candidates = registry.to_dict("records")
    evidence = []
    normalization_inputs = {}
    for index, row in enumerate(candidates):
        s = row["symbol"]
        count = master_counts.get(s, 0)
        match = unique_master.get(s)
        files = sorted({r.get("evidence_source") or "unranked_us_stock_master.csv"
                        for r in master[master.symbol.eq(s)].fillna("").to_dict("records")}) if count else []
        source = "+".join(files) or "missing"
        # Discovery persists the normalized authoritative master type for KIS
        # ranking rows. Reuse this explicit field, never infer it from prices.
        if not count and row.get("discovery_source") == "KIS market-cap ranking" and row.get("discovery_security_type") in TYPE_CODES:
            count = 1
            match = {"listing_exchange": row["exchange"], "master_security_type": TYPE_CODES[row["discovery_security_type"]]}
            source = "stock_universe_candidates.csv:discovery_source+discovery_security_type"
        used = [{key: r[key] for key in EVIDENCE_COLUMNS if key in r}
                for r in master[master.symbol.eq(s)].fillna("").to_dict("records")
                if r.get("evidence_source")]
        conflict = bool(match) and match.get("issuer_conflict") == "Y"
        evidence.append((count, source, used, conflict))
        if s not in duplicate and count == 1:
            normalization_inputs[index] = {
                "symb": s, "listing_exchange": match["listing_exchange"],
                "ename": match.get("english_name", ""), "name": row.get("name", ""),
                "master_security_type": str(match["master_security_type"]).strip(),
                "master_dr_flag": match.get("master_dr_flag", ""),
                "master_dr_country_code": match.get("master_dr_country_code", row.get("discovery_dr_country_code", "")),
            }
    # Apply the same row-level KIS heuristics to the entire batch.
    normalized_batch = normalize_market_cap_candidates(
        pd.DataFrame.from_dict(normalization_inputs, orient="index")
    )
    normalized_rows = dict(zip(normalization_inputs, normalized_batch.to_dict("records"), strict=True))

    result = []
    for index, (r, (count, source, used, conflict)) in enumerate(zip(candidates, evidence)):
        s = r["symbol"]
        d = dimensions.get(s, {})
        reasons = []
        basis = "missing_kis_master"
        kind = "unknown"
        if s in duplicate or count > 1:
            reasons.append("duplicate_ticker_or_master")
        elif count == 1:
            raw = normalization_inputs[index]
            if conflict:
                reasons.append("registry_master_issuer_conflict")
            if raw["listing_exchange"] != r["exchange"]:
                reasons.append("exchange_conflict")
            raw_type = raw["master_security_type"]
            normalized = normalized_rows[index]
            kind = normalized["master_instrument_type"]
            if raw_type != "2":
                reasons.append("security_type_unknown_or_non_stock")
            if normalized["instrument_type_guess"] in ("fund_or_etf_likely", "non_common_security_likely"):
                reasons.append("non_common_or_fund_signal")
            declared_type = str(r.get("discovery_security_type", "")).strip()
            if declared_type and declared_type not in (raw_type, kind):
                reasons.append("registry_master_type_conflict")
            adr = bool(normalized["is_adr_candidate"]) or "adr" in str(r.get("instrument_type", "")).lower()
            if adr and r.get("depositary_ratio_status", "") != "verified":
                reasons.append("adr_ratio_unconfirmed")
            basis = "kis_master_consistent" if not reasons else "review_needed"
        if count != 1 and "adr" in str(r.get("instrument_type", "")).lower():
            reasons.append("adr_master_and_ratio_review")
        if reasons:
            basis = "review_needed"
        data_ready = all(d.get(k, False) for k in (
            "cap_screen_pass", "price_quality_pass", "weeks35",
            "assigned_stage_data_inputs_available"))
        result.append({
            "symbol": s, "exchange": r["exchange"], "identity_basis": basis,
            "security_type": kind, "review_reasons": sorted(set(reasons)),
            "additional_review_required": bool(reasons),
            "provider_evidence": "stored_valid_prices" if d.get("price_quality_pass") else "untested_or_invalid_prices",
            "provider_status_recorded": r.get("provider_status", ""),
            "identity_status_recorded": r.get("identity_status", ""),
            "mapping_status_recorded": r.get("mapping_status", ""),
            "activation_status_recorded": r.get("activation_status", ""),
            "cap_basis": "confirmed" if d.get("cap_verified") else "estimate" if d.get("cap_value_present") else "missing",
            "cap_threshold_pass": bool(d.get("cap_screen_pass")),
            "price_quality_pass": bool(d.get("price_quality_pass")),
            "completed_weeks35": bool(d.get("weeks35")),
            "assigned_benchmarks35": bool(d.get("assigned_benchmarks35")),
            "assigned_rs_finite": bool(d.get("assigned_rs_finite")),
            "assigned_mapping_present": bool(d.get("mapping_fields_present")),
            "proposed_mapping_present": bool(d.get("proposed_mapping_present")),
            "data_inputs_ready": data_ready,
            "offline_review_eligible": basis == "kis_master_consistent" and data_ready,
            "operational_approval_granted": False,
            "source": source,
            "master_rows": used,
        })
    return result


def build_report(data: Path, as_of: str):
    read = lambda name: pd.read_csv(data / name, dtype=str, keep_default_na=False)
    saved = read("stock_universe_candidates.csv")
    listed = saved[saved.exchange.str.strip().str.upper().isin(["NAS", "NYS", "AMS"])].symbol.str.strip().str.upper()
    # A symbol registered twice is reported below as a duplicate, as the research judgement holds it.
    audit = build_audit(data, as_of, include_rows=True, held_symbols=set(listed[listed.duplicated(False)]))
    dims = {r["symbol"]: r for r in audit.pop("candidate_dimensions")}
    # The same transfers and identity rows as the research judgement, so both reports agree.
    registry = apply_listing_transfers(saved, pd.Timestamp(as_of).date())
    master = read("unranked_us_stock_master.csv")
    candidate_master, candidate_evidence = read_candidate_us_master(data / CANDIDATE_MASTER_NAME)
    before = {r["symbol"]: r for r in assess_candidates(registry, master, dims)}
    rows = assess_candidates(registry, with_candidate_master(registry, master, candidate_master), dims)
    unverified = unverified_candidate_symbols(candidate_master)
    for row in rows:
        row["candidate_master_unverified"] = row["symbol"] in unverified
        previous = before[row["symbol"]]
        row["identity_basis_without_candidate_master"] = previous["identity_basis"]
        row["review_reasons_without_candidate_master"] = previous["review_reasons"]
    if candidate_evidence:
        audit["input_files"][CANDIDATE_MASTER_NAME] = {k: candidate_evidence[k] for k in ("sha256", "bytes")}
    master_path = data / "unranked_us_stock_master.csv"
    audit["input_files"][master_path.name] = {"sha256": hashlib.sha256(master_path.read_bytes()).hexdigest(), "bytes": master_path.stat().st_size}
    return {"as_of_date": as_of, "input_files": audit["input_files"], "candidate_master": candidate_evidence,
            "policy": "offline only; evidence does not transition registry statuses; missing master requires retained KIS evidence, not routine external lookup",
            "counts": {k: dict(Counter(str(r[k]) for r in rows)) for k in (
                "identity_basis", "security_type", "provider_evidence", "cap_basis", "cap_threshold_pass", "completed_weeks35", "assigned_mapping_present", "proposed_mapping_present", "assigned_benchmarks35", "assigned_rs_finite", "data_inputs_ready", "offline_review_eligible", "activation_status_recorded")},
            "review_reason_counts": dict(Counter(v for r in rows for v in r["review_reasons"])),
            "actual_bridge": audit["actual_bridge"], "candidates": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path(__file__).resolve().parent / "data")
    parser.add_argument("--as-of", required=True)
    args = parser.parse_args()
    print(json.dumps(build_report(args.data_dir, args.as_of), indent=2, sort_keys=True))
