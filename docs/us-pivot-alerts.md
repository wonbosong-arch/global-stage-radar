# US pivot-proximity Telegram alerts

During the US regular session GSR sends a Telegram message to the owner's
private chat when a starred US asset with a **confirmed** pivot first trades
just below that pivot. The alert is a research notice. It places no order and
never changes pivots, Stage rules or the collection schedule.

## Watched assets

- The owner's `관심 목록` assets on NAS, NYS or AMS (USD) that have a confirmed
  row in `favorite_levels` ([watchlist levels](watchlist-levels.md)). Automatic
  pivot candidates are never watched. Invited viewers' lists are not watched.
  Missing currency on one of these US venues is accepted; a known non-USD currency is excluded.
- An asset whose saved reference close no longer matches the saved daily close
  of its reference date (`재확인 필요`, a split or restated history) is excluded
  for the day. So is an asset whose live price is within 5% of an integer split
  ratio (2–20, either way) of the previous close.
- Changes to stars and confirmed pivots are picked up every two minutes.
- KIS allows 41 real-time registrations per app key. Above 41 assets the ones
  nearest to their pivot by the previous close are watched, and one Telegram
  notice per US date lists the assets left out.

## Alert rule

A valid trade is a KIS `HDFSCNT0` trade on the free US feed (`D` key, no delay)
marked regular session (`MTYP` 2; 1 is pre-market and 3 after-hours), dated today's New York session, inside the
session window of the [XNYS calendar](../automation/us_session.py), with Korean
and New York time fields naming the same instant, received before the close, with a
positive price and volume, and received within 30 seconds of its trade time.
Delayed, stale, pre-market and after-hours trades never alert.

The first valid trade with `pivot × 0.99 ≤ price < pivot` sends the alert. If
the price is already in the band when watching starts, the first valid trade
sends it. Reaching or breaking the pivot sends nothing. Each asset gets at most
one alert per US session date, including after restarts: the watcher claims
`pivot:<US date>:<asset>` in D1 `alert_log` before sending and marks it sent.
A failed send releases the claim so the next valid trade in the band retries;
a claim left unsent by a stopped watcher can be taken over after two minutes.

A rejected record never adds to today's turnover. A pre-market baseline must be
stamped before the open. Any rejected record inside regular hours (another
`MTYP`, delayed, future, conflicting or unreadable time, bad price) or a late
regular trade marks a gap. The sum of trades and the provider baseline count
only from a proven start: a volume reset at the first regular trade, or a
continuation of the pre-market volume. A stored minute needs an accepted trade of that asset within the
last two minutes; otherwise it stays missing.

## Reception diagnostics

While watching, annotations 1, 3, 5, 15, 30, 60 and 120 minutes into the
session and at the end of each run report aggregates only: frames, records,
unmatched records, accepted and refused subscriptions, and per phase (before,
during and after the session) the record and valid counts, symbols with any and
with valid data, `MTYP` values, rejection reasons (one record can have several),
receive-lag buckets and percentiles, and whether the Korean and New York time
fields name the same instant. `sample` covers AAPL, MSFT and NVDA, subscribed
on the same connection only while the watch list leaves room. `tape` gives, for
those three public symbols only, this run's accepted regular-session trade
count, summed volume, open, high, low, last, first and last cumulative volume and
breaks in the cumulative volume, to compare with an independent source after the
close. `complete` is true only with a proven start, a trade in the last minute
and no break. A run in which
less than half of the watched regular-session records pass warns that reception
is not verified. No symbol from the watch list, price, pivot or raw record is
logged.

Turnover stored for sessions before 2026-12-24 was collected with `MTYP` read
the wrong way round. It stays in D1 but is left out of both averages.

### `MTYP`

The comment in KIS's legacy sample (`legacy/Sample01/kis_ovrseastk_ws.py`)
reads `1` regular, `2` pre-market, `3` after-hours. The free US feed sent `1`
before the open, `2` in the regular session and `3` after hours on 2026-12-23,
matching the trade times of the exchange calendar. No current official
definition confirms this, and an independent price and volume comparison is
still open. The mapping is **provisional, based on observation**, until `tape`
has been compared after a regular session.

## Message

`[피벗 임박] RBRK | $99.42 / 피벗 $100.00 (0.58% 남음) | 전일 ATR (20) % 3.2% | 누적 $3,400만 · 같은 시점 평균 1.42배 · 하루 평균의 38% | 00:30 KST | GSR 차트`

- Remaining: (pivot − price) ÷ pivot × 100. Time: the trade time in KST.
- `GSR 차트` opens the asset in the `관심 목록` menu of the Site.
- Missing turnover or ATR never holds back the price alert.

### Previous-session ATR (20) %

The same Wilder ATR(20) as the watchlist table (`sites/worker/levels.js`),
from the asset's saved daily bars up to the previous completed regular session
÷ that session's close × 100. Bars dated today are never read, so the value is
fixed for the whole day. If the latest saved bar is not the previous XNYS
session, the history is shorter than 21 bars or the price basis differs, it
shows `미확인`.

### Turnover

Regular-session cumulative USD turnover, in this order:

1. The provider's cumulative value (`TAMT`), once the start of the regular
   session is identified (a reset at the first regular trade, or continuing from
   the last pre-market value, which is then subtracted) and the value agrees
   within 2% with the summed trades.
2. The sum of price × volume of regular trades, valid only while every trade's
   cumulative volume equals the previous one plus its volume (no missed trade).
3. Cumulative regular volume × the current price, marked `(추정)`.

If the start of the regular session is unknown (a watcher started after the
open with no saved start), the turnover is omitted.

- `하루 평균의 N%`: against the average regular-session total of the 50
  latest completed sessions stored by this watcher. Until 50 complete days are
  stored, close × volume of the saved daily bars is used and marked `(추정)`.
- `같은 시점 평균 N배`: against the average cumulative value at the same
  elapsed minute after the open over the 50 latest completed full-length
  sessions (early closes are skipped). Shown only when all 50 are stored.
- Any estimated input marks that comparison `(추정)`. Missing data omits it;
  nothing is extrapolated to the close.

The watcher stores each watched asset's cumulative turnover by elapsed minute
in D1 `pivot_turnover`, so the same-time comparison becomes available after
50 stored sessions.

## Operation

- [`us_pivot_alerts.yml`](../.github/workflows/us_pivot_alerts.yml) adds no
  schedule. The weekday Korea, Japan and China close runs, which the
  Cloudflare scheduler already dispatches, start it through `workflow_run`.
  Runs share one concurrency group and queue. A run waits until 30 minutes
  before the open and watches until one minute after the close. A run that
  reaches its 345-minute limit before the close, or fails, dispatches the next
  run (a failed run waits five minutes first). Holidays and runs after the close
  exit at once. Collection schedules, the Cloudflare scheduler and the KIS REST
  queue are unchanged.
- Settings: repository secrets `KIS_APP_KEY`, `KIS_APP_SECRET`,
  `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and the `radar-sites` environment's
  `RADAR_SITE_URL`, `RADAR_SITE_SERVICE_TOKEN` and `RADAR_INGEST_SECRET`. The
  real-time approval key is separate from the REST token used by collectors.
- The first run that has every setting sends one connection message.
- Logs and annotations carry counts only (the repository is public).
- Pull requests run the rule tests and a connection check without sending a
  message. Outside the watcher's hours it listens to the sample symbols for 90
  seconds and reports the same aggregates; it asks Telegram for the bot and chat.
- Worker endpoints `/api/ingest/pivot-alerts/{watch,claim,release,sent,turnover}`
  accept the writer credentials only.
