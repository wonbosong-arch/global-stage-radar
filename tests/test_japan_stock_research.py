from datetime import datetime
from io import BytesIO
from unittest import TestCase
from unittest.mock import Mock, call, patch
from zipfile import ZipFile
from zoneinfo import ZoneInfo

from collections import Counter

import pandas as pd

from japan_sector_research import read_private_japan_prices
from japan_stock_research import (
    JAPAN_STOCK_INPUT, JAPAN_STOCKS, approved_symbols, japan_research_stocks,
    master_stock_symbols, observe_stock_histories,
)
from kis_provider import KISError
from refresh_japan_candidate_prices import main_private_stocks, refresh_private_stocks
from sites.china_store import SiteInputStore
from test_japan_sector_research import make_prices

TARGET = "2026-11-27"
NOW = datetime(2026, 11, 27, 16, 30, tzinfo=ZoneInfo("Asia/Seoul"))
START = "2025-09-01"


def master_zip(*rows, member="TSEMST.COD"):
    payload = BytesIO()
    with ZipFile(payload, "w") as archive:
        archive.writestr(member, "\n".join("\t".join(row) for row in rows).encode("cp949"))
    return payload.getvalue()


def master_row(symbol, *, security_type="2", venue="TSE"):
    row = [""] * 24
    row[0], row[2], row[4], row[5], row[8], row[9] = "JP", venue, symbol, venue + symbol, security_type, "JPY"
    return row


class JapanStockResearchTests(TestCase):
    def test_master_and_opt_in_require_an_exact_unique_stock_identity(self):
        payload = master_zip(master_row("9766"), master_row("4816"), master_row("4816"),
                             master_row("7832", security_type="3"), master_row("6758", venue="NYS"),
                             master_row("1234"))
        assert master_stock_symbols(payload) == {"9766"}
        assert master_stock_symbols(master_zip(master_row("9766"), member="tsemst.cod")) == {"9766"}
        assert approved_symbols("") == ()
        assert approved_symbols("9766, 4816") == ("9766", "4816")
        for bad in ("9766,9766", "9766,1234", "9766,"):
            with self.assertRaises(ValueError):
                approved_symbols(bad)
        with patch.dict("os.environ", {"JAPAN_STOCK_RESEARCH_SYMBOLS": ""}), patch(
            "refresh_japan_candidate_prices.SiteInputStore"
        ) as store:
            assert main_private_stocks() == 0
            store.assert_not_called()


    def test_read_only_probe_reports_identity_route_and_history_evidence(self):
        client = Mock()
        client.daily_bars.side_effect = [
            make_prices("9766", START, TARGET),
            make_prices("7832", "2026-02-02", TARGET),
            pd.DataFrame(),
            KISError("KIS price request failed (HTTP 429)"),
        ]
        report = observe_stock_histories(client, NOW.date(), TARGET, {"9766", "7832", "6758", "9697", "3659"})
        assert set(report) == set(JAPAN_STOCKS)
        assert report["9766"]["status"] == "history_ready"
        assert report["9766"]["one_year_available"] is True
        assert report["7832"]["status"] == "insufficient_one_year_history"
        assert report["6758"]["status"] == "empty_response"
        assert report["9697"]["status"] == "rate_limited"
        assert report["3659"]["status"] == "not_attempted"
        assert client.daily_bars.call_count == 4


    def test_private_write_backfills_only_approved_rows_and_keeps_saved_bars_on_retry(self):
        store, client = Mock(), Mock()
        master = Mock(return_value={"9766", "4816"})
        store.get.return_value = None, None
        client.daily_bars.return_value = make_prices("9766", START, TARGET)
        assert refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766",), client_factory=lambda: client,
                                      master_loader=master) == {}
        assert client.daily_bars.call_args == call("9766", exchange="TSE", end_date="20261127", max_pages=3)
        key, first = store.put.call_args.args
        assert key == JAPAN_STOCK_INPUT
        assert store.put.call_args.kwargs == {"previous": None}
        with self.assertRaises(ValueError):
            read_private_japan_prices(first, NOW.date(), TARGET)
        saved = read_private_japan_prices(first, NOW.date(), TARGET, symbols=JAPAN_STOCKS)
        assert set(saved.symbol) == {"9766"}

        store.get.return_value = first, '"etag"'
        client.reset_mock()
        master.reset_mock()
        store.put.reset_mock()
        assert refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766",), client_factory=lambda: client,
                                      master_loader=master) == {}
        client.daily_bars.assert_not_called()
        master.assert_not_called()
        store.put.assert_not_called()

        next_target = "2026-11-30"
        next_now = NOW.replace(day=30)
        fresh = make_prices("9766", START, next_target)
        client.daily_bars.return_value = fresh
        assert refresh_private_stocks(store, next_now, next_target, next_target, ("9766",),
                                      client_factory=lambda: client, master_loader=master) == {}
        assert client.daily_bars.call_args == call("9766", exchange="TSE", end_date="20261130", max_pages=1)
        master.assert_not_called()
        assert store.put.call_args.kwargs == {"previous": '"etag"'}
        latest = read_private_japan_prices(store.put.call_args.args[1], next_now.date(), next_target,
                                           symbols=JAPAN_STOCKS)
        pd.testing.assert_frame_equal(latest.iloc[:-1], saved)

        store.put.reset_mock()
        fresh.loc[fresh.date.eq(TARGET), ["open", "high", "low", "close"]] *= .5
        assert refresh_private_stocks(store, next_now, next_target, next_target, ("9766",),
                                      client_factory=lambda: client, master_loader=master) == {
            "9766": "retained_adjustment_conflict",
        }
        store.put.assert_not_called()

    def test_restated_adjusted_history_replaces_the_saved_window_when_it_is_valid(self):
        # KIS restates every saved close by the same factor (a dividend or split adjustment):
        # the complete fresh window replaces the saved history instead of being spliced.
        store, client = Mock(), Mock()
        master = Mock(return_value={"9766"})
        client.daily_bars.return_value = make_prices("9766", START, TARGET)
        store.get.return_value = None, None
        assert refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766",), client_factory=lambda: client,
                                      master_loader=master) == {}
        first = store.put.call_args.args[1]
        saved = read_private_japan_prices(first, NOW.date(), TARGET, symbols=JAPAN_STOCKS)
        store.get.return_value = first, '"etag"'
        store.put.reset_mock()
        next_target, next_now = "2026-11-30", NOW.replace(day=30)
        restated = make_prices("9766", START, next_target)
        restated[["open", "high", "low", "close"]] *= .5
        client.daily_bars.reset_mock()
        client.daily_bars.return_value = restated
        audit = __import__("collections").Counter()
        assert refresh_private_stocks(store, next_now, next_target, next_target, ("9766",), audit=audit,
                                      client_factory=lambda: client, master_loader=master) == {
            "9766": "restated_adjusted_history",
        }
        # The one-page request found the conflict; the full window was then fetched once.
        assert [c.kwargs["max_pages"] for c in client.daily_bars.call_args_list] == [1, 3]
        assert audit["histories_written"] == 1
        written = read_private_japan_prices(store.put.call_args.args[1], next_now.date(), next_target,
                                            symbols=JAPAN_STOCKS)
        assert written.date.iloc[-1] == next_target and len(written) == len(saved) + 1
        assert written.close.iloc[0] == saved.close.iloc[0] * .5
        assert written.close.is_monotonic_increasing == restated.close.is_monotonic_increasing

    def test_restatement_with_a_shorter_window_replaces_the_saved_history_like_china(self):
        store, client = Mock(), Mock()
        master = Mock(return_value={"9766"})
        client.daily_bars.return_value = make_prices("9766", START, TARGET)
        store.get.return_value = None, None
        refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766",), client_factory=lambda: client,
                               master_loader=master)
        first = store.put.call_args.args[1]
        store.get.return_value = first, '"etag"'
        store.put.reset_mock()
        next_target, next_now = "2026-11-30", NOW.replace(day=30)
        shorter = make_prices("9766", "2025-10-01", next_target)
        shorter[["open", "high", "low", "close"]] *= .5
        client.daily_bars.return_value = shorter
        audit = Counter()
        assert refresh_private_stocks(store, next_now, next_target, next_target, ("9766",),
                                      client_factory=lambda: client, master_loader=master, refusals=audit) == {
            "9766": "restated_adjusted_history",
        }
        assert audit == {}
        written = read_private_japan_prices(store.put.call_args.args[1], next_now.date(), next_target,
                                            symbols=JAPAN_STOCKS)
        assert written.date.iloc[0] == "2025-10-01" and len(written) == len(shorter)

    def test_restatement_with_less_than_one_year_is_refused_and_counted(self):
        store, client = Mock(), Mock()
        master = Mock(return_value={"9766"})
        client.daily_bars.return_value = make_prices("9766", START, TARGET)
        store.get.return_value = None, None
        refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766",), client_factory=lambda: client,
                               master_loader=master)
        store.get.return_value = store.put.call_args.args[1], '"etag"'
        store.put.reset_mock()
        next_target, next_now = "2026-11-30", NOW.replace(day=30)
        short = make_prices("9766", "2026-02-02", next_target)
        short[["open", "high", "low", "close"]] *= .5
        client.daily_bars.return_value = short
        audit = Counter()
        assert refresh_private_stocks(store, next_now, next_target, next_target, ("9766",),
                                      client_factory=lambda: client, master_loader=master, refusals=audit) == {
            "9766": "retained_adjustment_conflict",
        }
        store.put.assert_not_called()
        assert audit == {"window_insufficient_one_year_history": 1}

    def test_stock_stage_requires_both_benchmarks_and_one_year_and_keeps_candidate_rows(self):
        stocks = pd.concat([make_prices("9766", START, TARGET), make_prices("7832", "2026-02-02", TARGET)])
        market = make_prices("1306", START, TARGET)
        sector = make_prices("2640", START, TARGET)
        # Raise the starting prices of both benchmarks to create weaker growth.
        market[["open", "high", "low", "close"]] += 200
        sector[["open", "high", "low", "close"]] += 100
        benchmarks = pd.concat([market, sector])
        result, charts = japan_research_stocks(stocks, benchmarks, NOW.date(), TARGET)
        rows = result.set_index("symbol")
        assert set(rows.index) == set(JAPAN_STOCKS)
        assert set(charts) == {"9766", "7832"}
        assert rows.market_benchmark.eq("1306").all() and rows.sector_benchmark.eq("2640").all()
        assert rows.asset_type_norm.eq("stock").all() and rows.currency.eq("JPY").all()
        assert rows.loc["9766", "stage_label"] == "Stage 2"
        assert rows.loc["9766", ["ret26_pct", "ret1y_pct", "market_rs_26w_pct", "sector_rs_26w_pct"]].gt(0).all()
        assert rows.loc["9766", "stage_ready"]
        assert rows.loc["7832", "stage_label"] == "1년 이력 부족 · 연구 보류"
        assert not rows.loc["4816", "stage_ready"]

        for incomplete in (market, pd.concat([market, sector.iloc[:-1]])):
            result, _ = japan_research_stocks(stocks, incomplete, NOW.date(), TARGET)
            row = result.set_index("symbol").loc["9766"]
            assert not row.stage_ready and not row.stage2_new_entry
            assert row.benchmark_data_missing or row.benchmark_data_stale


    def test_reading_the_stock_key_tolerates_only_the_predeployment_writer_response(self):
        with patch("sites.china_store.writer_config", return_value=("https://example.invalid", {})), patch(
            "sites.china_store.requests.get"
        ) as get:
            store = SiteInputStore({}, "japan")
            response = get.return_value.__enter__.return_value
            response.status_code = 400
            response.json.return_value = {"error": "스냅샷 경로를 확인하세요."}
            assert store.get(JAPAN_STOCK_INPUT, legacy_path_ok=True) == (None, None)
            with self.assertRaises(RuntimeError):
                store.get(JAPAN_STOCK_INPUT)
            response.json.return_value = {"error": "other"}
            with self.assertRaises(RuntimeError):
                store.get(JAPAN_STOCK_INPUT, legacy_path_ok=True)
