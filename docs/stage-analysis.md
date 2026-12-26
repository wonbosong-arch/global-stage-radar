# Weekly Stage Analysis

The public [Stage Analysis Screener definitions](https://www.stageanalysis.net/blog/1248342/stan-weinsteins-stages-now-available-in-stage-analysis-screener)
provide the 11 labels. Radar adds a twelfth, Stage 1+, described below. Its [weeks-in-Stage description](https://www.stageanalysis.net/blog/1266025/video-five-new-filters-added-to-the-stage-analysis-screener-17-february-2025)
counts from the latest 2A or 4A. Global Stage Radar uses the following public
implementation details for the price tests.

- The 30-week SMA and its four-week percentage change define the trend. Above
  the SMA with a slope greater than +0.5% supplies upward evidence. Below it
  with a slope less than −0.5% supplies downward evidence. The remaining
  observations are Stage 1/3 once the price history is adequate.
- The engine keeps the last observed direction during Stage 1/3. A switch
  requires directional evidence and a close beyond the preceding 15 completed
  weeks' highest high or lowest low. That week is 2A or 4A. Without a break
  the old direction stays in memory. A resumption in that direction keeps the
  original start date if known. After a remembered Stage 4, a valid prior
  high replaces the 15-week high for 2A (see
  [Stage 1+ and valid prior highs](#stage-1-and-valid-prior-highs)). The
  4A test is unchanged.
- The 10-week SMA supplies the minus suffix for a close below it in Stage 2
  or above it in Stage 4. A reversal week has priority over the minus suffix.
  The confirmed reversal week counts as week 1 and 39 is the first B week.
  A trend already present at the start of usable history has unknown age.
  A missing expected weekly bar resets the price history used for Stage.
  A verified full exchange holiday preserves the observed trend history.
- Every market shares one target week, decided from a single instant
  (`trading_calendar.weekly_as_of`). The target moves on when the last exchange
  has closed its actual final session of that week, from the exchange calendars:
  early closes, Friday holidays and daylight saving included. A normal week
  turns after the New York close (Saturday 06:05 KST, 05:05 in summer), a week
  whose last trading day is Thursday turns earlier. There is no fixed hour.
- The target week is only allowed at that point. A series completes it when the
  real close of its own exchange's last session is saved; the collectors store a
  session only after its close. Until then the series stays on the prior week and
  is held. A passed date, an intraday bar or a repeated quote without trading
  does not complete a week. The bar keeps the Friday label as its common ID; the
  daily series keeps the actual last session.
- A confirmed breakout (`stage2_candidate`, its new-entry and RS flags) needs the
  series' own weekly bar on the target week; a recent daily bar is not enough. The
  Stage label and chart stay. An exchange closed all week keeps its previous one.
- `coverage.completed_weeks` reports each stock market against its expected
  roster, also when that market was not collected at all: stocks on the week,
  stale closes, no usable history (not collected, or withheld by an identity or
  price review), histories too short for a Stage (not missing data), and market or sector benchmarks behind. `held` (no roster, a missing
  market benchmark, or less than half the roster) means candidates are not
  judged, never zero. `partial` names the gaps. Every menu shows either state
  next to the completed week, also when its list is not empty.
- `exchange_calendars` lists Shanghai holidays only through its latest listed
  year. `trading_calendar.SHANGHAI_HOLIDAYS` adds the next year from the SSE
  notice; add the following year when the exchange publishes it (December).
- Existing asset freshness checks can withhold a Stage. Existing benchmark
  freshness, alignment and outperformance conditions govern candidates. A new
  entry requires 2A on the latest completed week and valid current and prior
  weeks for the alert. Relative-strength qualification changes are recorded
  independently and require two observed benchmark comparisons. Volume remains
  contextual.

## Stage 1+ and valid prior highs

Owner request, 2026-12-12. Stage 1+ separates an advance that has turned
up after a decline but still trades below the high of its first post-decline
rally. All tests use completed weekly bars and only data available by that
week; the forming week never counts.

**Valid prior high.** While the remembered direction is Stage 4, every
completed bar whose close is above its own 30-week SMA is a candidate. Its
high is the resistance. It becomes valid once the three following completed
bars all have highs at or below it, so it is known three weeks after the
peak. Tracking starts in the week the Stage 4 direction is first remembered
(the 4A week or the first downtrend observation) and only bars from then on
count.

- **Raising (갱신).** A later valid high that is higher replaces the line.
  A lower rebound high never lowers it. An intraday high above the line
  with a close at or below it is not a breakout; that higher bar replaces
  the line only after its own three lower bars and only if it closed above
  its 30-week SMA. Until then the old line still governs 2A.
- **Keeping.** A close below the 30-week SMA, a declining SMA, or elapsed
  time do not remove the line.
- **Reset (초기화).** The line's preceding low is the lowest weekly low from
  the start of tracking through the peak week. A completed close below that
  low in a downtrend week (close below a 30-week SMA whose four-week change
  is below −0.5%) clears the line and its pending state. Tracking restarts
  with the next week. Before any line exists, the same test uses the lowest
  low since tracking started.
- **Leaving Stage 4 memory.** A 2A clears the line. A missing expected
  week restarts the price history and the line with it.

**Stage 1+.** The remembered direction is Stage 4, a valid prior high
exists, the completed close is above the 30-week SMA, the SMA's four-week
change exceeds +0.5%, and the close is at or below the line. Stage 1+ has
no week count, is not an advancing Stage, and never enters Stage 2 counts,
confirmed candidates, dashboard Stage 2 shares or new-entry alerts.

**Stage 2A.** With a valid prior high, 2A requires a completed close above
the line plus the unchanged trend test (close above a 30-week SMA rising
more than 0.5% over four weeks). Without one, the existing 15-week highest
high applies. Weeks in Stage count from the 2A week.

**Breakout pending (돌파 보류).** A completed close above the line while the
trend test fails is pending. The line does not move while closes stay above
it, even if the pending bars set higher valid highs. The first later week
with a close still above the line and a passing trend test is 2A. A close
back at or below the line ends the pending state; the highest valid high
set during it then replaces the line if it is higher (a failed breakout).
The Sites breakout watch reports pending weeks as `breakout_pending`, not as
a watch.

**Linked features.** Market, sector and stock lists show and filter
Stage 1+. The breakout watch evaluates Stage 1/3 and Stage 1+ assets with a
remembered Stage 4 and uses the same line as 2A. Its distance, three-week
base, range, SMA, relative-strength, return-rank and forming-week rules are
unchanged. Study discovery, the 4A test and Stage 2B/4B are unchanged, but
a 2A that occurs at a different week can change the remembered direction
used later, so some later Stage 1/3 versus Stage 4 labels follow it.

## Stocks without a linked sector ETF

This rule applies to every market's individual stocks through the shared engine
(owner decision 2026-12-10). A stock with a linked sector ETF keeps both the
market and sector relative-strength conditions. A stock with no linked sector
ETF (blank assignment) uses only its market ETF's relative strength for Stage,
confirmed candidates, breakout watch and study candidates. Its sector and
sector relative strength stay unknown (`rs_basis = market_only`), and the
market ETF is never registered as its sector ETF. Linking a valid sector ETF
later restores the market-and-sector rule automatically.

The fallback never covers a data problem. A missing or stale market ETF keeps
the existing hold. An assigned sector ETF whose prices are missing, stale or
misaligned, or whose metadata does not validate, also keeps the hold. Price,
moving-average, breakout and return-rank criteria are unchanged; market-only
stocks join the market's top-fifth 26-week return ranking like any other
Stage-ready stock. Operating-universe activation still requires a sector ETF.
The Sites snapshot reports `stock_discovery_by_market` as `[previous rule,
current]` counts from the same inputs, and `linked_stock_changes` for linked
stocks (only rank-driven discovery changes are expected).

The four-week slope, flat thresholds and prior-range tests were adapted from
[ARCStage at b5fe2402](https://github.com/himaghnamedhi/ARCStage/blob/b5fe2402c8549e02b1f8164a08313780ee9da0b8/ARCStage.pine).
ARCStage applies its prior-range test to the end of a contraction. Radar uses
the same prior range for transitions with an observed opposite trend. The
published Screener labels and these local price rules define the Radar results.

## Stage 2A breakout watch

Radar Sites offers a breakout watch alongside the existing confirmed candidate
screen. A watch starts from Stage 1/3 or Stage 1+ with a remembered downward
trend. The expected breakout price is the valid prior high when one exists
(see [Stage 1+](#stage-1-and-valid-prior-highs)), otherwise the highest high
of the latest 15 completed weeks.
It becomes the existing engine's prior resistance for the next completed week.
The table measures the distance from the latest completed weekly close to
that price. Stage 2A still requires a completed close above resistance and the
existing upward trend test.

The resistance bar is the first completed week that set that 15-week high.
At least three completed weeks must follow it, and every one of their highs
must stay at or below the line. A missing expected week restarts the count,
and the forming week never counts. A completed weekly high above the
previous resistance marks the watch as already broken, even when the close
fell back. The higher wick then becomes the next resistance and needs its
own three-week base. Repeated new highs therefore never qualify, while
successive gains that stay below an established line can.

The initial watch range is 0–5%. The latest eight weeks' high/low range can
span at most 20%, the close must be at least 95% of the 30-week average, and
the average's four-week slope must be at least −0.5%. Where required, the
26-week market and sector return differences must each be positive or have
improved from four weeks earlier. For stocks, a sector trailing the market
requires the stock to outperform its sector. Volume stays in the snapshot as
context. Freshness, price validation and research eligibility still apply.

Individual stocks must also rank in the market's top 20% by 26-week return,
using the same ranking as study candidates below. Countries, commodities and
sectors are not ranked.

The snapshot distinguishes neutral formations after an uptrend, established
advances or highs already above resistance, a base shorter than three weeks,
stocks outside the market leaders, stale data and insufficient evidence. Any
saved daily high above the expected level in the forming week also removes
the watch, even if the price later fell back. The confirmed Stage and its
Stage 2A breakout continue to use completed weekly closes only. Both
the list and the 3×3 charts support the same filters and favorites. The chart
marks the expected price in the asset's quote currency.

The initial saved-data replay used the latest 104 observed weeks per chart
as of 2026-12-04 19:00 KST, covering 106 operating assets and a deterministic
sample of 120 eligible US research stocks. A watch appeared 1–4 weeks before
22 of 63 Stage 2A transitions (34.9%). The counts at each exact lead were
15, 13, 9 and 13, respectively, with overlapping detections. Of 187 watch
weeks with four subsequent bars, 138 (73.8%) had no Stage 2A within four
weeks and 91 (48.7%) never closed above the original watched price in that
window. Common misses were prices remaining below resistance and closes above
the original level without a Stage 2A transition.

The replay used only completed bars and aligned benchmark returns available
at the signal week. Its sample uses today's approved mappings and surviving
histories. It does not reconstruct historical membership or test private
Japan, China or Hong Kong histories. The corresponding local snapshot found
31 watches. Review of WEC, ES, IDA and RMD covered both near tests of
resistance and candidates near the 5% boundary.

## Leading study candidates

In Radar Sites, choose `스터디 후보` in the screener menu (`스크리너`, formerly
`Stage 2 후보`). The asset-type filter works across all discovery modes,
including `전체` (no candidate requirement). The screener's independent
[MTT filter](mtt.md) does not change any rule on this page. Each mode defaults
to descending 26-week return in both list and 3×3 views. Column headers
allow manual sorting. The list shows the percentage distance from the last
completed weekly close, and the chart marks the expected breakout price.

A swing starts with a new 10-week high after a rise of at least 15% from the
12-week low. Over the preceding six completed bars, require a close above
the prior 10-week high or a reclaim of the 30-week SMA. A high becomes usable
after two subsequent bars fail to exceed it. Use the highest unresolved
qualified swing. Any completed weekly high above that swing breaks it, even
when the close fell back. The breaking bar can then form the next swing,
which must earn its own base. A missing expected week clears the carried
swings. After 40 weeks, a swing can give way once eight successive closes
have all remained below 80% of the swing price.

Wait for at least three completed weekly bars after the swing bar, all with
highs at or below it, and for at least a 6% closing pullback. The target can be up to 10% above the current close for every
asset type. Price must be
within 3% below the 30-week SMA or above it. The four-week SMA slope must be
at least −1.5%, with a nonnegative or improving slope or a reclaim within
three bars. Look for a close at least 5% above the lowest eight-week close
and within 5% of the highest four-week close. For comparisons required by
the asset's Stage input path, the aligned 26-week return difference must
be positive or improve from four or eight weeks earlier. Market ETF proxies
and self-benchmarks keep their own-trend exceptions, and the private
China/Hong Kong adjusted-price path uses its existing price rule. Volume
remains available for context.

Individual stocks must also rank in the top 20% by the existing completed
26-week return within their market. Rank the full Stage-ready stock universe
with valid returns and fresh data before applying the study signal or view
filters. Count a listing once and prefer the operating row when both scopes
are eligible. Take the first fifth rounded up to a whole listing, breaking
ties by exchange and ticker. The 5% breakout watch reuses the same ranking.
Breakout confirmation keeps its existing eligibility.

The rule can qualify during an advancing Stage, a consolidation or a
recovery. It continues to use the existing validated prices, research
eligibility and freshness gates. Any saved daily high above the target in
the forming week withholds the current study row, even if the price later
fell back. Forming-week sessions never change the completed-week entry
comparison. Favorite registrations use the same asset ID in every discovery mode.

### New entries in Radar Sites

The same checkbox (screener label `신규`, pension menu `신규 진입만`) applies to confirmation, breakout watch and
study discovery in list and 3×3. Confirmation keeps the existing Stage 2A
entry rule. Breakout watch requires the latest completed week to qualify and
the immediately preceding week to have been observable and to have failed the
same rule.

Study candidates are judged per base, the same identity as the
[study tracking](study-tracking.md) ledger: listing ID plus the week of the
resistance high (`study_peak_date`). A price restatement, a split or the
resistance distance becoming satisfied again never creates a new base; only
the engine's swing rule does. The screener uses the separate display field
`study_entry`. The stored `study_new_entry` flag, the search API filter, the
tracking ledger and the company-analysis automation keep their meaning.

- `new` (shown by `신규`): the base qualifies in the latest completed
  week, and no earlier completed week of the same base was a candidate. The
  previous week must be observable and not a candidate of this base. A new
  base of an old listing is new.
- `reentry` (badge `재진입` beside the chart's Stage, excluded by `신규`): the same base was a
  candidate earlier, the previous completed week was an observable
  non-candidate, and it qualifies again.
- `continued`: the same base qualified in both of the last two completed
  weeks. It is neither new nor a re-entry.
- No value: the previous week or any week of the base's history is not
  observable (stale, missing, insufficient history or unobserved RS lookback),
  or the weekly replay disagrees with the published completed weeks. Such a row
  is never called new.

The two latest completed weeks use the published completed-week replays. Earlier
weeks of the base come from one weekly replay of the same engine rule and the same
top-fifth market ranking on the saved bars. A forming week, a mid-week
provisional result or a re-publication never changes the field.

The snapshot evaluates each week with saved observations through its market
close. The study distance and market-wide 26-week stock ranking are evaluated
at both closes, before any view filters. Missing required data or an
incomplete previous week withholds the entry. Re-publishing or adding
sessions from a forming week does not advance the comparison. The existing
freshness and saved-daily-close rules still govern which candidates appear.
The publication totals count the candidates visible in each mode before any
user filters.

### Replay protocol

Run `PYTHONPATH=. python sites/study_replay.py /path/to/private/bundle`
against an existing Sites snapshot to replay completed bars. The signal uses
only price and relative strength observed by that week. The outcome is the
first subsequent weekly close above the original target. Observed weeks
sharing the same asset and swing are one episode, including detections
after an interruption in the signal. A gap in expected weekly prices ends
the follow-up. The 4- and 8-week denominators require the full respective
observation windows. The replay ranks the surviving analysis-ready stocks by
market and completed week using current membership and mappings. It also
reports the median 13-week close return and median maximum gain from the
breakout close. The maximum gain uses the highest subsequent weekly high in
those 13 weeks. Both measures require an observed close at week 13.
`--legacy` replays the earlier 20% gap rule without stock ranking.

The original rule's saved-input comparison used integration commit `c2c46e3` and a
2026-12-05 19:00 KST analysis date. PCOR appeared on all four weeks from
October 9 through October 30 against $64.79. The initial gap was 15.26%
and the November 6 weekly breakout came four weeks later. The second RVTY
formation retained the January 23 adjusted high of $118.0807. It first
qualified May 8, qualified again on May 29, and appeared on six weeks from
June 19 through August 7. Relative strength withheld July 17 and 24. The
August 14 intraday high exceeded the line, and the first weekly close above
it came August 21, 15 weeks after the first signal. The first RVTY formation
remains unverified on the 30-week basis. The earliest retained daily series
in the current and historical Git price files starts August 20, 2025.

The independent replay excluded PCOR and RVTY. It used the tracked inputs
without the protected Japan stock and private China/Hong Kong histories.

| Asset type | Assets | Weekly detections | Distinct episodes |
| --- | ---: | ---: | ---: |
| Markets and commodities | 39 | 624 | 103 |
| Sectors | 72 | 821 | 151 |
| Stocks | 2,032 | 9,756 | 2,564 |
| Total | 2,143 | 11,201 | 2,818 |

A signal appeared for 1,777 assets. Of the 2,818 episodes, 2,148 repeated
and 1,296 resurfaced after a pause. The original level broke within four
weeks in 811 of 2,562 observable episodes (31.7%) and within eight weeks
in 1,022 of 2,266 (45.1%). The 1,621 episodes with a subsequent observed
breakout had a median lead of four weeks. Independent examples include
VRTX on June 19 (2 weeks), GLD on November 14, 2025 (6 weeks), and XLK on
August 7 (8 weeks). GLD's separate February 20, 2026 signal remained below
its target through the saved cutoff.

Among 312 qualified swings with an observed breakout and no preceding
study signal, the last observed block was weak price/average structure
for 176, weak relative strength for 82, distance for 46, and a declining
price/average structure for 8. Of the 1,244 observed episodes without a
breakout by eight weeks, 623 had a weekly close at least 10% below the
first signal close. The other 621 stayed below the target without that
decline. The same-input snapshot comparison checked all existing fields
for 2,471 assets, including Stage, confirmed candidates and breakout watches.

## ARCStage attribution

```text
MIT License

Copyright (c) 2026 Himaghna Medhi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Saved-data verification

Both runs used commit `205f273402463c82335ed35697202c90f5516a94` for source
data and a cutoff of 2026-12-02 19:00 KST. The local catalog included 106
operating assets, 2,325 US research assets, 8 Japan research rows and 33
China/Hong Kong placeholder rows. This local comparison used the tracked
inputs. The hosted workflow also uses protected China, Hong Kong and Japan
histories.

| Legacy label | Rows | Weekly label | Rows |
| --- | ---: | --- | ---: |
| Stage 2 candidate | 735 | Stage 2A | 19 |
| Stage 2A watch | 174 | Stage 2 | 528 |
| Neutral | 489 | Stage 2- | 141 |
| Downtrend watch | 735 | Stage 2B | 4 |
| Held | 339 | Stage 2B- | 4 |
| | | Stage 1/3 | 854 |
| | | Stage 4A | 4 |
| | | Stage 4 | 443 |
| | | Stage 4- | 132 |
| | | Stage 4B | 3 |
| | | Stage 4B- | 1 |
| | | Held | 339 |
| Total | 2,472 | Total | 2,472 |

Of the 174 legacy 2A watches, 90 became Stage 1/3, 56 became Stage 2,
26 became Stage 2- and 2 met the reversal rule for Stage 2A. The new
RS-qualified screens contain 607 local rows. Candidate count is a coverage
measure. The chart review covered 30 histories, prioritizing legacy 2A
watches and checking base breakouts, established uptrends, pullbacks, tops
and resumptions, breakdowns, stale data and short history.
