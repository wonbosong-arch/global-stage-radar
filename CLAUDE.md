# Global Stage Radar — Claude Code

@AGENTS.md

Use the imported development rules as the shared policy for all coding agents.
Do not duplicate or replace them with tool-specific policy. The owner chooses
the implementation agent; this entry point does not grant extra permissions.

## First session and every new task

1. Confirm repository and latest `data-validation-mvp` (the integration branch,
   not `main`), local working-tree state, active PRs and related recent changes.
   Do not discard local work or interfere with another agent.
2. Read [README.md](README.md) for project purpose, data policy, collection
   schedules and local setup. Read only the relevant canonical documents below
   and inspect the corresponding implementation and tests.
3. For onboarding alone, report the current integration SHA, relevant open
   PRs, available local checks and access blockers in Korean. Do not trigger
   collection, modify data, deploy or begin an unrelated development task.
4. For an authorized implementation task, follow AGENTS.md: independent branch,
   focused regression tests, PR, exact-head CI and merge gates; verify the
   resulting integration and user-facing behavior to the authorized extent.
   Report separately what was implemented, verified, merged, and not verified.

## Canonical reference map

| Topic | Source |
| --- | --- |
| Development, permissions, verification | [AGENTS.md](AGENTS.md) |
| Product, collection, local setup | [README.md](README.md) |
| Stage and candidate rules | [docs/stage-analysis.md](docs/stage-analysis.md), `stage_engine.py` |
| Price quality, rights and source gates | [docs/provider-trust-policy.md](docs/provider-trust-policy.md), [DATA_PROVIDER_VALIDATION.md](DATA_PROVIDER_VALIDATION.md) |
| KIS setup and token sharing | [KIS_SETUP.md](KIS_SETUP.md) |
| Protected Sites and recovery | [sites/README.md](sites/README.md) |
| Scheduler and verification | `automation/stage-radar-scheduler.mjs`, `automation/check_scheduled_daily_prices.py`, `.github/workflows/` |
| Regression checks | `tests/`, relevant GitHub Actions workflows |

If a document and implementation disagree, report the discrepancy and follow
the latest explicit approved policy; do not silently change behavior. Verify
current status from the actual branch, PR/CI and authorized saved-data evidence
rather than treating historical PR descriptions as current operating status.

## Security and continuity

The repository is public; production data and dashboards are protected.
Never copy credentials, private snapshots, user identifiers or restricted
market data into commits, public PRs, logs or external model prompts.
Use synthetic fixtures or authorized read-only checks. Do not move credentials,
change schedules, deploy, activate data or incur charges merely to onboard.
Keep work recoverable through existing branch/commit/PR records, and update
canonical documentation when approved policy changes. Do not duplicate
completed checks solely because the coding agent changes.
