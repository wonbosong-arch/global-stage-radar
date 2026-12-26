"""Refresh pending candidate price history into a separate review-only file."""
from __future__ import annotations
import json
import math
import os
import time
from datetime import datetime, timezone
from hashlib import file_digest
from pathlib import Path
from zoneinfo import ZoneInfo
import pandas as pd
from automation.check_scheduled_daily_prices import (
    completed_symbols, read_status, saved_closes, write_step_outputs,
)
from data_providers import KISUSProvider, KISKoreaProvider
from kis_auth import KISError, RESERVATION_SECONDS, TokenStoreError
from kis_provider import KISOverseasPrices
from kis_domestic_provider import KISDomesticPrices
from market_data import completed_bar_cutoff_date, scheduled_session_date
from us_regular_close import settle_latest_bar
from us_listing_events import apply_listing_transfers, transfer_confirmed
from candidate_refresh_state import (
    collection_plan, classify_failure, publish_snapshot, read_collection_status,
    update_symbol_state, validate_prices,
)

ROOT = Path(__file__).resolve().parent
CANDIDATES = ROOT / "data" / "stock_universe_candidates.csv"
UNIVERSE = ROOT / "data" / "monitoring_universe.csv"
PRICES = ROOT / "data" / "candidate_daily_prices.csv"
STATUS = ROOT / "data" / "candidate_daily_prices_status.json"


def filter_candidate_completed_bars(frame, exchange_by_symbol, now_kst):
    """Reject invalid/future dates and incomplete local sessions, including old snapshots."""
    result = frame.copy()
    if result.empty:
        return result
    result["symbol"] = result["symbol"].astype(str).str.strip().str.upper()
    result["date"] = pd.to_datetime(result["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    allowed = result["date"].notna() & result["date"].le(now_kst.date().isoformat())
    for symbol, exchange in exchange_by_symbol.items():
        mask = result["symbol"].eq(symbol)
        cutoff = completed_bar_cutoff_date(exchange, now_kst=now_kst)
        allowed.loc[mask] &= result.loc[mask, "date"].le(cutoff)
    return result.loc[allowed].reset_index(drop=True)


def fetch_candidate_daily(row, us_provider, korea_provider, max_pages=3):
    """Fetch a candidate using its listing venue, not its issuer country."""
    requested_exchange = str(row.exchange).strip().upper()
    if requested_exchange == "KRX":
        bars = korea_provider.fetch_daily(
            row.symbol, market="South Korea", asset_type=row.asset_type,
            exchange="KRX", max_pages=max_pages
        )
        return bars, "KRX"
    bars = us_provider.fetch_daily(
        row.symbol, market="United States", asset_type="stock",
        exchange=requested_exchange, max_pages=max_pages
    )
    return bars, requested_exchange


def is_kis_auth_failure(exc):
    return isinstance(exc, TokenStoreError) or (
        isinstance(exc, KISError) and "kis token request failed" in str(exc).lower()
    )


def fetch_candidate_with_auth_retry(row, us_provider, korea_provider, *, max_pages, deadline):
    """Retry the same candidate once after the shared issuance reservation can expire."""
    try:
        return fetch_candidate_daily(row, us_provider, korea_provider, max_pages=max_pages)
    except KISError as exc:
        message = str(exc).lower()
        transient = isinstance(exc, TokenStoreError) or any(
            marker in message for marker in (
                "network error", "temporarily deferred", "in cooldown",
                "http 429,", "http 500,", "http 502,", "http 503,", "http 504,",
            )
        )
        delay = RESERVATION_SECONDS + 5
        if not is_kis_auth_failure(exc) or not transient:
            raise
        if deadline is not None and time.monotonic() + delay >= deadline:
            raise
        print("KIS candidate auth unavailable; retrying once after the shared cooldown.", flush=True)
        time.sleep(delay)
        return fetch_candidate_daily(row, us_provider, korea_provider, max_pages=max_pages)


def merge_listing_transfer_history(
    current_bars: pd.DataFrame,
    prior_exchange_bars: pd.DataFrame,
    transfer_date: str = "2026-10-05",
) -> tuple[pd.DataFrame, int]:
    """Join documented pre-transfer venue history with current venue bars, current rows winning duplicates."""
    current = current_bars.copy()
    prior = prior_exchange_bars.copy()
    if current.empty or prior.empty or "date" not in current.columns or "date" not in prior.columns:
        return current, 0

    current["date"] = pd.to_datetime(current["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    prior["date"] = pd.to_datetime(prior["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    current = current.dropna(subset=["date"])
    prior = prior.dropna(subset=["date"])
    cutoff = pd.Timestamp(transfer_date).strftime("%Y-%m-%d")
    prior = prior[prior["date"] < cutoff].copy()
    if prior.empty:
        return current, 0

    current_dates = set(current["date"].astype(str))
    rows_added = len(set(prior["date"].astype(str)) - current_dates)
    combined = pd.concat([prior, current], ignore_index=True, sort=False)
    if "symbol" in combined.columns:
        combined["symbol"] = combined["symbol"].astype(str).str.strip().str.upper()
        combined = combined.drop_duplicates(["symbol", "date"], keep="last")
    else:
        combined = combined.drop_duplicates(["date"], keep="last")
    combined = combined.sort_values("date").reset_index(drop=True)
    return combined, rows_added


def transferred_listing_bars(bars, previous, symbol, effective):
    """New-venue bars from the transfer on, once they continue the saved price of the same security.

    The saved pre-transfer history is never replaced. Without a real trade there, or with a break in
    the price level, the new route is unverified and nothing is saved.
    """
    current = bars[bars["date"].ge(effective)].sort_values("date")
    prior = previous[previous["symbol"].eq(symbol) & previous["date"].lt(effective)]
    if not current.empty and not transfer_confirmed(pd.concat([prior, current], ignore_index=True), symbol, effective):
        raise ListingTransferMismatch(f"{symbol} new-venue bars do not continue the saved history")
    return current


class ListingTransferMismatch(Exception):
    """The new venue's prices do not continue the saved listing."""


def history_pages_for_candidate(symbol: str, prior_row_counts: dict[str, int], max_pages_new: int = 3) -> int:
    """Fetch more history only for candidates whose stored history is below the Stage gate."""
    normalized = str(symbol).strip().upper()
    if normalized not in prior_row_counts:
        return max_pages_new
    if int(prior_row_counts.get(normalized, 0) or 0) < 150:
        return 5
    return 1


def preserve_failed_symbol_history(
    fresh: pd.DataFrame,
    errors: list[dict],
    previous_path: Path = PRICES,
) -> tuple[pd.DataFrame, list[str]]:
    """Keep history for failed or partially refreshed symbols; fresh rows win duplicates."""
    failed_symbols = {
        str(item.get("symbol", "")).strip().upper()
        for item in errors
        if str(item.get("symbol", "")).strip() not in {"", "*"}
    }
    fresh_frame = fresh.copy()
    if not previous_path.exists():
        return fresh_frame, []

    previous = pd.read_csv(previous_path, dtype={"symbol": str})
    if previous.empty or not {"symbol", "date"}.issubset(previous.columns):
        return fresh_frame, []

    previous["symbol"] = previous["symbol"].astype(str).str.strip().str.upper()
    fresh_symbols = (
        set(fresh_frame["symbol"].astype(str).str.strip().str.upper())
        if "symbol" in fresh_frame.columns else set()
    )
    symbols_to_preserve = failed_symbols | fresh_symbols
    if not symbols_to_preserve:
        return fresh_frame, []

    preserved_rows = previous[previous["symbol"].isin(symbols_to_preserve)].copy()
    preserved_symbols = sorted(
        set(preserved_rows["symbol"].unique().tolist()) & failed_symbols
    )
    if preserved_rows.empty:
        return fresh_frame, []

    combined = pd.concat([preserved_rows, fresh_frame], ignore_index=True, sort=False)
    combined["symbol"] = combined["symbol"].astype(str).str.strip().str.upper()
    combined["date"] = pd.to_datetime(combined["date"], errors="coerce").dt.strftime("%Y-%m-%d")
    combined = combined.dropna(subset=["date"])
    combined = combined.drop_duplicates(["symbol", "date"], keep="last")
    combined = combined.sort_values(["symbol", "date"]).reset_index(drop=True)
    return combined, preserved_symbols


def pending_candidates(day):
    """Review-pending candidates that are not in the operating universe, on their current venue."""
    candidates = pd.read_csv(CANDIDATES, dtype={"symbol": str})
    universe = pd.read_csv(UNIVERSE, dtype={"symbol": str})
    # Fill only textual columns; blanket fillna("") on numeric columns emits
    # pandas compatibility warnings and may become an error in future releases.
    for frame in (candidates, universe):
        text_columns = frame.select_dtypes(include=["object", "string"]).columns
        frame[text_columns] = frame[text_columns].fillna("")
    active = set(universe["symbol"].str.strip().str.upper())
    candidates = candidates[candidates["activation_status"].eq("pending_review")].copy()
    candidates["symbol"] = candidates["symbol"].str.strip().str.upper()
    candidates = apply_listing_transfers(candidates, day)
    return candidates[~candidates["symbol"].isin(active)].drop_duplicates("symbol")


def main() -> int:
    key, secret = os.environ.get("KIS_APP_KEY", ""), os.environ.get("KIS_APP_SECRET", "")
    if not key or not secret:
        raise RuntimeError("Repository secrets KIS_APP_KEY and KIS_APP_SECRET are required.")
    if os.environ.get("CANDIDATE_MARKET") == "KRX":
        return refresh_domestic(key, secret)
    started_at_utc = datetime.now(timezone.utc)
    candidates = pending_candidates(started_at_utc.astimezone(ZoneInfo("America/New_York")).date())
    budget_seconds = float(os.environ.get("CANDIDATE_REFRESH_BUDGET_SECONDS", "0"))
    if budget_seconds < 0 or not math.isfinite(budget_seconds):
        raise ValueError("CANDIDATE_REFRESH_BUDGET_SECONDS must be finite and nonnegative")
    started_at = time.monotonic()
    deadline = started_at + budget_seconds if budget_seconds > 0 else None
    now_kst = started_at_utc.astimezone(ZoneInfo("Asia/Seoul"))
    exchange_by_symbol = {
        row.symbol: str(row.exchange).strip().upper()
        for row in candidates.itertuples(index=False)
    }
    us_provider = KISUSProvider(KISOverseasPrices(app_key=key, app_secret=secret))
    korea_provider = KISKoreaProvider(KISDomesticPrices(app_key=key, app_secret=secret))
    previous = pd.read_csv(PRICES, dtype={"symbol": str}) if PRICES.exists() else pd.DataFrame(
        columns=["date", "symbol", "open", "high", "low", "close", "volume"]
    )
    previous = validate_prices(filter_candidate_completed_bars(previous, exchange_by_symbol, now_kst))
    prior_row_counts = previous.groupby("symbol")["date"].nunique().astype(int).to_dict()
    previous_status = read_collection_status(STATUS, PRICES)
    scheduled_slot = os.environ.get("CANDIDATE_SCHEDULED_SLOT", "")
    last_completed_slot = previous_status.get("last_completed_scheduled_slot", "")
    candidates, collection_state, skipped_symbols = collection_plan(
        candidates, previous, previous_status, started_at_utc
    )
    listing_exclusions = {
        symbol: entry["listing_end"] for symbol, entry in collection_state.items() if "listing_end" in entry
    }
    requested_symbols = set(collection_state) - listing_exclusions.keys()
    completed = completed_symbols(previous_status, scheduled_slot) & set(previous["symbol"])
    # Set by a Korean-only run that found an unverified file: progress saved before it proves nothing.
    revalidation = previous_status.get("full_revalidation_required")
    if revalidation and revalidation.get("refetch_slot") != scheduled_slot:
        completed = set()
    candidates = candidates[~candidates["symbol"].isin(completed)]
    slot = datetime.fromisoformat(scheduled_slot) if scheduled_slot else None
    expected_by_exchange = {
        exchange: scheduled_session_date(exchange, slot) for exchange in set(exchange_by_symbol.values())
    } if slot else {}
    planned_symbols = candidates["symbol"].tolist()
    deferred_symbols, attempted_symbols = [], []
    frames, errors, fresh_data_symbols, provider_observations = [], [], [], []
    stop_reason, regular_closes = None, {}

    def save_progress(pending, finished):
        fresh = pd.concat(frames, ignore_index=True) if frames else previous.iloc[:0].copy()
        combined = pd.concat([previous, fresh], ignore_index=True).drop_duplicates(["symbol", "date"], keep="last")
        combined = validate_prices(combined)
        available = set(combined["symbol"])
        preserved = sorted((set(previous["symbol"]) & available) - set(fresh_data_symbols))
        coverage = []
        for symbol, group in combined.groupby("symbol"):
            coverage.append({"symbol": symbol, "rows": int(group["date"].nunique()),
                             "first_date": group["date"].min(), "latest_date": group["date"].max()})
        completed_at = datetime.now(timezone.utc)
        status = {
            "status_schema_version": 2,
            "started_at_utc": started_at_utc.isoformat(),
            "finished_at_utc": completed_at.isoformat() if finished else None,
            "updated_at_utc": completed_at.isoformat(),
            "updated_at_kst": completed_at.astimezone(ZoneInfo("Asia/Seoul")).isoformat(),
            "collection_phase": "finished" if finished else "in_progress",
            "requested_symbols": len(requested_symbols),
            "attempted_symbol_count": len(attempted_symbols),
            "fresh_data_symbols": sorted(fresh_data_symbols),
            "fresh_data_symbol_count": len(fresh_data_symbols),
            "failed_symbols": sorted({e["symbol"] for e in errors}),
            "failed_symbol_count": len(errors), "error_count": len(errors), "errors": list(errors),
            "deferred_symbols": list(deferred_symbols), "deferred_symbol_count": len(deferred_symbols),
            "pending_symbols": list(pending),
            "skipped_symbols": skipped_symbols, "skipped_symbol_count": len(skipped_symbols),
            "listing_exclusions": listing_exclusions,
            "us_regular_close": {name: len(symbols) for name, symbols in sorted(regular_closes.items())},
            "us_regular_close_unconfirmed": sorted(regular_closes.get("unconfirmed", [])),
            "symbols_with_data": len(available),
            "symbols_preserved_from_previous_snapshot": preserved,
            "preserved_symbol_count": len(preserved),
            "missing_symbols": sorted(set(requested_symbols) - available),
            "missing_symbol_count": len(set(requested_symbols) - available),
            "refresh_complete": finished and len(fresh_data_symbols) == len(requested_symbols),
            "per_symbol_coverage": coverage, "provider_observations": list(provider_observations),
            "collection_state": collection_state,
            "data_note": "Separate manual review snapshot; exchange response metadata is diagnostic only and never verifies identity or activates candidates.",
        }
        if "domestic_close" in previous_status:
            status["domestic_close"] = previous_status["domestic_close"]
        completed_slot = last_completed_slot
        if scheduled_slot:
            status["scheduled_slot"] = scheduled_slot
            status["scheduled_completed_symbols"] = sorted(completed)
            retryable_errors = [item for item in errors if item["category"] != "unsupported_symbol"]
            if finished and not deferred_symbols and not retryable_errors and completed:
                completed_slot = scheduled_slot
                verified = scheduled_slot >= last_completed_slot
            else:
                verified = False
        else:
            verified = False
        if revalidation and not verified:
            status["full_revalidation_required"] = (
                {**revalidation, "refetch_slot": scheduled_slot} if scheduled_slot else revalidation)
        if completed_slot:
            status["last_completed_scheduled_slot"] = completed_slot
        if deferred_symbols:
            status["data_note"] += " Unprocessed candidates retain available history and are prioritized next run."
        if stop_reason:
            status["stop_reason"] = stop_reason
        publish_snapshot(combined, status, PRICES, STATUS)
        return status

    for i, row in enumerate(candidates.itertuples(index=False)):
        if deadline is not None and time.monotonic() >= deadline:
            stop_reason = "time_budget_reached"
            deferred_symbols = planned_symbols[i:]
            break
        attempted_symbols.append(row.symbol)
        outcome = "succeeded"
        try:
            # Existing Stage-ready histories need only a recent page. Retry short histories
            # more deeply; new candidates get the standard initial backfill.
            max_pages = history_pages_for_candidate(row.symbol, prior_row_counts)
            bars, exchange_used = fetch_candidate_with_auth_retry(
                row, us_provider, korea_provider, max_pages=max_pages, deadline=deadline
            )
            history_extension_status = "not_applicable"
            history_extension_rows_added = 0
            history_extension_source_url = ""
            # Energy Transfer moved its unchanged ET ticker from NYSE to TXSE on
            # 2026-10-05. KIS currently returns only post-transfer rows via the
            # candidate's AMS route, so retain documented pre-transfer NYSE history.
            if str(row.symbol).strip().upper() == "ET" and str(row.exchange).strip().upper() == "AMS" and len(bars) < 150:
                history_extension_source_url = "https://ir.energytransfer.com/news-releases/news-release-details/energy-transfer-transfer-stock-exchange-listings-texas-stock"
                try:
                    prior_venue_bars = us_provider.client.daily_bars(
                        str(row.symbol).strip().upper(),
                        exchange="NYS",
                        end_date="20261002",
                        max_pages=5,
                    )
                    bars, history_extension_rows_added = merge_listing_transfer_history(
                        bars, prior_venue_bars, transfer_date="2026-10-05"
                    )
                    history_extension_status = (
                        "pre_transfer_history_added" if history_extension_rows_added > 0
                        else "no_pre_transfer_history_returned"
                    )
                    if history_extension_rows_added > 0:
                        exchange_used = "AMS_current+NYS_pre_transfer"
                except Exception as history_exc:
                    # Preserve current venue data even if the historical venue query fails.
                    history_extension_status = f"historical_query_failed:{type(history_exc).__name__}"
            if not bars.empty:
                response_symbols = bars.get("symbol", pd.Series(dtype=str)).astype(str).str.strip().str.upper()
                if response_symbols.empty or not response_symbols.eq(row.symbol).all():
                    raise ValueError("Response symbol differs from requested symbol")
            response_was_empty = bars.empty
            bars = filter_candidate_completed_bars(
                bars, {row.symbol: exchange_by_symbol[row.symbol]}, now_kst
            )
            bars = validate_prices(bars, symbol=row.symbol)
            if row.transfer_effective and not bars.empty:
                bars = transferred_listing_bars(bars, previous, row.symbol, row.transfer_effective)
            bars, close_status = settle_latest_bar(
                us_provider.client, bars, row.symbol, exchange_by_symbol[row.symbol]
            )
            regular_closes.setdefault(close_status, []).append(row.symbol)
            if bars.empty:
                outcome = "no_data"
                errors.append({"symbol": row.symbol, "category": outcome, "error": (
                    "empty_response" if response_was_empty else "no_completed_daily_bars"
                )})
            else:
                frames.append(bars)
                fresh_data_symbols.append(row.symbol)
                parsed_dates = pd.to_datetime(bars["date"], errors="coerce") if "date" in bars.columns else pd.Series(dtype="datetime64[ns]")
                if slot:
                    if bars["date"].max() < expected_by_exchange[exchange_by_symbol[row.symbol]]:
                        outcome = "stale_data"
                        errors.append({"symbol": row.symbol, "category": outcome, "error": "scheduled_close_unavailable"})
                    else:
                        completed.add(row.symbol)
                provider_observations.append({
                    "symbol": row.symbol,
                    "requested_exchange": str(row.exchange).strip().upper(),
                    "response_exchange": exchange_used,
                    "response_rows": int(bars["date"].nunique()) if "date" in bars.columns else int(len(bars)),
                    "latest_response_date": parsed_dates.max().strftime("%Y-%m-%d") if parsed_dates.notna().any() else None,
                    "history_extension_status": history_extension_status,
                    "history_extension_rows_added": history_extension_rows_added,
                    "history_extension_source_url": history_extension_source_url,
                    "observation_scope": "price_response_only_not_identity_verification",
                })
        except Exception as exc:
            auth_failure = is_kis_auth_failure(exc)
            outcome = ("authentication_failed" if auth_failure else "listing_transfer_unverified"
                       if isinstance(exc, ListingTransferMismatch) else classify_failure(exc))
            if auth_failure:
                stop_reason = "kis_authentication_unavailable"
                deferred_symbols = planned_symbols[i + 1:]
            errors.append({"symbol": row.symbol, "category": outcome, "error": f"{type(exc).__name__}: {str(exc)[:200]}"})
        update_symbol_state(collection_state, row, outcome, datetime.now(timezone.utc))
        if stop_reason == "kis_authentication_unavailable":
            break
        if (i + 1) % 25 == 0 or i + 1 == len(candidates):
            print(json.dumps({"processed_symbols": i + 1, "requested_symbols": len(candidates),
                              "fresh_data_symbol_count": len(fresh_data_symbols),
                              "error_count": len(errors)}), flush=True)
        if (i + 1) % 25 == 0 and i + 1 < len(candidates):
            save_progress(planned_symbols[i + 1:], finished=False)
        if i + 1 < len(candidates):
            current_is_domestic = exchange_by_symbol[row.symbol] == "KRX"
            next_is_domestic = exchange_by_symbol[planned_symbols[i + 1]] == "KRX"
            # Separate KIS clients cannot enforce an interval across a provider switch.
            time.sleep(1.0 if current_is_domestic != next_is_domestic else 0.75)
    status = save_progress([], finished=True)
    if stop_reason == "kis_authentication_unavailable" or (
        slot and status.get("last_completed_scheduled_slot") != scheduled_slot
    ):
        write_step_outputs(incomplete="true")
    print(json.dumps({k: v for k, v in status.items() if k not in {"errors", "collection_state", "per_symbol_coverage", "provider_observations"}}, ensure_ascii=False))
    if errors:
        print("Per-symbol errors:", json.dumps(errors, ensure_ascii=False))
    return 0


def refresh_domestic(key: str, secret: str) -> int:
    """Collect only the Korean research stocks after the Korean close.

    The full collection's rotation state, slot history and other venues' rows stay as saved;
    this run records itself under `domestic_close`.
    """
    started_at = datetime.now(timezone.utc)
    now_kst = started_at.astimezone(ZoneInfo("Asia/Seoul"))
    candidates = pending_candidates(started_at.astimezone(ZoneInfo("America/New_York")).date())
    candidates = candidates[candidates["exchange"].str.strip().str.upper().eq("KRX")]
    previous = validate_prices(pd.read_csv(PRICES, dtype={"symbol": str}))
    # A digest mismatch must not erase the full collection's rotation and slot history.
    status = read_status(STATUS)
    # This run rewrites the digest, so first record that the other venues' rows are unverified.
    with PRICES.open("rb") as handle:
        saved_digest = file_digest(handle, "sha256").hexdigest()
    if status.get("snapshot_sha256") != saved_digest:
        status["full_revalidation_required"] = {
            "detected_at_utc": started_at.isoformat(), "reason": "snapshot_digest_unverified",
            "recorded_snapshot_sha256": status.get("snapshot_sha256"),
        }
    scheduled_slot = os.environ.get("CANDIDATE_SCHEDULED_SLOT", "")
    expected = scheduled_session_date("KRX", datetime.fromisoformat(scheduled_slot)) if scheduled_slot else ""
    record = status.get("domestic_close", {})
    completed = set()
    if scheduled_slot and record.get("scheduled_slot") == scheduled_slot:
        # Keep only closes that the verified saved file still holds; request the rest again.
        completed = set(record.get("completed_symbols", [])) & (saved_closes(PRICES, status, expected) or set())
    provider = KISKoreaProvider(KISDomesticPrices(app_key=key, app_secret=secret))
    counts = previous.groupby("symbol")["date"].nunique().to_dict()
    rows = [row for row in candidates.itertuples(index=False) if row.symbol not in completed]
    frames, errors = [], []
    for i, row in enumerate(rows):
        try:
            bars, _ = fetch_candidate_with_auth_retry(
                row, None, provider, max_pages=history_pages_for_candidate(row.symbol, counts), deadline=None
            )
            bars = validate_prices(
                filter_candidate_completed_bars(bars, {row.symbol: "KRX"}, now_kst), symbol=row.symbol)
            if bars.empty:
                errors.append({"symbol": row.symbol, "category": "no_data", "error": "no_completed_daily_bars"})
            else:
                frames.append(bars)
                if expected and not bars["date"].eq(expected).any():
                    errors.append({"symbol": row.symbol, "category": "stale_data", "error": "scheduled_close_unavailable"})
                else:
                    completed.add(row.symbol)
        except Exception as exc:
            auth_failure = is_kis_auth_failure(exc)
            errors.append({"symbol": row.symbol,
                           "category": "authentication_failed" if auth_failure else classify_failure(exc),
                           "error": f"{type(exc).__name__}: {str(exc)[:200]}"})
            if auth_failure:
                break
        if i + 1 < len(rows):
            time.sleep(0.75)
    combined = validate_prices(
        pd.concat([previous, *frames], ignore_index=True).drop_duplicates(["symbol", "date"], keep="last"))
    complete = all(row.symbol in completed for row in rows
                   if not any(e["symbol"] == row.symbol and e["category"] == "unsupported_symbol" for e in errors))
    status.update(
        symbols_with_data=int(combined["symbol"].nunique()),
        per_symbol_coverage=[
            {"symbol": symbol, "rows": int(group["date"].nunique()),
             "first_date": group["date"].min(), "latest_date": group["date"].max()}
            for symbol, group in combined.groupby("symbol")],
        domestic_close={
            "scheduled_slot": scheduled_slot, "updated_at_utc": datetime.now(timezone.utc).isoformat(),
            "requested_symbols": len(candidates), "completed_symbols": sorted(completed),
            "errors": errors, "complete": complete,
        },
    )
    publish_snapshot(combined, status, PRICES, STATUS)
    if scheduled_slot and not complete:
        write_step_outputs(incomplete="true")
    print(json.dumps({"domestic_requested": len(rows), "domestic_completed": len(completed), "errors": errors}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
