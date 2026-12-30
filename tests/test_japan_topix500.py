from datetime import date
import json
from unittest import TestCase
from unittest.mock import Mock, patch

import pandas as pd

from japan_stock_research import JAPAN_STOCKS, japan_research_stocks, master_stock_symbols
from japan_topix500 import (
    JPX_FILE, SIZE_CODES, TIERS, TOPIX_PRICES, TOPIX_ROSTER, build_roster, merge_stock_prices, read_topix_prices, sector_mapping,
)
from refresh_japan_candidate_prices import refresh_private_stocks, refresh_topix, set_topix_schedule
from test_japan_sector_research import make_prices
from test_japan_stock_research import NOW, START, TARGET, master_row, master_zip

COLUMNS = (
    "Effective Date", "Local Code", "Name (English)", "33 Sector(Code)",
    "33 Sector(name)", "17 Sector(Code)", "Size Code (New Index Series)", "Size (New Index Series)",
)


def workbook():
    codes = iter(["9766", "110A", *(str(code) for code in range(1001, 1499))])
    return pd.DataFrame([
        ("20261126", next(codes), "Synthetic company", "3650", "Electric Appliances", "9", code, f"TOPIX {tier}")
        for code, tier in SIZE_CODES.items() for _ in range(TIERS[tier])
    ], columns=COLUMNS)


def roster_for(frame, master=()):
    return build_roster(frame, b"synthetic-only", JPX_FILE, set(master), date(2026, 11, 27))


class JapanTopixResearchTests(TestCase):
    def test_membership_is_complete_dated_and_unique_with_independent_sector_validation(self):
        frame = workbook()
        frame.loc[1, "17 Sector(Code)"] = "10"
        master = master_stock_symbols(master_zip(master_row("9766"), master_row("110A")), symbols=None)
        roster = roster_for(frame, master)
        rows = {row["symbol"]: row for row in roster["members"]}
        self.assertEqual(len(rows), 500)
        self.assertEqual(roster["as_of"], "2026-11-26")
        self.assertEqual(sector_mapping(rows["9766"])["sector_benchmark"], "1625")
        self.assertEqual(sector_mapping(rows["110A"]), {})
        self.assertTrue(rows["110A"]["kis_master"])
        self.assertFalse(rows["1001"]["kis_master"])
        self.assertFalse(roster["scheduled"])

        with self.assertRaises(ValueError):
            roster_for(frame.iloc[:-1])
        frame.loc[1, "Local Code"] = "9766"
        with self.assertRaises(ValueError):
            roster_for(frame)

    def test_verified_november_snapshot_keeps_the_additional_mid400_member(self):
        frame = workbook()
        frame["Effective Date"] = "20261130"
        frame.loc[len(frame)] = ("20261130", "1499", "Synthetic company", "3650",
                                 "Electric Appliances", "9", "4", "TOPIX Mid400")
        roster = build_roster(frame, b"synthetic-only", JPX_FILE, set(), date(2026, 12, 4))
        self.assertEqual(len(roster["members"]), 501)
        with self.assertRaisesRegex(ValueError, "size counts"):
            build_roster(frame.iloc[:-1], b"synthetic-only", JPX_FILE, set(), date(2026, 12, 4))
        frame.loc[0, "Size Code (New Index Series)"] = "4"
        with self.assertRaisesRegex(ValueError, "size code and label"):
            build_roster(frame, b"synthetic-only", JPX_FILE, set(), date(2026, 12, 4))

    def test_stock_scope_preserves_legacy_and_uses_primary_benchmark_alongside_theme(self):
        roster = roster_for(workbook(), {"9766"})
        history = make_prices("9766", START, TARGET)
        market = make_prices("1306", START, TARGET)
        sector = make_prices("1625", START, TARGET)
        market[["open", "high", "low", "close"]] += 200
        sector[["open", "high", "low", "close"]] += 100
        rows, charts = japan_research_stocks(
            history, pd.concat([market, sector]), NOW.date(), TARGET, topix=roster,
        )
        rows = rows.set_index("symbol")
        self.assertEqual(len(rows), 500 + len(JAPAN_STOCKS) - 1)
        self.assertEqual(rows.loc["9766", "theme_etfs"], ["2640"])
        self.assertEqual(rows.loc["9766", "sector_benchmark"], "1625")
        self.assertEqual(rows.loc["7832", "sector_benchmark"], "2640")
        self.assertTrue(rows.loc["9766", "stage_ready"])
        self.assertTrue(rows.loc["9766", "stage2_candidate"])
        self.assertEqual(set(charts), {"9766"})

    def test_member_without_sector_etf_uses_market_relative_strength_only(self):
        frame = workbook()
        frame.loc[1, "17 Sector(Code)"] = "10"  # 110A: no valid TOPIX-17 sector ETF
        roster = roster_for(frame, {"9766", "110A"})
        symbol = "110A"
        self.assertEqual(sector_mapping(next(m for m in roster["members"] if m["symbol"] == symbol)), {})
        history = pd.concat([make_prices("9766", START, TARGET), make_prices(symbol, START, TARGET)])
        market = make_prices("1306", START, TARGET)
        market[["open", "high", "low", "close"]] += 200
        rows, _ = japan_research_stocks(history, market, NOW.date(), TARGET, topix=roster)
        rows = rows.set_index("symbol")
        self.assertTrue(pd.isna(rows.loc[symbol].get("sector_benchmark")))
        self.assertTrue(rows.loc[symbol, "stage_ready"])
        self.assertTrue(rows.loc[symbol, "stage2_candidate"])
        self.assertEqual(rows.loc[symbol, "rs_basis"], "market_only")
        self.assertTrue(pd.isna(rows.loc[symbol, "sector_rs_26w_pct"]))
        # 9766 is linked to 1625, whose prices are missing here: still held.
        self.assertFalse(rows.loc["9766", "stage_ready"])
        self.assertFalse(rows.loc["9766", "stage2_candidate"])

    def test_backfill_reuses_legacy_and_retries_only_unfinished_members(self):
        store, client = Mock(), Mock()
        legacy = make_prices("9766", START, TARGET)
        legacy["date"] = legacy.date.dt.strftime("%Y-%m-%d")
        client.daily_bars.return_value = make_prices("110A", START, TARGET)
        store.get.return_value = None, None
        options = dict(topix=True, legacy=legacy, client_factory=lambda: client,
                       master_loader=lambda: {"110A", "9766"})
        self.assertEqual(refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766", "110A"), **options), {})
        self.assertEqual(client.daily_bars.call_args.args, ("110A",))
        key, payload = store.put.call_args.args
        self.assertEqual(key, TOPIX_PRICES)
        self.assertEqual(set(read_topix_prices(payload, NOW.date(), TARGET).symbol), {"110A"})
        store.get.return_value = payload, '"etag"'
        client.reset_mock()
        store.put.reset_mock()
        self.assertEqual(refresh_private_stocks(store, NOW, TARGET, TARGET, ("9766", "110A"), **options), {})
        client.daily_bars.assert_not_called()
        store.put.assert_not_called()

    def test_newest_history_wins_when_existing_research_collection_is_paused(self):
        legacy = make_prices("9766", START, TARGET)
        current = make_prices("9766", START, "2026-11-30")
        pd.testing.assert_frame_equal(merge_stock_prices(current, legacy), current)
        pd.testing.assert_frame_equal(merge_stock_prices(legacy, current), current)

    def test_initial_batch_leaves_existing_history_to_the_regular_japan_collection(self):
        store = Mock()
        roster = roster_for(workbook(), {"9766"})
        legacy = make_prices("9766", START, "2026-11-26")
        store.get.side_effect = [(json.dumps(roster).encode(), '"roster"'), (legacy.to_csv(index=False).encode(), '"legacy"')]
        with patch("refresh_japan_candidate_prices.refresh_private_stocks", return_value={}) as refresh:
            refresh_topix(store, NOW, TARGET, TARGET, 7, 0)
        self.assertEqual(refresh.call_args.args[4], [])

    def test_schedule_requires_private_activation(self):
        roster = roster_for(workbook())
        store = Mock()
        store.get.return_value = json.dumps(roster).encode(), '"etag"'
        refresh_topix(store, NOW, TARGET, TARGET, 0, 0)
        self.assertEqual([call.args[0] for call in store.get.call_args_list], [TOPIX_ROSTER])
        store.put.assert_not_called()
        set_topix_schedule(store, NOW.date(), True)
        self.assertTrue(json.loads(store.put.call_args.args[1])["scheduled"])
        self.assertEqual(store.put.call_args.kwargs, {"previous": '"etag"'})

    def test_scheduled_resume_attempts_only_budget_deferred_members_and_reports_residuals(self):
        store = Mock()
        roster = roster_for(workbook(), {"1001", "1002", "1003", "1004"})
        roster["scheduled"] = True
        store.get.side_effect = [(json.dumps(roster).encode(), '"roster"'), (None, None)]
        with patch("refresh_japan_candidate_prices.monotonic", return_value=500), \
             patch("refresh_japan_candidate_prices.write_step_outputs") as outputs, \
             patch("refresh_japan_candidate_prices.refresh_private_stocks") as refresh:
            def collect(_store, _now, _cutoff, _target, symbols, **options):
                options["audit"]["histories_written"] += 1
                if "1001" in symbols:
                    options["audit"]["stable_ratio_pattern"] += 1
                    return {"1002": "retained_adjustment_conflict",
                            "1003": "time_budget_deferred", "1004": "time_budget_deferred"}
                return {"1004": "rate_limited"}
            refresh.side_effect = collect
            refresh_topix(store, NOW, TARGET, TARGET, 0, 500)
            self.assertEqual([c.args[4] for c in refresh.call_args_list],
                             [["1001", "1002", "1003", "1004"], ["1003", "1004"]])
            self.assertEqual([c.kwargs["deadline"] for c in refresh.call_args_list], [500, 850])
            self.assertIs(refresh.call_args_list[0].kwargs["client_factory"],
                          refresh.call_args_list[1].kwargs["client_factory"])
        self.assertEqual([c.kwargs for c in outputs.call_args_list],
                         [{"changed": "true"}, {"retry": "true"}, {"incomplete": "true"}])

    def test_adjustment_conflicts_alone_do_not_mark_scheduled_close_incomplete(self):
        store = Mock()
        roster = roster_for(workbook(), {"1001", "1002"})
        roster["scheduled"] = True
        store.get.side_effect = [(json.dumps(roster).encode(), '"roster"'), (None, None)]
        with patch("refresh_japan_candidate_prices.monotonic", return_value=500), \
             patch("refresh_japan_candidate_prices.write_step_outputs") as outputs, \
             patch("refresh_japan_candidate_prices.refresh_private_stocks") as refresh:
            refresh.return_value = {"1002": "retained_adjustment_conflict"}
            refresh_topix(store, NOW, TARGET, TARGET, 0, 500)
        outputs.assert_not_called()

    def test_restated_histories_alone_do_not_mark_scheduled_close_incomplete(self):
        store = Mock()
        roster = roster_for(workbook(), {"1001", "1002"})
        roster["scheduled"] = True
        store.get.side_effect = [(json.dumps(roster).encode(), '"roster"'), (None, None)]
        with patch("refresh_japan_candidate_prices.monotonic", return_value=500), \
             patch("refresh_japan_candidate_prices.write_step_outputs") as outputs, \
             patch("refresh_japan_candidate_prices.refresh_private_stocks") as refresh:
            refresh.return_value = {"1002": "restated_adjusted_history"}
            refresh_topix(store, NOW, TARGET, TARGET, 0, 500)
        outputs.assert_not_called()

    def test_topix_keeps_conflicts_and_no_overlap_out_of_the_saved_snapshot(self):
        from collections import Counter
        from gzip import compress

        store, client = Mock(), Mock()
        old = make_prices("110A", START, TARGET)
        store.get.return_value = compress(old.to_csv(index=False).encode()), '"etag"'
        next_target = "2026-11-30"
        next_now = NOW.replace(day=30)
        fresh = make_prices("110A", START, next_target).tail(8).copy()
        fresh[["open", "high", "low", "close"]] *= .5
        options = dict(topix=True, client_factory=lambda: client, admitted_only=True)
        audit = Counter()
        client.daily_bars.return_value = fresh
        self.assertEqual(refresh_private_stocks(store, next_now, next_target, next_target, ["110A"],
                                                audit=audit, **options),
                         {"110A": "retained_adjustment_conflict"})
        self.assertEqual(audit, {"stable_ratio_pattern": 1})
        client.daily_bars.return_value = fresh.tail(1)
        self.assertEqual(refresh_private_stocks(store, next_now, next_target, next_target, ["110A"], **options),
                         {"110A": "retained_no_price_overlap"})
        store.put.assert_not_called()
