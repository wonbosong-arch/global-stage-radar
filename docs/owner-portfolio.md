# Owner-only portfolio and order plans

`내 포트폴리오` and `주문 관리` on Radar Sites belong to the owner alone. They compute
portfolio risk from manually entered data and build order and split plans from the
same data. Nothing is sent to a broker: no live orders, automatic submission,
amend or cancel calls, or broker API keys. The order screen says so.

## Access

- The Worker decides from the Sites-verified identity (`RADAR_OWNER_EMAIL`, see
  [access roles](../sites/README.md#access-and-roles)). Only the owner's page HTML
  carries the tags that load `/portfolio.js` and `/portfolio.css`. The shared
  `app.js` and styles contain none of the menu text (the build fails otherwise),
  so other accounts never receive the menus, dashboard card, chart shortcut or links.
- `/portfolio.js`, `/portfolio.css` and every `/api/portfolio*` route (read,
  save, CSV import preview and commit, CSV export) check the owner on each request:
  404 for another account, 401 signed out. Every response is `no-store` and the
  page varies by the identity header. A page restored from the back-forward cache
  reloads. Nothing is kept in browser storage.
- Data is one D1 row (`owner_portfolio`, migration 0003) with a version number. A
  save from an older version is refused (409). It is not part of the snapshot, R2,
  MCP or logs.

### Live identity check

Sites documents the identity headers it forwards but not that it replaces a
client-supplied copy. The data routes therefore stay locked (423) until the
operating Site passes a check once. The owner page sends a made-up
`gsr-identity-probe-…@example.invalid` address in the identity header:

- If the Worker still sees the owner, Sites replaced the header: `pass`, unlocked.
- If the made-up address arrives, any account could claim another one: `fail`.
  A fail is never replaced by a pass and the feature stays locked. Clear row 1 of
  `owner_identity_check` only after the cause is fixed.
- If the request is refused (401), nothing is stored and the feature stays locked.

## Portfolio

- Positions are the starting holdings plus recorded buys and sells (average
  price on buys, entry date reset when a position closes). Cash per currency is
  the starting cash plus trades, external moves, dividends, interest, fees,
  in-account exchanges and manual balance corrections. Recorded cash is not the
  broker's available amount.
- Prices are the saved GSR daily close (delayed, with its date) or a manual price
  with its entry time. Exchange rates are manual (local units per USD) because
  GSR stores none. Values older than three days are marked; missing values are
  excluded and the totals say so.
- Holdings sort by USD value. Stop risk for a long tier is
  `(price − stop) × assigned quantity` in the listing currency, then USD. A tier
  without a stop, an unassigned quantity or a missing price is unassessed. A stop
  at or above the price is shown as breached and never counted as zero risk.
  Assigning more than the holding is refused.
- The highest high after entry excludes the entry session (its high may precede
  the fill) and can be overridden. ATR(20) is the Wilder ATR of completed daily
  bars in the listing currency (shared with the watchlist levels). ATR candidates
  are `high − ATR × multiple`; trailing candidates are `high × (1 − %)`. A tier's
  stop is always a saved price; applying a candidate never lowers it. Initial
  stop % and price recalculate each other from the average entry.

## Performance

The index starts at 100 on the first recorded valuation (USD, end of day after
that day's moves). Each step is `(V − external moves − excluded income) / V_prev`.
External deposits and withdrawals and manual balance corrections are excluded;
cash interest is excluded by default and included in the total-return variant;
dividends count as return in both; in-account exchanges are not moves. A move
dated between two valuations has no valuation just before it, so that step is
marked estimated. One automatic valuation is stored per day only when every price
and rate is available; manual valuations are never overwritten. Past peak and
trough values are manual reference values without flow adjustment. No return
history is drawn before records exist.

## Order plans

The share input is the order amount as a percentage of USD net assets, not a
target weight. Quantity = floor(net assets × % × rate / limit / lot) × lot. A
typed quantity is kept and the amount and share follow. The applied net assets,
rate and limit are shown and saved; a saved quantity is never recalculated until
the owner edits the plan. Net assets with a missing price or rate block the share
input. Splits use a fixed quantity at fixed intervals (`duration / count`);
remainder lots go one each to the earliest slices so the total matches. The
preview assumes a full fill at the limit: weight and account stop risk before and
after; a buy without a stop for the new shares leaves the added risk unassessed.
Slice records (filled, unfilled, not sent) are manual notes, not broker data.

## Verification

`node sites/portfolio-check.mjs` (after `node sites/build.mjs`) covers the
calculations with fictional data, the owner / other account / signed-out matrix
for the page, scripts, read, save, CSV import and export, the identity check, and
in Chromium the owner flow plus an account switch at 1440 and 390 px.
