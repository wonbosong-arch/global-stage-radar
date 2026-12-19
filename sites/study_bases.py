"""Same-base history of the screener's study candidates (new entry vs. re-entry).

A base is one listing plus the week of its resistance high (`study_peak_date`), the
same identity the study tracking ledger uses. Price restatements, splits and a
renewed resistance distance never make a new base. The displayed field
`study_entry` is separate from the stored `study_new_entry` flag and from the
tracking ledger; it only changes what the screener's `신규 진입만` filter and the
`재진입` badge show. See docs/stage-analysis.md "Study new entries and re-entries".
"""
from collections import defaultdict
from datetime import timedelta
from hashlib import sha256

import pandas as pd

from favorite_assets import asset_id
from operating_stage_snapshot import CALENDARS
from stage_engine import (
    STAGE_ORDER, STUDY_MAX_GAP_PCT, classify_stage_history, relative_return_difference,
    study_candidate_history, weekly_bars,
)

BAR_COLUMNS = ("date", "open", "high", "low", "close", "volume", "ma30", "ret26_pct")
EXTRA_CALENDARS = {"TSE": "XTKS", "SHS": "XSHG", "SZS": "XSHG", "HKS": "XHKG"}
NEW, REENTRY, CONTINUED = "new", "reentry", "continued"


def peak_day(value):
    """Calendar day of a resistance-high week, or None."""
    if value is None or (isinstance(value, float) and value != value):
        return None
    stamp = pd.Timestamp(value)
    return None if pd.isna(stamp) else stamp.normalize()


def week_calendar(row):
    if row["scope"] == "us-research":
        # The US research Stage path resamples its validated history without a venue override.
        return None
    if row["asset_type_norm"] == "crypto_asset":
        return "CRYPTO"
    return CALENDARS.get(row["exchange"], EXTRA_CALENDARS.get(row["exchange"]))


def entry_kind(history, base, week, prior_week, prior_state, prior_base):
    """Classify the entry of one candidate base in the latest completed week.

    history: weekly frame with date, status, peak, observed (status `candidate` only
        when the listing also ranked in the market's top fifth that week).
    prior_state: True/False/None, the published rule's state in the previous
        completed week (None when it could not be observed).
    Returns "new", "reentry", "continued" or None when it cannot be asserted.
    """
    if prior_state is None or history is None or history.empty:
        return None
    dated = history.set_index("date")
    if week not in dated.index or prior_week not in dated.index:
        return None
    now_row, prior_row = dated.loc[week], dated.loc[prior_week]
    # The weekly replay must agree with the published completed weeks, else it is not trusted.
    if now_row.status != "candidate" or now_row.peak != base:
        return None
    if (prior_row.status == "candidate") != bool(prior_state):
        return None
    if prior_state and prior_base == base:
        return CONTINUED
    same_base = dated.loc[(dated.index > base) & (dated.index <= prior_week) & dated.peak.eq(base)]
    # An earlier candidate week of this base is a record even when older weeks cannot be observed;
    # "new" needs every week of the base to be observable.
    if same_base.status.eq("candidate").any():
        return REENTRY
    return NEW if same_base.observed.all() else None


def weekly_histories(rows, saved_bars, now):
    """Weekly Stage frames by row ID plus the weekly series of every benchmark symbol."""
    weekly = {}
    for row in rows:
        saved = saved_bars(row["id"])
        if not row["price_available"] or not saved:
            continue
        daily = pd.DataFrame(saved["daily"], columns=BAR_COLUMNS)
        bars = weekly_bars(daily, as_of_date=now.date(), calendar_name=week_calendar(row), min_bars=1)
        if bars is not None:
            weekly[row["id"]] = bars
    return weekly


def study_histories(rows, wanted, saved_bars, now, top_fifth):
    """Weekly study status of the wanted rows, ranked as in the published rule.

    wanted: row ID -> None. Stocks must also be in the top fifth of their market by the
    completed 26-week return among the Stage-ready stock universe, as in the snapshot.
    """
    weekly = weekly_histories(rows, saved_bars, now)
    by_symbol, analysis, by_week = {}, [], defaultdict(dict)
    classified, listings = {}, set()
    for row in sorted(rows, key=lambda row: row["scope"] != "operating"):
        if row["id"] in weekly:
            by_symbol.setdefault(row["symbol"], weekly[row["id"]])
        if row["id"] not in weekly or (
            row["asset_type_norm"] == "stock" and row["scope"] != "operating"
            and not row.get("stage2_research_comparable")
        ):
            continue
        w = classify_stage_history(weekly[row["id"]]).reset_index(drop=True)
        if row["asset_type_norm"] == "stock":
            listing = asset_id(row)
            if listing in listings:
                continue
            listings.add(listing)
            for day, label, ret in zip(w.date, w.stage_label, w.ret26_pct):
                if label in STAGE_ORDER and pd.notna(ret) and abs(ret) != float("inf"):
                    by_week[day, row["market"]][listing] = ret
        analysis.append(row)
        classified[row["id"]] = w
    leaders = {group: top_fifth(returns) for group, returns in by_week.items()}

    output = {}
    for row in analysis:
        if row["id"] not in wanted:
            continue
        w = classified[row["id"]]
        symbol, asset_type = row["symbol"], row["asset_type_norm"]
        is_stock = asset_type == "stock"
        benches = {"market": row["market_benchmark"], "sector": row["suggested_sector_benchmark"] or row["sector_benchmark"]}
        for kind, ticker in benches.items():
            if ticker != symbol and ticker in by_symbol:
                w[f"rs_{kind}_26w_pct"] = relative_return_difference(w, by_symbol[ticker]).to_numpy()
        market_required = asset_type != "market_etf" and benches["market"] != symbol and row["scope"] != "china-research"
        # Stocks without a linked sector ETF use market RS alone.
        sector_required = is_stock and row.get("rs_basis") != "market_only"
        history = study_candidate_history(w, market_required=market_required, is_stock=sector_required,
                                          max_gap_pct=STUDY_MAX_GAP_PCT)
        status = history.study_status.copy()
        if is_stock:
            listing = asset_id(row)
            ranked = pd.Series([listing in leaders.get((day, row["market"]), ()) for day in w.date], index=w.index)
            known = pd.Series([(day, row["market"]) in leaders and pd.notna(ret) for day, ret in zip(w.date, w.ret26_pct)],
                              index=w.index)
            status = status.mask(status.eq("candidate") & ~ranked, "outside_market_leaders")
            status = status.mask(status.eq("candidate") & ~known, "unranked")
        observed = ~(status.isin(["insufficient", "unranked"]) | (status.eq("weak_rs") & ~history.study_rs_observed.astype(bool)))
        output[row["id"]] = pd.DataFrame({
            "date": w.date, "status": status,
            "peak": [peak_day(value) for value in history.study_peak_date],
            "observed": observed,
        })
    return output


def apply_study_entries(rows, weeks, completed, saved_bars, now, top_fifth, state_of):
    """Set `study_entry` ("new", "reentry", "continued" or None) on each row.

    `state_of(row, week)` is the published rule's True/False/None state of a completed week.
    """
    pending = {}
    for row in rows:
        row["study_entry"] = None
        market = "crypto" if row["asset_type_norm"] == "crypto_asset" else "equity"
        week = weeks[market]
        prior_week = week - timedelta(weeks=1)
        current = completed[market, week].get(row["id"])
        prior = completed[market, prior_week].get(row["id"])
        if not row["last_date"] or row["last_date"][:10] != week.isoformat() or state_of(current, week) is not True:
            continue
        base = peak_day(current.get("study_peak_date"))
        prior_state = state_of(prior, prior_week)
        if base is None or prior_state is None:
            continue
        prior_base = peak_day(prior.get("study_peak_date")) if prior_state else None
        if prior_state and prior_base == base:
            row["study_entry"] = CONTINUED
            continue
        pending[row["id"]] = (row, base, week, prior_week, prior_state, prior_base)
    if not pending:
        return 0
    histories = study_histories(rows, dict.fromkeys(pending), saved_bars, now, top_fifth)
    for row_id, (row, base, week, prior_week, prior_state, prior_base) in pending.items():
        row["study_entry"] = entry_kind(histories.get(row_id), base, pd.Timestamp(week), pd.Timestamp(prior_week),
                                        prior_state, prior_base)
    return len(pending)


def bucket_reader(buckets):
    """Look up the saved bars of one row in the snapshot's chart shards."""
    def read(row_id):
        return buckets.get(sha256(row_id.encode()).hexdigest()[:2], {}).get(row_id)
    return read
