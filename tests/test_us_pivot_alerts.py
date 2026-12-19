"""US pivot-alert session calendar and Node rule checks (docs/us-pivot-alerts.md)."""
from pathlib import Path
import shutil
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "automation"))

try:
    from us_session import session_info
except ImportError:  # exchange-calendars is installed with requirements.txt
    session_info = None


@unittest.skipIf(session_info is None, "exchange-calendars is not installed")
class UsSessionTest(unittest.TestCase):
    def test_winter_and_summer_regular_sessions_in_utc(self):
        winter = session_info("2026-12-21T15:00:00Z")
        self.assertEqual((winter["open"], winter["close"]), ("2026-12-21T14:30:00Z", "2026-12-21T21:00:00Z"))
        self.assertEqual(winter["previous"][0], {"date": "2026-12-18", "early": False})
        self.assertEqual(len(winter["previous"]), 60)
        summer = session_info("2026-07-06T14:00:00Z")
        self.assertEqual((summer["open"], summer["close"]), ("2026-07-06T13:30:00Z", "2026-07-06T20:00:00Z"))
        self.assertEqual(summer["previous"][0], {"date": "2026-07-02", "early": False})

    def test_new_york_date_holidays_and_early_close(self):
        self.assertIsNone(session_info("2026-12-25T15:00:00Z")["open"])
        self.assertIsNone(session_info("2026-12-19T15:00:00Z")["open"])
        # 03:00 UTC on Tuesday is still Monday in New York.
        self.assertEqual(session_info("2026-12-22T03:00:00Z")["date"], "2026-12-21")
        self.assertEqual(session_info("2026-11-27T15:00:00Z")["close"], "2026-11-27T18:00:00Z")


class PivotAlertWorkflowTest(unittest.TestCase):
    def test_watch_uses_existing_secrets_and_keeps_collection_schedules(self):
        workflow = (ROOT / ".github" / "workflows" / "us_pivot_alerts.yml").read_text(encoding="utf-8")
        self.assertIn("group: us-pivot-alerts", workflow)
        self.assertIn("cancel-in-progress: false", workflow)
        self.assertIn("timeout-minutes: 355", workflow)
        self.assertNotRegex(workflow, r"(?m)^  schedule:")
        self.assertIn("gh workflow run us_pivot_alerts.yml", workflow)
        self.assertNotIn("git push", workflow)
        self.assertNotIn("upload-artifact", workflow)
        scheduler = (ROOT / "automation" / "stage-radar-scheduler.mjs").read_text(encoding="utf-8")
        self.assertNotIn("us_pivot_alerts", scheduler)

    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for the alert rule tests")
    def test_alert_rules(self):
        result = subprocess.run(["node", "--test", str(ROOT / "tests" / "us-pivot-alerts.test.mjs")],
                                cwd=ROOT, capture_output=True, encoding="utf-8", timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
