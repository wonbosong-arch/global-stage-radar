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
        if job["conclusion"] != "failure" or name not in SAVED_COLLECTIONS:
            return False
        outcomes = {step["name"]: step["conclusion"] for step in job["steps"]}
        if {step for step, outcome in outcomes.items() if outcome == "failure"} != {INCOMPLETE}:
            return False
        saved = all(outcomes.get(step) == "success" for step in SAVED_COLLECTIONS[name])
        if name == "observe" and not saved:
            # A same-slot Japan retry can skip the already saved ETF files.
            saved = (
                all(outcomes.get(step) == "skipped" for step in SAVED_COLLECTIONS[name])
                and outcomes.get("Check whether the scheduled collection is already saved") == "success"
                and outcomes.get("Update previously collected TOPIX 500 research histories") == "success"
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
