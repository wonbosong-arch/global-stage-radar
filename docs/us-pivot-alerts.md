# US pivot-proximity Telegram alerts

During the US regular session GSR sends a Telegram message to the owner's
private chat when a starred US asset with a **confirmed** pivot first trades
just below that pivot, or opens at or above it. An alert raised at the open is
followed by volume updates. The alert is a research notice. It places no order and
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
sends it. Reaching or breaking the pivot during the session sends nothing; the
only exception is the gap alert below. Each asset gets at most one of these two
alerts per US session date, including after restarts: the watcher claims
`pivot:<US date>:<asset>` in D1 `alert_log` before sending and marks it sent.
A failed send releases the claim so the next valid trade in the band retries;
a claim left unsent by a stopped watcher can be taken over after two minutes.

Before **every** send attempt, including each retry after a Telegram 429, 5xx or
network error, the watcher reads the confirmed pivots again and checks the latest
accepted trade: at most 30 seconds old, inside the regular session and the send
window, the same pivot (value and confirmation time) and still inside the band of
that message. The text is rewritten with that trade. Otherwise nothing is sent.

A rejected record never adds to today's turnover. A pre-market baseline must be
stamped before the open. Any rejected record inside regular hours (another
`MTYP`, delayed, future, conflicting or unreadable time, bad price) or a late
regular trade marks a gap. The sum of trades and the provider baseline count
only from a proven start: a volume reset at the first regular trade, or a
continuation of the pre-market volume.

### Gap-up alert

`[피벗 갭상승]` is sent when the first regular trade is at or above the pivot
(beyond +5% too) and all of this is proven; otherwise nothing is sent:

- the asset was subscribed before the open on the connection still in use;
- the trade is the first regular-session record, and its cumulative volume
  resets at it or continues the last pre-market value;
- the saved bar of the previous XNYS session closes below the pivot;
- the price does not look like a split (see above).

A failed send is retried by later trades at or above the pivot for one minute
from the first trade. A rejected opening record, a missed pre-market value or a
reconnect therefore suppresses the gap alert.

Opening stragglers: the free feed still marks some records stamped just after
the open as pre-market (`MTYP` 1, #444). Such a record is not proven to be a
regular trade, nor a pre-market one: no provider definition says which. It moves the pre-market baseline instead of marking a gap only when it is within
the first minute, passes every other check, the asset was subscribed before the
open, and its cumulative volume equals the previous pre-market value plus its own
volume. The first regular trade must then continue from it. The gap alert also
needs every such record to be at or above the pivot, so the opening is at or
above it whichever record was the real first trade. That settles the price, not
the volume: the day's volume and turnover are then **partial** (they may miss the
record). Messages say `(부분: 개장 첫 체결 미확정)` and compare nothing with
earlier days; the stored day keeps `partial: true` in `base` across restarts, is
never complete and never enters an average. Without the continuity evidence
(a missing pre-market value, a break in the volume) nothing is sent. The
reception report counts, without symbols or prices, how each watched asset's
first regular-session record was judged, in `openings`: `proven`,
`proven_after_pre_market_code`, `pre_market_code` (unprovable straggler),
`rejected` (another reason), `unproven_volume` and `late_subscription`. These
count every asset, not only those that gapped over a pivot, and each run counts
afresh. `alerts` counts, per run, `gap` and `near` alerts (`sent`, `failed`,
`withdrawn` when the trade no longer qualified, `unsent`) and each 5, 15, 30 and
60 minute update (`sent`, `sent_history_short` when no 50-day comparison was
available, `price_out`, `no_quote`, `failed`). Short history never blocks a send.

### Volume updates

When the pivot-proximity or gap alert comes from a trade in the first minute of
the session, of an asset subscribed before the open, `[거래량 업데이트]` follows
5, 15, 30 and 60 minutes after the open (the XNYS calendar gives daylight saving
and early closes).

- The latest accepted trade, at most 30 seconds old, must satisfy
  `pivot × 0.99 ≤ price ≤ pivot × 1.05`. Outside the band that checkpoint is
  skipped, also when the price leaves it before a send attempt; a skipped
  checkpoint is never reopened. Without a current trade or after a failed send it
  is retried for one minute, then dropped. Nothing is sent later or after the
  close.
- Volume in an update is the minute sample of the checkpoint (see Volume and
  turnover; `개장 5분 마감 기준`), the same rule as the stored days, so an update
  is sent from 5 seconds after the checkpoint. After a restart past it, it is
  `미확인`. The price and time are those of the latest trade.
- The confirmed pivots are read again first. A changed, re-confirmed or removed
  pivot, or an asset no longer watched, ends the updates.
- Each update is claimed as `pivot:<US date>:<asset>:m<minutes>`. The alert at
  the open also writes `…:open:<pivot>:<confirmed at>`, so a run started after
  the open continues the updates of the same pivot without repeating one.
- That marker counts only when it was marked sent. A claim alone can be an
  abandoned one, so a late run claims it, and if refused claims it again 122
  seconds later: an unsent claim can be taken over by then, a sent key cannot.
  The updates therefore resume about two minutes after such a run starts, and a
  checkpoint inside that wait is missed. No Site change is needed.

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

`[피벗 임박] RBRK | $99.42 / 피벗 $100.00 (0.58% 남음) | 전일 ATR (20) % 3.2% | KIS 부분 시세 누적 250,000주 · $3,400만 · 50일 같은 시점 평균 1.42배 · 50일 하루 평균의 38% | 00:30 KST | GSR 차트`

`[거래량 업데이트] RBRK | 개장 5분 | $101.00 / 피벗 $100.00 (+1.00%) | … | 당일 예상 미확인 · 통합 시장 거래량·배수 미확인 | …`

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

### Volume and turnover

**The free US feed is only part of the market.** KIS's legacy sample
(`legacy/Sample01/kis_ovrseastk.py`) says it is Nasdaq-family market data, about
half of the consolidated feed on average, and on 2026-12-24 the volume received
for AAPL, NVDA and MSFT was 48–61% of the consolidated daily volume (from the
request for this feature; not re-measured here). Normal reception therefore
does not mean the whole market's volume. Every figure is labelled
`KIS 부분 시세`, nothing is multiplied up to a market total, and the consolidated
daily bars are never compared with it.

Regular-session cumulative USD turnover, in this order:

1. The provider's cumulative value (`TAMT`), once the start of the regular
   session is identified (a reset at the first regular trade, or continuing from
   the last pre-market value, which is then subtracted) and the value agrees
   within 2% with the summed trades.
2. The sum of price × volume of regular trades, valid only while every trade's
   cumulative volume equals the previous one plus its volume (no missed trade).
3. Cumulative regular volume × the current price, marked `(추정)`.

If the start of the regular session is unknown (a watcher started after the
open with no saved start), volume and turnover are `미확인`. The share count is
the cumulative regular volume from that start.

Comparisons use only days this watcher stored from the same feed, and neither
today nor a stored day whose opening volume is partial (see the gap alert):

- `50일 하루 평균의 N%`: against the average regular-session total of the 50
  latest completed sessions, all stored complete.
- `50일 같은 시점 평균 N배`: against the average cumulative value at the same
  elapsed minute over the 50 latest completed full-length sessions.
- With neither available, the message says `50일 비교 미확인` and how many
  complete days are stored.
- `당일 예상 거래대금` (updates only, full-length days only): today's turnover
  divided by the median share of the day's turnover that stored complete days
  had reached at the same minute. It needs 20 such days among the latest 50,
  and is never made from an estimated turnover. It is a projection of the
  partial feed, its error has not been measured, and until the days are stored
  it shows `미확인`. No share total is projected: the share-count curve differs
  from the turnover curve and is not stored. A multiple of the consolidated
  volume is always `미확인`.

#### Minute sample

The watcher stores each watched asset's cumulative turnover by elapsed minute
in D1 `pivot_turnover`. Today's value in a message and the stored values follow
one rule:

- A minute's sample is the cumulative value of the trades **stamped** before
  that minute closed and received within 5 seconds after it. A trade stamped
  09:34:59 and received at 09:35:02 belongs to minute 5. A later arrival does
  not rewrite the closed minute.
- It is missing, never filled in, without a trade in the minute's last two
  minutes, when the connection was replaced since that trade or has not been
  heard from since the close, or when the minute's trade arrived after a trade
  of a later minute.

Where each message stands:

| Message | Cumulative shares and turnover | `50일 같은 시점` |
| --- | --- | --- |
| `[피벗 임박]`, `[피벗 갭상승]` | up to the sending time (minute in progress) | last closed minute, labelled `(개장 N분 마감)`; `미확인` in the first minute |
| `[거래량 업데이트]` | closed 5, 15, 30 or 60 minutes | the same closed minute |

Rule boundary: each row saved under this rule carries `sample: "close+5s"` in
`base`. Rows without it (collected by wall-clock minute) stay in D1 but enter
no comparison, so the 20- and 50-day counts start again. A current day already
saved without it is left unchanged and not collected under the new rule.

### Minute-bar comparisons (#507)

The live-feed history above can hardly fill. A day counts only with all 390
minutes: one run is limited to 345 minutes and starts up to 30 minutes before
the open, so every full session needs a hand-off that leaves minutes missing; a
reconnect or two quiet minutes of a thinly traded asset do the same; and an
opening record still coded pre-market makes the day partial (9 of 15 openings on
2026-12-29, 3 more `pre_market_code`). On that session none of the 12 stored days
was complete.

Comparisons therefore use KIS 1-minute bars (`HHDFS76950200`,
`automation/pivot-minute-volume.mjs`), for today and earlier sessions alike:

| Checked read-only on 2026-12-30 (AAPL, MSFT, NVDA, JPM) | Result |
| --- | --- |
| Label and unit | New York start of the minute; `eamt` USD (median `eamt ÷ evol × last` = 1.0), `evol` shares |
| Depth, 1- and 5-minute bars | back to 2026-11-26/27 only: 20–21 full sessions |
| Against the live feed, 2026-12-29 (three NAS symbols) | cumulative volume at 1/3/5/15/30/60 minutes 0.998–1.008 |
| Against consolidated 5-minute bars (Yahoo) | median 0.21–0.55 at 5 minutes, 0.52–0.64 at 60, 0.59–0.68 at the close |
| Against KIS daily volume (`HHDFS76240000`) | median 0.44–0.71 (regular session) |
| Just-closed bar (AAPL, JPM) | final 2 seconds after the minute |

The bars are a part of the market, like the live feed, and are labelled
`KIS 1분봉(부분 시세)`. Nothing is scaled up or mixed with consolidated or daily
figures. Turnover in USD is unaffected by splits.

**What counts as received** (#509). Nothing that no bar confirms is counted:

- A page with malformed, unordered or repeated stamps is refused as a whole. A
  bar whose `eamt` is missing, not a number, negative, or not within 0.5–2 times
  `evol × last` leaves its minute unconfirmed. An explicit zero with zero volume
  is a minute without a trade.
- Today's turnover reaches only the last minute confirmed without a gap from the
  open. Whether KIS omits or zero-fills a trade-less minute is not established,
  so an absent minute is never read as zero; a thinly traded asset with gaps is
  shown no comparison. In the check, the four sample symbols had 390 regular bars
  on their full sessions.
- A message names the minute really reached (`개장 4분 마감`), at most two
  behind the one asked for; further behind, the bars are not used.
- A stored session needs all 390 minutes. Otherwise a marker row (`complete:
  false`, `base.tries`, `base.missing`) is kept and the session is asked for
  again in a later run, three runs at most. Every missing date of the latest 50
  full-length sessions before today is asked for, holes behind newer stored
  dates included; a failed save is read again. Cached rows are used only if
  complete, of this sample rule, 390 long and non-decreasing.
- There is no independent same-source daily total to verify a session against
  (the KIS daily volume is the consolidated market), so completeness rests on the
  390 bars alone.

Rows are kept in `pivot_turnover` under `<asset id>/R1M` with
`base.sample = "rest1m"`; no schema or Worker change is needed and no live-feed
row is touched.

**What is shown.** With fewer than 20 stored sessions nothing is compared and the
message names the number held. Otherwise it says `최근 N일` with the real N: same
elapsed time against their mean, and today against their mean full day. About 21
sessions were available on 2026-12-30; if the provider's depth does not grow and
no session is missed, 50 would be reached around mid-February 2027. That is an
estimate, not a date.

`당일 예상 거래대금` (full-length day, from minute 5) is today's turnover ÷ the
median share of the day reached at that minute. The stated error is a past-to-next
test, not a confidence interval: each stored session after the first 10 is
projected from the sessions before it only, and the median absolute relative
error is shown with the number of such tests. It is typically large early: in the
check, with 10 earlier days, the median was about 20–35% at 5 minutes, 10–25% at
15–30 and 7–12% at 60, with single days far outside (several times at 5 minutes).

**Requests.** One at a time, at most two a second, in the background:

- Today's bars are read only for assets owed a volume update and assets priced
  0.97–1.01 × pivot, about once a minute each. An asset that jumps into the band
  from below 0.97 can get its first alert without bars.
- Missing history follows: those assets first, then the rest, nearest first. The
  pages skip from each session's open to the previous session's 15:59, so a
  first fill is about 4 requests a session, about 85 per asset for 21 sessions.
- One run makes at most 4,000 history and 6,000 today requests. A session
  usually takes two runs. Restarts begin a new allowance.
- A rate-limit answer (HTTP 429, `EGW00201`) pauses all minute-bar requests for
  5 minutes, doubling to 30. A missing or rejected token pauses them for 10.
- Simulated first run with nothing stored (test `first run: …`): starting 30
  minutes before the open, all of 15 or 41 assets are ready at the open; starting
  at the open, 6 of 15 are ready at minute 5 and all at 15, 4 of 41 at minute 5
  and 14 at 15. The others show `확보 N일` until filled. The simulation assumes
  immediate answers; real latency lowers these numbers.
- No scheduled collection runs during the US regular session (the daily
  collection starts 30 minutes after the close). Manual KIS runs can overlap; the
  rate-limit pause is the only coordination with them.

A message only reads what is already in memory, so an alert never waits. If the
bars are unavailable the message is as before.

**Token.** `kis_rest_token.py` only reads the collections' token from the
encrypted store (`KIS_TOKEN_STORE_CONFIG`) and uses it while it is valid. It
never issues, refreshes, reserves or writes one. Without a valid token there are
no minute bars until a collection has stored a new one.

**Not running yet (2026-12-31).** `KIS_TOKEN_STORE_CONFIG` reached no job: the
watcher logs (#58–#60) and the Korea, Japan, China and market-cap collection logs
of that week show it blank, and R2 is not enabled on the connected Cloudflare
account. So there is no shared token to read, and nothing was backfilled. Turning
it on needs the owner's approval for the [setup in
KIS_SETUP.md](../KIS_SETUP.md#정기-수집의-kis-토큰-공유): R2 enabled within its
free allowance, one private bucket, a key limited to it and the **repository**
secret (collection jobs outside `radar-sites` need it too). The collections then
share that token among themselves, and the watcher can read it once one of them
has stored it. The watcher must not issue its own.

**Counts in the log.** Every `Reception` line carries `minuteBars`; without the
secret it is `{"enabled":false,"reason":…}`. When enabled: `token` (`ok`,
`not_read`, `not_configured`, `invalid_config`, `store_unavailable`, `no_token`,
`expired`, `rejected`, `rejected_by_kis`, `reader_failed`), request attempts
(including those stopped for lack of a token), answered, failed and rate-limited
requests, cache reads and saves, stored full days per asset (`fullDays`,
`assetsWith20Days`, `assetsWith50Days`), today's confirmed minutes and how many
assets could be compared now (`eligible`). No asset, price or amount.

## Run outcome and recovery

Each watching run ends with `Watch outcome:`.

| Outcome | Meaning | Workflow result |
| --- | --- | --- |
| `complete` | One run from before the open to the close, uninterrupted, every watched asset confirmed | success |
| `partial` | Only part of the session (a normal hand-off, a late start), an interruption or unconfirmed assets, with the reasons | success |
| `no_targets` | Nothing to watch | success |
| `failed` | `not_started`, `no_subscription` or `no_reception` | failure |

A holiday or a run after the close exits at once with success. Start-up failures
are logged as operation and HTTP status or network cause code (never a URL,
token or value) and retried with backoff for 10 minutes. A run that cannot
start, or gets no valid regular-session trade of **any** watched asset for 10
minutes of the session, fails; the workflow waits five minutes and dispatches a
new run, only until the close. Sample symbols, empty frames, rejected or stale
records and pings are not reception. Missing settings fail without a new run.
Minutes missed stay empty, so such a day is never stored as complete.

A watched asset is `confirmed` in a run while its valid trades never leave more
than 10 minutes, counted from the open, the run's start or its addition to the
list up to now or the close. Others are `unconfirmed` (quiet, halted or not
subscribed: the feed does not tell which) and make the run `partial`; they never
restart it on their own. The report's `coverage` gives both counts. A list made
only of halted or very thinly traded assets cannot be told apart from a lost
feed, so it fails and is restarted.

**How long a hand-off can take.** On 2026-12-31 (UTC) a run reached its
345-minute limit at 19:03:52. The next one could not connect to KIS for the
approval key from 19:04:50 to 19:14:34 (8 attempts, `UND_ERR_CONNECT_TIMEOUT`),
waited the five minutes, and the third had data by 19:21:09: about 17 minutes
without coverage, about 11 of them unable to reach KIS. Whether KIS was reachable
again during the five-minute wait is unknown. The wait and the retry limits are
unchanged, because shortening them raises the approval request rate during an
outage, and a key cannot be carried to another runner without storing it.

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
