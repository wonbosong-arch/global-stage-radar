# GSR RS Rating (daily, per market)

GSR records a daily market-relative strength rating for every eligible stock,
for later use with the price chart. It is an IBD-style in-house formula
(`gsr-rs-v1`), **not** the official IBD Relative Strength Rating. It does not
change Stage, breakout-watch or study-candidate rules, collectors, schedules,
lists, filters, sorting or MCP tools. The chart overlay is described under
[Price chart overlay](#price-chart-overlay). Implementation:
[`sites/rs_rating.py`](../sites/rs_rating.py).

## Formula

- Prices: saved adjusted daily closes in the published Site snapshot, local
  currency, no FX. No other price source or API is used.
- For session `T`, reference closes are taken at `T` minus 3, 6, 9 and 12
  calendar months (same day of month, clamped to the month's last day).
- **Holiday / missing reference**: the reference is the last saved close on
  or before its target date. It must be at most 14 calendar days before the
  target (covers long exchange holidays); otherwise the listing is held as
  `stale_reference`. Prices after `T` are never read.
- Quarter returns `r1` (latest 3 months) … `r4` (9–12 months ago) are
  close-to-close between consecutive references. Weighted return =
  `0.4·r1 + 0.2·r2 + 0.2·r3 + 0.2·r4`.
- **Percentile → 1–99**: within one market and session, with `N` rated
  stocks and `below` = the number with a strictly lower weighted return,
  `rating = 1 + floor(98 · below / (N − 1))`. The lowest gets 1, the highest
  99. Weighted returns equal to 10 decimal places get the same rating.
- Only exchange sessions are rated (`exchange_calendars`: US XNYS, Korea XKRX,
  Japan XTKS, mainland XSHG for SHS and SZS, Hong Kong XHKG). Weekends and
  holidays have no record.

## Population

- Markets are independent: US (NAS, NYS, AMS), Korea (KRX), Japan (TSE),
  mainland China (SHS, SZS), Hong Kong (HKS).
- Members: all stock rows of the published snapshot (operating and research
  scopes), regardless of Stage, sector link or candidate status. ETFs, crypto
  and rows marked not broker-tradable are excluded. One listing (`asset_id`,
  e.g. `NAS:NVDA`) counts once, operating series first.
- Held listings (no rating that session, reason recorded):
  `insufficient_history` (no close on or before `T` − 12 months, e.g. a new
  listing), `missing_close` (no close on `T`), `stale_reference`, and
  `price_integrity` (a one-day close ratio within 1.5% of n or 1/n, n = 2–20,
  between the 12-month reference and `T`, i.e. a possible unadjusted split; a
  reviewed `price_move` event for that listing and session, backed by a company
  filing, marks a real move and exempts only that session of that listing),
  `history_unavailable` (the snapshot has no usable saved history because the
  shared validation rejected it, e.g. a trading-suspension gap; not counted as a
  collection failure) and `absent_from_snapshot` (a roster member the snapshot
  has no row for).
- A session needs at least 20 rated stocks.
- `population_id` = `<market>:<session>:<12 hex of SHA-256 of sorted members>`.

## Actual daily records

- After each published snapshot (step *Record daily RS Rating* in the
  [publication workflow](../.github/workflows/sites_snapshot.yml), after study
  tracking), every market session from the first actual session up to the
  latest saved close is processed. Logs show counts only.
- **Collection failure** (confirmation rule `gate-2`): the base is the latest
  earlier market session on which at least 90% of the rateable listings active
  within 14 days have a close. A session is confirmed only when at least 98% of
  the listings with a base-session close also have this session's close
  (continuity) and at least 90% of the active listings have it (breadth).
  Otherwise it is `held` (`collection_incomplete`) and retried on the next
  snapshot; once five later sessions exist it is closed as `missing` with the
  reason. A listing that stopped updating therefore holds only the session where
  it stopped; later sessions rank the rest and record it as `missing_close`,
  while a broad outage (breadth below 90%) keeps holding. `gate-1` (PR #397,
  first run only) required 98% of all active listings, which held Japan and
  mainland sessions with persistently stale listings.
- **Roster and membership periods**: each market keeps a roster in its actual
  file (`roster`, `roster_changes`). A listing has one or more periods
  (`from`, `until` = first session it is no longer a member, `source`,
  `closed_by`, `kind`); every period is kept, so include → exclude → re-include →
  exclude is fully traceable. A listing joins when it first appears in a snapshot
  (`from` = that snapshot date; the first run's listings have no start).
- **Verified removal** (a closed period needs one of):
  1. `listing_exclusions` in the saved US collection status files (listing
     ended or transferred, with effective date and source URL);
  2. a reviewed `exclude` event in
     [`data/rs_rating_universe_events.json`](../data/rs_rating_universe_events.json);
  3. the **verified member list** of the market's stock roster. The snapshot
     catalog carries it (`sources.universe_rosters`: TOPIX 500 plus the approved
     research stocks, CSI 800/HSCI buyable listings; listings only, no prices).
     A roster listing absent from the snapshot rows **and not on that list** is
     removed on the snapshot date. One that is still on the list is a collection
     gap and stays a member. The list's reference date or revision changing does
     not remove anything by itself. Without a verified list (US, or a roster that
     failed to load) the roster is kept as is.
- **Large change review**: if more than 10% of the roster would be removed at
  once, nothing is removed, the market is held and the change is recorded as
  `revision_pending` (revision, count, first seen). It clears when the rows
  return or the list restores the listings, or when a reviewed
  `accept_removals` event names that exact revision.
- **Re-inclusion**: a closed listing returns only through a verified inclusion —
  the verified list contains it again (when it had been closed by a list change) or
  a reviewed `include` event — starting a new period on that date. Reappearing in
  a snapshot never releases a verified exclusion, and an exclusion record older
  than a later verified inclusion is ignored.
- **Inclusion does not depend on price collection**: a verified new member (on the
  verified list) or re-inclusion enters the population from its effective date even
  when collection has no row or price for it that day. It counts as a member and is
  recorded as missing (`absent_from_snapshot`); confirmed scores and earlier
  populations are not changed, and the later arrival of its rows adds no second period.
- **No automatic acceptance**: a listing missing without a verified record stays
  a member, counted as missing and recorded as `absent_from_snapshot`. More than
  2% of the population absent holds the session (`universe_incomplete`). The earlier
  rule that accepted a universe more than 10% smaller after 3 days is withdrawn.
  Records written before periods existed are converted without loss.
- **Held sessions** are recomputed with the population of that session (the
  periods covering that date), not today's: listings added later are excluded,
  members removed later are included, re-included ones only from their new period. A market absent from a snapshot is skipped.
- Normal additions and verified removals follow the roster; a population change
  is derived from stored sessions and kept in the populations file.
- Confirmed and missing sessions are never recomputed or overwritten. Reruns on
  the same snapshot change nothing and write nothing.

## Restored history (estimate)

- On the first run each market's sessions before the first actual session are
  restored once from the current universe and its saved price history
  (`record_type: estimated_current_universe`), using only closes on or before
  each session. Past index membership is not available in saved data (retained
  Site catalogs cover only days and the collected universes were built from
  current lists), so survivorship bias is possible and early sessions can have
  much smaller populations where histories start later. Estimates are stored in
  a separate file and are never mixed with actual records. They are rebuilt
  only for a new formula version or confirmation rule, and are never deleted.
- **Quality metadata** for charts (`quality` in the estimated file and
  `estimated_quality` in the populations file): `basis: current_universe`,
  `membership_history: unavailable`, `survivorship_bias: true`, `eligible` (current
  eligible stocks), `population_complete_from` (first session with ≥90% of them),
  `first_ratio_pct`, and `ramps` (sessions where the population grew ≥10% and ≥20
  listings, cause `saved_history_start`). Each session stores `eligible`; the
  populations file adds `ratio_pct` and `ramp: true`. The US ramp from 185 listings
  (2026-08-17) to the full set by 2026-08-28 is not market change: 2,166 of 2,328
  US listings have their saved history starting in 2025-08, so they only reach the
  12 months needed in August 2026. Treat sessions before `population_complete_from`
  as not comparable with later ones.

## Storage

Owner-private Site store, path family of study tracking
(`tracking-source/`), gzip JSON per market `m` in `us`, `kr`, `jp`, `cn`, `hk`:

| File | Content |
| --- | --- |
| `rs_rating_<m>_actual.json.gz` | Actual sessions: status (`confirmed`, `held`, `missing`), reason, coverage, population ID and size, snapshot, source commit, confirmed time, eligible count, columnar member indices `i`, ratings `r`, weighted return % `w`, held reasons, and the roster with its change log |
| `rs_rating_<m>_estimated.json.gz` | Restored sessions (`estimated`/`missing`), same columns, plus `quality` |
| `rs_rating_<m>_populations.json.gz` | Population change history (added, removed with reason, `ratio_pct`, `ramp`) for actual and estimated sessions, `estimated_quality`, `roster_changes` and any `pending_revision` |

Each record therefore carries listing ID, market, session, rating, weighted
return, population size and ID, formula version, status and record type.
`python -m sites.rs_rating <bundle> --dir <folder> --csv <file>` runs locally
and writes a flat CSV with these columns. One object may hold up to 16 MiB;
the run stops with an error above 15 MiB (about two years of US actual
records at the current universe), when files should be split by year.

## Price chart overlay

The Site price chart of an individual stock (list, 3×3, search, favorites,
Stage 2 and study candidates) can show the stock's RS line. It is not offered
for ETFs, crypto assets, pension ETFs or the comparison view.

- **Toggle**: an `RS` switch beside the log switch with the same design; off by
  default; the choice is kept in this browser. Off hides the line and the right
  axis, and no RS request is made.
- **Axes**: left axis stays the price axis; the right axis is RS only, fixed 1-99
  and linear whatever the price scale; its labels (1, 25, 50, 75, 99) have no
  horizontal reference lines; the latest RS value is shown on the right axis.
  No separate panel; the chart height and layout are unchanged.
- **Values**: daily chart = that day's rating; weekly chart = the rating of the
  week's last trading day. Confirmed ratings are solid, restored estimates
  dashed. Days without a rating (collection gap, held or missing session) are not
  connected. The readout under the chart shows the value and its status at the
  crosshair (estimates also show the population ratio).
- **Early estimates**: estimated sessions before `quality.population_complete_from`
  (first session with at least 90% of the eligible population) are hidden. A
  market with no such date shows every estimate, each with its population ratio.
- **Data**: `GET /api/rs-rating?id=<chart id>` (signed-in users, same access as the
  price history) reads the existing private files of the stock's market and returns
  only that listing's series; the browser asks only for the selected stock while
  the switch is on and keeps the answer per listing. Nothing is collected or
  written for the chart; the formula and confirmed records are unchanged.

## Reviewed events file

[`data/rs_rating_universe_events.json`](../data/rs_rating_universe_events.json)
holds public facts with an `https` source: `exclude`/`include` (market, listing,
effective), `accept_removals` (market, revision, effective) and `price_move`
(listing, effective = session). Entries need a company filing or other reliable
source and are added through a reviewed PR. The first `price_move` entries
(2026-12-12): NAS:CORT 2025-12-31 (FDA complete response letter), NAS:GRAL
2026-02-20 (NHS-Galleri primary endpoint missed), NYS:PRIM 2026-05-06 (Q1 results and
guidance cut). They apply to sessions confirmed from then on; confirmed records and
the restored estimate are not rewritten.

## Known data gaps

- NYS:ARIS (Aris Mining) has no usable US history before 2026-02-19: it moved to
  the NYSE under the symbol ARIS on that date (formerly ARMN), and the saved rows
  before it are partly flat zero-volume placeholders. It is held as
  `stale_reference`/`insufficient_history` until 12 months exist (about 2027-02-19).
  Filling it from the former symbol would be a new source-data write and needs approval.
