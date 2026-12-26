"""Export read-only snapshots with the production Python calculations."""
from argparse import ArgumentParser
from collections import Counter, defaultdict
from datetime import datetime, time, timedelta, timezone
from gzip import compress
from hashlib import file_digest, sha256
import json
from math import isfinite
import os
from pathlib import Path
from subprocess import check_output
from tempfile import TemporaryDirectory
from tarfile import open as open_tar
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from analysis_controls import analysis_metrics
from candidate_refresh_state import validate_prices
from china_market_explorer import HK_CHINA, HK_LARGE, MAINLAND, load_explorer, mainland_session, sectors_for
from china_private_delivery import sync
from china_stock_research import HONG_KONG as HONG_KONG_STOCKS, SCOPE as CHINA_STOCK_SCOPE, china_research_stocks, load_private_stocks
from china_stock_universe import EXCLUSION_REASONS, tradable as china_tradable, trade_exclusion
from etf_constituents import apply_links as apply_etf_constituents, coverage as etf_constituent_coverage, read_constituents, us_context
from favorite_assets import asset_id
from hong_kong_etf_research import completed_session
from japan_sector_research import (
    JAPAN_PRIVATE_INPUT, japan_research_sectors, overlay_private_japan_prices,
    read_private_japan_prices,
)
from japan_stock_research import JAPAN_STOCK_INPUT, JAPAN_STOCKS, japan_research_stocks
from japan_topix500 import (
    ETF_BENCHMARKS, JPX_TAXONOMY, TOPIX_PRICES, merge_stock_prices, read_topix_prices, stored_roster,
)
from market_data import completed_bar_cutoff_date, scheduled_session_date
from market_etf_menu import market_menu_rows, market_asset_name
from operating_stage_snapshot import CALENDARS, load_saved_inputs, operating_stage
from pension_etf_stage import pension_stage_rows, read_private_pension
from refresh_china_hong_kong_prices import saved_inputs
from sites.china_store import SiteChinaStore, SiteInputStore
from sites.dashboard import build_dashboard, stage_series
from sites.study_bases import EXTRA_CALENDARS, apply_study_entries, bucket_reader
from sites.market_caps import apply_market_caps, read_private as read_market_caps, status_entry
from strategy_bear_rebound import strategy_views
from stage_engine import ADVANCING_STAGES, BREAKOUT_WATCH_STAGES, STAGE_ORDER
from trading_calendar import get_calendar, week_sessions, weekly_as_of
from unified_stock_explorer import (
    ResearchStockSnapshot, research_chart_weekly, stock_one_year_returns, unified_stock_rows,
)
from us_research_dashboard import approved_classification, comparison_rows
from us_listing_events import ENDED_STATUSES, reviewed_listing_end
from us_research_snapshot import input_versions, load_or_build
from weekly_briefing import stage_summary, weekly_snapshot

ROOT = Path(__file__).resolve().parents[1]
FIELDS = (
    "id", "symbol", "name", "display_name", "exchange", "market", "sector", "industry",
    "industry_group", "subindustry", "industry_detail", "sub_industry", "native_sector", "native_industry", "scope", "asset_type_norm",
    "market_menu_group", "investment_region", "currency", "market_cap_usd", "market_benchmark",
    "sector_benchmark", "proposed_sector_benchmark", "suggested_sector_benchmark", "mapping_provenance", "research_mapping_source",
    "stage_label", "previous_stage_label", "stage2_new_entry", "stage2_candidate",
    "stage2_rs_new_qualification", "stage_weeks", "ret26_pct", "ret1y_pct", "rs_market_pct",
    "rs_sector_pct", "rs_market", "rs_sector", "market_rs_26w_pct", "sector_rs_26w_pct", "close", "ma30",
    "slope4_pct", "ma30_distance_pct", "last_daily_date", "last_date", "data_stale", "benchmark_data_stale",
    "benchmark_data_missing", "price_available", "history_rows", "first_daily_date", "rs_listing_date", "rs_listing_kind", "rs_listing_source", "rs_listing_grade", "return1w",
    "pension_limit", "pension_country", "pension_sector",
    "hold_reason", "stage_ready", "hk_wide_rs_26w_pct", "topix_size", "sector33_code", "theme_etfs", "kis_master_verified",
    "broker_tradable", "index_membership", "rs_basis",
    "previous_listing", "listing_transfer_pending", "quote_carried", "listing_status", "listing_end_date", "listing_end_reason", "listing_successor",
    "strength_change", "previous_ret26", "stage_comparable", "week_comparable",
    "breakout_watch_status", "breakout_price", "breakout_gap_pct", "vol_ratio", "study_rs_observed",
)
# Stock markets by catalog name, so an uncollected market still has a calendar in the coverage.
MARKET_VENUES = {"United States": "NAS", "Japan": "TSE", MAINLAND: "SHS", HONG_KONG_STOCKS: "HKS"}
STUDY_FIELDS = ("study_status", "study_breakout_price", "study_breakout_gap_pct", "study_peak_date")
BAR_FIELDS = ("date", "open", "high", "low", "close", "volume", "ma30", "ret26_pct")


def wire_rows(frame):
    return json.loads(frame.reindex(columns=(*FIELDS, *STUDY_FIELDS)).to_json(
        orient="records", date_format="iso", force_ascii=False, double_precision=15,
    ))


def breakout_watch_count(rows):
    return sum(
        1 for row in rows
        if row["breakout_watch_status"] == "watch" and row["price_available"]
        and (row["scope"] == "operating" or row.get("stage2_research_comparable") is True)
    )


def is_study_candidate(row):
    eligible = row["scope"] == "operating" or row.get("stage2_research_comparable") is True or (
        (row["scope"] == "japan-research" and row.get("asset_type_norm") == "research_sector_etf")
        or (row["scope"] == "china-research" and row.get("stage_ready") is True)
    )
    return eligible and row.get("study_status") == "candidate" and row["price_available"] is True and (
        row.get("data_stale") is not True and row.get("benchmark_data_stale") is not True
    )


def top_fifth(returns):
    """Pick ceil(N/5) listings, using the listing ID to resolve equal returns."""
    ordered = sorted(returns, key=lambda listing: (-returns[listing], listing))
    return set(ordered[:(len(ordered) + 4) // 5])


def apply_market_leader_rank(rows):
    """Rank all Stage-ready stocks before applying discovery signals or UI filters.

    Breakout watch and study candidates share the same market-wide top fifth.
    """
    stocks = {}
    # Keep the operating series when both scopes are analysis-ready.
    for row in sorted(rows, key=lambda row: row["scope"] != "operating"):
        if (row["asset_type_norm"] != "stock" or not row["market"] or not row["price_available"]
                or row["stage_label"] not in STAGE_ORDER or row["data_stale"] or row["benchmark_data_stale"]
                or row["study_status"] == "stale"
                or (row["scope"] != "operating" and not row.get("stage2_research_comparable"))
                or row["ret26_pct"] is None or not isfinite(row["ret26_pct"])):
            continue
        stocks.setdefault(asset_id(row), row)
    markets = defaultdict(dict)
    for listing, row in stocks.items():
        markets[row["market"]][listing] = row["ret26_pct"]
    leaders = {
        stocks[listing]["id"] for returns in markets.values() for listing in top_fifth(returns)
    }
    for row in rows:
        if row["asset_type_norm"] != "stock" or row["id"] in leaders:
            continue
        if row["study_status"] == "candidate":
            row["study_status"] = "outside_market_leaders"
        if row["breakout_watch_status"] == "watch":
            row.update(breakout_watch_status="outside_market_leaders", breakout_price=None, breakout_gap_pct=None)


class Buckets(defaultdict):
    """Chart shards plus the compact weekly Stage panel used by the dashboard summary."""

    def __init__(self):
        super().__init__(dict)
        self.panel = {}


def bars(frame):
    if frame is None:
        return []
    output = frame.reindex(columns=BAR_FIELDS).copy()
    output["date"] = pd.to_datetime(output["date"]).dt.strftime("%Y-%m-%d")
    return json.loads(output.to_json(orient="values", double_precision=15))


def identifier(scope, row):
    # A stock that only changed venue keeps its first ID, so favorites and levels stay attached.
    previous = row.get("previous_listing")
    return scope + "/" + (previous if isinstance(previous, str) and previous else asset_id(row))


def ended_listing_rows(buckets, report, history, histories, now):
    """Ended US listings with their real price history, kept apart from every current list.

    Favorites and study tracking still read them; the screener, rankings, RS Rating, MTT, new study
    candidates and alerts only read `rows`.
    """
    ended, symbols = unified_stock_rows(report.iloc[:0], report, history, ended_only=True)
    if not symbols:
        return []
    ended["asset_type_norm"] = "stock"
    ended = add_histories(buckets, "us-research", ended, histories)
    ended["data_stale"] = True
    ended["stage_label"] = "상장 종료 · 판정 보류"
    for column in ("ret26_pct", "ret1y_pct", "rs_market_26w_pct", "rs_sector_26w_pct", "market_rs_26w_pct", "sector_rs_26w_pct"):
        ended[column] = float("nan")
    rows = wire_rows(ended)
    for row in rows:
        event = reviewed_listing_end(row["symbol"], row["exchange"], row["name"], "stock", weekly_as_of(now))
        row.update(stage2_candidate=False, stage2_new_entry=False, stage2_research_comparable=False,
                   breakout_watch_status="stale", breakout_price=None, breakout_gap_pct=None, study_status="stale",
                   listing_status=event.status, listing_end_date=event.effective.isoformat(),
                   listing_end_reason=event.reason or None, listing_successor=event.successor or None)
    return rows


def listing_check_status(data):
    """Compact record of the daily listing check for the status page and MCP."""
    path = data / "us_listing_status.json"
    if not path.exists():
        return None
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        failed = saved.get("status") != "ok"
        return {"updated_at_utc": saved.get("checked_at_utc"), "latest_date": str(saved["directory"]["created_at"])[:10],
                "status": saved.get("status"), "source": saved["directory"]["source_url"], "error_count": int(failed),
                "counts": saved.get("counts", {}), "exception_counts": saved.get("exception_counts", {}),
                "exceptions": [{"listing": item["listing"], "reason": item["reason"]} for item in saved.get("exceptions", [])[:60]]}
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"::warning::US listing check status unreadable ({type(error).__name__})")
        return None


def mark_new_listings(rows, data):
    """Attach the reviewed first trading day (data/us_new_listings.json) used as the RS Line base.

    Only an entry whose day is also the first saved daily bar applies, so a reused
    ticker, a partial history or another security never takes a listing base.
    """
    path = data / "us_new_listings.json"
    listings = json.loads(path.read_text(encoding="utf-8"))["listings"] if path.exists() else {}
    for column in ("rs_listing_date", "rs_listing_kind", "rs_listing_source", "rs_listing_grade"):
        rows[column] = None
    for index, row in rows.iterrows():
        item = listings.get(f"{row.get('exchange')}:{row.symbol}")
        if item and pd.notna(row.first_daily_date) and row.first_daily_date == pd.Timestamp(item["first_trade_date"]):
            rows.loc[index, ["rs_listing_date", "rs_listing_kind", "rs_listing_source", "rs_listing_grade"]] = [
                item["first_trade_date"], item["kind"], item["source_url"], item["source_grade"]]
    return rows


def forming_week_high(daily, last_week):
    """Highest saved daily high after the last completed weekly bar.

    Any session of the forming week that traded above resistance removes the
    discovery row, even if the price later closed back below it. Without a
    completed weekly date, use the latest saved session.
    """
    dates = pd.to_datetime(daily.date)
    last_week = pd.to_datetime(last_week, errors="coerce")
    forming = dates.gt(last_week) if pd.notna(last_week) else dates.eq(dates.max())
    if not forming.any():
        return float("-inf")
    sessions = daily.loc[forming]
    highs = sessions["high"] if "high" in sessions else sessions["close"]
    return float(highs.fillna(sessions["close"]).max())


def add_histories(buckets, scope, frame, histories):
    rows = frame.copy()
    rows["scope"] = scope
    rows["id"] = [identifier(scope, row) for row in rows.to_dict("records")]
    rows["history_rows"] = 0
    rows["price_available"] = False
    rows["first_daily_date"] = pd.Series(pd.NaT, index=rows.index, dtype="datetime64[ns]")
    for index, row in rows.iterrows():
        history = histories.get(row.symbol)
        if history is None or history[0].empty:
            continue
        daily, weekly = history[:2]
        if buckets is not None:
            key = row.id
            bucket = sha256(key.encode()).hexdigest()[:2]
            buckets[bucket][key] = {"daily": bars(daily), "weekly": bars(weekly)}
            if hasattr(buckets, "panel"):
                buckets.panel[key] = stage_series(weekly)
        rows.at[index, "price_available"] = True
        rows.at[index, "history_rows"] = len(daily)
        rows.at[index, "first_daily_date"] = pd.Timestamp(daily.date.min())
        forming_high = forming_week_high(daily, row.get("last_date"))
        if row.get("study_status") == "candidate" and forming_high > row.study_breakout_price:
            rows.loc[index, list(STUDY_FIELDS)] = ["already_broken", None, None, None]
        if row.get("breakout_watch_status") == "watch":
            if row.stage_label not in BREAKOUT_WATCH_STAGES:
                status = "insufficient"
            elif forming_high > row.breakout_price:
                status = "already_broken"
            else:
                continue
            rows.loc[index, ["breakout_watch_status", "breakout_price", "breakout_gap_pct"]] = [status, None, None]
    return rows


def validate_collection_status(data, name, status):
    if name not in {"daily_prices", "candidate_daily_prices"}:
        return
    if status.get("refresh_attempt_run_level_failed") or status.get("collection_phase") in {"failed", "in_progress"}:
        raise ValueError(f"{name}: the saved collection did not finish")
    for error in status.get("errors", []):
        if error.get("category") in {"validation_error", "authentication_failed"} or (
            error.get("error", "").startswith(("MarketDataError:", "ValueError:"))
        ):
            raise ValueError(f"{name}: collection reported a data validation or authentication failure")
    path = data / (name + ".csv")
    digest = status.get("snapshot_sha256")
    if digest:
        with path.open("rb") as source:
            if file_digest(source, "sha256").hexdigest() != digest:
                raise ValueError(f"{name}: saved prices do not match the collection digest")
    elif name == "candidate_daily_prices" and status.get("collection_phase") == "finished":
        raise ValueError(f"{name}: missing saved collection digest")
    else:
        prices = pd.read_csv(path, dtype={"symbol": str})
        normalized = validate_prices(prices)
        if normalized.empty or len(normalized) != len(prices):
            raise ValueError(f"{name}: empty or duplicate saved prices")


def mark_stale_closes(rows, now):
    # A daily close can be missing even while the last completed weekly bar
    # still qualifies as a Stage transition. Keep the chart and Stage label.
    venues = {"NAS", "NYS", "AMS", "KRX", "TSE"}
    exchanges = set(rows.exchange)
    expected = {venue: scheduled_session_date(venue, now) for venue in exchanges & venues}
    if exchanges & {"SHS", "SZS"}:
        mainland = mainland_session(now).date().isoformat()
        expected.update(SHS=mainland, SZS=mainland)
    if "HKS" in exchanges:
        expected["HKS"] = completed_session(now).date().isoformat()
    cutoff = rows.exchange.map(expected)
    last_date = pd.to_datetime(rows.last_daily_date).dt.strftime("%Y-%m-%d")
    stale = cutoff.notna() & last_date.notna() & last_date.lt(cutoff)
    if "data_stale" in rows:
        stale |= rows.data_stale.eq(True)
    rows["data_stale"] = stale
    stale_symbols = set(rows["symbol"][stale]) if "symbol" in rows else set()
    benchmark_stale = rows.get("market_benchmark", pd.Series(index=rows.index, dtype="object")).isin(stale_symbols)
    benchmark_stale |= rows.get("sector_benchmark", pd.Series(index=rows.index, dtype="object")).isin(stale_symbols)
    if "benchmark_data_stale" in rows:
        rows.loc[benchmark_stale, "benchmark_data_stale"] = True
    for column in ("stage2_new_entry", "stage2_candidate", "stage2_rs_new_qualification"):
        if column in rows:
            rows.loc[stale | benchmark_stale, column] = False
    blocked = stale | benchmark_stale | rows.get("benchmark_data_stale", False)
    if "study_status" in rows:
        rows.loc[blocked, list(STUDY_FIELDS)] = ["stale", None, None, None]
    if "breakout_watch_status" in rows:
        rows.loc[blocked, ["breakout_watch_status", "breakout_price", "breakout_gap_pct"]] = ["stale", None, None]
    return rows


def read_status(data):
    names = (
        "daily_prices", "candidate_daily_prices", "crypto_daily_prices", "japan_candidate_prices",
        "japan_operating_prices", "korea_operating_prices",
        "china_candidate_prices", "sector_benchmark_candidate_prices", "candidate_collection",
        "yahoo_master_cap_batch", "large_cap_review_intake",
    )
    statuses = {}
    for name in names:
        path = data / (name + "_status.json")
        if not path.exists():
            continue
        status = json.loads(path.read_text(encoding="utf-8"))
        validate_collection_status(data, name, status)
        errors = status.get("errors", [])
        statuses[name] = {
            key: status[key] for key in (
                "updated_at_kst", "updated_at_utc", "generated_at_utc", "requested_symbols",
                "successful_symbols", "symbols_preserved_from_previous_snapshot", "latest_date",
                "source", "rows", "symbol_count", "deferred_symbols", "error_count",
                "failed_symbols", "missing_symbols", "fresh_data_symbol_count", "scheduled_slot",
                "as_of_date_kst", "expected_session", "last_completed_scheduled_slot",
                "last_intake_date_kst", "discovered_at_kst", "finished_at_utc", "status",
            ) if key in status
        }
        dates = status.get("latest_date_by_symbol")
        if "latest_date" not in statuses[name] and isinstance(dates, dict) and dates:
            statuses[name]["latest_date"] = max(str(value) for value in dates.values())
        if isinstance(errors, list) and errors:
            # A short, symbol-level error log for the status page; texts are provider codes.
            statuses[name]["error_log"] = [
                {"symbol": str(item.get("symbol", "")), "error": str(item.get("error", item.get("category", "")))[:120]}
                for item in errors[:30] if isinstance(item, dict)
            ]
        if name in {"daily_prices", "candidate_daily_prices"}:
            statuses[name].setdefault("fresh_data_symbol_count", len(status.get("fresh_data_symbols", [])))
            statuses[name]["scheduled_completed_symbol_count"] = len(status.get("scheduled_completed_symbols", []))
            statuses[name]["failed_symbols"] = sorted({item["symbol"] for item in errors})
        if "error_count" not in statuses[name] and isinstance(errors, (list, dict)):
            statuses[name]["error_count"] = len(errors)
    return statuses


def china_snapshot_rows(rows, histories, operating_symbols):
    result = rows.copy()
    result["market_rs_26w_pct"] = float("nan")
    result["hk_wide_rs_26w_pct"] = float("nan")
    for scope in (MAINLAND, HK_CHINA, HK_LARGE):
        sectors = sectors_for(rows, histories, scope)
        if not sectors.empty:
            field = "hk_wide_rs_26w_pct" if scope == HK_LARGE else "market_rs_26w_pct"
            result.loc[sectors.index, field] = pd.to_numeric(sectors["rs_market_26w_pct"])
    wide = result["market"].eq(HK_LARGE)
    result.loc[wide, "market_rs_26w_pct"] = result.loc[wide, "hk_wide_rs_26w_pct"]
    # A tracked Mainland chart and a private KIS history can share a symbol.
    # Keep the scoped private chart for the local-market sector drilldown.
    private_chart = result.symbol.isin(histories)
    return result.loc[private_chart | ~result.symbol.isin(operating_symbols)].copy()


def china_stock_snapshot_rows(buckets, china_stocks, china, china_history, now):
    """CSI 800/HSCI research rows; sector names come from the linked local ETF rows."""
    if china_stocks is None or china_stocks[0] is None:
        return []
    sector_names = dict(zip(china.symbol, china.sector))
    stock_rows, stock_charts = china_research_stocks(*china_stocks, china_history, sector_names, now)
    stock_rows = add_histories(buckets, CHINA_STOCK_SCOPE, analysis_metrics(stock_rows), stock_charts)
    rows = wire_rows(mark_stale_closes(stock_rows, now))
    for row in rows:
        row["stage2_research_comparable"] = row["stage_ready"]
    return rows


def china_stock_coverage(rows, roster=None):
    """Per-market counts, each market reported independently.

    ``members`` counts the buyable listings that are collected and analysed; ``official`` and
    ``excluded_*`` (from the roster) show the official index size and why the rest are left out.
    """
    summary = {}
    for key, index in (("mainland_csi800", "CSI 800"), ("hong_kong_hsci", "HSCI")):
        members = [row for row in rows if row["index_membership"] == index]
        if roster:
            official = [row for row in roster["members"] if row["index"] == index]
            reasons = Counter(trade_exclusion(row) for row in official)
            summary[f"{key}_official"] = len(official)
            summary.update({f"{key}_excluded_{reason}": reasons[reason] for reason in EXCLUSION_REASONS})
        if not members:
            continue
        summary.update({
            f"{key}_members": len(members),
            f"{key}_broker_tradable": sum(bool(row["broker_tradable"]) for row in members),
            f"{key}_kis_master_verified": sum(bool(row["kis_master_verified"]) for row in members),
            f"{key}_histories": sum(row["price_available"] for row in members),
            f"{key}_stale_histories": sum(bool(row["data_stale"]) for row in members if row["price_available"]),
            f"{key}_stage_ready": sum(bool(row["stage_ready"]) for row in members),
            f"{key}_sector_linked": sum(bool(row["sector_benchmark"]) for row in members),
            f"{key}_stage2_candidates": sum(bool(row["stage2_candidate"]) for row in members),
        })
    return summary


def market_only_legacy_view(rows):
    """Copy of the rows with market-only stocks held, as before the shared fallback."""
    legacy = []
    for row in rows:
        if row.get("rs_basis") == "market_only":
            row = {**row, "stage_ready": False, "stage2_research_comparable": False,
                   "stage2_candidate": False, "breakout_watch_status": "insufficient",
                   "study_status": "insufficient"}
        legacy.append(dict(row))
    return legacy


def stock_discovery_by_market(rows, legacy):
    """Per-market Stage-ready and candidate counts, now and with the previous sector-ETF rule.

    Both views come from the same inputs, so differences are due only to the
    market-only fallback (directly, or through the market top-fifth pool).
    """
    def comparable(row):
        return row["scope"] == "operating" or row.get("stage2_research_comparable") is True

    def counts(view):
        summary = defaultdict(Counter)
        for row in view:
            if row["asset_type_norm"] != "stock" or not row["market"] or not comparable(row):
                continue
            item = summary[row["market"]]
            item["stage_ready"] += row["stage_label"] in STAGE_ORDER
            item["confirmed"] += bool(not row["data_stale"] and row["stage_label"] in ADVANCING_STAGES
                                      and row["stage2_candidate"])
            item["watch"] += bool(not row["data_stale"] and not row["benchmark_data_stale"]
                                  and row["price_available"] and row["stage_label"] in BREAKOUT_WATCH_STAGES
                                  and row["breakout_watch_status"] == "watch")
            item["study"] += is_study_candidate(row)
            item["market_only"] += row.get("rs_basis") == "market_only"
        return summary
    now, before = counts(rows), counts(legacy)
    keys = ("stage_ready", "confirmed", "watch", "study")
    changed = Counter()
    for new, old in zip(rows, legacy):
        if new.get("rs_basis") == "market_only" or new["asset_type_norm"] != "stock":
            continue
        for key in ("stage_label", "stage2_candidate", "rs_market_26w_pct", "rs_sector_26w_pct"):
            a, b = new.get(key), old.get(key)
            changed[key] += a != b and not (pd.isna(a) and pd.isna(b))
        changed["watch_or_study_rank_only"] += (
            new["breakout_watch_status"] != old["breakout_watch_status"]
            or new.get("study_status") != old.get("study_status"))
    return {
        "stock_discovery_by_market": {
            market: {"market_only_stocks": now[market]["market_only"],
                     **{key: [before[market][key], now[market][key]] for key in keys}}
            for market in sorted(set(now) | set(before))
        },
        "linked_stock_changes": dict(changed),
    }


def complete_week_symbols(prices, universe, end):
    """Find saved series with every expected session in the completed week."""
    start = end - pd.Timedelta(days=end.weekday())
    actual = prices.loc[prices.date.between(start, end)].groupby("symbol").date.agg(set)
    expected = {}
    calendars = {**CALENDARS, **EXTRA_CALENDARS}
    for venue in universe.exchange.unique():
        calendar = calendars.get(venue)
        if calendar == "CRYPTO":
            dates = pd.date_range(start, end)
        elif calendar:
            dates = get_calendar(calendar).sessions_in_range(start, end).tz_localize(None)
        else:
            dates = pd.bdate_range(start, end)
        expected[venue] = set(dates)
    return {
        row.symbol for row in universe.itertuples()
        if actual.get(row.symbol) == expected[row.exchange]
    }


def completed_week_ends(now):
    utc_day = weekly_as_of(now)
    return {
        "equity": utc_day - timedelta(days=(utc_day.weekday() - 4) % 7 or 7),
        "crypto": utc_day - timedelta(days=utc_day.weekday() + 1),
    }


def expected_stock_rosters(report, operating_symbols, topix, china_stocks):
    """Listings each stock market should show; None when that market's roster was not loaded.

    Ended US listings and listings a domestic investor cannot buy are not expected.
    """
    current = report if "data_status" not in report else report[~report.data_status.isin(ENDED_STATUSES)]
    symbols = set(current.symbol.astype(str).str.strip().str.upper()) if not current.empty else set()
    roster = china_stocks[0] if china_stocks else None
    members = Counter(MAINLAND if row["exchange"] != "HKS" else HONG_KONG_STOCKS
                      for row in china_tradable(roster)) if roster else {}
    japan = {row["symbol"] for row in topix["members"]} | set(JAPAN_STOCKS) if topix else ()
    return {"United States": len(symbols - set(operating_symbols)) or None, "Japan": len(japan) or None,
            MAINLAND: members.get(MAINLAND), HONG_KONG_STOCKS: members.get(HONG_KONG_STOCKS)}


def require_completed_week(rows, weeks):
    """Keep confirmed breakouts to series whose saved weekly bar is exactly the target week.

    A recent daily bar is not enough: a missing final close leaves the Stage on an earlier week.
    A bar labelled after the target week is not a completed week either.
    The Stage label and chart stay; only the candidate flags are cleared. An exchange closed for the
    whole week keeps its previous one.
    """
    calendars = {**CALENDARS, **EXTRA_CALENDARS}
    targets = {}
    for row in rows:
        calendar = calendars.get(row["exchange"])
        if calendar not in targets:
            target = weeks["crypto" if calendar == "CRYPTO" else "equity"]
            if calendar and calendar != "CRYPTO":
                try:
                    while not len(week_sessions(calendar, target)):
                        target -= timedelta(weeks=1)
                except ValueError:  # outside the calendar's listed years
                    pass
            targets[calendar] = target.isoformat()
        if (row["last_date"] or "")[:10] != targets[calendar]:
            # An explicit False: the UI falls back to the Stage label when the flag is empty.
            row["stage2_candidate"] = False
            for field in ("stage2_new_entry", "stage2_rs_new_qualification"):
                if row.get(field):
                    row[field] = False


def completed_week_coverage(rows, week, expected=None):
    """Per stock market: how much of the expected roster reached the completed week, and why the rest did not.

    `expected` (market -> roster size or None) keeps a market that was not collected in the summary.
    state: "held" when the roster, the market benchmark or most of the roster is missing, so its empty
    candidate lists mean "not judged"; "partial" when some stocks or sector benchmarks are missing;
    "closed" for a full-week exchange holiday, which has no bar to miss; otherwise "complete".
    A short history is reported but is not missing data.
    """
    calendars = {**CALENDARS, **EXTRA_CALENDARS}
    day = week.isoformat()
    # A listing can have a frozen operating copy next to its current research row; the current one counts.
    by_symbol = defaultdict(set)
    for row in rows:
        by_symbol[row["symbol"]].add((row["last_date"] or "")[:10])
    markets = {market: [] for market in expected or {}}
    for row in rows:
        if row["asset_type_norm"] == "stock" and row["market"]:
            markets.setdefault(row["market"], []).append(row)
    summary = {}
    for market, stocks in sorted(markets.items()):
        calendar = calendars.get(stocks[0]["exchange"] if stocks else MARKET_VENUES.get(market))
        sessions = week_sessions(calendar, week) if calendar else ()
        last_session = sessions[-1].date().isoformat() if len(sessions) else None
        priced = [row for row in stocks if row["price_available"]]
        reasons = Counter()
        for row in priced:
            if (row["last_date"] or "")[:10] == day:
                reasons["on_week"] += 1
            elif not row["last_date"] and last_session and (row["last_daily_date"] or "")[:10] >= last_session:
                reasons["short_history"] += 1
            else:
                reasons["stale"] += 1
        size = max((expected or {}).get(market) or 0, len(stocks))
        sector_of = [row["sector_benchmark"] or row.get("suggested_sector_benchmark") for row in priced]
        behind, sectors_behind = (
            sorted({symbol for symbol in symbols if symbol and day not in by_symbol[symbol]})
            for symbols in ([row["market_benchmark"] for row in priced], sector_of))
        no_history = size - len(priced)
        held = bool(behind) or not size or reasons["on_week"] * 2 < size
        partial = bool(no_history or reasons["stale"] or sectors_behind)
        summary[market] = {
            "week": day, "last_session": last_session, "expected": size or None, "stocks": len(priced),
            "on_week": reasons["on_week"], "no_history": no_history, "short_history": reasons["short_history"],
            "stale": reasons["stale"], "benchmarks_behind": behind, "sector_benchmarks_behind": sectors_behind,
            "sector_benchmark_stocks": sum(symbol in sectors_behind for symbol in sector_of),
            "held": bool(len(sessions)) and held,
            "state": "closed" if not len(sessions) else "held" if held else "partial" if partial else "complete",
        }
    return summary


def discovery_state(row, week, mode):
    """Return True, False or None when the completed week is unobservable."""
    if (not row or not row["price_available"] or not row["last_date"]
            or row["last_date"][:10] != week.isoformat()
            or row["stage_label"] not in STAGE_ORDER or row["data_stale"]
            or row["benchmark_data_stale"]):
        return None
    if mode == "watch":
        if (row["breakout_watch_status"] in {"insufficient", "stale"} or row["benchmark_data_missing"]
                or (row["scope"] != "operating" and row.get("stage2_research_comparable") is not True)):
            return None
        return row["breakout_watch_status"] == "watch"
    if (row["study_status"] in {None, "insufficient", "stale"}
            or (row["benchmark_data_missing"] and row["asset_type_norm"] != "market_etf")
            or (row["study_status"] == "weak_rs" and row.get("study_rs_observed") is not True)
            or (row["scope"] == "china-research" and row["stage_ready"] is not True)
            or (row["scope"] not in {"operating", "china-research"}
                and row["asset_type_norm"] != "research_sector_etf"
                and row.get("stage2_research_comparable") is not True)):
        return None
    return is_study_candidate(row)


def apply_discovery_entries(rows, weeks, completed):
    for row in rows:
        market = "crypto" if row["asset_type_norm"] == "crypto_asset" else "equity"
        week = weeks[market]
        prior_week = week - timedelta(weeks=1)
        current = completed[market, week].get(row["id"])
        prior = completed[market, prior_week].get(row["id"])
        # Match the displayed row to the same completed bar as the new-entry flag.
        for mode, field in (("watch", "breakout_watch_new_entry"), ("study", "study_new_entry")):
            row[field] = (
                bool(row["last_date"]) and row["last_date"][:10] == week.isoformat()
                and discovery_state(current, week, mode) is True
                and discovery_state(prior, prior_week, mode) is False
            )


# Discovery modes of the screener (돌파 확인, 돌파 대기, 스터디 후보) on published catalog rows.
DISCOVERY_MODES = {
    "confirmed": lambda row: (row["scope"] == "operating" or row.get("stage2_research_comparable") is True)
    and not row["data_stale"] and row["stage_label"] in ADVANCING_STAGES and row["stage2_candidate"],
    "watch": lambda row: (row["scope"] == "operating" or row.get("stage2_research_comparable") is True)
    and not row["data_stale"] and not row["benchmark_data_stale"] and row["price_available"]
    and row["stage_label"] in BREAKOUT_WATCH_STAGES and row["breakout_watch_status"] == "watch",
    "study": is_study_candidate,
}


def discovery_counts(rows):
    fields = {"confirmed": "stage2_new_entry", "watch": "breakout_watch_new_entry", "study": "study_new_entry"}
    counts = {}
    for mode, qualifies in DISCOVERY_MODES.items():
        candidates = [row for row in rows if qualifies(row)]
        counts[f"stage2_{mode}_total"] = len(candidates)
        counts[f"stage2_{mode}_new_entries"] = sum(
            (row.get("study_entry") == "new") if mode == "study" and "study_entry" in row else row[fields[mode]] is True
            for row in candidates)
    return counts


def universe_rosters(topix, china_stocks):
    """Verified member lists of the stock rosters (the validated private rosters), used by RS Rating to
    tell an index or eligibility change from a collection gap. Listing IDs only, no prices."""
    rosters = {}
    if topix:
        rosters["jp"] = {"revision": str(topix["as_of"]),
                         "eligible": sorted({"TSE:" + row["symbol"] for row in topix["members"]}
                                            | {"TSE:" + symbol for symbol in JAPAN_STOCKS})}
    if china_stocks and china_stocks[0]:
        roster = china_stocks[0]
        as_of_map = roster["as_of"]
        for market, parts, venues in (("cn", (as_of_map["csi800"], as_of_map["connect"]), {"SHS", "SZS"}),
                                      ("hk", (as_of_map["hsci"],), {"HKS"})):
            rosters[market] = {
                "revision": sha256(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()[:12],
                "eligible": sorted(f"{row['exchange']}:{row['symbol']}" for row in china_tradable(roster)
                                   if row["exchange"] in venues)}
    return rosters


def strategy_menu(data, now):
    """Strategy states from stored index bars; unreadable input never blocks the other menus."""
    try:
        return strategy_views(data, {"kr": scheduled_session_date("KRX", now), "us": scheduled_session_date("AMS", now)})
    except (OSError, ValueError, KeyError, AttributeError) as error:
        print(f"::warning::Strategy menu skipped ({type(error).__name__})")
        return []


def build(data, now, revision, *, classification=None, china_root=None, japan_private=None,
          japan_stocks=None, topix=None, japan_legacy=None, pension_private=None, china_stocks=None,
          market_caps=None):
    statuses = read_status(data)
    inputs = dict(classification=classification, china_root=china_root, japan_private=japan_private,
                  japan_stocks=japan_stocks, topix=topix, japan_legacy=japan_legacy,
                  pension_private=pension_private, china_stocks=china_stocks)
    catalog, buckets = build_projection(data, now, revision, **inputs)
    weeks = completed_week_ends(now)
    completed = {}
    for market, week in weeks.items():
        for cutoff in (week - timedelta(weeks=1), week):
            # UTC Saturday/Monday starts after the final daily close of each market.
            as_of = datetime.combine(cutoff + timedelta(days=1), time.min, timezone.utc)
            as_of = as_of.astimezone(ZoneInfo("Asia/Seoul"))
            replay = build_projection(data, as_of, revision, **inputs, completed_market=market)
            completed[market, cutoff] = {row["id"]: row for row in replay}
    rows = catalog["rows"]
    apply_discovery_entries(rows, weeks, completed)
    # The screener's study filter uses the base-aware field; the stored flag above stays unchanged.
    apply_study_entries(rows, weeks, completed, bucket_reader(buckets), now, top_fifth,
                        lambda row, week: discovery_state(row, week, "study"))
    for row in rows:
        row.pop("study_rs_observed", None)
    catalog["coverage"].update(discovery_counts(rows))
    week_coverage = completed_week_coverage(rows, weeks["equity"], catalog.pop("expected_stocks"))
    catalog["coverage"]["completed_weeks"] = week_coverage
    for market, item in week_coverage.items():
        if item["held"]:
            print(f"::warning::{market}: completed week {item['week']} is missing "
                  f"({item['on_week']}/{item['expected']} stocks, benchmarks behind: {item['benchmarks_behind']}); "
                  "candidates are on hold, not zero")
    catalog["dashboard"] = build_dashboard(rows, buckets.panel, weeks["equity"])
    catalog["status"] = statuses
    catalog["strategies"] = strategy_menu(data, now)
    if listing_check := listing_check_status(data):
        statuses["us_listing"] = listing_check
    if market_caps is not None:
        table, cap_status = market_caps
        coverage = apply_market_caps(rows, table)
        entry = status_entry(cap_status)
        if entry:
            statuses["market_caps"] = entry
        catalog["coverage"]["market_caps_attached"] = coverage
    return catalog, buckets


def build_projection(data, now, revision, *, classification, china_root, japan_private,
                     japan_stocks, topix, japan_legacy=None, completed_market=None, pension_private=None,
                     china_stocks=None):
    # One instant decides the target week of every market, so stocks always match their benchmark.
    week_day = weekly_as_of(now)
    as_of = operating_day = week_day.isoformat()
    universe, prices = load_saved_inputs(data, now)
    if completed_market:
        crypto = universe.asset_type.eq("crypto_asset")
        universe = universe[crypto if completed_market == "crypto" else ~crypto]
        prices = prices[prices.symbol.isin(universe.symbol) & prices.date.lt(operating_day)]
    operating, weekly, _ = operating_stage(universe, prices, operating_day, include_study=True)
    if completed_market and not operating.empty:
        week_end = pd.Timestamp(operating_day) - pd.Timedelta(days=1)
        complete = complete_week_symbols(prices, universe, week_end)
        operating["data_stale"] |= ~operating.symbol.isin(complete)
        operating["benchmark_data_stale"] |= (
            (operating.market_benchmark.ne(operating.symbol) & ~operating.market_benchmark.isin(complete))
            | (operating.asset_type.eq("stock") & ~operating.sector_benchmark.isin(complete))
        )
    if completed_market == "crypto":
        if operating.empty:
            return []
        operating["asset_type_norm"] = operating.asset_type.str.lower()
        histories = {symbol: (daily, weekly.get(symbol)) for symbol, daily in prices.groupby("symbol")}
        return wire_rows(add_histories(None, "operating", operating, histories))
    if operating.empty:
        raise ValueError("No operating Stage results")
    operating["asset_type_norm"] = operating.asset_type.str.lower()
    operating["ret1y_pct"] = operating.symbol.map(stock_one_year_returns(prices))
    cap = pd.to_numeric(operating.market_cap_usd, errors="coerce")
    operating = operating[~operating.asset_type_norm.eq("stock") | cap.isna() | cap.ge(1e9)].copy()
    market_rows = market_menu_rows(operating)
    operating["market_menu_group"] = operating.symbol.map(market_rows.set_index("symbol").market_menu_group)
    operating["display_name"] = [market_asset_name(row) or row["name"]
                                 for row in operating.to_dict("records")]
    operating = mark_stale_closes(operating, now)
    if not completed_market:
        overview, last_week = weekly_snapshot(operating, weekly)
        # The briefing helper prepares comparisons on the completed operating week.
        # Keep remaining operating assets available to the other menus.
        for column in ("return1w", "strength_change", "previous_ret26", "stage_comparable", "week_comparable"):
            operating[column] = operating.symbol.map(overview.drop_duplicates("symbol").set_index("symbol")[column])
    buckets = None if completed_market else Buckets()
    operating_histories = {
        symbol: (daily, weekly.get(symbol)) for symbol, daily in prices.groupby("symbol", sort=False)
    }
    operating = mark_new_listings(add_histories(buckets, "operating", analysis_metrics(operating), operating_histories), data)

    raw, receipt = classification if classification is not None else (None, None)
    if completed_market and receipt and datetime.fromisoformat(receipt["approved_at_utc"]) > now:
        raw, receipt = None, None
    report, history = load_or_build(
        data, input_versions(data), raw, receipt, as_of, completed_bar_cutoff_date("NAS", now), now,
        include_study=True, completed_week=bool(completed_market),
    )
    research_snapshot = ResearchStockSnapshot(report, history)
    stocks, _ = research_snapshot.stock_rows(operating)
    research = stocks[~stocks.symbol.isin(operating.symbol)].copy()
    research["asset_type_norm"] = "stock"
    candidate = comparison_rows(report).set_index("symbol")
    research_histories = {
        symbol: (daily, None if completed_market else research_chart_weekly(daily, as_of)[0])
        for symbol, daily in history.groupby("symbol", sort=False)
    }
    research = mark_new_listings(add_histories(buckets, "us-research", research, research_histories), data)
    research["scope"] = "us-research"
    ended_rows = [] if completed_market else ended_listing_rows(buckets, report, history, research_histories, now)

    japan_data = pd.read_csv(data / "japan_candidate_prices.csv", dtype={"symbol": str})
    if japan_private is not None:
        japan_data = overlay_private_japan_prices(japan_data, japan_private)
    japan_cutoff = completed_bar_cutoff_date("TSE", now)
    if completed_market:
        japan_data = japan_data.loc[~pd.to_datetime(japan_data.date, errors="coerce").gt(japan_cutoff)]
        if topix and topix["as_of"] > japan_cutoff:
            topix, japan_stocks = None, japan_legacy
        if japan_stocks is not None:
            japan_stocks = japan_stocks.loc[~pd.to_datetime(japan_stocks.date, errors="coerce").gt(japan_cutoff)]
    japan, japan_history = japan_research_sectors(
        japan_data, week_day, japan_cutoff, include_study=True,
        required_session=scheduled_session_date("TSE", now) if completed_market else None,
    )
    japan = japan.loc[~japan.symbol.isin(operating.symbol)].copy()
    japan["market_rs_26w_pct"] = japan.get("rs_market_26w_pct")
    japan = add_histories(buckets, "japan-research", analysis_metrics(japan), japan_history)
    japan_stock_rows = []
    japan_baseline = None
    if topix or (japan_stocks is not None and not japan_stocks.empty):
        stock_benchmarks = japan_data
        if topix:
            tse = set(operating.loc[operating.exchange.eq("TSE"), "symbol"])
            benchmarks = ETF_BENCHMARKS | {"1306"}
            stock_benchmarks = overlay_private_japan_prices(
                prices.loc[prices.symbol.isin(tse & benchmarks)], japan_data,
            )
            if japan_legacy is not None and not completed_market:
                previous, previous_charts = japan_research_stocks(
                    japan_legacy, japan_data, week_day, scheduled_session_date("TSE", now),
                )
                japan_baseline = {
                    "rows": len(previous), "histories": len(previous_charts),
                    "stage_ready": int(previous.stage_ready.sum()),
                    "stage2_candidates": int(previous.get("stage2_candidate", pd.Series(dtype=bool)).eq(True).sum()),
                    "theme_linked": len(previous),
                }
        stock_rows, stock_charts = japan_research_stocks(
            japan_stocks, stock_benchmarks, week_day, scheduled_session_date("TSE", now), topix=topix, include_study=True,
        )
        stock_rows = add_histories(buckets, "japan-research", analysis_metrics(stock_rows), stock_charts)
        stock_rows = mark_stale_closes(stock_rows, now)
        japan_stock_rows = wire_rows(stock_rows)
        for row in japan_stock_rows:
            row["stage2_research_comparable"] = row["stage_ready"]

    china, china_history, china_notes = load_explorer(
        china_root, now, include_study=True, completed_week=bool(completed_market),
    )
    china_stock_rows = china_stock_snapshot_rows(buckets, china_stocks, china, china_history, now)
    china = china_snapshot_rows(china, china_history, operating.symbol)
    china["display_name"] = [market_asset_name(row) or row["name"] for row in china.to_dict("records")]
    china = add_histories(buckets, "china-research", analysis_metrics(china), china_history)
    china = mark_stale_closes(china, now)

    pension_rows = []
    if not completed_market and pension_private is not None:
        # Collected ETFs use the shared Stage engine without any benchmark; tracked histories are reused.
        try:
            pension, pension_history = pension_stage_rows(pension_private, prices, now)
            if not pension.empty:
                pension = add_histories(buckets, "pension", pension, pension_history)
                pension_rows = wire_rows(mark_stale_closes(pension, now))
        except (ValueError, KeyError) as error:
            # Existing menus still publish when the private pension input is invalid.
            print(f"::warning::Pension ETF rows skipped ({type(error).__name__})")

    research = mark_stale_closes(research, now)
    japan = mark_stale_closes(japan, now)
    research_rows = wire_rows(research)
    hold_reasons = dict(zip(report.symbol, report.review_note))
    stage2_symbols = set(candidate.index)
    for row in research_rows:
        row["stage2_research_comparable"] = row["symbol"] in stage2_symbols
        # Why a chart-only listing has no Stage judgement, for the screen data and the connector.
        row["hold_reason"] = hold_reasons.get(row["symbol"]) or None
    rows = [*wire_rows(operating), *research_rows, *wire_rows(japan), *japan_stock_rows, *wire_rows(china), *china_stock_rows, *pension_rows]
    for row in rows:
        if not row["breakout_watch_status"]:
            row["breakout_watch_status"] = "insufficient"
    require_completed_week(rows, completed_week_ends(now))
    # Saved holdings of the US theme/industry ETFs add ETF links to stock rows already built here.
    constituents = read_constituents(data / "us_theme_etf_constituents.csv")
    etf_links = apply_etf_constituents(
        rows, constituents, *us_context(data / "stock_universe_candidates.csv",
                                        data / "yahoo_unranked_master_market_caps.csv"))
    for row in rows:
        if row["scope"] == "us-research" and row["asset_type_norm"] == "stock":
            # The research report leaves the ETF blank when no sector ETF is linked.
            linked = row.get("sector_benchmark") or row.get("suggested_sector_benchmark")
            row["rs_basis"] = ("market_sector" if linked else "market_only") \
                if row.get("stage2_research_comparable") else None
    legacy_rows = None if completed_market else market_only_legacy_view(rows)
    apply_market_leader_rank(rows)
    if completed_market:
        return rows
    apply_market_leader_rank(legacy_rows)
    study_types = Counter(row["asset_type_norm"] for row in rows if is_study_candidate(row))
    study_stocks = study_types["stock"]
    study_sectors = sum(count for asset_type, count in study_types.items() if "sector" in asset_type)
    study_total = study_types.total()
    summaries = {
        "operating_assets": len(operating),
        "us_operating_stocks": int((operating.asset_type_norm.eq("stock") & operating.exchange.isin(["NAS", "NYS", "AMS"])).sum()),
        "us_research_rows": len(research),
        "us_listings_ended": len(ended_rows),
        "us_listings_transferred": sum(bool(row["previous_listing"]) for row in research_rows),
        "us_listing_transfers_pending": sum(row["listing_transfer_pending"] is True for row in research_rows),
        "us_research_histories": int(research.price_available.sum()),
        "us_research_stage_comparable": len(candidate),
        "japan_research_histories": int(japan.price_available.sum()),
        "china_hk_research_histories": int(china.price_available.sum()),
        "china_hk_research_stage_ready": int(china.stage_ready.fillna(False).sum()),
        "pension_etf_rows": len(pension_rows),
        "pension_etf_histories": sum(row["price_available"] for row in pension_rows),
        "pension_etf_stage_ready": sum(row["stage_label"] in STAGE_ORDER for row in pension_rows),
        "stage2_breakout_watch": breakout_watch_count(rows),
        "stage2_study_candidates": study_total,
        "stage2_study_markets_commodities": study_total - study_stocks - study_sectors,
        "stage2_study_sectors": study_sectors,
        "stage2_study_stocks": study_stocks,
    }
    summaries["operating_stage_ready"] = len(operating) - int(
        operating.stage_label.str.contains("판정 보류|데이터 부족", na=True).sum()
    )
    if japan_stock_rows:
        summaries.update(
            japan_stock_research_rows=len(japan_stock_rows),
            japan_stock_research_histories=sum(row["price_available"] for row in japan_stock_rows),
            japan_stock_research_stage_ready=sum(row["stage_ready"] for row in japan_stock_rows),
            japan_stock_research_stage2_candidates=sum(bool(row["stage2_candidate"]) for row in japan_stock_rows),
        )
    summaries.update(china_stock_coverage(china_stock_rows, china_stocks[0] if china_stocks else None))
    summaries.update(etf_constituent_coverage(etf_links, rows))
    summaries.update(stock_discovery_by_market(rows, legacy_rows))
    if topix:
        members = [row for row in japan_stock_rows if row["topix_size"]]
        summaries.update(
            japan_topix500_members=len(members),
            japan_topix500_kis_master_verified=sum(row["kis_master_verified"] for row in members),
            japan_topix500_sector_mapped=sum(bool(row["sector33_code"]) for row in members),
            japan_topix500_histories=sum(row["price_available"] for row in members),
            japan_topix500_stale_histories=sum(row["data_stale"] for row in members),
            japan_topix500_stage_ready=sum(row["stage_ready"] for row in members),
            japan_topix500_stage2_candidates=sum(bool(row["stage2_candidate"]) for row in members),
            japan_topix500_theme_linked=sum(bool(row["theme_etfs"]) for row in members),
        )
    catalog = {
        "source_commit": revision,
        "as_of": now.isoformat(),
        "latest_daily": prices.date.max().date().isoformat(),
        "latest_week": last_week.date().isoformat() if pd.notna(last_week) else None,
        "coverage": summaries,
        "weekly_stage": stage_summary(overview[overview.asset_type_norm.eq("stock")]),
        "sources": {
            "nasdaq": str(receipt["downloaded_on_utc"]) if receipt else None,
            "china_hong_kong": bool(china_root and china.price_available.any()),
            "china_notes": china_notes,
        },
        "rows": rows,
        "ended_listings": ended_rows,
        "expected_stocks": expected_stock_rosters(report, operating.symbol, topix, china_stocks),
        "etf_constituents": etf_links,
    }
    catalog["sources"]["universe_rosters"] = universe_rosters(topix, china_stocks)
    if topix:
        catalog["sources"]["japan_topix500"] = {
            "as_of": topix["as_of"], "workbook": topix["source"], "taxonomy": JPX_TAXONOMY,
            "price_session": scheduled_session_date("TSE", now), "legacy_baseline": japan_baseline,
        }
    return catalog, buckets


def write_bundle(output, catalog, buckets):
    def payload(name, value):
        body = compress(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode(), mtime=0)
        (output / name).write_bytes(body)
        return {"name": name, "size": len(body), "sha256": sha256(body).hexdigest()}

    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    files = [payload("catalog.json.gz", catalog)]
    files.extend(payload(f"bars-{key}.json.gz", value) for key, value in sorted(buckets.items()))
    epoch = int(datetime.fromisoformat(catalog["as_of"]).timestamp())
    manifest = {"version": 1, "id": f"{epoch}-{catalog['source_commit']}", "as_of": catalog["as_of"],
                "source_commit": catalog["source_commit"], "coverage": catalog["coverage"], "files": files}
    (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")


def require_china_hk_histories(catalog):
    exchanges = {
        row["exchange"] for row in catalog["rows"]
        if row["scope"] == "china-research" and row["price_available"]
    }
    if not exchanges.intersection({"SHS", "SZS"}) or "HKS" not in exchanges:
        raise ValueError("Private Mainland and Hong Kong chart histories are both required")


def backup_inputs(output, data, china_root, classification):
    """Retain complete inputs independently of the web-serving data projection."""
    output.mkdir(mode=0o700)
    raw, receipt = classification
    if raw is not None:
        (output / "approved-nasdaq.csv").write_bytes(raw)
        (output / "approved-nasdaq-receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    with open_tar(output / "inputs.tar.gz", "w:gz") as archive:
        archive.add(data, arcname="data")
        if china_root is not None:
            # The delivery implementation validates the active private snapshot and
            # the caller supplies its canonical directory outside any checkout.
            from china_private_pipeline import current_snapshot
            private = current_snapshot(china_root)
            archive.add(private, arcname="china-hong-kong")
    with open_tar(output / "inputs.tar.gz", "r:gz") as archive:
        if "data/daily_prices.csv" not in archive.getnames():
            raise ValueError("Backup verification failed")


def resolve_site_china_root(cache, now):
    try:
        snapshot = sync(cache, SiteChinaStore(os.environ), missing_ok=True, as_of_date=now.date(),
                        allow_stale_legacy=True)
        if snapshot is not None:
            saved_inputs(snapshot, now.date())
        return snapshot
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, requests.RequestException, AttributeError) as error:
        # Existing markets still publish. The Worker retains the previous
        # local-market charts and withholds Stage signals on this fallback.
        print(f"::warning::Private China/Hong Kong input unavailable ({type(error).__name__})")
        return None


def main():
    parser = ArgumentParser()
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--backup", type=Path)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--china-root", type=Path)
    source.add_argument("--china-from-site", action="store_true")
    parser.add_argument("--japan-from-site", action="store_true")
    parser.add_argument("--pension-from-site", action="store_true")
    parser.add_argument("--market-caps-from-site", action="store_true")
    parser.add_argument("--require-china-hk", action="store_true")
    parser.add_argument("--as-of", help="ISO timestamp with UTC offset for same-input comparisons")
    parser.add_argument("--allow-missing-classification", action="store_true")
    args = parser.parse_args()
    if args.require_china_hk and not (args.china_root or args.china_from_site):
        parser.error("--require-china-hk requires a private China/Hong Kong source")
    now = datetime.fromisoformat(args.as_of) if args.as_of else datetime.now(ZoneInfo("Asia/Seoul"))
    if now.utcoffset() is None:
        parser.error("--as-of requires a timezone offset")
    now = now.astimezone(ZoneInfo("Asia/Seoul"))
    output = args.output.resolve()
    backup = args.backup.resolve() if args.backup else None
    for path in (output, backup):
        if path is not None and path.is_relative_to(ROOT):
            parser.error("Data and backup directories must be outside the public repository")
    try:
        classification = approved_classification()
    except (OSError, ValueError):
        if not args.allow_missing_classification:
            raise
        classification = (None, None)
    revision = check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    os.umask(0o077)
    with TemporaryDirectory(prefix="radar-china-inputs-") as cache:
        china_root = resolve_site_china_root(Path(cache), now) if args.china_from_site else args.china_root
        japan_private = japan_stocks = japan_legacy = topix = None
        if args.japan_from_site:
            store = SiteInputStore(os.environ, "japan")
            cutoff = completed_bar_cutoff_date("TSE", now)
            payload, _ = store.get(JAPAN_PRIVATE_INPUT, missing_ok=True)
            japan_private = read_private_japan_prices(payload, now.date(), cutoff)
            payload, _ = store.get(JAPAN_STOCK_INPUT, missing_ok=True, legacy_path_ok=True)
            japan_stocks = read_private_japan_prices(payload, now.date(), cutoff, symbols=JAPAN_STOCKS)
            topix = stored_roster(store, now.date())
            if topix:
                payload, _ = store.get(TOPIX_PRICES, missing_ok=True)
                topix_prices = read_topix_prices(payload, now.date(), cutoff)
                japan_legacy = japan_stocks
                japan_stocks = merge_stock_prices(topix_prices, japan_stocks)
        china_stocks = None
        if args.china_from_site:
            try:
                china_stocks = load_private_stocks(SiteChinaStore(os.environ), now.date())
            except (OSError, ValueError, KeyError, TypeError, RuntimeError, requests.RequestException) as error:
                # Existing menus still publish when the private stock input is invalid.
                print(f"::warning::Private China stock input unavailable ({type(error).__name__})")
        pension_private = None
        if args.pension_from_site:
            try:
                pension_private = read_private_pension(SiteInputStore(os.environ, "pension"))
            except (OSError, ValueError, KeyError, RuntimeError, requests.RequestException) as error:
                print(f"::warning::Private pension ETF input unavailable ({type(error).__name__})")
        market_caps = None
        if args.market_caps_from_site:
            try:
                market_caps = read_market_caps(SiteInputStore(os.environ, "tracking"))
            except (OSError, ValueError, KeyError, RuntimeError, requests.RequestException) as error:
                # Stored caps are optional; the snapshot still publishes without them.
                print(f"::warning::Private market-cap input unavailable ({type(error).__name__})")
        catalog, buckets = build(ROOT / "data", now, revision, classification=classification,
                                 market_caps=market_caps,
                                 china_root=china_root, japan_private=japan_private, japan_stocks=japan_stocks,
                                 topix=topix, japan_legacy=japan_legacy, pension_private=pension_private,
                                 china_stocks=china_stocks)
        if args.require_china_hk:
            require_china_hk_histories(catalog)
        write_bundle(output, catalog, buckets)
        if backup is not None:
            backup_inputs(backup, ROOT / "data", china_root, classification)
    print(json.dumps(catalog["coverage"]))
    fields = ("scheduled_slot", "fresh_data_symbol_count", "scheduled_completed_symbol_count", "failed_symbols")
    print(json.dumps({
        name: {key: catalog["status"].get(name, {}).get(key) for key in fields}
        for name in ("daily_prices", "candidate_daily_prices")
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
