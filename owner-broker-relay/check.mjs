// Meritz relay checks against a fictional Meritz gateway and an in-memory KV (no real call, no real account). Run from
// the repository root after `node owner-broker-relay/build.mjs`: connect page and passphrase, keys never stored (only an
// encrypted, expiring access token), Site token gate, read-only routes, mapping, paging, session expiry, partial and
// redirect failures, and that nothing secret leaves the relay.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { default: worker } = await import(pathToFileURL(resolve("owner-broker-relay/dist/worker.js")));
export const TOKEN = "relay-token-0123456789abcdefghijklmnopqrstuv";
const KEY = "fake-app-key-0000", SECRET = "fake-app-secret-1111";
const store = new Map();
const kv = { async get(k) { const v = store.get(k); return v && v.expires > Date.now() ? v.value : null; },
  async put(k, value, { expirationTtl }) { store.set(k, { value, expires: Date.now() + expirationTtl * 1000, ttl: expirationTtl }); },
  async delete(k) { store.delete(k); } };
const env = { RELAY_TOKEN: TOKEN, SESSIONS: kv };
const origin = "https://relay.example.invalid";
const get = (path, { token = TOKEN, method = "GET" } = {}) => worker.fetch(new Request(origin + path, { method, headers: token ? { Authorization: "Bearer " + token } : {} }), env);
const post = (path, fields, headers = {}) => worker.fetch(new Request(origin + path, { method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin, ...headers }, body: new URLSearchParams(fields).toString() }), env);
const real = globalThis.fetch;
const hold = i => ({ iscd: "X" + i + ".OQ", ovrs_stck_symb_iscd: "X" + i, ovrs_exch_vndr_idno: "0537", crcd: "USD", rmnd_dqty: "1.1234567891",
  avrg_unpr: "41.05", psnt_prc: "52", frcr_vltn_amt: "60.25" });
const calls = [];
let mode = "ok", tokenCount = 0, liveToken = "meritz-access-AAA";
globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  assert.equal(u.origin, "https://openapi.imeritz.com:9443");
  assert.equal(options.redirect, "manual");
  assert.ok(options.headers["User-Agent"], "every Meritz call carries a User-Agent");
  calls.push({ path: u.pathname, options });
  if (u.pathname === "/oauth2/token") {
    const body = options.body;
    if (body.get("client_id") !== KEY || body.get("client_secret") !== SECRET) return Response.json({ rsp_cd: "EGW00103" }, { status: 403 });
    tokenCount += 1;
    return Response.json({ access_token: liveToken, expires_in: "43200" });
  }
  assert.equal(options.method, "GET");
  assert.match(options.headers.mac_address, /^02[0-9A-F]{10}$/, "derived fixed device header");
  if (options.headers.authorization !== "Bearer " + liveToken) return Response.json({ rsp_cd: "EGW00123" }, { status: 500 });
  if (mode === "redirect") return new Response("", { status: 302, headers: { Location: "https://example.invalid/leak" } });
  if (u.pathname.endsWith("/holdings")) {
    if (!u.search) return Response.json({ rsp_cd: "5762", tr_cont: "1", tr_cont_key: " key  x ", data: Array.from({ length: 30 }, (_, i) => hold(i)) });
    assert.equal(u.searchParams.get("tr_cont_key"), " key  x ");
    if (mode === "partial") return Response.json({ rsp_cd: "BUSINESS_ERROR" }, { status: 500 });
    return Response.json({ rsp_cd: "0000", tr_cont: "0", data: [{ ...hold(30), psnt_prc: "0" }] });
  }
  if (u.pathname.endsWith("/currencies")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [
    { crcd: "USD", frcr_amt: "10000", estm_frcr_amt: "11000", ovrs_stck_vltn_amt: 40000000 }, { crcd: "JPY", frcr_amt: "250000", estm_frcr_amt: "260000" }] });
  if (u.pathname.endsWith("/deposit")) {
    if (mode === "deposit-denied") return Response.json({ rsp_cd: "BUSINESS_ERROR" }, { status: 500 });
    if (mode === "deposit-list") return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [] });
    return Response.json({ rsp_cd: "5766", tr_cont: "0", data: mode === "deposit-partial" ? { tfam: 700000 }
      : { tfam: 700000, d2_aft_tfam: 250000, drng_able_amt: 99999999, oder_able_cash_amt: 88888888, ovrs_othr_crnc_marg: mode === "margin" ? 5 : 0, dmst_othr_crnc_marg: 0 } });
  }
  assert.equal(u.pathname, "/trading/v1/overseas/orders/estimate");
  assert.equal(u.searchParams.get("intg_marg_iqry_yn"), "N");
  return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "12000", frcr_amt: "11000" }] });
};
export async function connect() {
  return post("/connect", { passphrase: TOKEN, app_key: KEY, app_secret: SECRET });
}
try {
  // Fail closed without a long passphrase or the KV store.
  assert.equal((await worker.fetch(new Request(origin + "/"), { RELAY_TOKEN: "short", SESSIONS: kv })).status, 503);
  assert.equal((await worker.fetch(new Request(origin + "/v1/snapshot", { headers: { Authorization: "Bearer " + TOKEN } }), { RELAY_TOKEN: TOKEN })).status, 503);
  // Site route gate; no session yet means "unconfigured" and no Meritz call.
  assert.equal((await get("/v1/snapshot", { token: null })).status, 401);
  assert.equal((await get("/v1/snapshot", { token: TOKEN + "x" })).status, 401);
  for (const path of ["/orders/buy", "/v1/orders", "/trading/v1/overseas/orders/buy"]) assert.equal((await get(path)).status, 404, "no order route " + path);
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await get("/v1/snapshot", { method })).status, 405);
  assert.equal((await (await get("/v1/snapshot")).json()).status, "unconfigured");
  assert.equal(calls.length, 0);

  // Connect page: no secret in it; wrong passphrase, wrong key, cross-site and non-form posts are refused.
  const home = await (await worker.fetch(new Request(origin + "/"), env)).text();
  assert.match(home, /연결 안 됨/);
  assert.match(await (await post("/connect", { passphrase: "wrong", app_key: KEY, app_secret: SECRET })).text(), /비밀문구가 맞지 않습니다/);
  assert.match(await (await post("/connect", { passphrase: TOKEN, app_key: KEY, app_secret: SECRET }, { Origin: "https://evil.example.invalid" })).text(), /이 화면에서 보낸 요청만/);
  // Regression: a real browser on this page may send Origin "null" with Sec-Fetch-Site same-origin.
  assert.doesNotMatch(await (await post("/connect", { passphrase: "wrong-" + TOKEN, app_key: KEY, app_secret: SECRET }, { Origin: "null", "Sec-Fetch-Site": "same-origin" })).text(), /이 화면에서 보낸 요청만/);
  assert.match(await (await post("/connect", { passphrase: TOKEN, app_key: KEY, app_secret: SECRET }, { Origin: "null" })).text(), /이 화면에서 보낸 요청만/);
  assert.match(await (await post("/connect", { passphrase: TOKEN, app_key: KEY, app_secret: SECRET }, { Origin: origin, "Sec-Fetch-Site": "cross-site" })).text(), /이 화면에서 보낸 요청만/);
  assert.equal((await worker.fetch(new Request(origin + "/"), env)).headers.get("Referrer-Policy"), "same-origin");
  assert.match(await (await post("/connect", { passphrase: TOKEN, app_key: KEY, app_secret: "wrong" })).text(), /인증이 거부/);
  assert.equal(store.size, 0, "nothing stored on a failed connect");
  const connected = await (await connect()).text();
  assert.match(connected, /연결했습니다/);
  assert.match(connected, /연결됨 · /);
  assert.doesNotMatch(connected, new RegExp(KEY + "|" + SECRET + "|meritz-access"));
  // Only an encrypted, expiring access token is stored: never the key or the secret, not even the token in clear.
  const saved = store.get("meritz-session");
  assert.ok(saved.ttl <= 12 * 3600 && saved.ttl >= 60);
  for (const secret of [KEY, SECRET, "meritz-access", TOKEN]) assert.ok(!saved.value.includes(secret) && !atob(saved.value).includes(secret), secret + " stored");
  assert.equal(store.size, 1);

  const result = await get("/v1/snapshot");
  assert.match(result.headers.get("Cache-Control"), /no-store/);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), null, "server to server only");
  const text = await result.text();
  const body = JSON.parse(text);
  assert.doesNotMatch(text, /fake-|40000000|relay-token|meritz-access/);
  assert.equal(body.status, "ok");
  assert.equal(body.holdings.length, 31);
  assert.deepEqual([body.holdings[0].symbol, body.holdings[0].qty, body.holdings[0].market], ["X0", 1.1234567891, "0537"]);
  assert.equal(body.holdings[30].last, null);
  assert.deepEqual([body.currencies[0].cash, body.currencies[0].estimated, body.currencies[1].cash, body.buying_power[0].amount], [10000, 11000, 250000, 12000]);
  // Won cash: the current and D+2 deposit only; orderable and withdrawable amounts never stand in for them.
  assert.deepEqual(body.krw_deposit, { cash: 700000, estimated: 250000, cross_margin: false });
  assert.doesNotMatch(text, /99999999|88888888/);
  assert.equal(body.buying_power[0].estimated, 11000);
  mode = "margin";
  assert.equal((await (await get("/v1/snapshot")).json()).krw_deposit.cross_margin, true);
  mode = "deposit-partial";
  assert.deepEqual((await (await get("/v1/snapshot")).json()).krw_deposit, { cash: 700000, estimated: null, cross_margin: false }, "a missing D+2 figure is not zero");
  for (mode of ["deposit-denied", "deposit-list"]) {
    const failed = await get("/v1/snapshot"), answer = await failed.json();
    assert.deepEqual([failed.status, answer.holdings, answer.kind], [502, undefined, mode === "deposit-denied" ? "deposit_denied" : "format"], mode);
  }
  mode = "ok";
  await get("/v1/snapshot");
  assert.equal(tokenCount, 1, "reads reuse the session token; keys are not needed again");
  assert.equal(new Set(calls.filter(call => call.path !== "/oauth2/token").map(call => call.options.headers.mac_address)).size, 1);
  assert.equal((await (await get("/v1/status")).json()).status, "ready");

  mode = "partial";
  let bad = await get("/v1/snapshot");
  assert.equal(bad.status, 502);
  bad = await bad.json();
  assert.deepEqual([bad.status, bad.holdings], ["error", undefined], "a partial read is an error, never a smaller balance");
  mode = "redirect";
  const before = calls.length;
  bad = await (await get("/v1/snapshot")).json();
  assert.equal(bad.kind, "redirect");
  assert.equal(calls.length, before + 1, "the redirect is not followed");
  mode = "ok";

  // A token Meritz no longer accepts ends the session.
  liveToken = "meritz-access-BBB";
  bad = await (await get("/v1/snapshot")).json();
  assert.equal(bad.kind, "expired");
  assert.equal(store.size, 0);
  assert.equal((await (await get("/v1/snapshot")).json()).status, "unconfigured");
  // Reconnect, then disconnect with the passphrase.
  await connect();
  assert.equal((await (await get("/v1/snapshot")).json()).status, "ok");
  assert.match(await (await post("/disconnect", { passphrase: "wrong" })).text(), /비밀문구가 맞지 않습니다/);
  assert.equal(store.size, 1);
  assert.match(await (await post("/disconnect", { passphrase: TOKEN })).text(), /연결을 끊었습니다/);
  assert.equal(store.size, 0);
  // Changing the relay passphrase ends a stored session (it can no longer be decrypted).
  await connect();
  assert.equal((await (await worker.fetch(new Request(origin + "/v1/snapshot", { headers: { Authorization: "Bearer " + TOKEN + "-rotated" } }),
    { RELAY_TOKEN: TOKEN + "-rotated", SESSIONS: kv })).json()).status, "unconfigured");
  store.clear();

  assert.ok(calls.every(call => !/orders\/(buy|sell|modify|cancel)|forex|revoke/.test(call.path)), "only token exchange and inquiries are called");
  const source = await readFile("owner-broker-relay/dist/worker.js", "utf8");
  assert.doesNotMatch(source, /console\./, "the relay logs nothing");
  assert.equal(store.size, 0);

  // Stored keys (Cloudflare secrets): the relay connects by itself, reuses the session, and reconnects once on expiry.
  const auto = { ...env, MERITZ_APP_KEY: KEY, MERITZ_APP_SECRET: SECRET };
  const aget = path => worker.fetch(new Request(origin + path, { headers: { Authorization: "Bearer " + TOKEN } }), auto);
  tokenCount = 0;
  const [a1, a2] = await Promise.all([aget("/v1/snapshot"), aget("/v1/snapshot")]);
  assert.deepEqual([(await a1.json()).status, (await a2.json()).status], ["ok", "ok"]);
  assert.equal(tokenCount, 1, "concurrent first reads share one token request");
  assert.equal((await (await aget("/v1/status")).json()).status, "ready");
  assert.equal(tokenCount, 1, "the stored session is reused");
  const sealed = [...store.values()][0].value;
  assert.ok(!sealed.includes(KEY) && !sealed.includes(SECRET), "stored session never holds the keys");
  liveToken = "meritz-access-CCC";
  assert.equal((await (await aget("/v1/snapshot")).json()).status, "ok", "expired token: reconnect and read again");
  assert.equal(tokenCount, 2);
  assert.equal((await worker.fetch(new Request(origin + "/v1/snapshot", { headers: { Authorization: "Bearer " + TOKEN } }),
    { ...auto, MERITZ_APP_SECRET: "wrong-secret" })).status, 200, "valid stored session still serves");
  store.clear();
  bad = await (await worker.fetch(new Request(origin + "/v1/snapshot", { headers: { Authorization: "Bearer " + TOKEN } }),
    { ...auto, MERITZ_APP_SECRET: "wrong-secret" })).json();
  assert.equal(bad.kind, "auth", "wrong stored keys report an auth error");
  assert.equal(store.size, 0);
  assert.equal((await (await aget("/v1/snapshot")).json()).status, "ok");
  assert.equal((await aget("/")).status, 200);
  store.clear();
  console.log("Meritz relay passed: connect page, optional stored keys with auto-reconnect, encrypted expiring session, Site token gate, read-only routes, mapping, paging, expiry, failures.");
} finally {
  globalThis.fetch = real;
}
