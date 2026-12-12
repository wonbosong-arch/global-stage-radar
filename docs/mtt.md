# Minervini Trend Template (MTT) in the screener

The Radar Sites screener (`스크리너`, formerly `Stage 2 후보`) judges individual
stocks against the Minervini Trend Template independently of the Weinstein
Stage. MTT never changes Stage labels, the confirmed/watch/study discovery
rules, study-candidate tracking, RS Rating confirmation, collectors or
schedules. Implementation: [`sites/mtt.py`](../sites/mtt.py) (owner request
2026-12-12, version `mtt-v1`).

## Conditions

Judged on the stock's latest completed daily bar `T` (the last saved daily
close of the published snapshot), using saved adjusted daily closes on or
before `T` only, in local currency.

| # | Condition | Formal | Relaxed |
| --- | --- | --- | --- |
| 1 | Close > 150-day and 200-day SMA | required | same |
| 2 | 150-day SMA > 200-day SMA | required | 150-day ≥ 97% of 200-day |
| 3 | 200-day SMA one-month change | > 0 | ≥ −1% |
| 4 | 50-day SMA > 150-day and 200-day SMA | required | same |
| 5 | Close > 50-day SMA | required | same |
| 6 | Close vs 52-week low | ≥ +25% | same |
| 7 | Close vs 52-week high | within −25% | same |
| 8 | GSR RS Rating | ≥ 70 | same |

- SMAs are simple averages of the last 50/150/200 saved daily closes ending at `T`.
- One-month change: the 200-day SMA at `T` against the 200-day SMA at the last
  saved session on or before `T` minus one calendar month (same day of month,
  clamped; at most 14 days earlier, as for RS Rating references).
- 52-week range: sessions after `T` minus 12 calendar months up to `T`, using
  the day's high and low (the close when a high or low is missing or does not
  contain the close).
- RS Rating: the confirmed [GSR RS Rating](rs-rating.md) of that listing on
  session `T` (actual daily records only; restored estimates are never used).
- Inequalities are strict where the table says `>`. Ratios are compared at 10
  decimal places so an exact boundary (for example exactly +25%) is not lost
  to floating-point noise.
- A formal pass is always a relaxed pass. The status is `formal`, `relaxed`
  (relaxed only), `none` or `pending`.

## Pending (판정 보류)

A missing input is a pending judgement, never a failure, and nothing is
substituted:

| Reason | Meaning |
| --- | --- |
| `stale_price` | The listing has no close for its market's latest completed session (`data_stale`). |
| `price_error` | No valid close on `T`, or RS Rating held the listing for a split-like price jump or a missing close. |
| `price_history` | Fewer than 200 closes at `T` or at the one-month reference, or less than 12 months of saved history. |
| `rs_history` | RS Rating held the listing for insufficient or stale reference history. |
| `rs_unconfirmed` | Session `T` is not a confirmed RS Rating session (held, missing, not yet processed) or the listing is not in it. |

Price conditions are still recorded while only the RS Rating is pending, so
the chart shows which of them are met; the verdict stays pending.

## New qualification (MTT 신규 충족)

`nf` / `nr`: met on `T` (formal / relaxed) and judged not met on the
listing's previous saved session (formal: `relaxed` or `none`; relaxed:
`none`). When the previous session is pending, the new flag is unknown and
not shown. This is separate from the Stage `신규 진입` flag, whose meaning is
unchanged.

## Universe and storage

- Stocks only (`asset_type_norm == stock`) of the RS Rating markets, excluding
  rows marked not broker-tradable; one row per listing with the operating row
  first, the same population rule as RS Rating. ETFs, crypto and pension ETFs
  have no MTT.
- The workflow step *Screen Minervini Trend Template* runs after *Record daily
  RS Rating* on the same published snapshot and writes the owner-private file
  `tracking-source/mtt_screen.json.gz` (per row: `d` base day, `s` status, `r`
  pending reason, `f` the eight formal results, `x` relaxed results of
  conditions 2 and 3, `nf`/`nr`, `v` values). Reruns on the same inputs write
  nothing. The public Actions log shows counts only.
- The Worker adds each result to its catalog row for the Site screener
  (`/api/catalog`). MCP tools keep the plain catalog. A result whose base day is
  older than the row's latest daily close (the step has not run yet for that
  snapshot) is shown as pending (`최신 일봉 판정 대기`). The browser never
  loads price histories to compute MTT.

## Screener

- `탐색 유형` gains `전체`: every Stage-menu asset with a saved chart (countries,
  commodities, sectors and stocks; pension ETFs stay in their own menu) without
  any candidate requirement. `돌파 확인`, `돌파 대기` and `스터디 후보` are unchanged.
- `MTT` filter: `MTT 전체` (no MTT condition), `MTT 완화 충족`, `MTT 정식 충족`.
  It is independent of the Stage filter and crosses discovery type, asset
  type, market, sector, Stage, `신규 진입만` and `관심 목록만`. Non-stock rows
  never match an MTT level. `MTT 신규 충족만` appears while a level is chosen.
  The level is kept in the URL (`mtt=`).
- While a level is chosen, the list adds an `MTT` column after Stage (`정식`,
  `완화`, `N` for new).
- Below the chart (screener only, stocks only): verdict, base day and RS
  Rating, then the eight conditions (`✓` met, `△` relaxed only, `✕` not met,
  `?` unknown; hover shows values). The 3×3 card shows the verdict line with
  the formal count.

## Pre-validation (2026-12-12)

Same snapshot (tracked data, `as_of` 2026-12-12 20:14 KST, US session
2026-12-11), RS Rating computed locally with the production code. Japan,
mainland China and Hong Kong stock prices are private and not available in
the development sandbox; their counts come from the first production run
(Actions log of the publication workflow). US: 2,328 stocks; formal 315,
relaxed 340 (25 relaxed only: 23 by condition 2, 8 by condition 3, some
both); not met 1,863; pending 125 (price history 122, RS history 1, stale
price 2). Overlap: confirmed 274/562 formal (293 relaxed), watch 2/2, study
34/49 (36 relaxed). By Stage (formal/relaxed): Stage 2 276/293, Stage 2- 9/11,
Stage 1+ 7/9, Stage 1/3 4/6, research hold 19/21, Stage 2A, 4, 4-, 4A 0.
Thresholds were not changed.
