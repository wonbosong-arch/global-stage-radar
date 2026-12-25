# Strategy menu: 하락장 반등

The `전략` menu shows rule strategies; `strategy_bear_rebound.strategy_views` returns one
entry per strategy. The first is 「하락장 반등」; the second, [「폭락 매수」](strategy-crash-buy.md), has its own note. The owner chose the menu and strategy
names (2026-12-25). The rules below came from the owner's research session and were
handed to this project with that request. The menu shows a rule state computed from
index closes. It is not the owner's real position and places no orders.

## Rules: 한국

Target: KOSPI 200. Only the 150-day line uses KOSPI.
Signals are judged on the close and traded at the next session's open.

- Buy only when the close is at least 20% below the highest close of the last 252 sessions.
  One position at a time; other signals are ignored while holding.
- Weight from the signal close: 25% of the account for a 20-40% drawdown, 40% from 40%.
  It is not changed afterwards.
- 이격도: close at least 10% below the 20-day average. Sell after the close has been
  above the average once and then ends below it two days in a row. Stop -8%.
- 20일선 돌파: previous close at or below the 20-day average, close above it, volume above
  the previous 50-session average. Sell after two closes below the average. Stop -7%.
- 신저가 멈춤: the lowest close of the last 60 sessions is at least 20 sessions old, and
  KOSPI is above its 150-day average. The other two entries have no 150-day condition. Sell on a close below the
  lowest close of the previous 20 sessions. Stop -8%.
- Stops compare the close with the buy price. The sale day's close opens no new
  position. Same-day signals follow the order above.

The owner removed the earlier follow-through-day (FTD) alternative on 2026-12-25.
Weights were left unchanged.

One-way cost in the trade returns is 0.15%.

## Rules: 미국

The owner asked for the US market on 2026-12-25. It applies the same judging and trading
times to SPY, with these differences. Korea and the US are separate rule states.

- Buy from 15% below the 252-session high close. The weight is always 40%.
- 이격도 uses the 30-day average: close at least 10% below it. After one close above it,
  three closes in a row below it sell. Stop -8%.
- No 20일선 돌파 entry. 이격도 comes first when both signal.
- 신저가 멈춤 reads SPY's own 150-day average. Its exit and stop match Korea.
- Prices are not dividend adjusted.

## Data and publication

`refresh_korea_index_prices.py` stores KIS daily bars for KOSPI (`0001`) and KOSPI 200
(`2001`) in `data/korea_index_prices.csv`. It runs inside the Korea close collection
and backfills on the first run. A failure there leaves the saved file and the ETF
closes unchanged. The snapshot publishes the result as `strategies` in the catalog.
`refresh_us_strategy_prices.py` stores SPY bars (KIS `MODP=0`, from 2007) in
`data/us_strategy_prices.csv`, inside the 07:00 KST operating collection.
The state is replayed from the first stored bar, because the position state
carries over. No trade starts in the first year of the file.

## Reference check

The research session supplied 24 KOSPI 200 trades from 2008 to 2026-12-10 (the last one
still open). On 2026-12-25 these rules reproduced all of them, including dates, weights,
prices and returns, from public daily bars used for that test only. The stored KIS
series must be compared again once it exists.

For the US, the session supplied 24 SPY trades from 1998, computed on Yahoo daily bars.
On 2026-12-25 these rules reproduced all 24 on those bars, and the 17 from 2008 also
when the history starts in 2007. KIS history starts in 2007 and its unadjusted prices
before late 2012 are not fully raw, so compare the stored series again once it exists.
