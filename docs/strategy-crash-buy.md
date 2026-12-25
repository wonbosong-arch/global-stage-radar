# Strategy menu: 폭락 매수

The owner asked for this rule in the `전략` menu on 2026-12-25 and chose the five steps the
same day. The rules below came from the owner's research session with that request. Korea only, on KOSPI daily closes. The
menu shows a rule state. It is not the owner's real position, sends no alert and places
no orders.

## Rules

- Peak: the highest close of the last 252 sessions, today included.
- A cycle starts on the first close at least 40% below the peak. That day's peak stays
  the reference for the cycle.
- Buy at the close of the first day that reaches each step below the reference: 20% of the
  account at 40%, then 10% each at 45%, 50%, 55% and 60%, within available cash. Steps
  passed on the same day are bought together. There is no stop, and at most 60% is bought.
- Two years after the first buy, on the first session from that date, sell all remaining
  index holdings at the close. Unreached steps are then dropped.
- After a cycle starts, the next one opens only after a new 252-session high close.
- Switching: when leading stocks are bought with KOSPI above its 100-day average and cash
  is short, sell only the missing amount of index, first the 폭락 매수 part and then the
  하락장 반등 part. The menu states this rule in words; it knows no account.

## Data

`data/korea_index_prices.csv` (`KOSPI`), the same file as
[하락장 반등](strategy-bear-rebound.md). The cycles are replayed from the first stored bar
after its first year, so a shorter history cannot show earlier cycles.

## Reference check

The research session supplied the cycles of 1997, 2000, 2003, 2008 and 2026 with their
reference peaks, step dates and closes. On 2026-12-25 these rules reproduced them all on
public daily bars used for that test only. The stored KIS series must be compared again
once it exists.
