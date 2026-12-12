# GSR shared agent policy

## Purpose and priorities

GSR is a private, personal, non-commercial Stage Analysis research dashboard:
strong markets → strong sectors → strong stocks. The owner makes final investment
and trading decisions outside GSR. Minimize owner intervention and total AI usage
while expanding practical functionality and coverage. Prioritize, in order:
critical outages/security/data integrity, latest owner request, better use of
existing data/features, stock/sector coverage, usability/design, long-term research.
Complete the smallest usable increment; reuse code, data and validated results.
Avoid unrelated refactoring, exhaustive investigation and duplicate verification
unless justified by the task. Never omit required safety or verification.

## Sources and roles

Use the latest `data-validation-mvp` as the integration source of truth; read
[README.md](README.md) for operating/data policy and follow its linked canonical
documents when relevant. Implementation, tests, saved data and GitHub PR/CI record
actual state; task briefs define scope and acceptance. Latest explicit owner approval
governs intended changes. Report discrepancies needing approval together and continue
independent authorized work. Update canonical policy, affected implementation and
checks together for approved policy changes; keep detailed policy in one place.

Chat handles analysis, research, priorities, GitHub review and standalone task briefs
(goal, repo, branch, relevant PR/SHA/CI, completed work, constraints, acceptance).
Recommend the suitable available tool/model/effort with reasons, without automatic
transfer or transfer-approval prompts unless required by the product or owner.
The owner-selected coding agent (Claude Code or Codex) handles code, pipelines, tests
and PRs; Work, when selected, handles complex multi-step execution, external services
and operating verification. Switching agents grants no additional permissions.
`ㄱ`, `계속`, `재개` mean status/brief in Chat and authorized execution/resumption
in execution tools. For onboarding alone, use read-only checks and report in Korean
the integration SHA, relevant open PRs, available checks and blockers.

## Usage and model choices

Optimize total usage to verified completion, considering difficulty, risk, visual
judgment and rework. Prefer lightweight models for simple tasks, general models for
routine development, stronger models/effort for complex design, serious defects and
critical verification. Use currently supported options, not fixed model generations.
Default to direct execution; delegate only independent work with expected quality or
usage benefit, normally to one subagent, never nested. Do not delegate trivial
commands. Escalate model/effort only as needed. Do not introduce unverified automatic
routing/model switching; separate API costs or external routers require approval.

## Scope and approval

- Start from fresh integration; check relevant policy, implementation, dependencies,
  changes, parallel work, PR/CI and local work before editing. Use independent branches
  and focused PRs into integration. Never change `main`, commit directly to integration,
  discard local work, or interfere with another developer.
- Standing approval (2026-11-11) allows ordinary development PR merges after relevant
  regression checks and all applicable CI on the exact final head. Inspect the full diff
  for reversions and unrelated or conflicting changes. Immediately before merge verify
  final head, latest integration, conflicts, regression risk, protection/review gates.
  Mark verified drafts ready if eligible; merge through PR and verify integration/CI.
- Explicit approval is required for protected-target exceptions, actual CSV/source-data
  changes/deletion, new operational data or symbol/ETF activation, deployment, schedule
  or secret changes, substantial architecture changes, costs/paid services, interference
  with another developer, or merge with failed required checks or unresolved material
  risk. Existing China private-analysis approval also covers merges in that scope,
  deployment and activation. Protection/review gates always apply. Consolidate approvals
  and reuse prior approvals. Authorized recurring collection, read-only research and
  research candidate display may continue within scope. Never silently write actual
  market data or activate candidates.
- Follow [data operating policy](README.md#data-operating-policy) and linked provider,
  classification and Stage policies. Do not change Stage criteria or extrapolate
  market-specific policies without approval. The code repository is public: protect
  credentials, private snapshots and user identifiers in commits, logs, artifacts and
  external prompts. Data-rights uncertainty is not a sharing gate (owner, 2026-12-08).

## Execution, regression and resumption

- Complete implementation → focused checks → PR → applicable full CI → fixes/retests →
  merge → integration verification → authorized real-data/operating application →
  user-facing verification within the session when possible. Follow pending CI to
  completion; fix post-merge failures in scope. Record problem, change, dependent
  behavior, tests and unverified checks. Do not stop at PR creation when completion
  is possible.
- Preserve accepted behavior/design and shared UI state; use existing accepted
  requirements in project records for changes/migrations. Each bug fix needs an
  automated regression failing before and passing after, including adjacent shared
  behavior and relevant user sequences across reruns, page and mode changes.
  Distinguish environment failures from regressions; keep existing checks effective.
- After two failures with the same cause (including across sessions), compare
  alternatives; retry only with new evidence or a materially different approach.
  Keep mandatory checks and stop optional investigation when the requested outcome
  and required verification are complete.
- Preserve coherent commits. If interrupted, record final SHA, checks, remaining work
  and next step in existing branch/commit/PR records; report remote-save failures
  and unsaved work. Resume without repeating successful steps; no separate status
  document or handoff PR. Promise continuation only with an executing tool or
  authorized automation.
- Verify actual user outcomes using relevant saved data and approved operating paths.
  For policy-only work verify merged policy against implementation. Report code,
  final-head CI, merge, integration CI, saved data and hosted behavior separately,
  including unverified items. For coverage comparisons use the same snapshot date
  and criteria; distinguish US and total analyzable stocks, valid sector/ETF links,
  discovery features and Stage-2 research candidates. Distinguish stored, sufficient
  history, classified, research-ready and operationally activated counts; report no
  increase when none occurred.

## Production Sites deployment signal

After all changes are implemented, all related PRs are merged into
`data-validation-mvp`, and the applicable checks on the final integration
commit pass, Claude Code and Codex send one `deploy-ready <full integration SHA>`
signal when the task requires an authorized production Sites release. Post a new
top-level comment in [PR #399](https://github.com/wonbosong-arch/global-stage-radar/pull/399)
using an authenticated GitHub account with repository write access. Codex sends
the single line. Claude Code sends the same line with its automatic signature
if the client appends it. Follow the exact formats in the
[production release procedure](sites/README.md#production-worker-releases).
Keep intermediate merges, interrupted tasks, failed or unverified checks, and
work that needs no production release silent.

## Browser use

Use API/CLI/connectors → automated verification → internal AI browser. Isolated
browser automation is allowed. External browsers and user-device login sessions,
including via automation, require explicit prior approval; ask only if essential,
with reason, scope and alternatives. After one reasonable recovery attempt, report
the affected screen unverified and continue independent work. Ask the owner to
check directly only when essential.
