# AI-assisted development and integration

## Sources and roles

Use the latest `data-validation-mvp` as the GitHub source of truth. [README.md](README.md)
owns operating and collection policy and links to the provider and classification rules.
The latest explicit user approval governs intended changes. When approval is unclear,
record the specific discrepancy and continue independent work within existing authority.
Update canonical policy, affected implementation and checks together when an approved
policy changes. Task briefs supply task-specific scope and acceptance criteria.

Chat handles analysis, research, priorities, GitHub review and task briefs. For development,
use the owner-selected coding agent (Claude Code or Codex); explain any tool recommendation
and provide a standalone brief with the goal, repository and branch, relevant PR/SHA/CI and
completed work, limits and acceptance criteria. Automatic transfer and transfer-approval
prompts are prohibited unless the product requires the tool or the user explicitly requests it.
Work handles complex multi-step execution, external-service configuration and operating
verification when selected. Coding agents handle code, data pipelines, tests and PRs under
the same repository policy; switching agents does not expand permissions. Interpret `ㄱ`,
`계속` and `재개` as a status check and brief in Chat and as authorization to execute or
resume within scope in Work and the selected coding agent.

## Scope and approval

- Start from a fresh `data-validation-mvp`. Review current policy, implementation, affected
  dependencies, recent changes, parallel work and existing PR/CI before editing. Use an
  independent branch and focused PR into `data-validation-mvp`. Never change `main` or
  commit development changes directly to the integration branch.
- General development PRs may be merged under the user's standing approval (2026-11-11).
  Complete relevant regression checks and all applicable CI for the exact final PR head.
  Inspect the full diff for reversions, unrelated changes and interactions with ongoing work.
  Immediately before merging, check the PR head, latest integration head, conflict and
  regression risk, and all GitHub protection and review gates. Mark a verified draft ready
  if eligible, merge through the PR and verify the integration result and post-merge CI.
- Obtain explicit approval for protected-target exceptions, real CSV/source-data changes or
  deletion, new operational data or symbol/ETF activation, deployment, schedules or secrets
  changes, substantial architecture changes, additional costs or paid services, interference
  with another developer, or a proposed merge with a failed required check or unresolved
  material risk. The existing China private-analysis approval requirement applies to
  merging changes in that scope, as well as deployment and activation. GitHub review
  and protection gates always apply. Consolidate approval
  requests and reuse existing approvals. Authorized recurring collection, read-only
  research and research candidate display may continue within their approved scope.
  Development PRs may never silently write actual market data or activate candidates.
  See [data operating policy](README.md#data-operating-policy).

## Execution, regression and resumption

- Complete implementation, focused verification, PR, applicable full CI, in-scope
  failure fixes and retesting, merge, post-merge verification, authorized real-data and
  operational application, and user-facing verification in one session when possible.
  Follow pending CI through completion. Fix a failing post-merge check within approved
  scope when possible. Keep PRs focused and record the problem, intended change,
  dependent behavior, tests run and unverified checks.
- Preserve accepted behavior and design, including shared UI state, lists, charts, search,
  watchlists, selection, paging, scrolling, 3×3 and chart comparison. Reuse existing
  code, data and verification. Keep accepted UI requirements in existing project records
  and use them during shared UI changes or migrations. Each bug fix needs an automated
  regression that fails before and passes after, covering adjacent shared behavior.
  Test applicable user sequences through reruns, page and mode changes. Use
  behavior-level checks when feasible and distinguish test-environment failures from
  actual regressions. Keep existing checks effective.
- After two failures with the same cause, compare alternatives. Require new evidence
  or a materially changed approach before trying again. Count attempts across sessions.
  Keep mandatory verification and focus optional investigation on demonstrated value.
  Prioritize critical outages, security and confirmed data-integrity issues. Stop
  expanding scope once the requested outcome and required checks are complete.
- Use coherent commits and preserve recoverable work on the task branch as needed.
  If interrupted, use existing branch, commit and PR records for the final SHA, results,
  remaining work and next action. Resume from those records and avoid repeating
  successful steps. Report remote-save failures and any unsaved work. Use existing records in place of a separate
  progress file or handoff PR. Keep the session together unless interruption is necessary. Background continuation
  requires a running tool or authorized automation.
- Verify the actual user outcome using relevant stored data and approved operating
  paths. For policy-only changes, verify the merged documents against implementation.
  Report code, final-head CI, merge, integration CI, actual saved data and hosted
  behavior at the level verified. Keep published status and new coverage claims tied
  to observed evidence.

## Browser use

Use API, CLI and connected tools first, then automated verification, then the AI
environment's internal browser when needed. Browser CI and isolated automation
such as Playwright are permitted. External browsers and user-device login sessions
require explicit prior approval, including access through automation. Request that
approval only if the preceding options cannot complete an essential step and explain
the reason, scope and alternatives. After one reasonable recovery attempt for a
browser failure, continue independent work and report the affected screen as
unverified. Ask the user to check it directly only when essential.
