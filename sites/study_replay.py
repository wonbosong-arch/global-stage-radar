"""Replay the study rule against an existing private Sites bundle."""
from argparse import ArgumentParser
from collections import Counter
from datetime import datetime
from gzip import open as gzip_open
from hashlib import sha256
import json
from pathlib import Path
from statistics import median

import pandas as pd

from operating_stage_snapshot import CALENDARS
from stage_engine import classify_stage_history, relative_return_difference, study_candidate_history, weekly_bars


BAR_COLUMNS = ("date", "open", "high", "low", "close", "volume", "ma30", "ret26_pct")
DESIGN_CASES = {"PCOR", "RVTY"}


def load_json(path):
    with gzip_open(path, "rt", encoding="utf-8") as source:
        return json.load(source)


def replay(bundle, example_symbols=()):
    catalog = load_json(bundle / "catalog.json.gz")
    now = datetime.fromisoformat(catalog["as_of"])
    rows = [row for row in catalog["rows"] if row["price_available"]]
    buckets = {}
    weekly = {}
    for row in rows:
        key = sha256(row["id"].encode()).hexdigest()[:2]
        if key not in buckets:
            buckets[key] = load_json(bundle / f"bars-{key}.json.gz")
        saved = buckets[key][row["id"]]
        if row["scope"] == "us-research":
            # The US research Stage path resamples its validated history without a venue override.
            calendar = None
        else:
            calendar = CALENDARS.get(row["exchange"], {"TSE": "XTKS", "SHS": "XSHG", "SZS": "XSHG", "HKS": "XHKG"}.get(row["exchange"]))
        daily = pd.DataFrame(saved["daily"], columns=BAR_COLUMNS)
        bars = weekly_bars(daily, as_of_date=now.date(), calendar_name=calendar, min_bars=1)
        if bars is not None:
            weekly[row["id"]] = bars

    by_symbol = {}
    for row in sorted(rows, key=lambda row: row["scope"] != "operating"):
        if row["id"] in weekly:
            by_symbol.setdefault(row["symbol"], weekly[row["id"]])
    counts, missed, follow_up, failures = Counter(), Counter(), Counter(), Counter()
    category_assets, category_weeks, category_episodes = Counter(), Counter(), Counter()
    first_leads, examples = [], {}
    for row in rows:
        symbol, asset_type = row["symbol"], row["asset_type_norm"]
        if (row["id"] not in weekly
                or (row["scope"] == "us-research" and not row.get("stage2_research_comparable"))):
            continue
        is_stock = asset_type == "stock"
        category = "stocks" if is_stock else "sectors" if "sector" in asset_type else "markets-and-commodities"
        w = classify_stage_history(weekly[row["id"]]).reset_index(drop=True)
        benches = {"market": row["market_benchmark"],
                   "sector": row["suggested_sector_benchmark"] or row["sector_benchmark"]}
        for kind, ticker in benches.items():
            if ticker != symbol and ticker in by_symbol:
                w[f"rs_{kind}_26w_pct"] = relative_return_difference(w, by_symbol[ticker]).to_numpy()
        market_required = asset_type != "market_etf" and benches["market"] != symbol
        # The private China Stage readiness path uses its adjusted-price own-trend rule.
        market_required &= row["scope"] != "china-research"
        history = w[["date", "close", "stage_gap"]].join(
            study_candidate_history(w, market_required=market_required, is_stock=is_stock),
        )
        signals = history.loc[history.study_status.eq("candidate")]
        independent = symbol not in DESIGN_CASES
        if independent:
            category_assets[category] += 1
            category_weeks[category] += len(signals)
            if len(signals):
                counts["assets_with_signal"] += 1
        if not independent or symbol in example_symbols:
            examples[symbol] = []
        for (peak, resistance), observations in history.dropna(subset=["study_peak_date"]).groupby(
            ["study_peak_date", "study_breakout_price"], sort=False,
        ):
            candidates = observations.loc[observations.study_status.eq("candidate")]
            mature = observations.loc[~observations.study_status.isin(["insufficient", "no_reset"])]
            if mature.empty:
                continue
            following = history.loc[mature.index[0] + 1:]
            # Gaps end the observed episode, as in the engine.
            following = following.loc[~following.stage_gap.cummax()]
            through = following.loc[following.close.gt(resistance), "date"]
            broken = through.iloc[0] if len(through) else None
            if candidates.empty:
                if independent and broken is not None:
                    reason = mature.loc[mature.date.lt(broken), "study_status"].iloc[-1]
                    missed[reason] += 1
                continue

            first = candidates.date.iloc[0]
            lead = (broken - first).days // 7 if broken is not None else None
            if symbol in examples:
                examples[symbol].append({
                    "peak": peak.date().isoformat(), "price": resistance,
                    "weeks": candidates.date.dt.strftime("%Y-%m-%d").tolist(),
                    "break": broken.date().isoformat() if broken is not None else None, "lead": lead,
                })
            if not independent:
                continue

            episode = following.loc[following.date.gt(first)]
            if lead is not None:
                first_leads.append(lead)
            category_episodes[category] += 1
            counts["episodes_signalling_again"] += len(candidates) > 1
            counts["episodes_signalling_after_a_pause"] += bool(candidates.date.diff().gt(pd.Timedelta(weeks=1)).any())
            for weeks in (4, 8):
                end = first + pd.Timedelta(weeks=weeks)
                if not episode.empty and episode.date.iloc[-1] >= end:
                    follow_up[f"{weeks}w_observed"] += 1
                    follow_up[f"{weeks}w_broken"] += lead is not None and lead <= weeks
                    if weeks == 8 and (lead is None or lead > 8):
                        low = episode.loc[episode.date.le(end), "close"].min()
                        failures["fell_10pct_below_signal_close" if low <= candidates.close.iloc[0] * .9
                                 else "remained_below_resistance_without_10pct_close_decline"] += 1

    return {
        "source_commit": catalog["source_commit"], "as_of": catalog["as_of"],
        "assets_by_type": dict(category_assets), "weekly_detections_by_type": dict(category_weeks),
        "episodes_by_type": dict(category_episodes), "repeat_detection": dict(counts),
        "follow_up": dict(follow_up), "never_detected_before_observed_break": dict(missed),
        "not_broken_within_8w": dict(failures), "observed_breakouts_with_signal": len(first_leads),
        "median_lead_weeks": median(first_leads) if first_leads else None, "examples": examples,
    }


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--examples", nargs="*", default=())
    args = parser.parse_args()
    print(json.dumps(replay(args.bundle, args.examples), ensure_ascii=False, indent=2))
