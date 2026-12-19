# Owner watchlist read route

`GET /api/owner-watchlist` lets the owner's separate private portfolio Site
([owner-portfolio-site](../owner-portfolio-site/README.md)) read the owner's GSR
watchlist and confirmed [watchlist levels](watchlist-levels.md) server to server.
GSR stays the only source of the list; the portfolio Site cannot change it.

- Credential: `Authorization: Bearer <RADAR_WATCHLIST_READ_SECRET>`, a GSR secret
  used for nothing else. It must differ from `RADAR_INGEST_SECRET` (an equal value
  is refused). The calling server also passes the GSR Site's sign-in gate with the
  Sites bypass token (`OAI-Sites-Authorization`), which carries no identity.
- Scope: GET only (other methods 405). The answer holds only the `owner` account's
  starred asset IDs with their saved close, date, Stage label and confirmed pivot and
  stop; never another account's favorites, and nothing from MCP or the writer routes.
  The secret opens no other GSR route: favorites and level writes need a signed-in
  identity, writer routes need the ingest secret.
- Without the secret, or with a wrong one, the route answers 403. An unset secret
  disables the route.

Checks: `node owner-portfolio-site/check.mjs` runs the real GSR Worker build with
fictional data (scope, refusals, read-only behavior, a pivot change seen on the
next read).
