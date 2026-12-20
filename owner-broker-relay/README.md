# Owner's Meritz relay

A small Cloudflare Worker in the owner's own Cloudflare account. It is the only place
that holds the Meritz Securities Open API App Key and Secret, and it answers the private
portfolio Site ([owner-portfolio-site](../owner-portfolio-site/README.md)) with a read-only
snapshot: overseas holdings, foreign cash and overseas orderable amount. Owner decision
2026-12-20: keys only here, never in Sites, Git, GitHub secrets or chat; orders not open.

## Routes

- `GET /v1/snapshot`: the snapshot (`src/meritz.mjs`, moved from the Site in #436).
- `GET /v1/status`: `ready` or `unconfigured`.
- Everything needs `Authorization: Bearer <RELAY_TOKEN>`; no token or a wrong one is 401,
  a missing or short `RELAY_TOKEN` (under 32 characters) makes every request 503. Other
  paths 404, other methods 405. No CORS, `no-store`, no logging. No order, amend, cancel
  or FX route exists; `build.mjs` refuses to build if one appears.

## Settings (Worker secrets, entered in the Cloudflare dashboard)

- `MERITZ_APP_KEY`, `MERITZ_APP_SECRET`: from the Meritz Open API portal.
- `RELAY_TOKEN`: a passphrase of at least 32 characters chosen by the owner; the same
  value goes into the portfolio Site as `MERITZ_RELAY_TOKEN`.
- `MERITZ_DEVICE_MAC` (optional, 12 hex): Meritz requires a `mac_address` header but
  neither registers nor compares it (Meritz FAQ, "IP·MAC"); without it a fixed value
  derived one-way from the key is sent. Every call carries a User-Agent.

Emergency stop: delete `MERITZ_APP_KEY` here or revoke the App Key in the Meritz portal.

## Build, check, deploy

```bash
node owner-broker-relay/build.mjs   # dist/worker.js
node owner-broker-relay/check.mjs   # fictional Meritz gateway
```

Deploy `dist/worker.js` as an ES module Worker named `gsr-meritz-relay` on the owner's
workers.dev subdomain (no bindings). Secrets are set in the dashboard, not by deploy.
