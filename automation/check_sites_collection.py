"""Allow a failed collection to trigger Sites only after its snapshots were saved."""
import json
from pathlib import Path
import sys

from automation.check_scheduled_daily_prices import write_step_outputs


INCOMPLETE = "Report incomplete scheduled close after saving available prices"
SAVED_COLLECTIONS = {
    "refresh": ("Fetch latest daily bars", "Commit updated snapshot when changed"),
    "refresh-candidates": (
        "Fetch pending candidate history into isolated snapshot", "Commit review snapshot and diagnostics",
    ),
    "research / refresh-candidates": (
        "Fetch pending candidate history into isolated snapshot", "Commit review snapshot and diagnostics",
    ),
    "operating-close / refresh": ("Fetch latest daily bars", "Commit updated snapshot when changed"),
    "observe": ("Fetch Japan ETF observations and benchmark", "Commit isolated observation files"),
    "Store Mainland and Hong Kong closes": (
        "Collect missing complete sessions and publish privately", "Verify tracked prices were untouched",
    ),
}
TOPIX_STEP = "Update previously collected TOPIX 500 research histories"
RECOVERY_JOB = "topix500-recovery"
RECOVERY_STEP = "Recover unfinished TOPIX 500 research histories"


def only_incomplete_saved_closes(pages, run_attempt):
    # Failed-job retries omit successful jobs from the earlier attempt. Use
    # each job's latest result as of the attempt which triggered publication.
    latest = {}
    for page in pages:
        for job in page["jobs"]:
            attempt = job["run_attempt"]
            name = job["name"]
            if attempt <= run_attempt and (name not in latest or attempt > latest[name]["run_attempt"]):
                latest[name] = job
    failed = False
    for name, job in latest.items():
        if job["conclusion"] in {"success", "skipped"}:
            continue
        if name == RECOVERY_JOB and job["conclusion"] == "failure":
            # Private price writes are atomic, so the observe job's saved data stays
            # publishable; its own entry decides whether that data was saved.
            if "observe" not in latest:
                return False
            failed = True
            continue
        if job["conclusion"] != "failure" or name not in SAVED_COLLECTIONS:
            return False
        outcomes = {step["name"]: step["conclusion"] for step in job["steps"]}
        failures = {step for step, outcome in outcomes.items() if outcome == "failure"}
        # A stopped TOPIX pass is complete once the recovery job has resumed it.
        recovery = latest.get(RECOVERY_JOB, {}).get("steps", [])
        recovered = (name == "observe" and failures == {TOPIX_STEP} and any(
            step["name"] == RECOVERY_STEP and step["conclusion"] == "success" for step in recovery))
        if failures != {INCOMPLETE} and not recovered:
            return False
        saved = all(outcomes.get(step) == "success" for step in SAVED_COLLECTIONS[name])
        if name == "observe" and not saved:
            # A same-slot Japan retry can skip the already saved ETF files.
            saved = (
                all(outcomes.get(step) == "skipped" for step in SAVED_COLLECTIONS[name])
                and outcomes.get("Check whether the scheduled collection is already saved") == "success"
                and (recovered or outcomes.get(TOPIX_STEP) == "success")
            )
        if not saved:
            return False
        failed = True
    return failed


if __name__ == "__main__":
    pages = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    if not only_incomplete_saved_closes(pages, int(sys.argv[2])):
        print("::warning::Sites publication blocked: collection did not finish saving verified prices.")
        write_step_outputs(blocked="true")
