"""Add the owner-approved US-listed holdings of the theme/industry ETFs as review candidates.

Scope (owner, 2026-12-09): US-listed holdings of the 36 registered ETFs that are
in the KIS US master, are not yet GSR candidates, and have a fresh Yahoo quote-page
market cap of at least USD 1B. Korean, Japanese and Chinese new names are out of
scope. Evidence per symbol is kept in data/us_theme_etf_us_candidate_review.csv.

Rows are appended as ``pending_review`` only, which is how the existing 07:00
candidate collection picks them up; they are never activated. ADRs keep their
depositary identity (KIS listing description ratio, primary source pending) so
they stay separate from the issuer's local listing. Run again: already present
symbols are skipped. The weekly holdings refresh never calls this.
"""
from __future__ import annotations

import csv
from pathlib import Path

import pandas as pd

from collect_stock_candidates import extract_adr_ratio_from_listing_name
from stock_mapping import proposed_stock_mapping

ROOT = Path(__file__).resolve().parent
REVIEW = ROOT / "data" / "us_theme_etf_us_candidate_review.csv"
CANDIDATES = ROOT / "data" / "stock_universe_candidates.csv"
MASTER = ROOT / "data" / "unranked_us_stock_master.csv"
SOURCE = "us_theme_etf_constituents"


def is_depositary(master_row: dict) -> bool:
    name = str(master_row.get("english_name", "")).upper()
    return master_row.get("master_dr_flag") == "Y" or any(word in name.split() for word in ("ADR", "ADS", "ADRS"))


def candidate_row(review: dict, master_row: dict, columns) -> dict:
    symbol, exchange = review["symbol"], master_row["listing_exchange"]
    mapping = proposed_stock_mapping(symbol, exchange)
    depositary = is_depositary(master_row)
    ratio, basis = extract_adr_ratio_from_listing_name(master_row["english_name"]) if depositary else ("", "")
    cap = float(review["market_cap_usd_b"])
    values = {
        "symbol": symbol, "name": master_row["english_name"], "market": "United States",
        "sector": mapping.get("proposed_sector", ""), "asset_type": "stock",
        "market_benchmark": mapping.get("proposed_market_benchmark", "SPY"),
        "sector_benchmark": mapping.get("proposed_sector_benchmark", ""), "exchange": exchange,
        "country": (master_row.get("master_dr_country_code") or "") if depositary else "United States",
        "currency": "USD",
        "instrument_type": "adr_candidate" if depositary else "common_stock_candidate_unverified",
        "identity_status": "review_required", "market_cap_status": "not_verified",
        "provider_status": "not_checked", "activation_status": "pending_review",
        "review_note": (f"Holding of US theme/industry ETFs {review['etfs']} (issuer files {review['holdings_as_of']}). "
                        "Secondary Yahoo quote-page market cap only. "
                        + ("US depositary line of a foreign issuer; kept separate from the local listing. "
                           "Ratio from KIS listing description only, primary source pending. " if depositary else "")
                        + "Not activated."),
        "market_cap_source_url": review["market_cap_source_url"], "market_cap_asof": review["market_cap_observed_on"],
        "depositary_ratio_status": "listing_description_only_pending_primary_source" if depositary else "not_applicable",
        "market_cap_usd_b_secondary": f"{cap:g}", "discovery_market_cap_usd": f"{cap * 1e9:.1f}",
        "discovery_market_cap_currency": "USD", "discovery_source": SOURCE,
        "discovered_at": review["market_cap_observed_on"],
        "discovery_cap_threshold_pass": "secondary_estimate_ge_1b_review_only",
        "discovery_security_type": master_row["master_security_type"],
        "discovery_review_reason": "Owner-approved first stage of ETF constituent coverage (plan B)",
        "discovery_dr_country_code": master_row.get("master_dr_country_code", ""),
        "proposed_market": mapping.get("proposed_market", "United States (US-listed instrument)"),
        "proposed_sector": mapping.get("proposed_sector", ""), "proposed_asset_type": "stock",
        "proposed_market_benchmark": mapping.get("proposed_market_benchmark", "SPY"),
        "proposed_sector_benchmark": mapping.get("proposed_sector_benchmark", ""),
        "mapping_status": mapping.get("mapping_status", "sector_mapping_missing"),
        "mapping_note": mapping.get("mapping_note", "First-pass suggestion only; manual review required."),
        "depositary_ratio_observed": ratio, "depositary_ratio_basis": basis,
        "depositary_ratio_evidence_text": master_row["english_name"] if ratio else "",
    }
    return {column: str(values.get(column, "") or "") for column in columns}


def build(candidates: pd.DataFrame, master: pd.DataFrame, review: pd.DataFrame) -> tuple[pd.DataFrame, list[str]]:
    present = set(candidates.symbol.str.upper())
    masters = {symbol: group for symbol, group in master.groupby("symbol")}
    added = []
    rows = []
    for item in review[review.decision.eq("add")].to_dict("records"):
        symbol = item["symbol"]
        group = masters.get(symbol)
        if symbol in present:
            continue
        if group is None or len(group) != 1 or str(group.iloc[0].master_security_type) != "2":
            raise ValueError(f"{symbol}: KIS master must hold exactly one stock row")
        if float(item["market_cap_usd_b"]) < 1:
            raise ValueError(f"{symbol}: below the USD 1B floor")
        rows.append(candidate_row(item, group.iloc[0].to_dict(), candidates.columns))
        added.append(symbol)
    if rows:
        candidates = pd.concat([candidates, pd.DataFrame(rows, columns=candidates.columns)], ignore_index=True)
    return candidates, added


def main() -> int:
    candidates = pd.read_csv(CANDIDATES, dtype=str, keep_default_na=False)
    master = pd.read_csv(MASTER, dtype=str, keep_default_na=False)
    review = pd.read_csv(REVIEW, dtype=str, keep_default_na=False)
    candidates, added = build(candidates, master, review)
    if added:
        candidates.to_csv(CANDIDATES, index=False, quoting=csv.QUOTE_MINIMAL, lineterminator="\n")
    print(f"added {len(added)}: {' '.join(added)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
