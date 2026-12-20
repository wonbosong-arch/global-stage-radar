// The 내 포트폴리오 Meritz panel through the owner's relay (owner-broker-relay), end to end with the real relay build and
// a fictional Meritz gateway. Run from the repository root after both builds. Checks: owner gate, read-only route,
// relay token and address handling, field validation, failures passed on as errors (never as smaller balances), no
// redirect following, and that this Site never calls Meritz or holds a Meritz key.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { default: worker } = await import(pathToFileURL(resolve("owner-portfolio-site/dist/server/index.js")));
const { default: relay } = await import(pathToFileURL(resolve("owner-broker-relay/dist/worker.js")));
const owner = "self@example.invalid";
const TOKEN = "relay-token-0123456789abcdefghijklmnopqrstuv";
const kv = () => { const map = new Map(); return { get: async k => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); }, delete: async k => { map.delete(k); } }; };
const relayEnv = { RELAY_TOKEN: TOKEN, SESSIONS: kv() };
const emptyRelayEnv = { RELAY_TOKEN: TOKEN, SESSIONS: kv() };
let relayMode = "ok";
const relayCalls = [];
const relayFetch = async (url, options) => {
  relayCalls.push({ url: String(url), options });
  assert.equal(options.redirect, "manual");
  if (relayMode === "down") throw new TypeError("network down");
  if (relayMode === "redirect") return new Response("", { status: 302, headers: { Location: "https://example.invalid/leak" } });
  if (relayMode === "forged") return Response.json({ status: "ok", holdings: [{ code: "<b>", qty: "1e9", currency: "usd" }], currencies: [], buying_power: [] });
  return relay.fetch(new Request(url, { method: options.method, headers: options.headers }), relayMode === "empty-relay" ? emptyRelayEnv : relayEnv);
};
const base = { RADAR_OWNER_EMAIL: owner };
const env = { ...base, MERITZ_RELAY_URL: "https://relay.example.invalid/", MERITZ_RELAY_TOKEN: TOKEN, MERITZ_RELAY_FETCH: relayFetch };
const req = (path, email = owner, method = "GET", cross = false) => new Request("https://portfolio.example.invalid" + path, { method, headers: {
  ...(email ? { "oai-authenticated-user-email": email } : {}), ...(cross ? { "Sec-Fetch-Site": "cross-site" } : {}) } });
const real = globalThis.fetch;
const meritz = [];
let tokenCount = 0;
globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  assert.equal(u.origin, "https://openapi.imeritz.com:9443", "only the relay calls Meritz");
  meritz.push(u.pathname);
  if (u.pathname === "/oauth2/token") { tokenCount += 1; return Response.json({ access_token: "fake-token", expires_in: "300" }); }
  if (u.pathname.endsWith("/holdings")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ iscd: "AAA.O", ovrs_stck_symb_iscd: "AAA",
    ovrs_exch_vndr_idno: "0537", crcd: "USD", rmnd_dqty: "10", avrg_unpr: "80", psnt_prc: "100", frcr_vltn_amt: "1000" }] });
  if (u.pathname.endsWith("/currencies")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ crcd: "USD", frcr_amt: "10000", estm_frcr_amt: "11000" }] });
  return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "12000" }] });
};
// The owner connects on the relay's own page (keys go to the relay only, never to this Site).
assert.match(await (await relay.fetch(new Request("https://relay.example.invalid/connect", { method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://relay.example.invalid" },
  body: new URLSearchParams({ passphrase: TOKEN, app_key: "fake-key", app_secret: "fake-secret" }).toString() }), relayEnv)).text(), /연결했습니다/);
const read = async (e = env) => { const r = await worker.fetch(req("/api/meritz"), e); return [r.status, await r.json()]; };
try {
  for (const [email, code] of [[null, 401], ["other@example.invalid", 404]]) assert.equal((await worker.fetch(req("/api/meritz", email), env)).status, code);
  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await worker.fetch(req("/api/meritz", owner, m), env)).status, 405);
  assert.equal((await worker.fetch(req("/api/meritz", owner, "GET", true), env)).status, 403);
  assert.equal((await (await worker.fetch(req("/api/meritz/status"), env)).json()).status, "ready");
  // Without a relay this Site is unconfigured, even if someone put Meritz keys here: it never calls Meritz itself.
  assert.equal((await read({ ...base, MERITZ_APP_KEY: "fake-key", MERITZ_APP_SECRET: "fake-secret", MERITZ_READ_ENABLED: "true" }))[1].status, "unconfigured");
  assert.equal((await read({ ...env, MERITZ_RELAY_URL: "http://relay.example.invalid" }))[1].status, "unconfigured", "https only");
  assert.equal((await read({ ...env, MERITZ_RELAY_TOKEN: "short" }))[1].status, "unconfigured");
  assert.equal(relayCalls.length, 0);
  assert.equal(meritz.length, 1, "only the relay's connect token exchange so far");

  const [status, body] = await read();
  assert.equal(status, 200);
  assert.equal(body.status, "ok");
  assert.deepEqual(body.holdings.map(x => [x.symbol, x.qty, x.average, x.last]), [["AAA", 10, 80, 100]]);
  assert.deepEqual([body.currencies[0].cash, body.buying_power[0].amount], [10000, 12000]);
  assert.equal(relayCalls[0].url, "https://relay.example.invalid/v1/snapshot");
  assert.equal(relayCalls[0].options.method, "GET");
  assert.equal(relayCalls[0].options.headers.Authorization, "Bearer " + TOKEN);
  assert.doesNotMatch(JSON.stringify(body), /relay-token|fake-/);
  assert.equal(tokenCount, 1);

  // Failures are errors with a kind, never a smaller balance.
  for (const [mode, e, kind] of [["down", env, "network"], ["redirect", env, "redirect"], ["forged", env, "format"],
    ["empty-relay", env, "relay_unconfigured"], ["ok", { ...env, MERITZ_RELAY_TOKEN: TOKEN + "-wrong-but-long" }, "relay_auth"]]) {
    relayMode = mode;
    const before = relayCalls.length;
    const [code, bad] = await read(e);
    assert.deepEqual([code, bad.status, bad.kind, bad.holdings], [502, "error", kind, undefined], mode);
    assert.equal(relayCalls.length, before + 1, "one call, no redirect followed");
  }
  relayMode = "ok";
  const js = await (await worker.fetch(req("/app.js"), base)).text();
  assert.match(js, /메리츠 잔고 불러오기/);
  assert.doesNotMatch(js, /MERITZ_|oauth2\/token|relay\.example/);
  console.log("Meritz panel via relay passed: owner gate, read-only route, relay token/address, validation, failure kinds, no redirect, no Meritz key or call in this Site.");
} finally { globalThis.fetch = real; }
