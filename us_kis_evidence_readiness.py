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

import pandas as pd

from audit_us_stage_readiness import build_audit
from kis_universe import normalize_market_cap_candidates
from us_listing_status import same_issuer

# KIS abbreviates these issuer names. Each pair is bound to the SEC-reviewed listing of the same
# venue and ticker in us_research_chart_identity; any other KIS name stays held.
REVIEWED_KIS_NAMES = {
    ("NYS", "IBM"): "INTERNATIONAL BUS MACH CORP",
    ("NYS", "MCD"): "MCDONALD S CORPORATION",
    ("NAS", "PLTR"): "PALANTIR TECH INC",
    ("NYS", "TJX"): "TJX COS INC",
}


def with_candidate_master(registry, master, candidate_master):
    """Add the saved KIS master rows of candidates that the unranked inventory leaves out.

    The unranked inventory drops every symbol in the market-cap ranking, so a candidate registered
    before it ranked has no KIS identity evidence in either file. A symbol the inventory already
    holds keeps only those rows. A KIS name that does not match the registered issuer may be a
    reused ticker, so its rows are not used and the candidate stays held. Depositary receipts keep
    their separate review. Venue, type and fund checks then run unchanged in assess_candidates.
    """
    if candidate_master is None or candidate_master.empty:
        return master
    clean = lambda values: values.fillna("").astype(str).str.strip().str.upper()
    kinds = registry.get("instrument_type", pd.Series("", index=registry.index)).fillna("").astype(str)
    registry = registry[~kinds.str.lower().str.contains("adr")]
    issuers = dict(zip(clean(registry.symbol), registry.name))
    rows = candidate_master.copy()
    rows["symbol"] = clean(rows.symbol)
    rows = rows[rows.symbol.isin(issuers) & ~rows.symbol.isin(clean(master.symbol))]
    named = [
        same_issuer(issuers[row.symbol], row.english_name)
        or REVIEWED_KIS_NAMES.get((row.listing_exchange, row.symbol)) == row.english_name
        for row in rows.itertuples()
    ]
    # One mismatched row holds the whole symbol: a second venue must not be resolved by name.
    mismatched = set(rows.symbol[[not value for value in named]])
    rows = rows[~rows.symbol.isin(mismatched)]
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
    type_codes = {"stock": "2", "etp": "3", "index": "1", "warrant": "4"}
    for index, row in enumerate(candidates):
        s = row["symbol"]
        count = master_counts.get(s, 0)
        match = unique_master.get(s)
        source = "unranked_us_stock_master.csv" if count else "missing"
        # Discovery persists the normalized authoritative master type for KIS
        # ranking rows. Reuse this explicit field, never infer it from prices.
        if not count and row.get("discovery_source") == "KIS market-cap ranking" and row.get("discovery_security_type") in type_codes:
            count = 1
            match = {"listing_exchange": row["exchange"], "master_security_type": type_codes[row["discovery_security_type"]]}
            source = "stock_universe_candidates.csv:discovery_source+discovery_security_type"
        evidence.append((count, source))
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
    for index, (r, (count, source)) in enumerate(zip(candidates, evidence)):
        s = r["symbol"]
        d = dimensions.get(s, {})
        reasons = []
        basis = "missing_kis_master"
        kind = "unknown"
        if s in duplicate or count > 1:
            reasons.append("duplicate_ticker_or_master")
        elif count == 1:
            raw = normalization_inputs[index]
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
        })
    return result


def build_report(data: Path, as_of: str):
    audit = build_audit(data, as_of, include_rows=True)
    dims = {r["symbol"]: r for r in audit.pop("candidate_dimensions")}
    read = lambda name: pd.read_csv(data / name, dtype=str, keep_default_na=False)
    rows = assess_candidates(read("stock_universe_candidates.csv"), read("unranked_us_stock_master.csv"), dims)
    master_path = data / "unranked_us_stock_master.csv"
    audit["input_files"][master_path.name] = {"sha256": hashlib.sha256(master_path.read_bytes()).hexdigest(), "bytes": master_path.stat().st_size}
    return {"as_of_date": as_of, "input_files": audit["input_files"],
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
