"""US collection 30 minutes after the official close (#483)."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import exchange_calendars
import pandas as pd

from automation import check_scheduled_daily_prices as check
from market_data import completed_bar_cutoff_date, scheduled_session_date

ROOT = Path(__file__).resolve().parents[1]


def at(value):
    return datetime.fromisoformat(value + "+00:00")


class UsCloseScheduleTests(unittest.TestCase):
    def setUp(self):
        clock = patch.object(check, "datetime", wraps=datetime)
        clock.start().now.return_value = at("2027-12-01T00:00:00")
        self.addCleanup(clock.stop)

    def test_slots_are_thirty_minutes_after_the_official_close(self):
        for slot in ("2026-12-28T21:30:00", "2026-07-15T20:30:00", "2026-11-27T18:30:00", "2026-12-24T18:30:00"):
            with self.subTest(slot=slot):
                self.assertEqual(check.parse_scheduled_slot(slot + "Z"), at(slot))
        for slot in ("2026-11-26T21:30:00", "2026-12-25T21:30:00", "2027-01-01T21:30:00",
                     "2026-12-28T20:30:00", "2026-11-27T21:30:00", "2026-12-26T21:30:00"):
            with self.subTest(slot=slot), self.assertRaises(ValueError):
                check.parse_scheduled_slot(slot + "Z")
        with self.assertRaises(ValueError):
            check.parse_scheduled_slot("2026-12-28T21:30:00Z", "korea")

    def test_early_close_bar_is_the_scheduled_session(self):
        slot = at("2026-11-27T18:30:00")
        self.assertEqual(completed_bar_cutoff_date("NAS", slot), "2026-11-27")
        self.assertEqual(scheduled_session_date("NYS", slot), "2026-11-27")
        self.assertEqual(completed_bar_cutoff_date("AMS", at("2026-11-27T18:04:00")), "2026-11-26")
        self.assertEqual(completed_bar_cutoff_date("NAS", at("2026-12-28T21:04:00")), "2026-12-25")
        self.assertEqual(completed_bar_cutoff_date("NAS", at("2026-12-28T21:05:00")), "2026-12-28")
        self.assertEqual(completed_bar_cutoff_date("TSE", slot), "2026-11-27")

    def test_legacy_slot_history_still_covers_and_is_covered(self):
        with TemporaryDirectory() as directory:
            prices, status = Path(directory) / "prices.csv", Path(directory) / "status.json"
            prices.write_text("saved", encoding="utf-8")
            for saved, slot, covered in (
                ("2026-12-25T22:00:00+00:00", "2026-12-24T18:30:00", True),
                ("2026-12-25T22:00:00+00:00", "2026-12-28T21:30:00", False),
                ("2026-12-28T21:30:00+00:00", "2026-12-28T21:30:00", True),
            ):
                status.write_text(json.dumps({"last_completed_scheduled_slot": saved}), encoding="utf-8")
                self.assertEqual(check.snapshot_covers_slot(at(slot), status, prices, "operating"), covered)

    def test_sunday_runs_weekly_discovery_without_price_collection(self):
        for slot, weekly in (("2026-12-27T22:00:00Z", True), ("2026-12-28T21:30:00Z", False)):
            with self.subTest(slot=slot), TemporaryDirectory() as directory:
                output = Path(directory) / "output"
                env = {"SCHEDULED_AT": slot, "GITHUB_OUTPUT": str(output)}
                with patch.dict(os.environ, env), patch("sys.argv", ["check", "--operating"]), \
                        patch.object(check, "snapshot_covers_slot", return_value=False):
                    check.main()
                written = output.read_text(encoding="utf-8")
                self.assertEqual("weekly=true" in written, weekly)
                self.assertEqual("skip=true" in written, weekly)
        workflow = (ROOT / ".github/workflows/daily_prices.yml").read_text(encoding="utf-8")
        self.assertIn("needs.refresh.outputs.weekly != 'true' }}", workflow)

    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for the Worker calendar test")
    def test_worker_calendar_matches_the_exchange_calendar(self):
        calendar = exchange_calendars.get_calendar("XNYS")
        first, last = pd.Timestamp("2026-12-01"), calendar.last_session
        expected = [(calendar.session_close(day) + timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M")
                    for day in calendar.sessions_in_range(first, last)]
        script = f"""
            import {{ isUsCollectionTime }} from "./automation/stage-radar-scheduler.mjs";
            const found = [];
            for (let day = Date.parse("{first.date()}"); day <= Date.parse("{last.date()}"); day += 86400000) {{
              for (const hour of [17, 18, 20, 21]) {{
                const time = new Date(day + (hour * 60 + 30) * 60000);
                if (isUsCollectionTime(time)) found.push(time.toISOString().slice(0, 16));
              }}
            }}
            console.log(JSON.stringify(found));
        """
        result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                                capture_output=True, encoding="utf-8", timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), expected)


if __name__ == "__main__":
    unittest.main()
