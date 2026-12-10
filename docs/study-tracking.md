# Study-candidate outcome tracking

GSR records each [study candidate](stage-analysis.md#leading-study-candidates)
stock when it first appears and follows its first closing breakout with a
simulated trade. The purpose is to test, outside GSR, whether company research
on these candidates selects better opportunities. The selection rule, Stage
criteria and collectors are unchanged; tracking only reads the published
snapshot. Implementation: [`sites/study_tracking.py`](../sites/study_tracking.py).

## Records

- **Scope**: stocks counted as study candidates by the published snapshot
  (`is_study_candidate`, after the market top-20% rule). ETFs are not tracked.
  A listing in both operating and research scope is one record (operating row first).
- **Base and opportunity**: one base is one listing (`asset_id`, e.g. `NAS:NVDA`)
  plus the week of the resistance high the engine reports (`study_peak_date`).
  `base_id` is `<asset_id>:<peak week>`; `opportunity_id` is `SO-` plus 12 hex
  digits of its SHA-256. Re-entering with the same peak week never adds a record.
  A different peak week is a new opportunity.
- **Fixed at selection**: selection time (snapshot `as_of`) and snapshot ID, data
  date (last saved daily close), resistance price (the peak week's traded high),
  that day's close, gap, 26-week return, Stage, market and sector benchmarks,
  logic version and source commit. Records are never deleted when a listing leaves
  the list. An earlier actual record of the same base replaces the selection fields
  while the evaluation is still open.
- **Logic version**: `study-v1` (PR #355), `study-v2` (#356), `study-v3` (#369),
  `study-v4` (#390), assigned by snapshot time against each merge time.
  `source_commit` identifies the exact code.

## Breakout and simulated trade

- Breakout: the first daily close strictly above the resistance after the
  selection data date. A close equal to it, or an intraday high alone, is not a
  breakout. Only the first breakout of a base is evaluated. `breakout_date` is
  the session date; `breakout_detected_at` is the UTC time GSR first saw it.
- Watch period (owner, 2026-12-10): an unbroken base is watched until the last
  session on or before the first selection data date + 91 calendar days
  (`watch_end_date`). Re-selection of the same base does not extend it, and
  leaving the list does not end it. A close above the resistance after that day
  is not a breakout; the base ends as `watch_expired` and the record is kept.
- An unbroken base is `superseded` when a newer base of the same listing is
  selected within its watch period before any closing breakout. Both end states
  stay closed. A breakout already recorded is never re-judged by the watch period.
- Entry is the breakout-day close. Stop: the first close at or below −7%
  (−7.00% included) exits at that close, so a larger closing loss is recorded as
  is. Intraday lows never exit. Maximum holding: the last session on or before
  the breakout date + 91 calendar days (13 weeks), from the venue calendar, so a
  holiday moves the exit to the prior session. No trailing stop, re-entry or costs.
  Same-close fills are a research assumption, not executions.
- Checkpoint returns (1, 4, 8, 13 weeks) use the close of the last session on
  or before breakout + 7·n days, without the stop. The 13-week value is the
  unstopped return. The stop-applied `final_return_pct` is the primary measure.
- Maximum gain, adverse move and drawdown use closes until the exit or the
  latest close; intraday high/low versions are separate fields (`*_high_pct`,
  `*_low_pct`). `reached_20pct_close` uses closes. Excess return subtracts the
  benchmark's close-to-close return over the same dates.
- Status: `not_broken`, `holding`, `stopped`, `expired` (13-week holding
  ended), `watch_expired` (no breakout in the watch period), `superseded`,
  `data_check`. The status counts always add up to the record count. An evaluation is complete when the trade has exited and the
  13-week checkpoint exists; it is then frozen. A later price revision that
  changes a confirmed exit sets `revision_conflict` instead of rewriting it.

## Data handling

- Prices are the saved daily closes in the published bundle; no other price
  source is used. Bars after the snapshot date are ignored.
- Corporate actions: when restated history changes the selection-day close,
  the resistance is scaled by the same factor. A one-day close ratio near 1/n
  or n (n = 2–20) marks `data_check` instead of a stop.
- A missing expected session, a missing selection-day close, more than five
  unsaved sessions (stale or delisted), or a series absent for seven days marks
  `data_check`. One record's error never stops the others.
- Repeated runs on the same snapshot change nothing except `updated_at`.

## Storage, refresh and lookup

- The ledger is one gzip JSON file in the owner-private Site store
  (`tracking-source/study_tracking.json.gz`), written with ETag conditions by the
  existing writer credentials. `python -m sites.study_tracking <bundle> --ledger
  <file> --csv <file>` runs locally and writes a flat CSV.
- [Publication workflow](../.github/workflows/sites_snapshot.yml): after each
  successful snapshot publication, which follows the market collections. A
  tracking failure leaves publication intact. Logs show counts only.
- Backfill: retained, actually published Site catalogs are read once in
  chronological order (resumable, up to 60 per run). Only rows that were study
  candidates then are registered (`registration_source: retained_snapshot`);
  nothing is reconstructed with the current rule. Generations without a
  published manifest are skipped.
- ChatGPT reads the ledger through the read-only MCP tool
  `study_candidate_tracking` (filters: query, opportunity ID, status, phase,
  selection and breakout date ranges; paged). Space links its research by
  `asset_id`, `opportunity_id` and dates; ratings and theses stay in Space.
