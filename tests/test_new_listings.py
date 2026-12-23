import json
from pathlib import Path

import pandas as pd

from sites.snapshot import FIELDS, mark_new_listings
from us_new_listings import unregistered

DATA = Path(__file__).resolve().parents[1] / "data"
COLUMNS = ["rs_listing_date", "rs_listing_kind", "rs_listing_source", "rs_listing_grade"]


def test_listing_day_applies_only_to_the_same_listing_whose_first_bar_is_that_day(tmp_path):
    entry = {"first_trade_date": "2026-05-14", "kind": "ipo", "source_url": "https://example.com/a", "source_grade": "official"}
    (tmp_path / "us_new_listings.json").write_text(json.dumps({"listings": {"NAS:NEW": entry}}), encoding="utf-8")
    rows = pd.DataFrame({
        "symbol": ["NEW", "NEW", "OLD"], "exchange": ["NAS", "NYS", "NAS"],
        "first_daily_date": pd.to_datetime(["2026-05-14", "2026-05-14", "2026-05-14"]),
    })
    marked = mark_new_listings(rows.copy(), tmp_path)
    assert marked.loc[0, COLUMNS].tolist() == ["2026-05-14", "ipo", "https://example.com/a", "official"]
    assert marked.loc[1:, COLUMNS].isna().all().all()
    # A later first bar (partial history) or no saved bar is not the listing day.
    for first in ("2026-05-15", None):
        other = rows.assign(first_daily_date=pd.to_datetime([first] * 3))
        assert mark_new_listings(other, tmp_path)[COLUMNS].isna().all().all()
    assert set(COLUMNS) <= set(FIELDS)


def test_reviewed_new_listings_exclude_transfers_and_reused_tickers():
    listings = json.loads((DATA / "us_new_listings.json").read_text(encoding="utf-8"))["listings"]
    assert listings["NAS:CBRS"]["first_trade_date"] == "2026-05-14"
    assert not {"NYS:FITB", "NYS:KHC", "NAS:SUPN"} & set(listings)
    for item in listings.values():
        assert item["kind"] in {"ipo", "spin_off", "new_adr"}
        assert item["source_url"].startswith("https://")
        pd.Timestamp(item["first_trade_date"])
        assert item["source_grade"] == ("public_ipo_list" if "stockanalysis.com" in item["source_url"] else "official")


def test_a_when_issued_first_bar_never_takes_the_regular_way_listing_day(tmp_path):
    entry = {"first_trade_date": "2026-07-13", "kind": "new_adr", "source_url": "https://example.com/a",
             "source_grade": "official"}
    (tmp_path / "us_new_listings.json").write_text(json.dumps({"listings": {"NAS:SKHY": entry}}), encoding="utf-8")
    rows = pd.DataFrame({"symbol": ["SKHY"], "exchange": ["NAS"], "first_daily_date": pd.to_datetime(["2026-07-10"])})
    assert mark_new_listings(rows, tmp_path)[COLUMNS].isna().all().all()
    saved = json.loads((DATA / "us_new_listings.json").read_text(encoding="utf-8"))
    assert "NAS:SKHY" not in saved["listings"] and "NAS:SKHY" in saved["pending"]


def test_unregistered_short_histories_are_listed_for_review():
    prices = pd.DataFrame({"symbol": ["NEW", "OLD", "REG"], "date": ["2026-06-01", "2025-01-02", "2026-05-14"]})
    universe = pd.DataFrame({"symbol": ["NEW", "OLD", "REG"], "exchange": ["NAS"] * 3, "name": ["N", "O", "R"]})
    found = unregistered(prices, universe, {"NAS:REG": {}}, pd.Timestamp("2026-12-22"))
    assert found == [("NAS:NEW", "2026-06-01", "N")]
