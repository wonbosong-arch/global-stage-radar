"""Independent review follow-ups of the US close schedule (#486)."""
from datetime import date, datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import pandas as pd

from automation import check_scheduled_daily_prices as check
import refresh_candidate_prices as refresh
import refresh_sector_benchmark_prices as benchmarks
from sites.snapshot import discovery_counts, require_completed_week

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"


def workflow_command(name):
    """The slot-check command of workflow `name`, without its GitHub expression arguments."""
    text = (WORKFLOWS / name).read_text(encoding="utf-8")
    command = re.search(r"run: (python .*check_scheduled_daily_prices.*?) \$\{\{", text).group(1)
    return command.split()[1:]


def preflight(slot, mode, *options, root=ROOT):
    """Run the slot check as the workflow does; `-S` leaves out every installed package."""
    with TemporaryDirectory() as directory:
        output = Path(directory) / "output"
        env = {**os.environ, "SCHEDULED_AT": slot, "GITHUB_OUTPUT": str(output),
               "GITHUB_STEP_SUMMARY": str(Path(directory) / "summary")}
        env.pop("PYTHONPATH", None)
        result = subprocess.run(
            [sys.executable, *options, *workflow_command("candidate_prices_manual.yml"), mode],
            cwd=root, env=env, capture_output=True, text=True, timeout=120)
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


class DomesticPreflightCommandTests(unittest.TestCase):
    """The Korean-only check imports repo modules, so it runs as the workflow runs it (#490)."""
    SLOT = "2026-04-03T07:30:00+00:00"

    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        # A checkout of the code only, so the saved data of the run can be chosen here.
        for path in [*ROOT.glob("*.py"), ROOT / "automation" / "check_scheduled_daily_prices.py"]:
            target = self.root / path.relative_to(ROOT)
            target.parent.mkdir(exist_ok=True)
            shutil.copy(path, target)
        (self.root / "data").mkdir()

    def run_check(self, slot):
        result, outputs = preflight(slot, "--domestic-research", root=self.root)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"scheduled_slot={datetime.fromisoformat(slot).isoformat()}", outputs)
        return outputs

    def test_normal_day_collects(self):
        self.assertNotIn("skip=true", self.run_check(self.SLOT))

    def test_korean_holiday_skips(self):
        self.assertIn("skip=true", self.run_check("2026-05-05T07:30:00+00:00"))

    def test_retry_of_a_completed_slot_skips(self):
        bar = dict(date="2026-04-03", symbol="005930", open=1.0, high=2.0, low=1.0, close=1.5, volume=10)
        for stem in ("candidate_daily_prices", "sector_benchmark_candidate_prices"):
            prices = self.root / "data" / f"{stem}.csv"
            pd.DataFrame([bar]).to_csv(prices, index=False)
            (self.root / "data" / f"{stem}_status.json").write_text(json.dumps({
                "snapshot_sha256": sha256(prices.read_bytes()).hexdigest(),
                "domestic_close": {"scheduled_slot": self.SLOT, "complete": True,
                                   "completed_symbols": ["005930"]},
            }), encoding="utf-8")
        self.assertIn("skip=true", self.run_check(self.SLOT))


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
        # Sector benchmarks: the same slot record, in their own files.
        self.bench_prices, self.bench_status = root / "bench.csv", root / "bench_status.json"
        pd.DataFrame({"symbol": ["091160", "091170"]}).to_csv(root / "registry.csv", index=False)
        self.bench_latest = {"091160": "2026-04-03", "091170": "2026-04-03"}
        self.bench_requests = []
        test = self

        class Provider:
            def __init__(self, _):
                pass

            def fetch_daily(self, symbol, **_):
                test.bench_requests.append(symbol)
                latest = test.bench_latest[symbol]
                if isinstance(latest, Exception):
                    raise latest
                return pd.DataFrame([{"date": latest, "symbol": symbol, **test.bar}])

        for target, value in (("REGISTRY", root / "registry.csv"), ("PRICES", self.bench_prices),
                              ("STATUS", self.bench_status), ("KISDomesticPrices", lambda **_: None),
                              ("KISKoreaProvider", Provider)):
            patcher = patch.object(benchmarks, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_benchmarks(self, slot=SLOT):
        self.output.unlink(missing_ok=True)
        with patch.dict(os.environ, {"BENCHMARK_DOMESTIC_SLOT": slot}), patch.object(benchmarks.time, "sleep"):
            benchmarks.main()
        return self.output.read_text(encoding="utf-8") if self.output.exists() else ""

    def skip_reason(self):
        return check.domestic_research_skip(datetime.fromisoformat(self.SLOT), self.status, self.prices,
                                            self.bench_status, self.bench_prices)

    def test_stocks_alone_or_a_failed_or_old_benchmark_do_not_complete_the_slot(self):
        for failure in (RuntimeError("network error"), "2026-04-02"):
            with self.subTest(failure=failure):
                self.bench_status.unlink(missing_ok=True)
                self.bench_prices.unlink(missing_ok=True)
                self.bench_latest["091170"] = failure
                refresh.main()
                self.assertEqual(self.skip_reason(), "")
                self.assertIn("incomplete=true", self.run_benchmarks())
                record = json.loads(self.bench_status.read_text(encoding="utf-8"))["domestic_close"]
                self.assertEqual((record["completed_symbols"], record["complete"]), (["091160"], False))
                self.assertEqual([item["symbol"] for item in record["errors"]], ["091170"])
                self.assertEqual(self.skip_reason(), "")
                # The retry requests only the failed benchmark and no finished stock.
                self.bench_latest["091170"] = "2026-04-03"
                self.bench_requests.clear()
                self.requests.clear()
                self.assertNotIn("incomplete", self.run_benchmarks())
                refresh.main()
                self.assertEqual((self.bench_requests, self.requests), (["091170"], []))
                self.assertIn("already saved", self.skip_reason())

    def test_an_unsupported_benchmark_is_the_only_accepted_gap(self):
        self.bench_latest["091170"] = ValueError("unsupported symbol")
        refresh.main()
        self.assertNotIn("incomplete", self.run_benchmarks())
        self.assertIn("already saved", self.skip_reason())

    def test_a_changed_or_broken_file_is_collected_again(self):
        refresh.main()
        self.run_benchmarks()
        self.assertIn("already saved", self.skip_reason())
        saved = pd.read_csv(self.prices, dtype={"symbol": str})
        saved[~(saved.symbol.eq("005930") & saved.date.eq("2026-04-03"))].to_csv(self.prices, index=False)
        self.assertEqual(self.skip_reason(), "")
        self.requests.clear()
        refresh.main()
        self.assertEqual(self.requests, ["005930"])
        for key, value in self.full.items():
            self.assertEqual(self.saved_status()[key], value)
        self.assertIn("already saved", self.skip_reason())

        with self.bench_prices.open("a", encoding="utf-8") as handle:
            handle.write("damaged\n")
        self.assertEqual(self.skip_reason(), "")
        self.bench_prices.write_bytes(b"")
        with self.assertRaises(pd.errors.EmptyDataError):
            self.run_benchmarks()
        self.assertEqual(self.bench_prices.read_bytes(), b"")

    def run_full(self, slot, us_latest):
        def fetch(row, *_, **__):
            self.requests.append(row.symbol)
            latest = us_latest if row.symbol == "AAA" else "2026-04-03"
            return pd.DataFrame([{"date": latest, "symbol": row.symbol, **self.bar}]), row.exchange

        self.requests.clear()
        with patch.dict(os.environ, {"CANDIDATE_MARKET": "", "CANDIDATE_SCHEDULED_SLOT": slot}), \
                patch.object(refresh, "KISUSProvider", lambda _: type("US", (), {"client": None})()), \
                patch.object(refresh, "KISOverseasPrices", lambda **_: None), \
                patch.object(refresh, "fetch_candidate_with_auth_retry", fetch), \
                patch.object(refresh, "settle_latest_bar", lambda client, bars, *_: (bars, "not_applicable")), \
                patch.object(refresh.time, "sleep"):
            refresh.main()

    def save_verified_full(self, slot):
        saved = pd.read_csv(self.prices, dtype={"symbol": str})
        us_close = {"date": "2026-04-02", "symbol": "AAA", **self.bar}
        self.full.update(last_completed_scheduled_slot=slot, scheduled_slot=slot,
                         scheduled_completed_symbols=["005930", "AAA"], collection_phase="finished",
                         snapshot_sha256=sha256(self.prices.read_bytes()).hexdigest())
        self.status.write_text(json.dumps(self.full), encoding="utf-8")
        self.assertIn(us_close["date"], set(saved.loc[saved.symbol.eq("AAA"), "date"]))

    def covered(self, slot):
        return check.candidate_snapshot_covers_slot(datetime.fromisoformat(slot), self.status, self.prices)

    def test_a_domestic_run_keeps_a_verified_us_completion(self):
        slot = "2026-04-02T20:30:00+00:00"
        self.save_verified_full(slot)
        refresh.main()
        self.assertTrue(self.covered(slot))
        self.assertNotIn("full_revalidation_required", self.saved_status())

    def test_a_domestic_run_never_recertifies_a_damaged_us_snapshot(self):
        slot = "2026-04-02T20:30:00+00:00"
        self.save_verified_full(slot)
        saved = pd.read_csv(self.prices, dtype={"symbol": str})
        saved[~saved.symbol.eq("AAA")].to_csv(self.prices, index=False)
        self.assertFalse(self.covered(slot))
        refresh.main()
        self.assertFalse(self.covered(slot))
        status = self.saved_status()
        self.assertIn("full_revalidation_required", status)
        for key, value in self.full.items():
            if key != "snapshot_sha256":
                self.assertEqual(status[key], value)
        refresh.main()  # a repeated domestic run keeps the marker
        self.assertFalse(self.covered(slot))
        self.assertFalse(check.candidate_retry_pending(datetime.fromisoformat(slot), self.status, self.prices))

        # A manual run and a failed verification keep the marker.
        self.run_full("", "2026-04-01")
        self.assertFalse(self.covered(slot))
        self.run_full(slot, "2026-04-01")
        self.assertEqual(sorted(self.requests), ["005930", "AAA"])
        self.assertFalse(self.covered(slot))
        # Its retry requests only what the revalidation still misses.
        self.run_full(slot, "2026-04-02")
        self.assertEqual(self.requests, ["AAA"])
        self.assertTrue(self.covered(slot))
        self.assertNotIn("full_revalidation_required", self.saved_status())
        saved = pd.read_csv(self.prices, dtype={"symbol": str})
        self.assertIn(("AAA", "2026-04-02"), set(zip(saved.symbol, saved.date)))

    def test_a_following_full_collection_keeps_both_domestic_records(self):
        refresh.main()
        self.run_benchmarks()
        record = self.saved_status()["domestic_close"]
        bench_record = json.loads(self.bench_status.read_text(encoding="utf-8"))["domestic_close"]
        self.run_benchmarks(slot="")
        with patch.dict(os.environ, {"CANDIDATE_MARKET": "", "CANDIDATE_SCHEDULED_SLOT": ""}), \
                patch.object(refresh, "KISUSProvider", lambda _: type("US", (), {"client": None})()), \
                patch.object(refresh, "KISOverseasPrices", lambda **_: None), \
                patch.object(refresh, "settle_latest_bar", lambda client, bars, *_: (bars, "not_applicable")), \
                patch.object(refresh.time, "sleep"):
            refresh.main()
        self.assertEqual(self.saved_status()["domestic_close"], record)
        self.assertEqual(json.loads(self.bench_status.read_text(encoding="utf-8"))["domestic_close"], bench_record)
        self.assertIn("already saved", self.skip_reason())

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
        self.run_benchmarks()
        self.assertIn("already saved", self.skip_reason())

    def test_a_missing_close_is_retried_with_the_same_slot(self):
        self.latest = "2026-04-02"
        refresh.main()
        self.assertIn("incomplete=true", self.output.read_text(encoding="utf-8"))
        self.run_benchmarks()
        self.assertEqual(self.skip_reason(), "")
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
                reason = check.domestic_research_skip(datetime.fromisoformat(slot), self.status, self.prices,
                                                      self.bench_status, self.bench_prices)
                self.assertEqual("closed" in reason, closed)

    def test_korea_workflow_runs_the_domestic_research_in_the_shared_queue(self):
        korea = (WORKFLOWS / "korea_prices.yml").read_text(encoding="utf-8")
        for line in ("needs: [operating-close, pension-etf]", "uses: ./.github/workflows/candidate_prices_manual.yml",
                     "domestic: true", "parent_holds_queue: true"):
            self.assertIn(line, korea)
        candidate = (WORKFLOWS / "candidate_prices_manual.yml").read_text(encoding="utf-8")
        self.assertIn("'--domestic-research' || '--candidate'", candidate)
        self.assertIn("CANDIDATE_MARKET: ${{ inputs.domestic && 'KRX' || '' }}", candidate)
        self.assertIn("BENCHMARK_DOMESTIC_SLOT: ${{ inputs.domestic &&", candidate)
        self.assertIn("steps.refresh_benchmarks.outputs.incomplete == 'true'", candidate)
        steps = candidate.split("      - name: ")
        for script in ("refresh_sector_benchmark_prices.py", "refresh_candidate_prices.py"):
            step = next(step for step in steps if f"run: python {script}" in step)
            self.assertIn("steps.scheduled_collection.outputs.skip != 'true'", step)  # no KIS on a holiday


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

    def test_a_bar_after_the_target_week_or_an_empty_flag_is_not_a_candidate(self):
        ahead = self.row("2026-12-25T00:00:00")  # running week
        unset = self.row("2026-12-11T00:00:00", stage2_candidate=None)
        self.assertEqual(self.check_rows([ahead, unset]), [(False, False), (False, False)])
        self.assertIs(unset["stage2_candidate"], False)

    def test_published_counts_match_the_screener_after_the_week_gate(self):
        common = dict(scope="operating", benchmark_data_stale=False, price_available=True,
                      breakout_watch_status="insufficient", study_status="insufficient", asset_type_norm="stock",
                      market="United States", breakout_watch_new_entry=False, study_new_entry=False, id="x")
        rows = [self.row("2026-12-18T00:00:00", **common), self.row("2026-12-11T00:00:00", **common),
                self.row("2026-12-25T00:00:00", **{**common, "stage2_candidate": None})]
        self.check_rows(rows)
        # The screener reads `stage2_candidate ?? <Stage 2 label>`; the API count reads the flag.
        screener = sum(row["stage2_candidate"] if row["stage2_candidate"] is not None else True for row in rows)
        self.assertEqual((discovery_counts(rows)["stage2_confirmed_total"], screener), (1, 1))

    def test_a_full_week_exchange_holiday_keeps_the_previous_week(self):
        # Mainland China is closed for the whole week ending 2027-02-12 (Spring Festival).
        weeks = {"equity": date(2027, 2, 12), "crypto": date(2027, 2, 14)}
        rows = [self.row("2027-02-05T00:00:00", "SHS"), self.row("2027-01-29T00:00:00", "SHS"),
                self.row("2027-02-05T00:00:00", "NAS")]
        self.assertEqual(self.check_rows(rows, weeks), [(True, True), (False, False), (False, False)])


if __name__ == "__main__":
    unittest.main()
