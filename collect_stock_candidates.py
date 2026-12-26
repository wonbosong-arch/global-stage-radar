"""Discover KIS stock candidates without activating them."""
from __future__ import annotations
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
import pandas as pd
import requests
from kis_provider import KISOverseasPrices
from kis_universe import (
    fetch_korea_market_cap_candidates, fetch_us_market_cap_candidates,
    fetch_us_security_master, normalize_market_cap_candidates, build_unranked_us_stock_master, write_candidate_us_master,
)
from krx_master import download_krx_master
from stock_mapping import proposed_stock_mapping

ROOT = Path(__file__).resolve().parent
CANDIDATES_PATH = ROOT / "data" / "stock_universe_candidates.csv"
UNIVERSE_PATH = ROOT / "data" / "monitoring_universe.csv"
STATUS_PATH = ROOT / "data" / "candidate_collection_status.json"
UNRANKED_US_MASTER_PATH = ROOT / "data" / "unranked_us_stock_master.csv"
CANDIDATE_US_MASTER_PATH = ROOT / "data" / "us_candidate_kis_master.csv"
MIN_CAP_USD = 1_000_000_000
# Keep a 20% buffer below the nominal hurdle for ranking/currency/date noise.
# Only clearly sub-threshold observations are excluded from discovery.
CAP_EXCLUSION_BUFFER_RATIO = 0.80
FX_REFERENCE_URL = "https://api.frankfurter.dev/v1/latest?base=USD&symbols=KRW"
YAHOO_FX_URL = "https://query1.finance.yahoo.com/v8/finance/chart/USDKRW=X?range=5d&interval=1d"


def resolve_usdkrw_rate(configured_rate: str = "", session=None) -> tuple[float | None, str, str | None]:
    """Resolve explicit override, then Yahoo daily close, then ECB reference rate.

    The KIS US market-cap ranking response also includes output1.t_rate. The discovery
    workflow evaluates that KIS-provided rate after ranking requests and prefers it
    over this fallback when no explicit USD_KRW_RATE override is configured.
    """
    configured_rate = str(configured_rate or "").strip()
    if configured_rate:
        rate = float(configured_rate)
        if rate <= 0:
            raise ValueError("USD_KRW_RATE must be positive.")
        return rate, "GitHub repository variable USD_KRW_RATE", None
    requester = session or requests
    try:
        response = requester.get(
            YAHOO_FX_URL, timeout=10,
            headers={"User-Agent": "Mozilla/5.0 GlobalStageAnalysis/1.0"},
        )
        response.raise_for_status()
        result = response.json()["chart"]["result"][0]
        timestamps = result.get("timestamp") or []
        closes = result["indicators"]["quote"][0].get("close") or []
        valid = [(int(ts), float(close)) for ts, close in zip(timestamps, closes)
                 if close is not None and float(close) > 0]
        if valid:
            timestamp, rate = valid[-1]
            rate_date = datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()
            parsed_date = datetime.strptime(rate_date, "%Y-%m-%d").date()
            age_days = (datetime.now(timezone.utc).date() - parsed_date).days
            if age_days >= 0 and age_days <= 7:
                return rate, "Yahoo Finance USDKRW=X daily close", rate_date
    except (requests.RequestException, ValueError, KeyError, TypeError, IndexError):
        pass
    try:
        response = requester.get(FX_REFERENCE_URL, timeout=10)
        response.raise_for_status()
        payload = response.json()
        rate = float(payload["rates"]["KRW"])
        rate_date = str(payload["date"])
        parsed_date = datetime.strptime(rate_date, "%Y-%m-%d").date()
        age_days = (datetime.now(timezone.utc).date() - parsed_date).days
        if rate > 0 and 0 <= age_days <= 7:
            return rate, "Frankfurter API (ECB reference rate; Yahoo fallback)", rate_date
        return None, "unavailable_or_stale", rate_date
    except (requests.RequestException, ValueError, KeyError, TypeError):
        return None, "unavailable", None


def extract_kis_ranking_usdkrw_rate(page_diagnostics: dict) -> float | None:
    """Extract a consistent USD/KRW t_rate supplied by KIS US ranking responses."""
    rates = []
    for pages in (page_diagnostics or {}).values():
        for page in pages or []:
            output1 = page.get("output1") or {}
            try:
                rate = float(output1.get("t_rate"))
            except (TypeError, ValueError):
                continue
            if 500 <= rate <= 3000:
                rates.append(rate)
    if not rates:
        return None
    median_rate = sorted(rates)[len(rates) // 2]
    # Avoid converting KRX caps if provider responses disagree materially.
    if any(abs(rate - median_rate) / median_rate > 0.02 for rate in rates):
        return None
    return median_rate


def extract_adr_ratio_from_listing_name(name: str) -> tuple[str, str]:
    """Extract only an explicitly stated ordinary-share ratio from the listing label.

    This is weak provider-description evidence, never official verification. The ratio
    remains pending until checked against issuer/depositary documentation.
    """
    text = str(name or "").upper().replace(",", " ")
    patterns = (
        r"\bREP(?:RESENTS|R)?\s+(\d+(?:\.\d+)?)\s*(?:ORD(?:INARY)?\s+)?(?:SHS|SHARES)\b",
        r"\b(?:REP(?:RESENTS|R)?\s+)?(\d+(?:\.\d+)?)\s+ORD(?:INARY)?\b",
        r"\b(\d+(?:\.\d+)?)\s+(?:ORD(?:INARY)?\s+)?SHS\b",
    )
    for pattern in patterns:
        match = re.search(pattern, text)
        if match:
            try:
                ratio = float(match.group(1))
            except ValueError:
                continue
            if ratio > 0:
                return str(ratio).rstrip("0").rstrip(".") if "." in str(ratio) else str(ratio), "ordinary_shares_per_depositary_share"
    return "", ""



def _bool_or_none(value):
    return None if value is None or pd.isna(value) else bool(value)


def build_discovered_candidate_rows(normalized: pd.DataFrame, discovered_at: str,
                                    usdkrw_rate: float | None = None,
                                    usdkrw_source: str = "",
                                    usdkrw_date: str | None = None) -> pd.DataFrame:
    """Build pending-only rows. Exclude verified sub-$1B stocks and non-stock classes."""
    rows = []
    for _, item in normalized.iterrows():
        symbol = str(item.get("symbol", "")).strip().upper()
        if not symbol:
            continue
        security_class = str(item.get("master_instrument_type", "unmatched_or_unknown")).strip().lower()
        guess = str(item.get("instrument_type_guess", "")).strip().lower()
        eligibility = str(item.get("stock_eligible", "")).strip().lower()
        if security_class in {"index", "etp", "warrant"}:
            continue
        if guess in {"fund_or_etf_likely", "non_common_security_likely", "index_security_master"}:
            continue
        if eligibility == "exclude_from_stock_universe_pending_confirmation":
            continue
        cap_pass = _bool_or_none(item.get("cap_threshold_pass"))
        cap_usd_screen = pd.to_numeric(pd.Series([item.get("market_cap_usd")]), errors="coerce").iloc[0]
        # A binary threshold flag is too brittle around $1B. Exclude only when the
        # observed USD cap is clearly below the hurdle; retain the 0.8–1.0B band
        # as pending candidates for reconciliation. Unknown caps remain pending.
        if cap_pass is False and pd.notna(cap_usd_screen) and cap_usd_screen < MIN_CAP_USD * CAP_EXCLUSION_BUFFER_RATIO:
            continue
        exchange = str(item.get("exchange", "")).strip().upper()
        is_kr = exchange == "KRX"
        adr_value = item.get("is_adr_candidate", False)
        is_adr = False if pd.isna(adr_value) else bool(adr_value)
        name = str(item.get("name", "")).strip() or symbol
        adr_ratio_observed, adr_ratio_basis = extract_adr_ratio_from_listing_name(name) if is_adr else ("", "")
        cap_usd = pd.to_numeric(pd.Series([item.get("market_cap_usd")]), errors="coerce").iloc[0]
        cap_native = pd.to_numeric(pd.Series([item.get("market_cap_native")]), errors="coerce").iloc[0]
        reason = str(item.get("review_reason", "")).strip()
        raw_dr_country_code = item.get("master_dr_country_code", "")
        discovery_dr_country_code = (
            "" if pd.isna(raw_dr_country_code) else str(raw_dr_country_code).strip().upper()
        )
        mapping_suggestion = proposed_stock_mapping(
            symbol,
            exchange,
            issuer_country_code=discovery_dr_country_code,
        )
        cap_note = (
            f"KIS ranking implies USD market cap {cap_usd / 1_000_000_000:.2f}B"
            if pd.notna(cap_usd) else "USD market cap missing or unit unverified"
        )
        rows.append({
            "symbol": symbol, "name": name,
            "market": "South Korea" if is_kr else "United States",
            "sector": "", "asset_type": "stock",
            "market_benchmark": "EWY" if is_kr else "SPY", "sector_benchmark": "",
            "exchange": "KRX" if is_kr else exchange,
            "country": "Unknown" if not is_kr else "South Korea",
            "currency": "KRW" if is_kr else "USD",
            "instrument_type": "adr_candidate" if is_adr else (
                "common_stock_candidate_unverified" if is_kr else "equity_candidate_unverified"
            ),
            "identity_status": "issuer_proxy_review_required" if is_adr else "review_required",
            "market_cap_status": "not_verified", "provider_status": "not_checked",
            "activation_status": "pending_review",
            "review_note": (
                f"Discovered by KIS market-cap ranking on {discovered_at}. {cap_note}. "
                + ("Near-threshold cap retained for review. " if cap_pass is False else "")
                + "Instrument identity, common-share/ADR status, sector and benchmark mapping, "
                "market-cap provenance, and current provider support require manual review. "
                f"Normalization notes: {reason or 'none'}"
            ),
            "identity_evidence_url": "", "identity_reviewed_at": "",
            "market_cap_source_url": "", "market_cap_asof": discovered_at,
            "depositary_ratio_status": "listing_description_only_pending_primary_source" if is_adr and adr_ratio_observed else ("not_verified" if is_adr else "not_applicable"),
            "depositary_ratio_observed": adr_ratio_observed,
            "depositary_ratio_basis": adr_ratio_basis,
            "depositary_ratio_evidence_text": name if is_adr and adr_ratio_observed else "",
            "market_cap_usd_b_secondary": pd.NA,
            "discovery_market_cap_usd": cap_usd,
            "discovery_market_cap_native": cap_native,
            "discovery_market_cap_currency": "KRW" if is_kr else "USD",
            # FX evidence is stored only with a new discovery row. It is not
            # backfilled onto an old cap observation whose conversion basis is unknown.
            "discovery_usdkrw_rate": usdkrw_rate if is_kr and usdkrw_rate is not None else pd.NA,
            "discovery_usdkrw_rate_source": (usdkrw_source if is_kr else ""),
            "discovery_usdkrw_rate_date": (usdkrw_date if is_kr else ""),
            "discovery_source": "KIS market-cap ranking",
            "discovered_at": discovered_at,
            "discovery_cap_threshold_pass": cap_pass,
            "discovery_security_type": security_class,
            "discovery_industry_code": str(item.get("master_industry_code", "") or "").strip(),
            "discovery_dr_country_code": discovery_dr_country_code,
            # Curated first-pass suggestions are kept separate from reviewed fields.
            "proposed_market": mapping_suggestion.get("proposed_market", ""),
            "proposed_sector": mapping_suggestion.get("proposed_sector", ""),
            "proposed_asset_type": mapping_suggestion.get("proposed_asset_type", ""),
            "proposed_market_benchmark": mapping_suggestion.get("proposed_market_benchmark", ""),
            "proposed_sector_benchmark": mapping_suggestion.get("proposed_sector_benchmark", ""),
            "mapping_status": mapping_suggestion.get("mapping_status", "sector_mapping_missing"),
            "mapping_note": mapping_suggestion.get("mapping_note", ""),
            "discovery_review_reason": reason,
        })
    return pd.DataFrame(rows).drop_duplicates("symbol", keep="first") if rows else pd.DataFrame()


def merge_candidate_discoveries(existing_candidates: pd.DataFrame, discovered_rows: pd.DataFrame,
                                active_universe: pd.DataFrame) -> tuple[pd.DataFrame, int]:
    """Append only unseen symbols; never overwrite existing review decisions."""
    existing = existing_candidates.copy()
    # Keep the evidence schema stable even on runs with no newly added candidates.
    # Historical rows remain blank because their original FX conversion basis is unknown.
    for field in (
        "discovery_usdkrw_rate",
        "discovery_usdkrw_rate_source",
        "discovery_usdkrw_rate_date",
    ):
        if field not in existing.columns:
            existing[field] = pd.NA if field == "discovery_usdkrw_rate" else ""
    discovered_evidence = discovered_rows.copy() if discovered_rows is not None else pd.DataFrame()
    # Backfill only missing raw evidence and first-pass suggestions. Never overwrite
    # reviewed sector/benchmark fields, activation status, or an existing suggestion.
    evidence_fields = [
        "discovery_industry_code",
        "discovery_dr_country_code",
        "proposed_market",
        "proposed_sector",
        "proposed_asset_type",
        "proposed_market_benchmark",
        "proposed_sector_benchmark",
        "mapping_status",
        "mapping_note",
    ]
    if (
        not existing.empty
        and not discovered_evidence.empty
        and "symbol" in existing.columns
        and "symbol" in discovered_evidence.columns
    ):
        existing["symbol"] = existing["symbol"].astype(str).str.strip().str.upper()
        available_fields = [field for field in evidence_fields if field in discovered_evidence.columns]
        if available_fields:
            evidence = discovered_evidence[["symbol", *available_fields]].copy()
            evidence["symbol"] = evidence["symbol"].astype(str).str.strip().str.upper()
            evidence = evidence.drop_duplicates("symbol", keep="first").set_index("symbol")
            for field in available_fields:
                if field not in existing.columns:
                    existing[field] = ""
                current = existing[field].fillna("").astype(str).str.strip()
                incoming = existing["symbol"].map(evidence[field]).fillna("").astype(str).str.strip()
                missing = current.eq("") & incoming.ne("")
                existing.loc[missing, field] = incoming[missing]
    # Re-evaluate only missing/stale *suggestion* fields for every existing candidate,
    # even when a symbol is absent from today's top ranking pages. This is not a
    # verification step and never changes reviewed sector/benchmark or activation fields.
    if not existing.empty and "symbol" in existing.columns:
        suggestion_fields = [
            "proposed_market", "proposed_sector", "proposed_asset_type",
            "proposed_market_benchmark", "proposed_sector_benchmark",
            "mapping_status", "mapping_note",
        ]
        for field in suggestion_fields:
            if field not in existing.columns:
                existing[field] = ""
        for idx, candidate in existing.iterrows():
            symbol = str(candidate.get("symbol", "") or "").strip().upper()
            exchange = str(candidate.get("exchange", "") or "").strip().upper()
            raw_country = candidate.get("discovery_dr_country_code", "")
            issuer_country = "" if pd.isna(raw_country) else str(raw_country).strip().upper()
            if not symbol or not exchange:
                continue
            suggestion = proposed_stock_mapping(symbol, exchange, issuer_country_code=issuer_country)
            for field in ("proposed_market", "proposed_asset_type", "proposed_market_benchmark"):
                current = str(existing.at[idx, field] or "").strip()
                proposed = str(suggestion.get(field, "") or "").strip()
                if not current and proposed:
                    existing.at[idx, field] = proposed
            current_sector = str(existing.at[idx, "proposed_sector"] or "").strip()
            proposed_sector = str(suggestion.get("proposed_sector", "") or "").strip()
            mapping_was_missing = str(existing.at[idx, "mapping_status"] or "").strip() == "sector_mapping_missing"
            if not current_sector and proposed_sector:
                existing.at[idx, "proposed_sector"] = proposed_sector
                current_sector = proposed_sector
            if current_sector:
                current_benchmark = str(existing.at[idx, "proposed_sector_benchmark"] or "").strip()
                proposed_benchmark = str(suggestion.get("proposed_sector_benchmark", "") or "").strip()
                if not current_benchmark and proposed_benchmark:
                    existing.at[idx, "proposed_sector_benchmark"] = proposed_benchmark
                if mapping_was_missing:
                    # A suggestion may have been backfilled by an earlier run while
                    # its old "missing" status survived. Reconcile status separately.
                    existing.at[idx, "mapping_status"] = "first_pass_review_required"
                    current_note = str(existing.at[idx, "mapping_note"] or "").strip()
                    if not current_note or "No ticker sector mapping" in current_note or "KRX sector benchmark not mapped" in current_note:
                        existing.at[idx, "mapping_note"] = str(suggestion.get("mapping_note", "") or "")
            elif not str(existing.at[idx, "mapping_status"] or "").strip():
                existing.at[idx, "mapping_status"] = str(suggestion.get("mapping_status", "sector_mapping_missing") or "sector_mapping_missing")
                if not str(existing.at[idx, "mapping_note"] or "").strip():
                    existing.at[idx, "mapping_note"] = str(suggestion.get("mapping_note", "") or "")
    if existing.empty:
        existing = pd.DataFrame(columns=[
            "symbol", "name", "market", "sector", "asset_type", "market_benchmark",
            "sector_benchmark", "exchange", "country", "currency", "instrument_type",
            "identity_status", "market_cap_status", "provider_status", "activation_status",
            "review_note", "identity_evidence_url", "identity_reviewed_at",
            "market_cap_source_url", "market_cap_asof", "depositary_ratio_status",
            "market_cap_usd_b_secondary",
        ])
    known = set(existing.get("symbol", pd.Series(dtype=str)).astype(str).str.strip().str.upper()) - {""}
    active = set(active_universe.get("symbol", pd.Series(dtype=str)).astype(str).str.strip().str.upper()) - {""}
    if discovered_rows is None or discovered_rows.empty:
        return existing, 0
    new = discovered_rows.copy()
    new["symbol"] = new["symbol"].astype(str).str.strip().str.upper()
    new = new[~new["symbol"].isin(known | active)].drop_duplicates("symbol", keep="first")
    if new.empty:
        return existing, 0
    columns = list(existing.columns) + [col for col in new.columns if col not in existing.columns]
    combined = pd.concat([existing.reindex(columns=columns), new.reindex(columns=columns)], ignore_index=True)
    return combined, len(new)


def _load_krx_master() -> pd.DataFrame:
    frames = []
    for market in ("KOSPI", "KOSDAQ"):
        master = download_krx_master(market)
        if master is None or master.empty:
            continue
        frame = master[["symbol", "instrument_class"]].copy()
        frame["master_security_type"] = frame["instrument_class"].map({
            "stock_candidate": "2", "etp_candidate": "3",
        }).fillna("4")
        frame["master_dr_flag"] = ""
        frame["master_dr_country_code"] = ""
        frame["master_industry_code"] = ""
        frames.append(frame)
    if not frames:
        return pd.DataFrame(columns=[
            "symbol", "master_security_type", "master_dr_flag", "master_dr_country_code", "master_industry_code",
        ])
    return pd.concat(frames, ignore_index=True).drop_duplicates("symbol", keep="first")


def collection_status(meta: dict) -> str:
    """Treat a successful API call with known incomplete ranking coverage as partial."""
    if meta.get("partial_collection") or meta.get("ranking_coverage_warning_count", 0):
        return "partial_success"
    return "success"


def summarize_ranking_coverage(page_counts: dict, page_diagnostics: dict, stop_reasons: dict | None = None) -> dict:
    """Report provider-declared ranking totals without assuming pagination is complete."""
    reported_totals = {}
    returned_rows = {}
    warnings = {}
    unique_symbols = {}
    duplicate_rows = {}
    for market, pages in (page_diagnostics or {}).items():
        pages = pages or []
        rows = sum(int(page.get("rows", 0) or 0) for page in pages)
        total_values = []
        for page in pages:
            output1 = page.get("output1") or {}
            for key in ("trec", "TOTAL_COUNT", "total_count", "total"):
                try:
                    value = int(str(output1.get(key, "")).strip())
                except (TypeError, ValueError):
                    continue
                if value > 0:
                    total_values.append(value)
                    break
        reported = max(total_values) if total_values else None
        returned_rows[market] = rows
        reported_totals[market] = reported
        # Older diagnostics may lack identity counts; do not invent uniqueness.
        unique = (sum(int(page["new_symbols"]) for page in pages)
                  if pages and all("new_symbols" in page for page in pages) else None)
        unique_symbols[market] = unique
        duplicate_rows[market] = rows - unique if unique is not None else None
        if reported is not None and reported > rows:
            warnings[market] = (
                f"Provider reported {reported} ranking rows but only {rows} were returned; "
                "ranking coverage is incomplete or provider totals have different semantics."
            )
        reason = (stop_reasons or {}).get(market)
        if reason in {"no_new_symbols", "page_limit", "unconfirmed_header"}:
            warnings[market] = (
                f"Ranking stopped: {reason}; returned rows={rows}, unique symbols={unique}. "
                "Full-market coverage is unverified; provider total semantics are unverified."
            )
    return {
        "ranking_reported_total_rows": reported_totals,
        "ranking_rows_returned_by_market": returned_rows,
        "ranking_unique_symbols_by_market": unique_symbols,
        "ranking_duplicate_rows_by_market": duplicate_rows,
        "ranking_coverage_warnings": warnings,
        "ranking_coverage_warning_count": len(warnings),
    }


def collect_discoveries(client, usdkrw: float | None = None, usdkrw_source: str = "", usdkrw_date: str | None = None, usdkrw_is_configured: bool = False) -> tuple[pd.DataFrame, dict]:
    """Collect each market independently; report partial failures without hiding them."""
    raw_frames, page_counts, pagination_stalled, market_errors = [], {}, {}, {}
    pagination_output1_keys, pagination_page_diagnostics, successful_markets = {}, {}, []
    pagination_stop_reasons = {}
    try:
        master = fetch_us_security_master(exchanges=("NAS", "NYS", "AMS"))
    except Exception as exc:
        master = pd.DataFrame(columns=[
            "listing_exchange", "symbol", "master_security_type", "master_dr_flag",
            "master_dr_country_code", "master_industry_code", "english_name",
        ])
        market_errors["US_SECURITY_MASTER"] = f"{type(exc).__name__}: {str(exc)[:300]}"

    for exchange in ("NAS", "NYS", "AMS"):
        key = f"US_{exchange}"
        try:
            raw = fetch_us_market_cap_candidates(client, exchange=exchange, max_pages=50)
            page_counts[key] = int(raw.attrs.get("ranking_pages_fetched", 0))
            pagination_stalled[key] = bool(raw.attrs.get("ranking_pagination_stalled", False))
            pagination_stop_reasons[key] = raw.attrs.get("ranking_stop_reason", "unconfirmed_header")
            pagination_output1_keys[key] = list(raw.attrs.get("ranking_output1_keys", []))
            pagination_page_diagnostics[key] = list(raw.attrs.get("ranking_page_diagnostics", []))
            if raw.empty:
                market_errors[key] = "KIS returned no ranking rows."
                continue
            successful_markets.append(key)
            raw["symb"] = raw["symb"].astype(str).str.strip().str.upper()
            current_master = master[master["listing_exchange"].astype(str).str.upper().eq(exchange)].copy()
            current_master["symbol"] = current_master["symbol"].astype(str).str.strip().str.upper()
            merged = raw.merge(
                current_master[["symbol", "master_security_type", "master_dr_flag",
                                "master_dr_country_code", "master_industry_code", "english_name"]],
                left_on="symb", right_on="symbol", how="left",
            )
            merged["ename"] = merged["ename"].where(
                merged["ename"].astype(str).str.strip().ne(""), merged["english_name"]
            )
            raw_frames.append(merged.drop(columns=["symbol", "english_name"], errors="ignore"))
        except Exception as exc:
            market_errors[key] = f"{type(exc).__name__}: {str(exc)[:300]}"

    try:
        krx = fetch_korea_market_cap_candidates(client, market="0000", max_pages=10)
        page_counts["KRX_all"] = int(krx.attrs.get("ranking_pages_fetched", 0))
        pagination_stalled["KRX_all"] = bool(krx.attrs.get("ranking_pagination_stalled", False))
        if krx.empty:
            market_errors["KRX_all"] = "KIS returned no ranking rows."
        else:
            successful_markets.append("KRX_all")
            krx["mksc_shrn_iscd"] = krx["mksc_shrn_iscd"].astype(str).str.strip().str.zfill(6)
            try:
                krx_master = _load_krx_master()
            except Exception as exc:
                krx_master = pd.DataFrame(columns=[
                    "symbol", "master_security_type", "master_dr_flag",
                    "master_dr_country_code", "master_industry_code",
                ])
                market_errors["KRX_SECURITY_MASTER"] = f"{type(exc).__name__}: {str(exc)[:300]}"
            krx_master["symbol"] = krx_master["symbol"].astype(str).str.strip().str.zfill(6)
            krx = krx.merge(krx_master, left_on="mksc_shrn_iscd", right_on="symbol", how="left")
            raw_frames.append(krx.drop(columns=["symbol"], errors="ignore"))
    except Exception as exc:
        market_errors["KRX_all"] = f"{type(exc).__name__}: {str(exc)[:300]}"

    raw = pd.concat(raw_frames, ignore_index=True, sort=False) if raw_frames else pd.DataFrame()
    # Keep the full KIS stock master as a separate cap-unknown review inventory.
    # This prevents ranking pagination gaps from hiding unranked listed companies.
    unranked_master = build_unranked_us_stock_master(master, raw)
    UNRANKED_US_MASTER_PATH.parent.mkdir(parents=True, exist_ok=True)
    unranked_master.to_csv(UNRANKED_US_MASTER_PATH, index=False)
    # Candidates that rank are missing above; keep their KIS identity rows. A failed download keeps the
    # last file and records that it is not fresh.
    if CANDIDATES_PATH.exists():
        registry = pd.read_csv(CANDIDATES_PATH, dtype=str, keep_default_na=False)
        write_candidate_us_master(
            CANDIDATE_US_MASTER_PATH, master, registry, unranked_master,
            attempted_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
            error=market_errors.get("US_SECURITY_MASTER", "empty_master"))
    if raw.empty:
        raise RuntimeError("All candidate markets failed; " + "; ".join(
            f"{key}: {value}" for key, value in sorted(market_errors.items())
        ))
    kis_ranking_rate = extract_kis_ranking_usdkrw_rate(pagination_page_diagnostics)
    effective_usdkrw = usdkrw
    effective_fx_source = usdkrw_source
    effective_fx_date = usdkrw_date
    if kis_ranking_rate is not None and not usdkrw_is_configured:
        effective_usdkrw = kis_ranking_rate
        effective_fx_source = "KIS US market-cap ranking output1.t_rate"
        effective_fx_date = datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat()
    normalized = normalize_market_cap_candidates(raw, min_cap_usd=MIN_CAP_USD, usdkrw=effective_usdkrw)
    ranking_coverage = summarize_ranking_coverage(page_counts, pagination_page_diagnostics, pagination_stop_reasons)
    return normalized, {
        **ranking_coverage,
        "ranking_pages_fetched": page_counts,
        "ranking_pagination_stalled": pagination_stalled,
        "ranking_stop_reasons": pagination_stop_reasons,
        "ranking_output1_keys": pagination_output1_keys,
        "ranking_page_diagnostics": pagination_page_diagnostics,
        "unranked_us_master_symbols_found": int(len(unranked_master)),
        "unranked_us_master_path": str(UNRANKED_US_MASTER_PATH.relative_to(ROOT)),
        "market_errors": market_errors,
        "partial_collection": bool(market_errors or ranking_coverage["ranking_coverage_warning_count"]),
        "partial_collection_reasons": [
            *([f"market_errors:{len(market_errors)}"] if market_errors else []),
            *([f"ranking_coverage_warnings:{ranking_coverage['ranking_coverage_warning_count']}"] if ranking_coverage["ranking_coverage_warning_count"] else []),
        ],
        "successful_market_count": len(successful_markets),
        "successful_markets": successful_markets,
        "raw_ranking_rows": int(len(raw)),
        "normalized_rows": int(len(normalized)),
        "usdkrw_rate_used": effective_usdkrw,
        "usdkrw_rate_source": effective_fx_source,
        "usdkrw_rate_date": effective_fx_date,
        "kis_ranking_usdkrw_rate": kis_ranking_rate,
    }


def _write_status(status: dict) -> None:
    STATUS_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATUS_PATH.write_text(json.dumps(status, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    started = datetime.now(timezone.utc)
    discovered_at = started.astimezone(ZoneInfo("Asia/Seoul")).date().isoformat()
    rate_text = os.getenv("USD_KRW_RATE", "").strip()
    client = KISOverseasPrices(paper=False)
    usdkrw, usdkrw_source, usdkrw_date = resolve_usdkrw_rate(rate_text)
    try:
        normalized, meta = collect_discoveries(
            client, usdkrw=usdkrw, usdkrw_source=usdkrw_source,
            usdkrw_date=usdkrw_date, usdkrw_is_configured=bool(rate_text),
        )
        discoveries = build_discovered_candidate_rows(
            normalized, discovered_at,
            usdkrw_rate=meta.get("usdkrw_rate_used"),
            usdkrw_source=meta.get("usdkrw_rate_source", ""),
            usdkrw_date=meta.get("usdkrw_rate_date"),
        )
        existing = pd.read_csv(CANDIDATES_PATH, dtype=str, keep_default_na=False) if CANDIDATES_PATH.exists() else pd.DataFrame()
        active = pd.read_csv(UNIVERSE_PATH, dtype=str, keep_default_na=False) if UNIVERSE_PATH.exists() else pd.DataFrame(columns=["symbol"])
        discovered_symbols = set(discoveries.get("symbol", pd.Series(dtype=str)).astype(str).str.strip().str.upper()) - {""}
        existing_symbols = set(existing.get("symbol", pd.Series(dtype=str)).astype(str).str.strip().str.upper()) - {""}
        active_symbols = set(active.get("symbol", pd.Series(dtype=str)).astype(str).str.strip().str.upper()) - {""}
        existing_overlap_count = len(discovered_symbols & existing_symbols)
        active_overlap_count = len((discovered_symbols & active_symbols) - existing_symbols)
        unseen_discovery_count = len(discovered_symbols - existing_symbols - active_symbols)
        combined, added = merge_candidate_discoveries(existing, discoveries, active)
        combined.to_csv(CANDIDATES_PATH, index=False)
        status = {
            "status": collection_status(meta), "started_at_utc": started.isoformat(),
            "finished_at_utc": datetime.now(timezone.utc).isoformat(),
            "discovered_at_kst": discovered_at, "minimum_stock_market_cap_usd": MIN_CAP_USD,
            "existing_candidate_count": int(len(existing)), "normalized_ranking_rows": int(meta["normalized_rows"]),
            "eligible_pending_rows_found": int(len(discoveries)),
            "eligible_unique_symbols_found": int(len(discovered_symbols)),
            "eligible_symbols_already_in_candidate_list": int(existing_overlap_count),
            "eligible_symbols_already_active": int(active_overlap_count),
            "eligible_symbols_not_previously_known": int(unseen_discovery_count),
            "new_candidates_added": int(added),
            "candidate_count_after_update": int(len(combined)), **meta,
            "usdkrw_rate_source": meta.get("usdkrw_rate_source", usdkrw_source),
            "usdkrw_rate_date": meta.get("usdkrw_rate_date", usdkrw_date),
            "note": "Discovery only. No candidate was activated. Unknown market caps and identities remain pending review. KRX USD cap screening is deferred if a fresh FX reference rate is unavailable.",
        }
        _write_status(status)
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:
        _write_status({
            "status": "failed", "started_at_utc": started.isoformat(),
            "failed_at_utc": datetime.now(timezone.utc).isoformat(),
            "discovered_at_kst": discovered_at, "error_type": type(exc).__name__,
            "error": str(exc)[:1000],
            "usdkrw_rate_used": usdkrw,
            "usdkrw_rate_source": usdkrw_source,
            "usdkrw_rate_date": usdkrw_date,
            "note": "No candidate activation. Review this failed discovery attempt before retrying.",
        })
        raise


if __name__ == "__main__":
    raise SystemExit(main())
