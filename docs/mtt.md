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
- `MTT` filter: `MTT 미적용` (no MTT condition), `MTT 완화 충족`, `MTT 정식 충족`.
  It is independent of the Stage filter and crosses discovery type, asset
  type, market, sector, Stage and `신규`. Non-stock rows never match an
  MTT level. The level is kept in the URL (`mtt=`). The screener has no
  `관심 목록만` or `MTT 신규 충족만` checkbox (2026-12-12 simplification); a
  favorites flag never filters screener rows. The star and the favorites menu
  are unchanged.
- `RS` checkbox (13-week RS Line high; on by default for study candidates,
  off for the other discovery types until chosen): keeps stocks whose latest completed
  weekly bar's RS Line is the highest (ties included) of the 13 completed weekly
  bars ending with it. The RS Line is the chart's: stock close over the market
  benchmark close (`rsBenchmarks`, local currency) of the week's last saved
  trading day, compared unrounded. A week is completed once the benchmark has
  every session its exchange calendar lists for it; the forming week is never
  used. Fewer than 13 consecutive valid weeks, a stale price, a missing
  benchmark, an outdated result and non-stocks never match (unknown, not a
  failure). `sites/mtt.py` computes it per stock with the MTT step as result
  field `rh` (`d` week end, `h` true/false/null, `r` reason), so the list is
  filtered without loading charts. It crosses MTT, `신규`, Stage, market and
  discovery type; off leaves results and order unchanged. A choice made by the
  user applies to every discovery type and is kept in the URL (`rsHigh13=1`/`0`).
  RS Rating is not used. Only stocks can match, so other asset types appear
  only with `RS` off.
- The list has no MTT column. `RS Rating` follows `26주 수익률` and is reached
  by horizontal scroll (the default visible columns end at the 26-week
  return). It shows the confirmed RS Rating of the row's latest daily bar,
  carried by the MTT result; unconfirmed or unavailable is `—` (sorted last).
- Chart heading (screener, stocks only, whatever the MTT filter): an MTT badge
  beside the Stage badge, same size, shape and font, different colour:
  `MTT 정식`, `MTT 완화`, `MTT 미충족`, `MTT 보류` (hover: pending cause). A relaxed
  result names only the conditions that pass on the relaxed threshold alone:
  `완화: 정배열` (condition 2), `완화: 200일선 상승` (condition 3) or both; hover
  shows the values. Formal results show no condition. The same rule applies
  to the list chart and 3×3. No MTT base day, new-qualification text or
  condition list is shown; the chart footer keeps the price data date. New
  qualification (`nf`/`nr`) is still computed and stored.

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
