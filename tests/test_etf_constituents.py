import csv
import io
import json
import unittest
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
from openpyxl import Workbook

import etf_constituents as E
import intake_theme_etf_us_candidates as intake

ROOT = Path(__file__).resolve().parents[1]
CROSS = E.read_cross_listings()


def xlsx(rows):
    book = Workbook()
    for row in rows:
        book.active.append(row)
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def item(ticker, weight, name="Company Inc", identifier=""):
    return E.holding(ticker, name, weight, identifier)


class ListingTests(unittest.TestCase):
    def test_issuer_tickers_map_to_listing_market_and_local_code(self):
        cases = {
            "6481 JP": ("JP", "6481"), "9432 JT": ("JP", "9432"), "968 HK": ("HK", "00968"),
            "300124 C2": ("CN-SZ", "300124"), "603799 C1": ("CN-SH", "603799"),
            "277810 KS": ("KR", "277810"), "HO.FP": ("FR", "HO"), "OTEX.CN": ("CA", "OTEX"),
            "TECK/B CN": ("CA", "TECK/B"), "NST_AU": ("AU", "NST"), "MOG.A": ("US", "MOG/A"),
            "BRK B": ("US", "BRK/B"), "PANW": ("US", "PANW"), "NG/ LN": ("UK", "NG/"),
        }
        for ticker, expected in cases.items():
            with self.subTest(ticker=ticker):
                self.assertEqual(E.listing(ticker), expected)

    def test_currency_hint_places_unsuffixed_invesco_tickers(self):
        self.assertEqual(E.listing("3800", "HK"), ("HK", "03800"))
        self.assertEqual(E.listing("DORL", "IL"), ("IL", "DORL"))
        self.assertEqual(E.listing("FSLR", "US"), ("US", "FSLR"))


class NormalizeTests(unittest.TestCase):
    def test_adr_and_local_listing_keep_separate_identity(self):
        rows = E.normalize("TAN", "2026-12-07", [
            item("2330 TT", 5, "Taiwan Semiconductor Manufacturing Co Ltd"),
            item("TECK/B CN", 3), item("SAP GY", 2, "SAP SE"), item("4704 JP", 1),
            item("BOL SS", 1, "Boliden AB"), item("NOK", 0.8, "Nokia Oyj"),
        ], CROSS)
        by_code = {row["local_code"]: row for row in rows}
        self.assertEqual((by_code["2330"]["gsr_symbol"], by_code["2330"]["link_basis"]), ("TSM", "us_adr"))
        self.assertEqual(by_code["2330"]["listing_market"], "TW")
        self.assertEqual((by_code["TECK/B"]["gsr_symbol"], by_code["TECK/B"]["link_basis"]), ("TECK", "us_same_shares"))
        self.assertEqual((by_code["4704"]["gsr_market"], by_code["4704"]["link_basis"]), ("JP", "listing"))
        self.assertEqual((by_code["BOL"]["gsr_market"], by_code["BOL"]["link_basis"]), ("", "non_kis_market"))
        self.assertEqual(by_code["NOK"]["gsr_symbol"], "NOK")  # a ticker that is also a currency code

    def test_cash_currency_and_trust_rows_are_not_stocks(self):
        rows = E.normalize("URA", "2026-12-07", [
            item("U-U CN", 8.9, "Sprott Physical Uranium Trust"), item("FGXXX", 0.3, "First Amer Govt Oblig"),
            item("JPY", 0.1, "Japanese Yen", "CASHJPY"), item("$USD", 0.2, "US Dollar"),
            item("CMTL", 0.0), item("CCJ", 20, "Cameco Corp"), item("DG", 1, "Dollar General Corp"),
        ], CROSS)
        self.assertEqual([row["local_code"] for row in rows], ["CCJ", "DG"])

    def test_two_lines_of_one_listing_are_merged(self):
        rows = E.normalize("XBI", "2026-12-07", [item("ABC", 1.0), item("ABC", 0.5)], CROSS)
        self.assertEqual((len(rows), rows[0]["weight_pct"]), (1, 1.5))


class ParserTests(unittest.TestCase):
    def test_ishares_csv_keeps_listed_equities(self):
        text = ("iShares Expanded Tech-Software Sector ETF\nFund Holdings as of,\"Dec 07, 2026\"\n\n"
                "Ticker,Name,Sector,Asset Class,Market Value,Weight (%),Notional Value,Quantity,Price,Location,Exchange,Currency,FX Rate,Market Currency,Accrual Date\n"
                "PANW,PALO ALTO NETWORKS,IT,Equity,1,11.82,1,1,1,United States,NASDAQ,USD,1,USD,-\n"
                "XTSLA,BLK CSH FND TREASURY SL AGENCY,Cash,Money Market,1,0.10,1,1,1,United States,-,USD,1,USD,-\n"
                "ESCROW,ESCROW,IT,Equity,1,0.00,1,1,1,United States,NO MARKET (E.G. UNLISTED),USD,1,USD,-\n")
        as_of, items = E.parse_ishares(text)
        self.assertEqual((as_of, [i["holding_ticker"] for i in items], items[0]["market_hint"]),
                         ("2026-12-07", ["PANW"], "US"))

    def test_ssga_and_vaneck_workbooks(self):
        ssga = xlsx([["Fund Name:", "SPDR S&P Biotech ETF"], ["Ticker Symbol:", "XBI"],
                     ["Holdings:", "As of 07-Dec-2026"], [],
                     ["Name", "Ticker", "Identifier", "SEDOL", "Weight", "Sector", "Shares Held", "Local Currency"],
                     ["MODERNA INC", "MRNA", "60770K107", "BGSXTS3", 2.67, "Health", 1, "USD"],
                     ["STATE STREET INST US GOV", "-", "x", "x", 0.2, "-", 1, "USD"]])
        as_of, items = E.parse_ssga(ssga)
        self.assertEqual((as_of, [i["holding_ticker"] for i in items]), ("2026-12-07", ["MRNA"]))
        vaneck = xlsx([["Daily Holdings (%)  12/07/2026"], [],
                       ["Number", "Ticker", "Holding Name", "Identifier (FIGI)", "Shares", "Asset Class",
                        "Market Value", "Notional Value", "% of Net Assets"],
                       [1, "NST AU", "Northern Star", "BBG0", 1, "Stock", 1, 1, "3.21%"],
                       [2, "USD", "US Dollar", "", 1, "Cash", 1, 1, "0.10%"]])
        as_of, items = E.parse_vaneck(vaneck)
        self.assertEqual((as_of, items[0]["holding_ticker"], items[0]["weight_pct"], len(items)),
                         ("2026-12-07", "NST AU", 3.21, 1))

    def test_html_tables_of_first_trust_defiance_and_us_global(self):
        first_trust = ("<table><tr><td><table><tr><td>Home</td></tr></table></td></tr></table>"
                       "<p>Holdings as of 12/7/2026</p><table>"
                       "<tr><td>Security Name</td><td>Identifier</td><td>CUSIP</td><td>Classification</td>"
                       "<td>Shares / Quantity</td><td>Market Value</td><td>Weighting</td></tr>"
                       "<tr><td>Hexagon</td><td>HO.FP</td><td>F1</td><td>Aerospace</td><td>1</td><td>$1</td><td>1.85%</td></tr>"
                       "<tr><td>Euro</td><td>$EUR</td><td></td><td>Other</td><td>1</td><td>($1)</td><td>0.00%</td></tr></table>")
        as_of, items = E.parse_first_trust(first_trust)
        self.assertEqual((as_of, [(i["holding_ticker"], i["weight_pct"]) for i in items]),
                         ("2026-12-07", [("HO.FP", 1.85)]))
        defiance = ("<p>Holdings as of 12/08/2026</p><table><tr><th>Ticker</th><th>Name</th><th>CUSIP</th>"
                    "<th>ETF Weight</th><th>Shares</th></tr><tr><td>3443 TT</td><td>Global Unichip</td>"
                    "<td>B056381</td><td>2.16%</td><td>1</td></tr><tr><td>JPY</td><td>Japanese Yen</td>"
                    "<td>CASHJPY</td><td>0.05%</td><td>1</td></tr></table>")
        as_of, items = E.parse_defiance(defiance)
        self.assertEqual((as_of, [i["holding_ticker"] for i in items]), ("2026-12-08", ["3443 TT"]))
        us_global = ("<p>Top holdings as of 12/07/2026</p><table><tr><th>% Net Assets</th><th>Name</th><th>CUSIP</th>"
                     "<th>Country</th><th>Ticker</th></tr><tr><td><span>% Net Assets</span> 12.38%</td>"
                     "<td><span>Name</span> Southwest Airlines Co</td><td><span>CUSIP</span> 844741108</td>"
                     "<td>Country</td><td><span>Ticker</span> LUV</td></tr></table><p>NAV as of 12/08/2026</p>")
        as_of, items = E.parse_us_global(us_global)
        self.assertEqual((as_of, items[0]["holding_ticker"], items[0]["weight_pct"]), ("2026-12-07", "LUV", 12.38))

    def test_json_sources(self):
        global_x = ('self.__next_f.push([1,"{\\"asOfDate\\":\\"Dec 7, 2026\\",\\"columns\\":[],\\"holdings\\":'
                    '[{\\"ticker\\":\\"6481 JP\\",\\"name\\":\\"THK\\",\\"sedol\\":\\"6869131\\",\\"netAssets\\":'
                    '\\"0.09%\\",\\"securityType\\":\\"Stock - Foreign\\"},{\\"ticker\\":\\"NQZ6\\",\\"name\\":'
                    '\\"NASDAQ FUT\\",\\"netAssets\\":\\"0.10%\\",\\"securityType\\":\\"Future (New)\\"}]}"])')
        as_of, items = E.parse_global_x(global_x)
        self.assertEqual((as_of, [i["holding_ticker"] for i in items]), ("2026-12-07", ["6481 JP"]))
        invesco = json.dumps({"effectiveDate": "2026-12-07", "holdings": [
            {"ticker": "3800", "issuerName": "GCL Technology", "percentageOfTotalNetAssets": 3.3,
             "cusip": "G3774X108", "localCurrencyName": "Hong Kong Dollar", "securityTypeCode": "COM"},
            {"ticker": "AGPXX", "issuerName": "Invesco Govt", "percentageOfTotalNetAssets": 0.2,
             "cusip": "x", "localCurrencyName": "US Dollar", "securityTypeCode": "MMT"}]})
        as_of, items = E.parse_invesco(invesco)
        self.assertEqual(E.normalize("TAN", as_of, items, CROSS)[0]["local_code"], "03800")
        alps = json.dumps([{"holdingsymbol": "MPLX", "name": "MPLX LP", "weight": 0.1316, "cusip": "55336V100",
                            "holdingtype": "Common Stock", "clientcountry": "United States",
                            "asofdate": "2026-12-08T06:00:00"},
                           {"holdingsymbol": "CASH", "name": "Cash", "weight": 0.01, "holdingtype": "Cash",
                            "asofdate": "2026-12-08T06:00:00"}])
        as_of, items = E.parse_alps(alps)
        self.assertEqual((as_of, len(items), round(items[0]["weight_pct"], 2)), ("2026-12-08", 1, 13.16))
        page = '<a href="https://www.procureetfs.com/wp-content/uploads/2026/12/UFO-JP-Holdings-Dec-08-2026.csv">All</a>'
        self.assertTrue(E.procure_csv_url(page).endswith("Dec-08-2026.csv"))
        procure = ("Date,Account,StockTicker,CUSIP,SecurityName,Shares,Price,MarketValue,Weightings\n"
                   "12/08/2026,UFO,MDA CN,55292X101,MDA SPACE,1,1,1,3.62%\n"
                   "12/08/2026,UFO,Cash&Other,Cash&Other,Cash,1,1,1,0.10%\n")
        as_of, items = E.parse_procure(procure)
        self.assertEqual((as_of, [i["holding_ticker"] for i in E.normalize("UFO", as_of, items, CROSS)]),
                         ("2026-12-08", ["MDA CN"]))


class RefreshTests(unittest.TestCase):
    previous = [dict(etf="URA", as_of="2026-12-07", holding_ticker="CCJ", holding_name="Cameco", identifier="",
                     weight_pct=60.0, listing_market="US", local_code="CCJ", gsr_market="US", gsr_symbol="CCJ",
                     link_basis="listing"),
                dict(etf="URA", as_of="2026-12-07", holding_ticker="NXE", holding_name="NexGen", identifier="",
                     weight_pct=30.0, listing_market="US", local_code="NXE", gsr_market="US", gsr_symbol="NXE",
                     link_basis="listing")]

    def run_refresh(self, payload):
        def getter(url, binary=False):
            if isinstance(payload, Exception):
                raise payload
            return payload
        now = datetime(2026, 12, 12, tzinfo=timezone.utc)
        return E.refresh(["URA"], self.previous, {"URA": {"last_success_utc": "x"}}, CROSS, getter, now)

    def global_x(self, as_of, holdings):
        body = json.dumps({"asOfDate": as_of, "holdings": [
            {"ticker": t, "name": n, "netAssets": f"{w}%", "securityType": "Stock - Common"} for t, n, w in holdings]})
        return body.replace('"', '\\"')

    def test_source_failure_keeps_previous_verified_rows(self):
        rows, status = self.run_refresh(ConnectionError("blocked"))
        self.assertEqual(rows, self.previous)
        self.assertEqual((status["URA"]["status"], status["URA"]["last_success_utc"]), ("kept_previous", "x"))

    def test_incomplete_or_older_file_keeps_previous_rows(self):
        for payload in (self.global_x("Dec 11, 2026", [("CCJ", "Cameco Corp", 20)]),
                        self.global_x("Dec 1, 2026", [("CCJ", "Cameco", 60), ("NXE", "NexGen", 35)])):
            rows, status = self.run_refresh(payload)
            self.assertEqual((rows, status["URA"]["status"]), (self.previous, "kept_previous"))

    def test_valid_file_replaces_the_list(self):
        rows, status = self.run_refresh(self.global_x("Dec 11, 2026", [("CCJ", "Cameco", 55), ("DML CN", "Denison", 40)]))
        self.assertEqual(status["URA"]["status"], "updated")
        self.assertEqual([(r["local_code"], r["gsr_symbol"], r["as_of"]) for r in rows],
                         [("CCJ", "CCJ", "2026-12-11"), ("DML", "DNN", "2026-12-11")])


class GlobalXCsvTests(unittest.TestCase):
    def test_latest_dated_csv_is_used_and_missing_days_are_skipped(self):
        import requests
        body = ("Global X Uranium ETF\nFund Holdings Data as of 12/10/2026\n"
                "% of Net Assets,Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)\n"
                '60.0,CCO CN,CAMECO CORP,2166160,65.0,"1.00","1.00"\n'
                '35.0,NXE CN,NEXGEN ENERGY LTD,B987K72,7.0,"1.00","1.00"\n'
                '0.04,"",KOREAN WON,"",0.0007,"1.00","1.00"\n'
                '0.10,NQZ6 Index,NASDAQ 100 E-MINI DEC26,"",1,"1","1"\n'
                '"The information contained herein may not be reproduced."\n')
        requested = []

        def getter(url, binary=False):
            requested.append(url)
            if url.endswith("20261210.csv"):
                return body
            error = requests.HTTPError("missing")
            error.response = type("R", (), {"status_code": 404})()
            raise error

        url, as_of, items = E.read_holdings("URA", getter, datetime(2026, 12, 12).date())
        self.assertEqual([u[-12:] for u in requested], ["20261212.csv", "20261211.csv", "20261210.csv"])
        rows = E.normalize("URA", as_of, items, CROSS)
        self.assertEqual((as_of, [(r["local_code"], r["gsr_symbol"]) for r in rows]),
                         ("2026-12-10", [("CCO", "CCJ"), ("NXE", "NXE")]))


class LinkTests(unittest.TestCase):
    def test_links_existing_rows_across_markets_and_explains_the_rest(self):
        constituents = [
            dict(etf="URA", as_of="d", holding_ticker=t, weight_pct=w, gsr_market=m, gsr_symbol=s)
            for t, w, m, s in [("CCJ", 20, "US", "CCJ"), ("1816 HK", 5, "HK", "01816"), ("9501 JP", 10, "JP", "9501"),
                               ("PDN AU", 3, "", ""), ("NEW", 2, "US", "NEW"), ("TINY", 1, "US", "TINY"),
                               ("OUT", 1, "JP", "1234")]
        ] + [dict(etf="NLR", as_of="d", holding_ticker="CCJ", weight_pct=8, gsr_market="US", gsr_symbol="CCJ")]
        rows = [
            {"id": "us-research/NYS:CCJ", "symbol": "CCJ", "exchange": "NYS", "asset_type_norm": "stock", "theme_etfs": None},
            {"id": "china/HKS:01816", "symbol": "01816", "exchange": "HKS", "asset_type_norm": "stock", "theme_etfs": ["03033"]},
            {"id": "japan/TSE:9501", "symbol": "9501", "exchange": "TSE", "asset_type_norm": "stock", "theme_etfs": []},
            {"id": "operating/AMS:URA", "symbol": "URA", "exchange": "AMS", "asset_type_norm": "sector_etf"},
        ]
        stats = E.apply_links(rows, constituents, {"NEW"}, {"TINY": 0.4})
        self.assertEqual([row.get("theme_etfs") for row in rows[:3]], [["URA", "NLR"], ["03033", "URA"], ["URA"]])
        ura = stats["URA"]
        self.assertEqual((ura["holdings"], ura["linked"], ura["linked_weight_pct"]), (7, 3, 83.3))
        self.assertEqual(ura["linked_by_market"], {"US": 1, "HK": 1, "JP": 1})
        self.assertEqual(ura["unlinked_by_reason"], {"non_kis_market": 1, "pending_price_history": 1, "below_1b": 1,
                                                     "outside_research_universe": 1})
        coverage = E.coverage(stats, rows)
        self.assertEqual((coverage["etf_constituent_linked_stocks"], coverage["etf_constituent_hk_links"]), (3, 1))
        E.apply_links(rows, constituents)  # a second build does not duplicate links
        self.assertEqual(rows[0]["theme_etfs"], ["URA", "NLR"])


class SavedDataTests(unittest.TestCase):
    def test_saved_holdings_cover_every_registered_etf(self):
        rows = E.read_constituents()
        counts = Counter(row["etf"] for row in rows)
        self.assertEqual(set(counts), set(E.registered_etfs()))
        self.assertEqual(len(counts), 36)
        for etf in counts:
            total = sum(row["weight_pct"] for row in rows if row["etf"] == etf)
            self.assertTrue(E.MIN_TOTAL_WEIGHT <= total <= 110, (etf, total))
        for row in rows:
            if row["link_basis"] == "listing":
                self.assertEqual((row["gsr_market"], row["gsr_symbol"]), (row["listing_market"], row["local_code"]))
            elif row["link_basis"].startswith("us_"):
                self.assertEqual(CROSS[(row["listing_market"], row["local_code"])]["us_symbol"], row["gsr_symbol"])
            else:
                self.assertEqual((row["link_basis"], row["gsr_market"]), ("non_kis_market", ""))
        status = json.loads(E.STATUS_PATH.read_text(encoding="utf-8"))["etfs"]
        self.assertEqual({etf: entry["holdings"] for etf, entry in status.items()}, dict(counts))
        self.assertEqual(set(E.SOURCES), set(counts))


class CandidateIntakeTests(unittest.TestCase):
    def setUp(self):
        self.review = pd.read_csv(intake.REVIEW, dtype=str, keep_default_na=False)
        self.candidates = pd.read_csv(intake.CANDIDATES, dtype=str, keep_default_na=False)

    def test_added_holdings_are_pending_review_with_separate_adr_identity(self):
        added = self.review[self.review.decision.eq("add")]
        self.assertEqual(len(added), 39)
        self.assertTrue((added.market_cap_usd_b.astype(float) >= 1).all())
        self.assertTrue((self.review[self.review.decision.eq("exclude")].market_cap_usd_b.astype(float) < 1).all())
        rows = self.candidates[self.candidates.discovery_source.eq(intake.SOURCE)].set_index("symbol")
        self.assertEqual(set(rows.index), set(added.symbol))
        self.assertTrue(rows.activation_status.eq("pending_review").all())
        self.assertEqual(rows.loc["TCOM", ["instrument_type", "depositary_ratio_status", "depositary_ratio_observed"]].tolist(),
                         ["adr_candidate", "listing_description_only_pending_primary_source", "1"])
        self.assertEqual(rows.loc["DDS", ["instrument_type", "depositary_ratio_status"]].tolist(),
                         ["common_stock_candidate_unverified", "not_applicable"])
        self.assertFalse(set(rows.index) & {"SID", "VNET"})
        self.assertFalse(self.candidates[self.candidates.symbol.isin(added.symbol)].symbol.duplicated().any())

    def test_intake_is_idempotent_and_refuses_below_floor(self):
        master = pd.read_csv(intake.MASTER, dtype=str, keep_default_na=False)
        again, added = intake.build(self.candidates, master, self.review)
        self.assertEqual((added, len(again)), ([], len(self.candidates)))
        bad = self.review.copy()
        bad.loc[bad.symbol.eq("SID"), "decision"] = "add"
        with self.assertRaisesRegex(ValueError, "below the USD 1B floor"):
            intake.build(self.candidates[~self.candidates.symbol.eq("SID")], master, bad)


if __name__ == "__main__":
    unittest.main()
