"""Compare wire records with the same-date Stage reports used by Streamlit."""
from argparse import ArgumentParser
from datetime import datetime
from gzip import open as gzip_open
import json
from math import isclose
from pathlib import Path

import pandas as pd

from market_data import completed_bar_cutoff_date
from operating_stage_snapshot import load_saved_inputs, operating_stage
from trading_calendar import weekly_as_of
from us_research_dashboard import approved_classification, comparison_rows
from us_research_snapshot import input_versions, load_or_build

from snapshot import ROOT, mark_stale_closes


def compare(bundle):
    with gzip_open(bundle / "catalog.json.gz", "rt", encoding="utf-8") as source:
        catalog = json.load(source)
    now = datetime.fromisoformat(catalog["as_of"])
    data = ROOT / "data"
    universe, prices = load_saved_inputs(data, now)
    source, _, _ = operating_stage(universe, prices, weekly_as_of(now).isoformat())
    cap = pd.to_numeric(source.market_cap_usd, errors="coerce")
    source = mark_stale_closes(source[(source.asset_type != "stock") | cap.isna() | cap.ge(1e9)], now).set_index("symbol")
    operating = {row["symbol"]: row for row in catalog["rows"] if row["scope"] == "operating"}
    assert set(source.index) == set(operating)
    for symbol, baseline in source.iterrows():
        row = operating[symbol]
        assert row["stage_label"] == baseline.stage_label, symbol
        for field in ("stage2_new_entry", "stage2_candidate", "stage2_rs_new_qualification", "stage_weeks"):
            expected = baseline[field]
            assert row[field] == (None if pd.isna(expected) else expected), (symbol, field)
        for field in ("ret26_pct", "ma30", "close", "slope4_pct"):
            expected = baseline[field]
            assert (pd.isna(expected) and row[field] is None
                    or pd.notna(expected) and isclose(row[field], expected, rel_tol=1e-14, abs_tol=1e-14)), (symbol, field)

    raw, receipt = approved_classification()
    research, research_prices = load_or_build(
        data, input_versions(data), raw, receipt, weekly_as_of(now).isoformat(),
        completed_bar_cutoff_date("NAS", now), now,
    )
    comparable = comparison_rows(research).set_index("symbol")
    displayed = {row["symbol"]: row for row in catalog["rows"] if row["scope"] == "us-research"}
    assert set(displayed) == set(research_prices.symbol) - set(operating)
    count = 0
    for symbol, baseline in comparable.iterrows():
        if symbol in operating:
            continue
        row = displayed[symbol]
        assert row["stage_label"] == baseline.stage_label, symbol
        assert row["stage2_research_comparable"], symbol
        count += 1
    print(json.dumps({"operating_stage_labels": len(operating), "us_research_chart_symbols": len(displayed),
                      "us_research_comparable_stage_labels": count}))


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("bundle", type=Path)
    compare(parser.parse_args().bundle)
