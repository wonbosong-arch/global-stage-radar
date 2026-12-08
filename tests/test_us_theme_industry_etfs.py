"""Owner-approved US theme and industry ETFs (2026-12-08): registration and region split."""
import re
import unittest
from pathlib import Path

import pandas as pd

from sites.dashboard import COMMON_SECTORS, sector_country
from universe import read_universe
from us_theme_etf_kis_check import assess, master_venues, registered

ROOT = Path(__file__).resolve().parents[1]
APPROVED = set("""CIBR SKYY BOTZ DTCR GRID PAVE NLR URA COPX LIT UFO QTUM FINX IGV XBI IHI XAR KRE XHB
XRT XOP IYT TAN DRIV FDN IGN GDX SIL SLX XME OIH AMLP KIE KCE XPH XHS JETS""".split())
ORIGINAL_US = {"XLB", "XLC", "XLE", "XLF", "XLI", "XLK", "XLP", "XLRE", "XLU", "XLV", "XLY", "SOXX", "SMH"}
GLOBAL_EXPOSURE = {"URA", "COPX", "LIT", "GDX", "SIL", "QTUM", "NLR", "SLX", "TAN", "JETS"}


class UsThemeIndustryEtfTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.review = pd.read_csv(ROOT / "data" / "us_theme_industry_etf_review.csv", dtype=str).fillna("")
        cls.universe = read_universe(ROOT / "data" / "monitoring_universe.csv")
        cls.registered = registered()

    def test_review_covers_exactly_the_approved_list_with_reasons(self):
        self.assertEqual(set(self.review.symbol), APPROVED)
        self.assertEqual(len(self.review), 37)
        excluded = self.review[self.review.decision.eq("excluded")]
        self.assertEqual(set(excluded.symbol), {"IGN"})
        self.assertTrue(excluded.reason.str.len().gt(20).all())
        self.assertTrue(self.review.official_source.str.startswith("https://").all())

    def test_registered_rows_join_the_operating_universe_like_existing_sector_etfs(self):
        rows = self.universe.set_index("symbol")
        for item in self.registered.itertuples():
            row = rows.loc[item.symbol]
            self.assertEqual(row.asset_type, "sector_etf")
            self.assertEqual(str(row.active).lower(), "true")
            self.assertEqual((row.provider, row.currency, row.sector_benchmark), ("KIS", "USD", item.symbol))
            self.assertIn(row.exchange, {"NAS", "AMS", "NYS"})
            self.assertEqual(row.sector, item.sector)
        self.assertNotIn("IGN", set(self.universe.symbol))
        us = self.universe[self.universe.market.eq("United States") & self.universe.asset_type.eq("sector_etf")]
        self.assertEqual(len(us), len(ORIGINAL_US) + 18)

    def test_global_exposure_etfs_are_not_counted_as_us_sectors(self):
        rows = self.universe.set_index("symbol")
        for item in self.registered.itertuples():
            row = rows.loc[item.symbol].to_dict()
            if item.exposure_scope == "global":
                self.assertEqual((row["market"], row["market_benchmark"]), ("Global", "ACWI"))
                self.assertIsNone(sector_country(row))
            else:
                self.assertEqual((row["market"], row["market_benchmark"]), ("United States", "SPY"))
                self.assertEqual(sector_country(row), "미국")
        self.assertTrue(GLOBAL_EXPOSURE <= set(self.registered.loc[self.registered.exposure_scope.eq("global"), "symbol"]))

    def test_global_sector_strength_comparison_is_unchanged(self):
        mapped = {symbol for _, countries in COMMON_SECTORS for symbols in countries.values() for symbol in symbols}
        self.assertFalse(mapped & APPROVED)

    def test_new_us_sectors_do_not_displace_existing_country_representatives(self):
        us = self.universe[self.universe.market.eq("United States") & self.universe.asset_type.eq("sector_etf")]
        original = set(us.loc[us.symbol.isin(ORIGINAL_US), "sector"])
        added = us.loc[us.symbol.isin(APPROVED), "sector"]
        self.assertFalse(original & set(added))
        self.assertFalse(added.duplicated().any())

    def test_stock_sector_benchmarks_do_not_point_to_new_etfs(self):
        others = self.universe[~self.universe.symbol.isin(APPROVED)]
        self.assertFalse(set(others.sector_benchmark) & APPROVED)

    def test_every_new_sector_has_a_korean_label(self):
        script = (ROOT / "sites" / "worker" / "app.js").read_text(encoding="utf-8")
        block = script[script.index("const sectorNames = {"):script.index("};", script.index("const sectorNames = {"))]
        labels = set(re.findall(r'"([^"]+)":', block)) | set(re.findall(r"\s([A-Za-z]+):", block))
        self.assertFalse(set(self.registered.sector) - labels)

    def test_kis_check_flags_venue_differences_without_saving_prices(self):
        master = pd.DataFrame([
            dict(symbol="CIBR", listing_exchange="NAS", master_security_type="3", english_name="FIRST TRUST CYBER"),
            dict(symbol="URA", listing_exchange="NYS", master_security_type="3", english_name="GLOBAL X URANIUM"),
            dict(symbol="XBI", listing_exchange="AMS", master_security_type="2", english_name="NOT AN ETP"),
        ])
        review = self.registered[self.registered.symbol.isin(["CIBR", "URA", "XBI", "KRE"])]
        status = {item["symbol"]: item["master_status"]
                  for item in assess(review, master_venues(master, review.symbol))}
        self.assertEqual(status, {"CIBR": "master_venue_matches", "URA": "master_venue_differs",
                                  "XBI": "master_not_etp", "KRE": "master_missing"})


if __name__ == "__main__":
    unittest.main()
