# Owner's Meritz relay

A small Cloudflare Worker (`gsr-meritz-relay`) in the owner's own Cloudflare account, on the
free plan (Workers + one KV namespace; no paid setting). It answers the private portfolio Site
([owner-portfolio-site](../owner-portfolio-site/README.md)) with a read-only snapshot: overseas
holdings, foreign cash, won deposit (current and D+2) and overseas orderable amount. US limit orders are locked by default
(see Order routes); no FX or reserved-order route (`build.mjs` refuses one).

Owner decisions (2026-12-20): the Meritz App Key and Secret are never stored in Sites, Git,
GitHub secrets or chat. First they were used only for a session the owner connects; later the
same day the owner chose to store them as this Worker's Cloudflare secrets so the relay
reconnects by itself every 12 hours. Without those secrets the connect page still works.

## Session

- `GET /`: the connect page. The owner enters the relay passphrase, App Key and Secret. The
  relay exchanges them once for a Meritz access token and drops them.
- The session is only that token (at most 12 hours), its expiry and the device header value,
  AES-GCM encrypted with a key derived from `RELAY_TOKEN`, in KV (`SESSIONS`) with a matching
  expiry. When it ends, or Meritz stops accepting the token, the relay connects again with the
  stored secrets (one token request even for concurrent reads), or the owner connects again.
- `POST /disconnect` with the passphrase deletes the session. Changing `RELAY_TOKEN` ends it too.
- Posts are accepted only as forms from this origin; the page has a strict CSP and no script.
- `mac_address`: Meritz requires the header but neither registers nor compares it (Meritz FAQ,
  "IP·MAC"); a fixed value derived one-way from the key at connect time is sent. Every Meritz
  call carries a User-Agent (the Meritz firewall blocks empty ones).

## Site route

- `GET /v1/snapshot` (and `GET /v1/status`) with `Authorization: Bearer <RELAY_TOKEN>`. No
  token or a wrong one is 401, other paths 404, other methods 405, no session `unconfigured`.
  A missing or short `RELAY_TOKEN` (under 32 characters) or missing KV makes everything 503.
  No CORS, `no-store`, no logging.

## Order routes (`src/orders.mjs`, owner request 2026-12-22)

- `GET /v1/orders/today` and `POST /v1/orders/check` use the read token and write nothing.
- `POST /v1/orders/submit` needs `ORDER_MODE="live"` and `ORDER_TOKEN` (32+ characters, not the
  read token). Before the single write it requires market state `004` inside New York
  09:30–16:00 on a weekday and inside the broker's own begin and end times (cancel included; read again
  right before the write; cancel is US-only and exempt from the new-order caps), a newest one-minute trade
  (`trades/minutes`, `dely_rltm_cls_code=0`) no older than 180 s and a limit within 10% of it,
  orderable cash or sellable quantity, per-order caps (`ORDER_MAX_USD` 5000, `ORDER_MAX_QTY`
  1000 by default) and, for modify/cancel, the order in today's list. A missing or delayed
  quote refuses the order, so a thinly traded symbol may be refused.
  Nothing retries or schedules a write. Locked when either setting is missing.

## Settings

- `RELAY_TOKEN` (Worker secret): a passphrase of at least 32 characters chosen by the owner;
  the same value goes into the portfolio Site as `MERITZ_RELAY_TOKEN`.
- `MERITZ_APP_KEY`, `MERITZ_APP_SECRET` (Worker secrets, optional): enable automatic
  reconnection. Entered by the owner in the Cloudflare dashboard.
- `SESSIONS`: KV namespace binding (created with the Worker).

Emergency stop: revoke the App Key in the Meritz portal (or delete the two secrets, then 연결 끊기).

## Build, check, deploy

```bash
node owner-broker-relay/build.mjs   # dist/worker.js
node owner-broker-relay/check.mjs   # fictional Meritz gateway, in-memory KV
```

Deploy `dist/worker.js` as an ES module Worker named `gsr-meritz-relay` with the `SESSIONS`
KV binding on the owner's workers.dev subdomain. `RELAY_TOKEN` is set in the dashboard.
