# Private portfolio Site

`내 포트폴리오` and `주문 관리` for the owner alone, as a Sites project separate from
the shared Global Stage Radar Site, with its own D1 database. The shared GSR carries
no menu, link or route for it. It plans only: no broker connection, live orders,
automatic submission, amend or cancel calls, or broker API keys.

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
node owner-portfolio-site/check.mjs  # fictional data; RADAR_PORTFOLIO_BROWSER=0 skips Chromium
```

## 메리츠 해외주식 잔고 · 읽기 전용

The portfolio screen shows the broker snapshot separately from the manual
ledger. It never modifies holdings, stops, FX records or plans, and cannot send
orders, amendments, cancels or FX. A failed/partial read is not a zero balance.
The most recent successful read is timestamped and kept in the current page
only. The worker keeps short-lived tokens only in memory. No account responses
are persisted server-side or logged.

The existing private Site remains owner-only. Leave the feature unconfigured
until the account owner sets `MERITZ_APP_KEY`, `MERITZ_APP_SECRET` and the
broker-approved `MERITZ_DEVICE_MAC` as private Site runtime secrets, then sets
`MERITZ_READ_ENABLED=true`. Never enter these in source, browser form or chat.
Do not supply an invented or unrelated device address. The production Worker
must be able to reach the official REST origin at port 9443. The app route is
read-only by construction, not a claim that Meritz has limited the key itself.
Run `node build.mjs && node check-meritz.mjs` for the fixture checks.

## Handoff and publication

This directory is the GitHub handoff for the separate, owner-only portfolio app.
It includes the existing GSR read-only watchlist fix (do not follow redirects)
and the optional Meritz inquiry panel. Do not start a follow-up from a revision
that lacks either change. Keep shared GSR code, deployment signals, access policy,
secrets and database untouched when publishing a portfolio revision. Build and
publish only the owner-only Site using its own project/environment settings.

GitHub is source control, not the broker runtime or the portfolio database.
If broker traffic moves to an owner-controlled service later, keep the Site
owner gate, switch the inquiry client to that service, and leave the manual
ledger unchanged until separately reconciled. Do not move credentials or
account snapshots into Git commits, Actions logs, or artifacts.
