import json
from pathlib import Path
import tempfile
import unittest

from sites.snapshot import read_status


class StatusPageFieldsTests(unittest.TestCase):
    def test_status_keeps_base_date_and_error_log_for_the_status_page(self):
        with tempfile.TemporaryDirectory() as root:
            data = Path(root)
            (data / "crypto_daily_prices_status.json").write_text(json.dumps({
                "updated_at_utc": "2026-12-08T00:16:00+00:00", "error_count": 1,
                "latest_date_by_symbol": {"BTC": "2026-12-07", "ETH": "2026-12-06"},
                "errors": [{"symbol": "ETH", "error": "empty_response"}],
            }), encoding="utf-8")
            status = read_status(data)["crypto_daily_prices"]
        self.assertEqual(status["latest_date"], "2026-12-07")
        self.assertEqual(status["error_log"], [{"symbol": "ETH", "error": "empty_response"}])
        self.assertEqual(status["error_count"], 1)


if __name__ == "__main__":
    unittest.main()
