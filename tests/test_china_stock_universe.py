from collections import Counter
from datetime import date, datetime
from gzip import compress
from io import BytesIO
import json
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import exchange_calendars as xcals
import numpy as np
import pandas as pd

from china_stock_research import china_research_stocks
from china_stock_universe import (
    PRICE_FILES, ROSTER, RosterError, build_roster, hsi_members_from_text, master_symbols,
    parse_connect_list, parse_csi_constituents, read_prices, read_roster, roster_summary, sector_links,
    stock_history,
)
from kis_provider import KISError
from refresh_china_stock_prices import refresh

NOW = datetime(2026, 12, 8, 19, 0, tzinfo=ZoneInfo("Asia/Seoul"))
TARGETS = {"SHS": pd.Timestamp("2026-12-08"), "HKS": pd.Timestamp("2026-12-08")}
CSI_HEADER = ["日期Date", "指数代码 Index Code", "指数名称 Index Name", "指数英文名称Index Name(Eng)",
              "成份券代码Constituent Code", "成份券名称Constituent Name", "成份券英文名称Constituent Name(Eng)",
              "交易所Exchange", "交易所英文名称Exchange(Eng)"]


def csi_frame(codes, day="20261207"):
    venues = {"SHS": "Shanghai Stock Exchange", "SZS": "Shenzhen Stock Exchange", "BJ": "Beijing Stock Exchange"}
    return pd.DataFrame([[day, "000906", "中证800", "CSI 800", code, "名称", f"Company {code}", "交易所", venues[venue]]
                         for venue, code in codes], columns=CSI_HEADER)


def mainland_codes(count=800):
    return [("SHS", f"{600000 + i}") for i in range(count // 2)] + [("SZS", f"{i:06d}") for i in range(1, count - count // 2 + 1)]


# ChiNext (Shenzhen 300/301) and STAR (Shanghai 688) listings replace ordinary codes.
BOARD_SWAPS = {("SZS", "000001"): "300832", ("SZS", "000002"): "301001", ("SHS", "600000"): "688001"}


def roster(*, hk=500, kis_missing=(), connect_missing=(), sectors=None, today=date(2026, 12, 8), swaps=None):
    codes = [(venue, (swaps or {}).get((venue, code), code)) for venue, code in mainland_codes()]
    mainland = {key: f"Company {key[1]}" for key in codes}
    hong_kong = {f"{i:05d}": (f"HK {i}", "Financials" if i % 2 else "Information Technology") for i in range(1, hk + 1)}
    masters = {"SHS": set(), "SZS": set(), "HKS": set()}
    for exchange, symbol in mainland:
        masters[exchange].add(symbol)
    masters["HKS"].update(hong_kong)
    for exchange, symbol in kis_missing:
        masters[exchange].discard(symbol)
    connect = {exchange: ("2026-12-07", {symbol: "EQTY" for venue, symbol in mainland if venue == exchange
                                         and symbol not in connect_missing}) for exchange in ("SHS", "SZS")}
    return build_roster(csi=("2026-12-07", mainland), connect=connect, hsci=("2026-12-07", hong_kong), hsci_count=hk,
                        sectors=sectors or {}, masters=masters, sources={"csi800": "a" * 64}, today=today)


def sessions(calendar, end, count):
    days = xcals.get_calendar(calendar).sessions_in_range("2024-01-01", end).tz_localize(None)
    return days[-count:]


def bars(symbol, calendar, end="2026-12-08", count=300, scale=1.0, drift=0.002):
    days = sessions(calendar, end, count)
    close = 10 * np.exp(drift * np.arange(len(days))) * scale
    return pd.DataFrame({"date": days.strftime("%Y-%m-%d"), "symbol": symbol, "open": close, "high": close * 1.01,
                         "low": close * .99, "close": close, "volume": 1000.0})


class FakeStore:
    def __init__(self, objects=None):
        self.objects = dict(objects or {})
        self.version = 0
        self.writes = Counter()

    def get(self, key, *, missing_ok=False, legacy_path_ok=False):
        if key not in self.objects:
            if missing_ok:
                return None, None
            raise RuntimeError("missing")
        return self.objects[key]

    def put(self, key, payload, *, previous=None):
        current = self.objects.get(key, (None, None))[1]
        if previous != current:
            raise RuntimeError("conflict")
        self.version += 1
        self.objects[key] = (payload, f'"v{self.version}"')
        self.writes[key] += 1


class FakeClient:
    def __init__(self, series, *, error=None):
        self.series, self.error, self.calls = series, error, []

    def daily_bars(self, symbol, exchange, end_date, max_pages):
        self.calls.append((exchange, symbol, max_pages))
        if self.error:
            raise self.error
        frame = self.series[exchange, symbol]
        return frame.loc[frame.date.le(pd.Timestamp(end_date).strftime("%Y-%m-%d"))].tail(100 * max_pages)


def shard(frame):
    return compress(frame.to_csv(index=False).encode(), mtime=0)


class ChinaStockUniverseTests(TestCase):
    def test_official_csi_file_columns_and_venues_are_parsed(self):
        with patch("china_stock_universe.pd.read_excel", return_value=csi_frame([("SHS", "600519"), ("SZS", "1")])):
            as_of, members = parse_csi_constituents(b"xls")
        self.assertEqual(as_of, "2026-12-07")
        self.assertEqual(members, {("SHS", "600519"): "Company 600519", ("SZS", "000001"): "Company 1"})
        broken = csi_frame([("SHS", "600519")]).rename(columns={CSI_HEADER[8]: "Venue"})
        with patch("china_stock_universe.pd.read_excel", return_value=broken), self.assertRaises(RosterError):
            parse_csi_constituents(b"xls")
        # A sector index may hold Beijing listings: CSI 800 rejects them, sector indexes leave them out.
        mixed = csi_frame([("SHS", "600519"), ("BJ", "920001")])
        with patch("china_stock_universe.pd.read_excel", return_value=mixed), self.assertRaises(RosterError):
            parse_csi_constituents(b"xls")
        with patch("china_stock_universe.pd.read_excel", return_value=mixed):
            self.assertEqual(parse_csi_constituents(b"xls", other_venues_ok=True)[1],
                             {("SHS", "600519"): "Company 600519"})

    def test_hkex_buy_and_sell_list_in_utf8_and_utf16(self):
        lines = ["List of SSE Securities/China Connect Securities (eligible for both buy and sell)", "",
                 "Updated: 07 December 2026", "For the following Northbound trading day",
                 "No.\tSSE Stock Code\tCCASS Stock Code\tName\tFace Value (RMB)\tInstrument Type",
                 *(f"{i}\t{600000 + i}\t9{i:04d}\tCO {i}\t1\tEQTY" for i in range(1, 150)),
                 "150\t510050\t31000\tCHINAAMC SSE 50 ETF\t1\tTRST"]
        for payload in ("\n".join(lines).encode("utf-8-sig"), "\n".join(lines).encode("utf-16")):
            updated, eligible = parse_connect_list(payload)
            self.assertEqual(updated, "2026-12-07")
            self.assertEqual(eligible["600001"], "EQTY")
            self.assertEqual(eligible["510050"], "TRST")

    def test_hang_seng_rows_wrap_and_repeat_in_sub_index_sections(self):
        text = ("Trade Date Index Stock Code\n20261207 Hang Seng Composite Index 0005.HK HSBC HOLDINGS 滙豐控股 "
                "Hong Kong 香港 50 Financials 金融業 HKD 128.5 -0.54\n20261207 Hang Seng Composite Index 0700.HK "
                "TENCENT 騰訊控股 Hong Kong 香港 70 Information\nTechnology 資訊科技業 HKD 339.2\n"
                "Hang Seng Composite Industry Index - Financials\n20261207 0005.HK HSBC HOLDINGS 滙豐控股 Hong Kong "
                "香港 50 Financials 金融業 HKD 128.5")
        self.assertEqual(hsi_members_from_text(text), {
            "00005": ("HSBC HOLDINGS", "Financials"), "00700": ("TENCENT", "Information Technology")})
        with self.assertRaises(RosterError):
            hsi_members_from_text(text.replace("Financials 金融業 HKD 128.5 -0.54", "Utilities HKD 1"))
        # A repeated row without an industry is covered by the stock's other section.
        self.assertEqual(hsi_members_from_text(text.replace("50 Financials 金融業 HKD 128.5 -0.54", "HKD 128.5"))
                         ["00005"], ("HSBC HOLDINGS", "Financials"))
        with self.assertRaises(RosterError) as missing:
            hsi_members_from_text(text.replace("50 Financials 金融業 HKD 128.5", "HKD 128.5"))
        self.assertIn("missing for 1 stocks", str(missing.exception))
        self.assertNotIn("HSBC", str(missing.exception))

    def test_hang_seng_industry_spellings_map_to_canonical_names(self):
        text = ("20261207 Hang Seng Composite Index 0016.HK SHK PPT 新鴻基地產 Hong Kong 香港 60 Properties &\n"
                "Construction 地產建築業 HKD 98\n20261207 Hang Seng Composite Index 1177.HK SINO BIOPHARM 中國生物製藥 "
                "Hong Kong 香港 28 Health Care 醫療保健業 HKD 3.1")
        self.assertEqual(hsi_members_from_text(text), {
            "00016": ("SHK PPT", "Properties and Construction"), "01177": ("SINO BIOPHARM", "Healthcare")})

    def test_hang_seng_main_section_decides_members_and_live_count_may_lag(self):
        row = "20261207 Hang Seng Composite Index {code}.HK CO {code} Hong Kong 香港 50 Financials 金融業 HKD 1\n"
        text = "".join(row.format(code=i) for i in range(1, 501))
        text += "Hang Seng Stock Connect Index\n20261207 Hang Seng Stock Connect Index 9999.HK OTHER Hong Kong 50 Financials\n"
        members = hsi_members_from_text(text)
        self.assertEqual(len(members), 500)
        self.assertNotIn("09999", members)
        self.assertEqual(roster(hk=500)["official_counts"]["HSCI"], 500)
        hong_kong = {f"{i:05d}": (f"HK {i}", "Financials") for i in range(1, 502)}
        mainland = {key: f"Company {key[1]}" for key in mainland_codes()}
        connect = {"SHS": ("2026-12-07", {}), "SZS": ("2026-12-07", {})}
        built = build_roster(csi=("2026-12-07", mainland), connect=connect, hsci=("2026-12-07", hong_kong),
                             hsci_count=500, sectors={}, masters={"SHS": set(), "SZS": set(), "HKS": set()},
                             sources={}, today=date(2026, 12, 8))
        self.assertEqual((built["official_counts"]["HSCI"], built["hsci_live_count"]), (501, 500))
        with self.assertRaises(RosterError):
            build_roster(csi=("2026-12-07", mainland), connect=connect, hsci=("2026-12-07", hong_kong),
                         hsci_count=498, sectors={}, masters={"SHS": set(), "SZS": set(), "HKS": set()},
                         sources={}, today=date(2026, 12, 8))

    def test_hang_seng_rows_without_spaces_or_exchange_column(self):
        text = ("20261207 Hang Seng Composite Index 0322.HK TINGYI HOLDING CORP LT 25 ConsumerStaples HKD 12.3 "
                "1.20 0.01 0.02\n20261207 Hang Seng Composite Index 0700.HK TENCENT 騰訊控股 Hong Kong 香港 70 "
                "Information Technology 資訊科技業 HKD 339.2")
        self.assertEqual(hsi_members_from_text(text), {
            "00322": ("TINGYI HOLDING CORP LT", "Consumer Staples"),
            "00700": ("TENCENT", "Information Technology")})
        upper = "20261207 Hang Seng Composite Index 0123.HK CHINA ENERGY MATERIALS 中國 Hong Kong 香港 05 Materials HKD 1"
        self.assertEqual(hsi_members_from_text(upper), {"00123": ("CHINA ENERGY MATERIALS", "Materials")})

    def test_kis_master_requires_one_local_currency_stock_row(self):
        def row(country, exchange, symbol, kind, currency):
            fields = [country, "", exchange, "", symbol, exchange + symbol, "name", "", kind, currency] + [""] * 14
            return "\t".join(fields)
        content = "\n".join([row("CN", "SHS", "600519", "2", "CNY"), row("CN", "SHS", "600000", "3", "CNY"),
                             row("CN", "SHS", "600036", "2", "CNY"), row("CN", "SHS", "600036", "2", "CNY")])
        archive = BytesIO()
        with ZipFile(archive, "w") as handle:
            handle.writestr("SHSMST.COD", content.encode("cp949"))
        verified, kinds = master_symbols("SHS", archive.getvalue(), {"600519", "600000", "600036", "601318"})
        self.assertEqual(verified, {"600519"})
        self.assertEqual(kinds, Counter({"2": 1, "3": 1}))

    def test_narrowest_tracked_index_is_primary_and_same_index_funds_collapse(self):
        stock = ("SHS", "600036")
        links = sector_links([stock, ("SHS", "600000")], {
            "000018": {stock, ("SHS", "600000")}, "399986": {stock}, "000932": set(),
        })
        self.assertEqual(links[stock], ["512800", "510230"])
        self.assertEqual(links["SHS", "600000"], ["510230"])

    def test_roster_counts_tradability_and_validation(self):
        result = roster(kis_missing=[("SHS", "600001")], connect_missing={"600002"},
                        sectors={"399986": ("2026-12-07", {("SHS", "600003")}),
                                 "hstech": ("2026-12-07", {("HKS", "00002")})})
        summary = roster_summary(result)
        # KIS price support and Stock Connect buy eligibility are separate exclusion reasons.
        self.assertEqual(summary["mainland"], {"official": 800, "tradable": 798, "not_tradable": 2,
                                               "excluded": {"not_connect_buy": 1, "broker_unlisted": 1},
                                               "kis_supported": 799, "kis_unverified": 1, "sector_linked": 1,
                                               "industry_classified": 0})
        self.assertEqual(summary["hong_kong"]["official"], 500)
        self.assertEqual(summary["hong_kong"]["industry_classified"], 500)
        rows = {(row["exchange"], row["symbol"]): row for row in result["members"]}
        self.assertEqual(rows["HKS", "00002"]["sector_etfs"], ["03033"])
        self.assertIsNone(rows["HKS", "00002"]["connect_buy"])
        self.assertFalse(result["scheduled"])
        payload = json.loads(json.dumps(result))
        payload["members"] = payload["members"][1:]
        with self.assertRaises(RosterError):
            read_roster(json.dumps(payload).encode(), date(2026, 12, 8))
        with self.assertRaises(RosterError):
            build_roster(csi=("2026-12-07", {}), connect={}, hsci=("2026-12-07", {"00001": ("A", "Energy")}),
                         hsci_count=5, sectors={}, masters={}, sources={}, today=date(2026, 12, 8))


class ChinaStockCollectionTests(TestCase):
    def setUp(self):
        self.roster = roster()
        self.store = FakeStore({ROSTER: (json.dumps(self.roster).encode(), '"r"')})
        self.series = {}
        for row in self.roster["members"]:
            calendar = "XHKG" if row["exchange"] == "HKS" else "XSHG"
            self.series[row["exchange"], row["symbol"]] = bars(row["symbol"], calendar)

    def run_refresh(self, client, **options):
        options.setdefault("deadline", float("inf"))
        return refresh(self.store, self.roster, NOW, TARGETS, client_factory=lambda: client, **options)

    def test_batch_backfill_resumes_and_scheduled_refresh_appends_only_new_sessions(self):
        client = FakeClient(self.series)
        outcome, written = self.run_refresh(client, batch=1)
        self.assertEqual((outcome, written), (Counter(), 150))
        self.assertTrue(all(pages == 3 for *_, pages in client.calls))
        saved = read_prices(self.store.objects[PRICE_FILES["HKS"]][0], "HKS", date(2026, 12, 8))
        self.assertEqual(saved.symbol.nunique(), 150)
        # Rerunning the same batch skips completed sessions; nothing is requested.
        client.calls.clear()
        self.assertEqual(self.run_refresh(client, batch=1), (Counter(), 0))
        self.assertEqual(client.calls, [])
        # The scheduled refresh only touches admitted histories, one page each.
        earlier = {"SHS": pd.Timestamp("2026-12-07"), "HKS": pd.Timestamp("2026-12-07")}
        self.store = FakeStore({ROSTER: self.store.objects[ROSTER],
                                PRICE_FILES["HKS"]: (shard(saved.loc[saved.date.le("2026-12-07")]), '"s"')})
        outcome, written = refresh(self.store, self.roster, NOW, TARGETS, client_factory=lambda: client,
                                   deadline=float("inf"))
        self.assertEqual(written, 150)
        self.assertEqual({pages for *_, pages in client.calls[-150:]}, {1})
        refreshed = read_prices(self.store.objects[PRICE_FILES["HKS"]][0], "HKS", date(2026, 12, 8))
        pd.testing.assert_frame_equal(refreshed.reset_index(drop=True), saved.reset_index(drop=True))
        del earlier

    def test_restated_adjusted_history_replaces_the_whole_window(self):
        client = FakeClient(self.series)
        self.run_refresh(client, batch=1)
        symbol = self.roster["members"][0]["symbol"]
        saved = read_prices(self.store.objects[PRICE_FILES["HKS"]][0], "HKS", date(2026, 12, 8))
        self.store.objects[PRICE_FILES["HKS"]] = (shard(saved.loc[saved.date.le("2026-12-07")]), '"s"')
        self.series["HKS", symbol] = bars(symbol, "XHKG", scale=0.9)
        outcome, _ = self.run_refresh(client)
        self.assertEqual(outcome["restated_adjusted_history"], 1)
        stored = read_prices(self.store.objects[PRICE_FILES["HKS"]][0], "HKS", date(2026, 12, 8))
        restated = stored.loc[stored.symbol.eq(symbol)].reset_index(drop=True)
        self.assertEqual(len(restated), 300)
        self.assertAlmostEqual(restated.close.iloc[0], self.series["HKS", symbol].close.iloc[0])

    def test_budget_defers_oldest_first_and_authentication_stops(self):
        client = FakeClient(self.series)
        outcome, written = self.run_refresh(client, batch=2, deadline=0)
        self.assertEqual((outcome["time_budget_deferred"], written), (150, 0))
        failing = FakeClient(self.series, error=KISError("HTTP 401 unauthorized"))
        outcome, written = self.run_refresh(failing, batch=1)
        self.assertEqual((outcome["authentication_failed"], outcome["not_attempted"], written), (1, 149, 0))
        self.assertEqual(len(failing.calls), 1)

    def test_scheduled_refresh_requires_admitted_history(self):
        client = FakeClient(self.series)
        self.assertEqual(self.run_refresh(client), (Counter(), 0))
        self.assertEqual(client.calls, [])

    def test_unsessioned_or_split_history_is_rejected(self):
        series = bars("600000", "XSHG")
        self.assertIsNotNone(stock_history(series, "SHS", date(2026, 12, 8), "2026-12-08"))
        self.assertIsNone(stock_history(series.drop(index=100), "SHS", date(2026, 12, 8), "2026-12-08"))
        jump = series.copy()
        jump.loc[200:, ["open", "high", "low", "close"]] *= 3
        self.assertIsNone(stock_history(jump, "SHS", date(2026, 12, 8), "2026-12-08"))


class ChinaStockResearchRowsTests(TestCase):
    def test_rows_use_local_benchmarks_and_hold_unlinked_or_stale_stocks(self):
        result = roster(sectors={"399986": ("2026-12-07", {("SHS", "600001")})})
        members = {(row["exchange"], row["symbol"]) for row in result["members"]}
        prices = pd.concat([
            bars("600001", "XSHG").assign(exchange="SHS"),
            bars("600002", "XSHG", end="2026-11-20").assign(exchange="SHS"),
            bars("00001", "XHKG").assign(exchange="HKS"),
        ], ignore_index=True)
        self.assertTrue({("SHS", "600001"), ("HKS", "00001")} <= members)

        def history(symbol, calendar, drift):
            frame = bars(symbol, calendar, drift=drift)
            stock = stock_history(frame, "HKS" if calendar == "XHKG" else "SHS", date(2026, 12, 8), "2026-12-08")
            return stock[0], stock[1]
        benchmarks = {"510300": history("510300", "XSHG", 0.0005), "512800": history("512800", "XSHG", 0.001),
                      "02800": history("02800", "XHKG", 0.0005)}
        rows, charts = china_research_stocks(result, prices, benchmarks, {"512800": "은행"}, NOW)
        rows = rows.set_index("symbol")
        linked = rows.loc["600001"]
        self.assertEqual((linked.market, linked.market_benchmark, linked.sector_benchmark, linked.sector),
                         ("중국 본토", "510300", "512800", "은행"))
        self.assertTrue(linked.stage_ready)
        self.assertGreater(linked.sector_rs_26w_pct, 0)
        hk = rows.loc["00001"]
        self.assertEqual((hk.market, hk.market_benchmark, hk.sector, hk.currency), ("홍콩", "02800", "Financials", "HKD"))
        self.assertTrue(pd.isna(hk.sector_benchmark))
        # No linked sector ETF: market (02800) RS alone; sector RS stays unknown.
        self.assertTrue(hk.stage_ready)
        self.assertEqual(hk.rs_basis, "market_only")
        self.assertTrue(pd.isna(hk.sector_rs_26w_pct))
        self.assertFalse(hk.benchmark_data_missing)
        self.assertFalse(hk.benchmark_data_stale)
        self.assertEqual(linked.rs_basis, "market_sector")
        stale = rows.loc["600002"]
        self.assertFalse(stale.stage_ready)
        self.assertFalse(bool(stale.stage2_candidate))
        self.assertEqual(rows.loc["600003"].stage_label, "가격 데이터 미확인 · 연구 보류")
        self.assertEqual(set(charts), {"600001", "600002", "00001"})
        missing = {key: value for key, value in benchmarks.items() if key != "512800"}
        held = china_research_stocks(result, prices, missing, {}, NOW)[0].set_index("symbol")
        self.assertFalse(held.loc["600001"].stage_ready)
        self.assertTrue(held.loc["600001"].benchmark_data_missing)
        self.assertTrue(held.loc["00001"].stage_ready)
        no_market = {key: value for key, value in benchmarks.items() if key != "02800"}
        held = china_research_stocks(result, prices, no_market, {}, NOW)[0].set_index("symbol")
        self.assertFalse(held.loc["00001"].stage_ready)


class ChinaStockSnapshotTests(TestCase):
    def test_snapshot_rows_scope_charts_and_independent_market_counts(self):
        from sites.snapshot import Buckets, china_stock_coverage, china_stock_snapshot_rows

        result = roster(sectors={"399986": ("2026-12-07", {("SHS", "600001")}),
                                 "hstech": ("2026-12-07", {("HKS", "00001")})})
        prices = pd.concat([bars("600001", "XSHG").assign(exchange="SHS"),
                            bars("00001", "XHKG").assign(exchange="HKS")], ignore_index=True)
        frames = {symbol: bars(symbol, calendar, drift=0.0005) for symbol, calendar in
                  (("510300", "XSHG"), ("512800", "XSHG"), ("02800", "XHKG"), ("03033", "XHKG"))}
        histories = {symbol: stock_history(frame, "HKS" if symbol.startswith("0") else "SHS", date(2026, 12, 8),
                                           "2026-12-08")[:2] for symbol, frame in frames.items()}
        china = pd.DataFrame({"symbol": ["512800"], "sector": ["은행"]})
        buckets = Buckets()
        self.assertEqual(china_stock_snapshot_rows(buckets, None, china, histories, NOW), [])
        rows = china_stock_snapshot_rows(buckets, (result, prices), china, histories, NOW)
        by_id = {row["id"]: row for row in rows}
        linked = by_id["china-stock-research/SHS:600001"]
        self.assertEqual((linked["sector"], linked["stage2_research_comparable"]), ("은행", True))
        self.assertTrue(by_id["china-stock-research/HKS:00001"]["price_available"])
        self.assertFalse(by_id["china-stock-research/SHS:600002"]["price_available"])
        coverage = china_stock_coverage(rows)
        self.assertEqual((coverage["mainland_csi800_members"], coverage["mainland_csi800_histories"],
                          coverage["mainland_csi800_sector_linked"]), (800, 1, 1))
        self.assertEqual((coverage["hong_kong_hsci_members"], coverage["hong_kong_hsci_histories"],
                          coverage["hong_kong_hsci_stage_ready"]), (500, 1, 1))
        self.assertEqual(china_stock_coverage([]), {})


class PredeploymentWorkerTests(TestCase):
    def test_scheduled_stock_step_is_a_no_op_until_the_worker_allows_its_paths(self):
        import refresh_china_stock_prices

        with patch("sites.china_store.writer_config", return_value=("https://example.invalid", {})), \
                patch("sites.china_store.requests.get") as get:
            response = get.return_value.__enter__.return_value
            response.status_code = 400
            response.json.return_value = {"error": "비공개 저장 경로를 확인하세요."}
            with patch.dict("os.environ", {"CHINA_STOCK_ACTION": ""}):
                self.assertEqual(refresh_china_stock_prices.main(), 0)
            with patch.dict("os.environ", {"CHINA_STOCK_ACTION": "1"}):
                self.assertEqual(refresh_china_stock_prices.main(), 1)
            response.json.return_value = {"error": "other"}
            with patch.dict("os.environ", {"CHINA_STOCK_ACTION": ""}):
                self.assertEqual(refresh_china_stock_prices.main(), 1)


class TradableListingTests(TestCase):
    """Only listings a domestic retail investor can newly buy are collected or analysed."""

    def setUp(self):
        self.roster = roster(swaps=BOARD_SWAPS, kis_missing=[("HKS", "00003")], connect_missing={"600005"})

    def test_restricted_boards_sell_only_and_broker_gaps_are_excluded(self):
        from china_stock_universe import trade_exclusion, tradable

        rows = {(row["exchange"], row["symbol"]): row for row in self.roster["members"]}
        # ChiNext/STAR stay excluded even though HKEX lists them and KIS can price them.
        for key in (("SZS", "300832"), ("SZS", "301001"), ("SHS", "688001")):
            self.assertTrue(rows[key]["connect_buy"] and rows[key]["kis_master"])
            self.assertEqual(trade_exclusion(rows[key]), "restricted_board")
        self.assertEqual(trade_exclusion(rows["SHS", "600005"]), "not_connect_buy")
        self.assertIsNone(trade_exclusion(rows["SZS", "000003"]))
        # Hong Kong shares trade on HKEX directly: no Stock Connect rule, only broker listing.
        self.assertIsNone(rows["HKS", "00001"]["connect_buy"])
        self.assertIsNone(trade_exclusion(rows["HKS", "00001"]))
        self.assertEqual(trade_exclusion(rows["HKS", "00003"]), "broker_unlisted")
        hk_board_lookalike = {**rows["HKS", "00001"], "symbol": "30083"}
        self.assertIsNone(trade_exclusion(hk_board_lookalike))
        kept = {(row["exchange"], row["symbol"]) for row in tradable(self.roster)}
        self.assertEqual(len(kept), 800 - 4 + 500 - 1)
        summary = roster_summary(self.roster)
        self.assertEqual(summary["mainland"]["excluded"], {"restricted_board": 3, "not_connect_buy": 1})
        self.assertEqual(summary["hong_kong"]["excluded"], {"broker_unlisted": 1})

    def test_excluded_listings_are_not_requested_and_saved_prices_are_preserved(self):
        store = FakeStore({ROSTER: (json.dumps(self.roster).encode(), '"r"'),
                           PRICE_FILES["SZS"]: (shard(bars("300832", "XSHG", end="2026-12-04")), '"s"')})
        series = {(row["exchange"], row["symbol"]): bars(row["symbol"], "XHKG" if row["exchange"] == "HKS" else "XSHG")
                  for row in self.roster["members"]}
        client = FakeClient(series)
        for batch in range(1, 10):
            try:
                refresh(store, self.roster, NOW, TARGETS, batch=batch, deadline=float("inf"),
                        client_factory=lambda: client)
            except ValueError:
                break
        requested = {(exchange, symbol) for exchange, symbol, _ in client.calls}
        self.assertEqual(len(requested), 1295)
        self.assertFalse(requested & {("SZS", "300832"), ("SZS", "301001"), ("SHS", "688001"),
                                      ("SHS", "600005"), ("HKS", "00003")})
        saved = read_prices(store.objects[PRICE_FILES["SZS"]][0], "SZS", date(2026, 12, 8))
        old = saved.loc[saved.symbol.eq("300832")]
        self.assertEqual(old.date.max(), "2026-12-04")
        self.assertEqual(len(old), 300)
        # The scheduled refresh leaves the excluded history untouched too.
        client.calls.clear()
        refresh(store, self.roster, NOW, {"SHS": pd.Timestamp("2026-12-09")}, deadline=float("inf"),
                client_factory=lambda: client)
        self.assertNotIn(("SZS", "300832"), {(e, s) for e, s, _ in client.calls})

    def test_excluded_listings_never_reach_rows_search_or_candidates(self):
        from sites.snapshot import Buckets, china_stock_coverage, china_stock_snapshot_rows

        prices = pd.concat([bars(symbol, "XSHG").assign(exchange=exchange)
                            for exchange, symbol in (("SZS", "300832"), ("SHS", "688001"), ("SHS", "600005"),
                                                     ("SZS", "000003"))]
                           + [bars("00003", "XHKG").assign(exchange="HKS")], ignore_index=True)
        histories = {symbol: stock_history(bars(symbol, calendar, drift=0.0005), venue, date(2026, 12, 8),
                                           "2026-12-08")[:2]
                     for symbol, calendar, venue in (("510300", "XSHG", "SHS"), ("02800", "XHKG", "HKS"))}
        rows = china_stock_snapshot_rows(Buckets(), (self.roster, prices), pd.DataFrame({"symbol": [], "sector": []}),
                                         histories, NOW)
        symbols = {row["symbol"] for row in rows}
        self.assertFalse(symbols & {"300832", "301001", "688001", "600005", "00003"})
        self.assertIn("000003", symbols)
        self.assertTrue(all(row["broker_tradable"] for row in rows))
        coverage = china_stock_coverage(rows, self.roster)
        self.assertEqual((coverage["mainland_csi800_official"], coverage["mainland_csi800_members"],
                          coverage["mainland_csi800_excluded_restricted_board"],
                          coverage["mainland_csi800_excluded_not_connect_buy"]), (800, 796, 3, 1))
        self.assertEqual((coverage["hong_kong_hsci_official"], coverage["hong_kong_hsci_members"],
                          coverage["hong_kong_hsci_excluded_broker_unlisted"]), (500, 499, 1))

    def test_a_temporarily_short_connect_list_keeps_the_last_verified_list(self):
        from china_stock_universe import keep_verified_connect, tradable

        existing = self.roster
        broken = roster(swaps=BOARD_SWAPS, kis_missing=[("HKS", "00003")],
                        connect_missing={f"{600000 + i}" for i in range(1, 200)})
        broken["as_of"]["connect"] = {"SHS": "2026-12-08", "SZS": "2026-12-08"}
        self.assertTrue(keep_verified_connect(broken, existing))
        self.assertEqual(len(tradable(broken)), len(tradable(existing)))
        self.assertEqual(broken["as_of"]["connect"], existing["as_of"]["connect"])
        # A small genuine change (e.g. a stock moved to sell-only) is applied.
        small = roster(swaps=BOARD_SWAPS, kis_missing=[("HKS", "00003")], connect_missing={"600005", "600006"})
        self.assertFalse(keep_verified_connect(small, existing))
        self.assertEqual(len(tradable(small)), len(tradable(existing)) - 1)
        self.assertFalse(keep_verified_connect(small, None))
