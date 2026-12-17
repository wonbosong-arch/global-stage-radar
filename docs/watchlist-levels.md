# Watchlist ATR, pivot and structural stop

The `관심 목록` (favorites) menu of Radar Sites compares volatility, the distance
to a breakout pivot and the risk to a structural stop for starred assets only.
The screener, the full stock list and every other menu show none of these
columns or chart lines. The values are research aids. They never decide
whether a purchase is allowed and never change Stage, study-candidate or
breakout rules. The browser calculates them from the asset's saved daily bars,
so a favorite keeps them after it leaves the study candidates.

## Table columns

All three columns are right-aligned, show one value with one decimal and sort on
the unrounded value. Missing values always sort last.

| Column | Value |
| --- | --- |
| `ATR (20) %` | Wilder ATR(20) of the latest completed daily bar ÷ that close × 100 |
| `피벗까지` | Below the pivot: (pivot ÷ reference close − 1) × 100, such as `+3.8%`. Equal: `피벗 도달`. Above: `돌파 후 +x.x%` from (reference close ÷ pivot − 1) × 100 |
| `피벗 진입 위험` | (structural stop ÷ pivot − 1) × 100, such as `−9.8%` |

The reference close is the latest completed daily close (`기준가`, dated in
the detail). Intraday prices never change these values. `돌파 후` describes the
price relation only and does not change any breakout confirmation. The first
click on `피벗까지` lists assets below or at the pivot from nearest, then those
above it, then `미형성`. A risk beyond 8% in absolute value is highlighted with
an accessible note. Exactly 8% is not highlighted.

ATR uses true ranges from the second bar (high−low, |high−previous close| and
|low−previous close|), starts from the simple mean of the first 20 ranges and
then applies ATR = (previous ATR × 19 + true range) ÷ 20. Fewer than 21 bars
leave ATR missing, never 0%.

## Detail and chart

A separate toggle beside the star opens the detail. The name still opens the
chart. The detail shows the pivot and stop prices with their type and source
bar dates, the reference close, the stop distance from the reference close
((stop ÷ reference close − 1) × 100), the pivot −8% reference line (pivot ×
0.92, not a purchase or order price), ATR, the selection reason and whether
the values are an automatic candidate or confirmed. The daily chart in this
menu draws the pivot (teal) and stop (orange). Automatic candidates are
dashed and confirmed values solid.

## Automatic candidates

Only completed daily bars up to the asset's latest saved close are used. A
candidate is shown from its `확인일`, the bar that completed the evidence;
it is never shown as if it had existed before.

1. **Base top.** A pivot high (higher than the 5 previous highs and not
   exceeded by the 5 following highs) within the latest 250 sessions,
   followed by at least 15 sessions with no higher high. The base is 8–50%
   deep and its right side has recovered at least half of the depth. The
   highest qualifying top wins. A base of valid depth that has not yet
   recovered stops the search (`미형성`), so a lower high inside it is treated
   as short-term resistance, not as the pivot. A top more than 50% above its
   low gives way to a lower base. A first higher high keeps the pivot for 10
   sessions (`돌파 후`), after which it no longer applies. A study candidate's
   resistance is reused when a daily high in its swing week matches it.
2. **Handle or short contraction.** Inside that base and after its low, the
   latest pivot high below the top, at least 85% of it and in the upper half
   of the base, followed by a 3–12% pullback whose low also stays in the
   upper half. When one exists it becomes the pivot.
3. **Structural stop.** For a handle, the handle low. Otherwise the last
   meaningful pullback low on the right side of the base: lower than the
   previous five lows, at least 3% below the highest high of the previous 10
   sessions, followed by at least two sessions and not undercut since (the
   base low itself qualifies). Without such a low, the stop is `미형성` and no
   risk is calculated. Without a pivot, every related value is empty.

The saved HNGE prices on 2026-12-16 reproduce the reference case: base top
126.40 (2026-11-11), pullback low 114.02 (2026-12-14), close 121.73, giving
`+3.8%`, a stop distance of −6.3%, a risk of −9.8% and a reference line of
116.29. For CareDx the 2026-12-02 short-term high (88.22) is not mistaken for
the 2026-10-30 base top (90.87).

## Confirmation and storage

The owner or an invited viewer can edit, confirm or return to the automatic
candidate in the detail. D1 table `favorite_levels` stores one row per
account and asset with the same Sites identity key as favorites, so another
account never reads it. A confirmed row keeps its prices across new daily bars,
data refreshes, reloads and removing and re-adding the star. A newer automatic
candidate is shown separately and never overwrites it. The row also stores the
reference date and close at confirmation. If the saved close of that date later
differs by more than 0.5% (a split or restated history), the menu shows
`재확인 필요` instead of comparing with the current price.
