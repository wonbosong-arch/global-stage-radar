"""Independent review follow-ups of the US close schedule (#486)."""
from datetime import date, datetime
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import pandas as pd

from automation import check_scheduled_daily_prices as check
import refresh_candidate_prices as refresh
from sites.snapshot import require_completed_week

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"


def preflight(slot, mode, *options):
    """Run the slot check as the workflow does; `-S` leaves out every installed package."""
    with TemporaryDirectory() as directory:
        output = Path(directory) / "output"
        env = {**os.environ, "SCHEDULED_AT": slot, "GITHUB_OUTPUT": str(output),
               "GITHUB_STEP_SUMMARY": str(Path(directory) / "summary")}
        result = subprocess.run(
            [sys.executable, *options, "automation/check_scheduled_daily_prices.py", mode],
            cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
        return result, output.read_text(encoding="utf-8") if output.exists() else ""


class PreflightDependencyTests(unittest.TestCase):
    def test_dependencies_are_installed_before_every_exchange_calendar_check(self):
        for name in ("daily_prices.yml", "candidate_prices_manual.yml"):
            with self.subTest(workflow=name):
                steps = (WORKFLOWS / name).read_text(encoding="utf-8").split("      - name: ")
                names = [step.splitlines()[0] for step in steps]
                install = names.index("Install dependencies")
                self.assertLess(install, names.index("Check whether the scheduled collection is already saved"))
                self.assertNotIn("if:", steps[install])
        self.assertIn("exchange", (ROOT / "requirements.txt").read_text(encoding="utf-8"))

    def test_new_us_slot_needs_the_installed_calendar(self):
        bare, _ = preflight("2026-07-15T20:30:00Z", "--operating", "-S")
        self.assertIn("ModuleNotFoundError", bare.stderr)

    def test_new_normal_and_holiday_slots_after_installation(self):
        normal, outputs = preflight("2026-07-15T20:30:00Z", "--operating")
        self.assertEqual(normal.returncode, 0, normal.stderr)
        self.assertIn("scheduled_slot=2026-07-15T20:30:00+00:00", outputs)
        holiday, outputs = preflight("2026-07-03T20:30:00Z", "--operating")  # Independence Day observed
        self.assertNotEqual(holiday.returncode, 0)
        self.assertIn("Unexpected operating collection slot", holiday.stderr)
        self.assertEqual(outputs, "")


class DomesticResearchTests(unittest.TestCase):
    # Good Friday 2026: New York is closed, Seoul trades.
    SLOT = "2026-04-03T07:30:00+00:00"

    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.prices, self.status, self.output = root / "prices.csv", root / "status.json", root / "output"
        row = dict(activation_status="pending_review", asset_type="stock", name="x", sector="x")
        pd.DataFrame([{**row, "symbol": "005930", "exchange": "KRX"}, {**row, "symbol": "AAA", "exchange": "NAS"}]).to_csv(
            root / "candidates.csv", index=False)
        pd.DataFrame({"symbol": ["SPY"]}).to_csv(root / "universe.csv", index=False)
        self.bar = dict(open=1.0, high=2.0, low=1.0, close=1.5, volume=10)
        saved = pd.DataFrame([{"date": "2026-04-02", "symbol": symbol, **self.bar} for symbol in ("005930", "AAA")])
        saved.to_csv(self.prices, index=False)
        self.full = {"last_completed_scheduled_slot": "2026-04-02T20:30:00+00:00",
                     "collection_state": {"AAA": {"last_attempt_at_utc": "x"}}, "requested_symbols": 2}
        self.status.write_text(json.dumps(self.full), encoding="utf-8")
        self.requests = []
        for target, value in (("CANDIDATES", root / "candidates.csv"), ("UNIVERSE", root / "universe.csv"),
                              ("PRICES", self.prices), ("STATUS", self.status),
                              ("KISDomesticPrices", lambda **_: None), ("KISKoreaProvider", lambda _: None),
                              ("fetch_candidate_with_auth_retry", self.fetch)):
            patcher = patch.object(refresh, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        environment = patch.dict(os.environ, {
            "CANDIDATE_MARKET": "KRX", "CANDIDATE_SCHEDULED_SLOT": self.SLOT, "GITHUB_OUTPUT": str(self.output),
            "KIS_APP_KEY": "key", "KIS_APP_SECRET": "secret"})
        environment.start()
        self.addCleanup(environment.stop)
        self.latest = "2026-04-03"

    def fetch(self, row, *_, **__):
        self.requests.append(row.symbol)
        return pd.DataFrame([{"date": self.latest, "symbol": row.symbol, **self.bar}]), "KRX"

    def saved_status(self):
        return json.loads(self.status.read_text(encoding="utf-8"))

    def test_only_korean_rows_are_requested_and_full_collection_state_is_kept(self):
        refresh.main()
        self.assertEqual(self.requests, ["005930"])
        status = self.saved_status()
        for key, value in self.full.items():
            self.assertEqual(status[key], value)
        self.assertTrue(status["domestic_close"]["complete"])
        self.assertEqual(refresh.read_collection_status(self.status, self.prices), status)
        saved = pd.read_csv(self.prices, dtype={"symbol": str})
        self.assertEqual(sorted(zip(saved.symbol, saved.date)), [
            ("005930", "2026-04-02"), ("005930", "2026-04-03"), ("AAA", "2026-04-02")])
        refresh.main()  # retry of a finished slot
        self.assertEqual(self.requests, ["005930"])
        self.assertIn("already saved", check.domestic_research_skip(
            datetime.fromisoformat(self.SLOT), self.status, self.prices))

    def test_a_missing_close_is_retried_with_the_same_slot(self):
        self.latest = "2026-04-02"
        refresh.main()
        self.assertIn("incomplete=true", self.output.read_text(encoding="utf-8"))
        self.assertEqual(check.domestic_research_skip(
            datetime.fromisoformat(self.SLOT), self.status, self.prices), "")
        self.latest = "2026-04-03"
        refresh.main()
        self.assertEqual(self.requests, ["005930", "005930"])
        self.assertTrue(self.saved_status()["domestic_close"]["complete"])

    def test_korean_sessions_decide_whether_to_collect(self):
        for slot, closed in ((self.SLOT, False),  # US closed, Korea open
                             ("2026-12-28T07:30:00+00:00", False),  # both open
                             ("2026-12-31T07:30:00+00:00", True),  # Korea closed, US open
                             ("2026-12-25T07:30:00+00:00", True)):
            with self.subTest(slot=slot):
                reason = check.domestic_research_skip(datetime.fromisoformat(slot), self.status, self.prices)
                self.assertEqual("closed" in reason, closed)

    def test_korea_workflow_runs_the_domestic_research_in_the_shared_queue(self):
        korea = (WORKFLOWS / "korea_prices.yml").read_text(encoding="utf-8")
        for line in ("needs: [operating-close, pension-etf]", "uses: ./.github/workflows/candidate_prices_manual.yml",
                     "domestic: true", "parent_holds_queue: true"):
            self.assertIn(line, korea)
        candidate = (WORKFLOWS / "candidate_prices_manual.yml").read_text(encoding="utf-8")
        self.assertIn("'--domestic-research' || '--candidate'", candidate)
        self.assertIn("CANDIDATE_MARKET: ${{ inputs.domestic && 'KRX' || '' }}", candidate)


class CompletedWeekCandidateTests(unittest.TestCase):
    WEEKS = {"equity": date(2026, 12, 18), "crypto": date(2026, 12, 20)}

    def row(self, last_date, exchange="NAS", **values):
        return {"exchange": exchange, "last_date": last_date, "stage_label": "Stage 2A", "stage2_candidate": True,
                "stage2_new_entry": True, "stage2_rs_new_qualification": False, "data_stale": False, **values}

    def check_rows(self, rows, weeks=None):
        require_completed_week(rows, weeks or self.WEEKS)
        return [(row["stage2_candidate"], row["stage2_new_entry"]) for row in rows]

    def test_an_earlier_week_leaves_confirmed_breakouts_but_keeps_the_stage(self):
        behind = self.row("2026-12-11T00:00:00")  # recent daily bars, last week's close missing
        rows = [self.row("2026-12-18T00:00:00"), behind, self.row(None),
                self.row("2026-12-13T00:00:00", "CRYPTO"), self.row("2026-12-20T00:00:00", "CRYPTO")]
        self.assertEqual(self.check_rows(rows), [
            (True, True), (False, False), (False, False), (False, False), (True, True)])
        self.assertEqual((behind["stage_label"], behind["last_date"]), ("Stage 2A", "2026-12-11T00:00:00"))

    def test_a_full_week_exchange_holiday_keeps_the_previous_week(self):
        # Mainland China is closed for the whole week ending 2027-02-12 (Spring Festival).
        weeks = {"equity": date(2027, 2, 12), "crypto": date(2027, 2, 14)}
        rows = [self.row("2027-02-05T00:00:00", "SHS"), self.row("2027-01-29T00:00:00", "SHS"),
                self.row("2027-02-05T00:00:00", "NAS")]
        self.assertEqual(self.check_rows(rows, weeks), [(True, True), (False, False), (False, False)])


if __name__ == "__main__":
    unittest.main()
