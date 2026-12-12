# GSR RS Rating (daily, per market)

GSR records a daily market-relative strength rating for every eligible stock,
for later use with the price chart. It is an IBD-style in-house formula
(`gsr-rs-v1`), **not** the official IBD Relative Strength Rating. It does not
change Stage, breakout-watch or study-candidate rules, collectors, schedules,
charts, lists, filters, sorting or MCP tools. Implementation:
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
  between the 12-month reference and `T`, i.e. a possible unadjusted split).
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
- **Truncated universe**: if a market's eligible universe falls below 90% of
  the last accepted one, new sessions are held (`universe_drop`) until the
  smaller universe has persisted 3 calendar days; then it is accepted as a
  normal removal. A market absent from a snapshot is skipped entirely.
- Normal additions and removals follow the snapshot's universe.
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
  only for a new formula version or confirmation rule.

## Storage

Owner-private Site store, path family of study tracking
(`tracking-source/`), gzip JSON per market `m` in `us`, `kr`, `jp`, `cn`, `hk`:

| File | Content |
| --- | --- |
| `rs_rating_<m>_actual.json.gz` | Actual sessions: status (`confirmed`, `held`, `missing`), reason, coverage, population ID and size, snapshot, source commit, confirmed time, and columnar member indices `i`, ratings `r`, weighted return % `w`, held reasons |
| `rs_rating_<m>_estimated.json.gz` | Restored sessions (`estimated`/`missing`), same columns |
| `rs_rating_<m>_populations.json.gz` | Population change history (added, removed with reason) for actual and estimated sessions |

Each record therefore carries listing ID, market, session, rating, weighted
return, population size and ID, formula version, status and record type.
`python -m sites.rs_rating <bundle> --dir <folder> --csv <file>` runs locally
and writes a flat CSV with these columns. One object may hold up to 16 MiB;
the run stops with an error above 15 MiB (about two years of US actual
records at the current universe), when files should be split by year.
