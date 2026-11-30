import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from sites.snapshot import require_china_hk_histories
from sites.upload import upload


class SitesSnapshotPublicationTests(unittest.TestCase):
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
