import json
from collections import defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import pandas as pd

from sites.snapshot import add_histories, apply_study_stock_rank, is_study_candidate, require_china_hk_histories, top_fifth
from sites.upload import upload


class SitesSnapshotPublicationTests(unittest.TestCase):
    def test_study_rank_uses_the_full_eligible_market_once_per_listing(self):
        def stock(symbol, ret, **overrides):
            row = {
                "scope": "us-research", "market": "United States", "exchange": "NAS", "symbol": symbol,
                "asset_type_norm": "stock", "stage_label": "Stage 2", "price_available": True,
                "data_stale": False, "benchmark_data_stale": False, "stage2_research_comparable": True,
                "ret26_pct": ret, "study_status": "candidate",
                "breakout_watch_status": "watch", "stage2_candidate": True,
                **overrides,
            }
            return {**row, "id": f"{row['scope']}/{row['exchange']}:{symbol}"}

        rows = [
            stock("A", 40, study_status="weak_structure"),
            stock("A", 30, scope="operating", study_status="weak_structure"),
            stock("B", 30), stock("B", 90, scope="operating", study_status="weak_rs"),
            stock("C", 20), stock("D", 10), stock("E", 5),  # Five US listings, one place.
            stock("F", 999, data_stale=True), stock("G", 999, stage2_research_comparable=False),
            stock("H", None), stock("I", 999, stage_label="판정 보류 · 주봉 이력 부족"),
            stock("J", 999, benchmark_data_stale=True),
            stock("K", 999, study_status="stale"),
            stock("B", 1, scope="japan-research", market="Japan", exchange="TSE"),
            stock("ETF", -10, asset_type_norm="sector_etf"),
        ]
        apply_study_stock_rank(rows)
        self.assertEqual([row["id"] for row in rows if is_study_candidate(row)],
                         ["japan-research/TSE:B", "us-research/NAS:ETF"])
        self.assertEqual(rows[2]["study_status"], "outside_market_leaders")
        self.assertTrue(all(row["stage2_candidate"] and row["breakout_watch_status"] == "watch" for row in rows))
        self.assertEqual(top_fifth({"B": 12, "A": 12}), {"A"})
        self.assertEqual(top_fifth(dict.fromkeys("FEDCBA", -2)), {"A", "B"})

    def test_private_publication_requires_chart_histories_from_both_markets(self):
        mainland = {"scope": "china-research", "exchange": "SHS", "price_available": True}
        hong_kong = {"scope": "china-research", "exchange": "HKS", "price_available": True}
        require_china_hk_histories({"rows": [mainland, hong_kong]})
        require_china_hk_histories({"rows": [{**mainland, "exchange": "SZS"}, hong_kong]})

        for rows in (
            [],
            [mainland],
            [hong_kong],
            [mainland, {**hong_kong, "price_available": False}],
            [mainland, {**hong_kong, "scope": "operating"}],
        ):
            with self.subTest(rows=rows), self.assertRaisesRegex(ValueError, "both required"):
                require_china_hk_histories({"rows": rows})

    def test_study_row_retains_its_own_level_until_a_saved_close_exceeds_it(self):
        source = pd.DataFrame([{
            "symbol": "AAA", "exchange": "NAS", "stage_label": "Stage 2",
            "study_status": "candidate", "study_breakout_price": 100.0,
            "study_breakout_gap_pct": 10.0, "study_peak_date": pd.Timestamp("2026-01-02"),
        }])
        data = {"date": pd.to_datetime(["2026-02-06", "2026-02-09"]), "high": [93, 104], "close": [91, 100.0]}
        for price in (100.0, 100.01):
            with self.subTest(price=price):
                daily = pd.DataFrame({**data, "close": [91, price]})
                exported = add_histories(defaultdict(dict), "operating", source, {"AAA": (daily, None)})
                row = exported.to_dict("records")[0]
                self.assertEqual(is_study_candidate(row), price == 100.0)
                if price > 100:
                    self.assertEqual(row["study_status"], "already_broken")
                    self.assertTrue(pd.isna(row["study_breakout_price"]))

    def test_study_eligibility_preserves_research_scopes(self):
        row = {"asset_type_norm": "stock", "scope": "japan-research",
               "price_available": True, "study_status": "candidate"}
        self.assertFalse(is_study_candidate(row))
        self.assertTrue(is_study_candidate({**row, "stage2_research_comparable": True}))
        self.assertTrue(is_study_candidate({**row, "asset_type_norm": "research_sector_etf"}))
        self.assertFalse(is_study_candidate({**row, "scope": "china-research"}))
        self.assertTrue(is_study_candidate({**row, "scope": "china-research", "stage_ready": True}))

    def test_upload_checks_the_active_snapshot_after_worker_acceptance(self):
        generation = "1796010000-" + "a" * 40
        origin = "https://radar.example.chatgpt.site"
        credentials = {
            "RADAR_SITE_URL": origin,
            "RADAR_SITE_SERVICE_TOKEN": "synthetic-service",
            "RADAR_INGEST_SECRET": "synthetic-writer",
        }

        def response(payload):
            return Mock(ok=True, is_redirect=False, **{"json.return_value": payload})

        with TemporaryDirectory() as directory:
            bundle = Path(directory)
            (bundle / "manifest.json").write_text(json.dumps({"id": generation, "files": []}),
                                                   encoding="utf-8")
            probe = response({"worker": True, "r2": True, "writer_configured": True})
            for active in (generation, None):
                with (
                    self.subTest(active=active),
                    patch("sites.upload.requests.get", side_effect=[probe, response({"id": active})]) as get,
                    patch("sites.upload.requests.post", return_value=response({"published": True, "id": generation})),
                ):
                    if active:
                        self.assertEqual(upload(bundle, credentials), generation)
                    else:
                        with self.assertRaisesRegex(ValueError, "readback did not match"):
                            upload(bundle, credentials)
                    self.assertEqual(get.call_args.args, (origin + "/api/ingest/current",))

    def test_unavailable_private_source_does_not_stop_other_market_exports(self):
        from datetime import datetime

        from sites.snapshot import resolve_site_china_root

        with patch("sites.snapshot.SiteChinaStore"), patch(
            "sites.snapshot.sync", side_effect=RuntimeError("private")
        ):
            self.assertIsNone(resolve_site_china_root(Path("unused"), datetime(2026, 11, 30)))
