# Owner's Meritz relay

A small Cloudflare Worker (`gsr-meritz-relay`) in the owner's own Cloudflare account, on the
free plan (Workers + one KV namespace; no paid setting). It answers the private portfolio Site
([owner-portfolio-site](../owner-portfolio-site/README.md)) with a read-only snapshot: overseas
holdings, foreign cash and overseas orderable amount. No order, amend, cancel or FX route;
`build.mjs` refuses to build if one appears.

Owner decisions (2026-12-20): the Meritz App Key and Secret are never stored anywhere, not in
Sites, Git, GitHub secrets, chat, or even this Worker's settings. They are used only for a
session the owner connects.

## Session

- `GET /`: the connect page. The owner enters the relay passphrase, App Key and Secret. The
  relay exchanges them once for a Meritz access token and drops them.
- The session is only that token (at most 12 hours), its expiry and the device header value,
  AES-GCM encrypted with a key derived from `RELAY_TOKEN`, in KV (`SESSIONS`) with a matching
  expiry. When it ends, or Meritz stops accepting the token, the owner connects again.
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

## Settings

- `RELAY_TOKEN` (Worker secret): a passphrase of at least 32 characters chosen by the owner;
  the same value goes into the portfolio Site as `MERITZ_RELAY_TOKEN`.
- `SESSIONS`: KV namespace binding (created with the Worker).

Emergency stop: 연결 끊기 on the connect page, or revoke the App Key in the Meritz portal.

## Build, check, deploy

```bash
node owner-broker-relay/build.mjs   # dist/worker.js
node owner-broker-relay/check.mjs   # fictional Meritz gateway, in-memory KV
```

Deploy `dist/worker.js` as an ES module Worker named `gsr-meritz-relay` with the `SESSIONS`
KV binding on the owner's workers.dev subdomain. `RELAY_TOKEN` is set in the dashboard.
