# Private portfolio Site

A portfolio ledger and order screens for the owner alone, as a Sites project separate
from the shared Global Stage Radar Site, with its own D1 database. The shared GSR
carries no menu, link or route for it. Broker API keys never reach this Site, and
nothing is ever sent to the broker without a click on a confirmed order.

## Screens (owner-approved design, 2026-12-23)

- `포트폴리오`: total value, the loss if every stop is hit (% and amount), what would be
  left and where that stands against the record low; holdings with the loss, stop and
  share of the holding per tier; the stop plan of the chosen holding right beside the
  table; performance in % and USD, editable by hand; the Meritz cash and total. Any part of
  a holding's row selects it. Stop plans are drafts until `손절 계획 저장`.
- `주문`: the order form (limit, stop, account weight or shares, split) with its effect on
  the account, and the Meritz plan slice by slice with today's orders. The account
  weight is a share of the portfolio total, rounded down to whole lots. `메모로 저장`
  keeps a plan in the ledger only. `?view=meritz` still opens it.
- `기록`: opening holdings, cash, trades, external flows, corrections, exchange rates,
  CSV, past peak and trough, and the full Meritz balance.

At 760 px and below, sections fold to one line that keeps their key number, and a
confirmation or an unknown result is shown without the form.

## Access

- Keep the Site private in Sites sharing settings with no invited accounts, so Sites
  admits only the owner before the Worker runs. Do not generate a SIWC bypass token
  for this Site.
- The Worker also checks the Sites-verified email (`oai-authenticated-user-email`)
  against the `RADAR_OWNER_EMAIL` secret on every request: page, script, read, save,
  CSV import and export and the watchlist route. Another account gets 404, a missing
  identity 401, an unset owner email 503. Responses are `no-store`; nothing is kept
  in browser storage; a page restored from the back-forward cache reloads.
- If the private sharing setting or the owner email cannot be confirmed, leave the
  Site unpublished.

## GSR watchlist (read-only)

On each open, the Worker reads GSR's [owner watchlist route](../docs/owner-watchlist-read.md)
server to server and keeps the last good list with its time in `gsr_watch_cache`.
The page shows the starred assets, the saved delayed close and the confirmed pivot
and stop; a new buy's stop defaults to the GSR structural stop. On failure the page
shows the error and the last successful update; the previous list stays visible
and its prices count as stale. The page never receives a credential.

Settings: `RADAR_GSR_URL` (GSR Site origin, https), `RADAR_GSR_BYPASS_TOKEN` (the GSR
Site's existing SIWC bypass token; generating a new one replaces the token the GSR
publisher uses), `RADAR_WATCHLIST_READ_SECRET` (the same value as the GSR secret of
that name).

A holding is linked to a starred row by its saved asset ID, otherwise by the only row
with the same ticker and currency. GSR often leaves the currency empty; then the listed
exchange code supplies it (NAS, NYS, AMS: USD; TSE: JPY; HKS: HKD; SHS, SZS: CNY;
KRX: KRW). A stated currency always wins and an unknown code supplies nothing. The
Meritz market codes 0321, 0537 and 0066 must also match NYS, NAS and AMS. Two
candidates, a stale price or a `hold` mark leave the holding unlinked, and the stop
plan says which. ATR fills without an entry date; the high needs one. A saved asset
ID keeps its link, but stale data, a `hold` or a list that could not be read again
stops the automatic high and ATR; typed values and saved stop prices stay in use.
While GSR sends no `hold` field the plan says only the price date was checked.

`/api/stop-inputs` reads GSR's `/api/owner-watchlist/stop-inputs` the same way for the
high since entry and ATR(20) of starred holdings. It needs the GSR release that has
that route; until then, or on any failure, the page falls back to typed values and
says the automatic ones are missing.

## Calculations

Same as the shared-GSR attempt in #432 (`src/portfolio-core.js`): USD totals with
manual exchange rates (stale after three days), stop risk per tier with unassessed
and breached quantities kept apart, a flow-adjusted performance index, manual past
peak and trough as references, share and quantity order sizing with lots, fixed
splits and a full-fill projection.

Stops (owner decision 2026-12-23, replacing "a saved stop is never lowered"): up to four
tiers, each with its own method, value and quantity, and no method is picked for the
owner. ATR stop = high since entry (entry day included) − multiple × ATR; high stop =
high × (1 − %); cost stop = average price × (1 − %). These follow their inputs, so an
ATR stop also goes down when only the ATR grows. A typed price stays. ATR is the simple
20-session mean of the true range. A typed high or ATR wins over the automatic one;
when an input is missing the price saved with the tier is used and marked. A tier's loss
is current price − stop, not a loss against cost.

## Build and check

```bash
node sites/build.mjs                 # the GSR Worker used by the checks
node owner-portfolio-site/build.mjs  # dist/: manifest, Worker, D1 migration
node owner-portfolio-site/check.mjs  # fictional data; RADAR_PORTFOLIO_BROWSER=0 skips Chromium
```

## 메리츠 해외주식 잔고 · 읽기 전용

Owner decision (2026-12-23): the balance is read on every open and is the reference for
holdings, cash and exchange rates. Entry dates and stop plans stay the owner's. This is
read-only: it cannot send orders, amendments, cancels or FX.

- The last good balance (symbols, quantities, average and last prices, cash, rates and the
  read time; no account number) is stored in the owner's record in D1 (`broker`). A failed
  read is never a zero balance: the stored one stays in use, with its time and the error.
- Several rows of one stock are added up at the weighted average price. A holding in a
  currency the portfolio does not support is left out and named.
- The first read leaves the entry date empty, or takes date and stop plan from a typed
  holding of the same symbol. Later, a holding seen for the first time gets that day as
  its entry date. One that comes back on a later day at another average price is a new
  position: new date, no old stop plan.
- The value of the day is recorded only together with a good read.
- Typed holdings, trades and cash are kept but not counted meanwhile. `기록 → 계산 설정 →
  메리츠 잔고를 자동으로 반영` switches back to them. Without a relay the typed ledger is used.

`node owner-portfolio-site/check-sync.mjs` checks this with fictional data. No account
response is logged.

Owner decision (2026-12-20): the Meritz App Key and Secret never reach this Site; they are
typed only on the owner's relay connect page and used there for one session, not stored
([owner-broker-relay](../owner-broker-relay/README.md)). This Site's Worker sends one GET to
the relay's `/v1/snapshot`, server to server, and never calls Meritz. Settings here:
`MERITZ_RELAY_URL` (the relay's https origin) and `MERITZ_RELAY_TOKEN` (the same value as
the relay's `RELAY_TOKEN`, at least 32 characters). Redirects are not followed; the relay
reply is type-checked and reduced to the panel's fields. Without a relay session the panel
says to connect on the relay. Orders are in the `주문` view (`src/orders.mjs`),
locked unless both this Site and the relay are armed: see
[order-development](order-development/README.md).

USD total (owner request 2026-12-21; cash basis changed 2026-12-24, issue #463):
`메리츠 해외계좌 평가액(USD)` = estimated cash in every currency + holdings valuation, each
converted to USD. Holdings already include unsettled trades, so the cash must too: foreign cash
is `estm_frcr_amt` and won cash is the D+2 deposit `d2_aft_tfam`. Current cash (`frcr_amt`,
`tfam`) is shown apart and never added; orderable amounts never stand in for cash.

- A currency without an estimate (or a relay that sends no won deposit) is named and left out,
  never zero or the current cash. A currency that only the orderable-amount inquiry shows,
  with an estimate that is not a stated zero, is missing in the same way.
- A currency that had cash and is gone from both inquiries is missing too, until an inquiry
  states zero or the owner presses `0 확인` after checking the Meritz app.
- While the latest read failed or was not taken over, the saved total stays on screen with its
  time, and the order form calculates no account weight or weight-based quantity from it.
- A balance is confirmed only with every estimate present, both inquiries agreeing and no
  other currency used as margin. An unconfirmed read does not replace a confirmed saved
  balance. With none saved it is shown as unconfirmed (`미검증`), the day is not recorded and
  no account weight is calculated. This clears with the next confirmed read; the margin rule
  is to be relaxed only after real data shows that the estimates do not overlap.
- A balance saved before the change is marked as current-cash based until the next good read.
  Recorded valuations are not rewritten.
- A won row in the foreign list is replaced by the won deposit, never added to it.
- Only overseas holdings are read. Won cash is included, domestic (Korean) stocks are not. Rates come automatically from the ECB euro reference
rates (one publication per TARGET business day, around 16:00 CET), read as USD crosses
through `https://api.frankfurter.dev/v2/providers/ecb/rates?base=USD&quotes=…`; only the
needed currency codes are sent. No manual rate is read. The last automatic rate per
currency is kept in D1 (`meritz_fx_cache`, migration 0001) and used, labelled `이전 환율`
with its date, when the source fails. A currency without any rate, or a holding without a
valuation, is left out and listed (`부분 합계`), never counted as zero.

Run `node owner-broker-relay/build.mjs && node owner-portfolio-site/build.mjs &&
node owner-portfolio-site/check-meritz.mjs` from the repository root for the checks
(real relay build, fictional Meritz gateway).

## Handoff and publication

This directory is the GitHub handoff for the separate, owner-only portfolio app.
It includes the existing GSR read-only watchlist fix (do not follow redirects)
and the optional Meritz inquiry panel. Do not start a follow-up from a revision
that lacks either change. Keep shared GSR code, deployment signals, access policy,
secrets and database untouched when publishing a portfolio revision. Build and
publish only the owner-only Site using its own project/environment settings.

GitHub is source control, not the broker runtime or the portfolio database.
Broker traffic goes through the owner-controlled relay; keep the Site owner gate
and leave the manual ledger unchanged until separately reconciled. Do not move credentials or
account snapshots into Git commits, Actions logs, or artifacts.
