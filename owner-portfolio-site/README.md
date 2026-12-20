# Private portfolio Site

`내 포트폴리오` and `주문 관리` for the owner alone, as a Sites project separate from
the shared Global Stage Radar Site, with its own D1 database. The shared GSR carries
no menu, link or route for it. `내 포트폴리오` and `주문 관리` plan only; the third
menu, `메리츠 계좌`, reads the owner's Meritz account and sends limit orders that the
owner confirms one by one (below). No automatic, scheduled, amend or cancel calls.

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

## Calculations

Same as the shared-GSR attempt in #432 (`src/portfolio-core.js`): USD totals with
manual exchange rates (stale after three days), stop risk per tier with unassessed
and breached quantities kept apart, a flow-adjusted performance index, manual past
peak and trough as references, share and quantity order sizing with lots, fixed
splits and a full-fill projection. This Site has no price history, so the highest
high since entry and ATR(20) are entered by hand.

## Build and check

```bash
node sites/build.mjs                 # the GSR Worker used by the checks
node owner-portfolio-site/build.mjs  # dist/: manifest, Worker, D1 migration
node owner-portfolio-site/check.mjs  # fictional data and a fake Meritz gateway (broker-check.mjs); RADAR_PORTFOLIO_BROWSER=0 skips Chromium
```

## 메리츠 해외주식 잔고 · 읽기 전용

The portfolio screen shows the broker snapshot separately from the manual
ledger. It never modifies holdings, stops, FX records or plans. A failed/partial
read is not a zero balance. The most recent successful read is timestamped and
kept in the current page only. The worker keeps short-lived tokens only in
memory. No account responses are persisted server-side or logged.

Settings (Sites secrets of this owner-only Site; never Git, chat or GitHub secrets):
`MERITZ_READ_ENABLED` = `true`, `MERITZ_APP_KEY`, `MERITZ_APP_SECRET`. `MERITZ_DEVICE_MAC`
(12 hex) is optional: Meritz requires a `mac_address` header but neither registers nor
compares it (Meritz FAQ, "IP·MAC"), so without it a fixed value derived one-way from the
key is sent. Every call carries a User-Agent (the Meritz firewall blocks empty ones).
Owner decision pending (2026-12-20): keys in this Site (above) or a separate
owner-controlled service; see the handoff note below.

Run `node owner-portfolio-site/build.mjs && node owner-portfolio-site/check-meritz.mjs`
from the repository root for the fixture checks.

## Meritz orders (메리츠 주문)

`메리츠 주문` (`src/broker.mjs`, page `src/broker.js`) sends limit orders through the
[Meritz Securities Open API](https://github.com/meritz-securities/open-api), reusing the read
adapter's settings switch, token cache, device header and transport (`src/meritz.mjs`). The App
Key is bound to one real account and Meritz has no paper environment, so the safeguards are in
the Worker:

- Settings: the read adapter's (above). Holdings for 매도 준비 come from `/api/meritz`; this
  menu adds today's overseas and Korean orders (`/api/broker/orders`) and this Site's order log.
- Orders: limit orders only (US NASDAQ/NYSE/AMEX, Korea KRX), new buy or sell. 미리보기
  stores a single-use preview for three minutes; only the separate confirm button sends
  it. A Meritz warning (`warn_cls_code` not `0`) is not an accepted order; a new preview
  after the owner acknowledges sends `warn_cnfr_yn` `Y`.
- Dry run unless `MERITZ_ORDER_MODE` is exactly `live`; a dry run records the order and
  sends nothing. A preview made in one mode cannot be sent in the other.
- Caps (optional settings): `MERITZ_MAX_ORDER_USD` 5000, `MERITZ_MAX_ORDER_KRW` 5000000,
  `MERITZ_MAX_ORDER_QTY` 1000 per order, `MERITZ_MAX_DAILY_ORDERS` 20 live orders per 24 hours.
- Repeats: the same live order (market, side, symbol, exchange, quantity, price) is refused
  for two minutes after it is sent, and for 30 minutes after an unknown outcome (no
  response), until the owner checks today's orders. The check is in the same D1 statement
  that claims the preview, so racing confirmations send once.
- POST only with a JSON body and, when the browser sends `Origin`, this Site's origin.
  Keys, tokens and account numbers are not written to logs, D1 or responses; the log
  table `broker_orders` keeps the order, mode, result code, message and order number.
- Emergency stop: remove `MERITZ_ORDER_MODE` (back to dry run) or revoke the App Key in
  the Meritz portal.

## Handoff and publication

This directory is the GitHub handoff for the separate, owner-only portfolio app.
It includes the existing GSR read-only watchlist fix (do not follow redirects),
the optional Meritz inquiry panel, and the Meritz order menu. Do not start a follow-up from a revision
that lacks any of these. Keep shared GSR code, deployment signals, access policy,
secrets and database untouched when publishing a portfolio revision. Build and
publish only the owner-only Site using its own project/environment settings.

GitHub is source control, not the broker runtime or the portfolio database.
If broker traffic moves to an owner-controlled service later, keep the Site
owner gate, switch the inquiry client to that service, and leave the manual
ledger unchanged until separately reconciled. Do not move credentials or
account snapshots into Git commits, Actions logs, or artifacts.
