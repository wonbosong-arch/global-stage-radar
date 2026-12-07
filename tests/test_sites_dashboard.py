from datetime import date, timedelta
import unittest

import numpy as np
import pandas as pd

from sites import dashboard as D
from stage_engine import weekly_bars

REFERENCE = date(2026, 12, 4)
WEEKS = D.weeks_for(REFERENCE)  # newest first


def series(labels, ret=None, close=100.0):
    """labels is newest-first and may be shorter than the kept weeks."""
    ret = ret or [0.0] * len(labels)
    return {WEEKS[index]: (label, ret[index], close) for index, label in enumerate(labels)}


def row(symbol, market="United States", kind="sector_etf", currency="USD", scope="operating", **extra):
    exchange = extra.pop("exchange", "NYS")
    return {
        "id": f"{scope}/{exchange}:{symbol}", "scope": scope, "symbol": symbol, "exchange": exchange,
        "market": market, "asset_type_norm": kind, "currency": currency, "price_available": True,
        "data_stale": False, "sector": extra.pop("sector", symbol), "history_rows": 500,
        "market_menu_group": None, "stage2_research_comparable": None, **extra,
    }


class DashboardTests(unittest.TestCase):
    def test_ratio_and_change_use_only_listings_observed_in_both_weeks(self):
        rows = [row("A", kind="stock", market="United States"), row("B", kind="stock"),
                row("NEW", kind="stock"), row("OLD", kind="stock")]
        panel = {
            rows[0]["id"]: series(["Stage 2", "Stage 1/3"]),
            rows[1]["id"]: series(["Stage 1/3", "Stage 1/3"]),
            rows[2]["id"]: series(["Stage 2"]),  # newly connected: no prior week
            rows[3]["id"]: series([None, "Stage 2"]),  # current week not judgeable
        }
        for item in rows:
            item["stage2_research_comparable"] = True
        stocks = D.summarize(D.pick_listings(rows, panel, WEEKS, lambda r: True))
        self.assertEqual((stocks["candidates"], stocks["current"], stocks["compared"]), (4, 3, 2))
        self.assertEqual(stocks["stage2"], 2)
        self.assertEqual((stocks["entries"], stocks["exits"]), (1, 0))  # NEW is not an entry
        self.assertAlmostEqual(stocks["compared_ratio"], 50)
        self.assertAlmostEqual(stocks["delta"], 50)
        self.assertEqual(stocks["trend"], [])  # no listing has twelve observed weeks: not zero

    def test_trend_uses_one_fixed_set_and_subclass_changes_are_not_flows(self):
        full = ["Stage 2B"] + ["Stage 2"] * 12
        rows = [row("A", kind="stock"), row("B", kind="stock")]
        panel = {
            rows[0]["id"]: series(full),
            rows[1]["id"]: series(["Stage 1/3"] * 13),
        }
        summary = D.summarize(D.pick_listings(rows, panel, WEEKS, lambda r: True))
        self.assertEqual(summary["fixed"], 2)
        self.assertEqual(summary["trend"], [50.0] * 12)
        self.assertEqual((summary["entries"], summary["exits"]), (0, 0))

    def test_exit_requires_a_confirmed_non_stage2_week(self):
        rows = [row("A", kind="stock"), row("B", kind="stock")]
        panel = {rows[0]["id"]: series(["Stage 1/3", "Stage 2-"]), rows[1]["id"]: series([None, "Stage 2"])}
        summary = D.summarize(D.pick_listings(rows, panel, WEEKS, lambda r: True))
        self.assertEqual((summary["entries"], summary["exits"]), (0, 1))

    def test_missing_completed_week_is_excluded_but_pending_daily_close_is_not(self):
        pending = row("A", kind="stock", data_stale=True)  # Newest daily close not collected yet.
        old = row("B", kind="stock")
        panel = {pending["id"]: series(["Stage 1/3", "Stage 2"]), old["id"]: {WEEKS[1]: ("Stage 2", 1.0, 5.0)}}
        summary = D.summarize(D.pick_listings([pending, old], panel, WEEKS, lambda r: True))
        self.assertEqual((summary["current"], summary["exits"]), (1, 1))  # Only A is observed; B is not an exit.
        self.assertEqual(summary["candidates"], 2)

    def test_duplicate_listing_prefers_usable_series(self):
        a = row("A", kind="stock", scope="operating")
        b = row("A", kind="stock", scope="china-research")
        b["id"] = "china-research/NYS:A"
        panel = {a["id"]: {WEEKS[1]: ("Stage 1/3", 1.0, 5.0)}, b["id"]: series(["Stage 2"])}
        picked = D.pick_listings([a, b], panel, WEEKS, lambda r: True)
        self.assertEqual([item.row["id"] for item in picked], [b["id"]])

    def test_weekly_panel_ignores_partial_week_and_matches_after_close(self):
        days = pd.bdate_range("2025-01-01", "2026-12-04")
        price = 100 + np.cumsum(np.sin(np.arange(len(days)) / 9) + .15)
        daily = pd.DataFrame({"date": days, "open": price, "high": price + 1, "low": price - 1,
                              "close": price, "volume": 1000.0})
        midweek = D.stage_series(weekly_bars(daily[daily.date <= "2026-12-02"], "2026-12-02"))
        after = D.stage_series(weekly_bars(daily, "2026-12-06"))
        self.assertNotIn("2026-11-30", midweek)
        self.assertEqual(midweek["2026-11-23"], after["2026-11-23"])
        self.assertIn("2026-11-30", after)
        # Re-publishing on Thursday of the same completed week does not change any figure.
        thursday = D.stage_series(weekly_bars(daily, "2026-12-10"))
        self.assertEqual(after, thursday)

    def test_common_sector_requires_two_stage2_markets_and_never_picks_by_return(self):
        us_a, us_b = row("SOXX", sector="Semiconductors"), row("SMH", sector="Semiconductors")
        jp = row("2644", market="Japan", currency="JPY", exchange="TSE", sector="Semiconductors")
        kr = row("091160", market="South Korea", currency="KRW", exchange="KRX", sector="Semiconductors")
        glob = row("IXN", market="Global", sector="Information Technology")
        rows = [us_a, us_b, jp, kr, glob]
        panel = {
            us_a["id"]: series(["Stage 2", "Stage 1/3"], [5, 4]),
            us_b["id"]: series(["Stage 2", "Stage 2"], [90, 80]),  # far better, but not the representative
            jp["id"]: series(["Stage 2", "Stage 2"], [20, 10]),
            kr["id"]: series(["Stage 1/3", "Stage 2"], [30, 10]),
            glob["id"]: series(["Stage 2", "Stage 2"], [99, 99]),
        }
        result = D.global_sectors(rows, panel, WEEKS)
        semiconductor = next(item for item in result["rows"] if item["name"] == "반도체")
        self.assertEqual((semiconductor["stage2_markets"], semiconductor["markets"]), (2, 3))
        self.assertEqual(semiconductor["delta"], 0)  # US entered, KR left
        self.assertIn(us_a["id"], [entry["id"] for entry in semiconductor["entries"]])
        self.assertNotIn(us_b["id"], [entry["id"] for entry in semiconductor["entries"]])
        self.assertEqual(semiconductor["strongest"]["26"]["country"], "한국")  # local-currency absolute returns
        self.assertNotIn("미국 · IXN", str(result))
        self.assertEqual(result["countries"], ["미국", "한국", "일본"])
        self.assertEqual(semiconductor["entries"][0]["ret"].keys(), {"1", "4", "26"})

    def test_strongest_market_follows_each_period_in_local_currency(self):
        def entry(key, country, currency, **ret):
            return {"id": key, "country": country, "currency": currency, "ret": ret}
        entries = [entry("a", "미국", "USD", **{"1": 1.0, "4": 9.0, "26": 4.0}),
                   entry("b", "중국", "CNY", **{"1": 3.0, "4": 2.0, "26": 9.0}),
                   entry("c", "한국", "KRW", **{"1": None, "4": 1.0, "26": 80.0})]
        self.assertEqual(D.strongest(entries, "26")["id"], "c")
        self.assertEqual(D.strongest(entries, "4")["id"], "a")
        leader = D.strongest(entries, "1")
        self.assertEqual((leader["id"], leader["basis"], leader["total"]), ("b", 2, 3))
        self.assertIsNone(D.strongest(entries[:1], "26"))
        self.assertIsNone(D.strongest([entries[0], dict(entries[2], ret={"26": None})], "26"))

    def test_sector_without_stage2_markets_is_listed_but_single_market_is_not(self):
        us, jp = row("XLE", sector="Energy"), row("1618", market="Japan", currency="JPY", exchange="TSE", sector="Energy")
        lone = row("XLU", sector="Utilities")
        panel = {us["id"]: series(["Stage 4", "Stage 4"]), jp["id"]: series(["Stage 4", "Stage 4"]),
                 lone["id"]: series(["Stage 2", "Stage 2"])}
        rows = D.global_sectors([us, jp, lone], panel, WEEKS)["rows"]
        self.assertEqual([(item["name"], item["stage2_markets"], item["markets"]) for item in rows], [("에너지", 0, 2)])

    def test_leadership_uses_country_percentiles_and_stage_gates(self):
        rows, panel = [], {}

        def add(prefix, count, market="United States", currency="USD", exchange="NYS", shift=0):
            for index in range(count):
                item = row(f"{prefix}{index}", market=market, currency=currency, exchange=exchange, sector=f"{prefix}{index}")
                rows.append(item)
                # Sector 0 jumps from last to first; the rest keep their order.
                now = [100 - index, 100 - index - 1][0] if index else 100 + shift
                before = 100 - index if index else -100
                stage_now = "Stage 2" if index in (0, 1) else "Stage 1/3"
                stage_before = "Stage 2" if index in (3, 4) else "Stage 1/3"
                panel[item["id"]] = series([stage_now, stage_before], [now, before])
        add("S", 6)
        add("BIG", 40, market="China", currency="CNY", exchange="SHS")
        add("K", 4, market="South Korea", currency="KRW", exchange="KRX")  # Pool too small.
        result = D.leadership(D.sector_universe(rows, panel, WEEKS))
        self.assertEqual(result["countries"], ["미국", "중국"])
        top = result["strengthening"][0]
        self.assertTrue(top["stage2"] and top["change"] > 0)
        self.assertEqual(top["percentile"], 100)
        self.assertTrue(all(entry["stage2"] for entry in result["strengthening"]))
        self.assertTrue(all(entry["previous_stage2"] and entry["change"] < 0 for entry in result["weakening"]))
        # Percentiles make a 40-sector pool and a 6-sector pool comparable.
        self.assertTrue(all(0 <= entry["percentile"] <= 100 for entry in result["strengthening"] + result["weakening"]))
        self.assertNotIn("operating/KRX:K0", [entry["id"] for entry in result["strengthening"] + result["weakening"]])

    def test_returns_for_other_periods_come_from_completed_closes(self):
        item = row("A", kind="stock")
        closes = [110, 108, 107, 106, 100] + [100] * 8
        observation = D.Observation(item, {WEEKS[i]: ("Stage 1/3", 5.0, float(closes[i])) for i in range(13)}, WEEKS)
        self.assertAlmostEqual(observation.ret(1), (110 / 108 - 1) * 100)
        self.assertAlmostEqual(observation.ret(4), 10.0)
        self.assertEqual(observation.ret(26), 5.0)
        self.assertIsNone(D.Observation(item, {WEEKS[0]: ("Stage 1/3", None, 10.0)}, WEEKS).ret(4))

    def test_market_table_ranks_usd_proxies_and_ignores_duplicates(self):
        spy, qqq, kr = row("SPY", kind="market_etf"), row("QQQ", kind="market_etf"), row("069500", kind="market_etf", currency="KRW")
        ewj = row("EWJ", market="Japan", kind="market_etf")
        for item in (spy, qqq, ewj, kr):
            item["market_menu_group"] = "국가"
        panel = {spy["id"]: series(["Stage 1/3"] * 2, [5, 3]), qqq["id"]: series(["Stage 2"] * 2, [50, 50]),
                 ewj["id"]: series(["Stage 1/3"] * 2, [4, 6]), kr["id"]: series(["Stage 2"] * 2, [99, 99])}
        picked = D.pick_listings([spy, qqq, ewj, kr], panel, WEEKS, lambda r: r["symbol"] not in D.MARKET_EXCLUDED)
        table = D.market_table(picked)
        self.assertEqual([entry["id"] for entry in table["rows"]], [spy["id"], ewj["id"]])
        self.assertEqual([entry["change"] for entry in table["rows"]], [1, -1])

    def test_dashboard_is_deterministic_and_json_serializable(self):
        import json
        rows = [row("XLV", sector="Health Care"), row("1621", market="Japan", currency="JPY", exchange="TSE", sector="Pharmaceuticals")]
        panel = {item["id"]: series(["Stage 2"] * 13) for item in rows}
        first = D.build_dashboard(rows, panel, REFERENCE)
        self.assertEqual(first, D.build_dashboard(rows, panel, REFERENCE))
        json.dumps(first, allow_nan=False)
        self.assertEqual(first["week"], "2026-11-30")
        self.assertEqual(first["global_sectors"]["rows"][0]["name"], "헬스케어")
        self.assertEqual(first["sectors"]["trend"], [100.0] * 12)


if __name__ == "__main__":
    unittest.main()
