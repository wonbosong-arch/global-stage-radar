// Meritz relay checks against a fictional Meritz gateway (no real call, no real account). Run from the repository
// root after `node owner-broker-relay/build.mjs`: token gate, read-only routes, field mapping, paging, token reuse,
// derived device header, User-Agent, partial and redirect failures, and that nothing secret leaves the relay.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { default: worker } = await import(pathToFileURL(resolve("owner-broker-relay/dist/worker.js")));
const TOKEN = "relay-token-0123456789abcdefghijklmnopqrstuv";
const env = { RELAY_TOKEN: TOKEN, MERITZ_APP_KEY: "fake-key", MERITZ_APP_SECRET: "fake-secret" };
const req = (path, { token = TOKEN, method = "GET" } = {}) => new Request("https://relay.example.invalid" + path,
  { method, headers: token ? { Authorization: "Bearer " + token } : {} });
const real = globalThis.fetch;
const hold = i => ({ iscd: "X" + i + ".OQ", ovrs_stck_symb_iscd: "X" + i, ovrs_exch_vndr_idno: "0537", crcd: "USD", rmnd_dqty: "1.1234567891",
  avrg_unpr: "41.05", psnt_prc: "52", frcr_vltn_amt: "60.25" });
const calls = [];
let mode = "ok", tokenCount = 0;
globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  assert.equal(u.origin, "https://openapi.imeritz.com:9443");
  assert.equal(options.redirect, "manual");
  assert.ok(options.headers["User-Agent"], "every Meritz call carries a User-Agent");
  calls.push({ path: u.pathname, options });
  if (u.pathname === "/oauth2/token") {
    assert.equal(options.method, "POST");
    assert.equal(options.body.get("scope"), "login");
    assert.equal(options.body.get("client_secret"), "fake-secret");
    tokenCount += 1;
    return Response.json({ access_token: "fake-token", expires_in: "300" });
  }
  assert.equal(options.method, "GET");
  assert.match(options.headers.mac_address, /^02[0-9A-F]{10}$/, "derived fixed device header");
  assert.equal(options.headers.authorization, "Bearer fake-token");
  if (mode === "redirect") return new Response("", { status: 302, headers: { Location: "https://example.invalid/leak" } });
  if (u.pathname.endsWith("/holdings")) {
    if (!u.search) return Response.json({ rsp_cd: "5762", tr_cont: "1", tr_cont_key: " key  x ", data: Array.from({ length: 30 }, (_, i) => hold(i)) });
    assert.equal(u.searchParams.get("tr_cont"), "1");
    assert.equal(u.searchParams.get("tr_cont_key"), " key  x ");
    if (mode === "partial") return Response.json({ rsp_cd: "BUSINESS_ERROR" }, { status: 500 });
    return Response.json({ rsp_cd: "0000", tr_cont: "0", data: [{ ...hold(30), psnt_prc: "0" }] });
  }
  if (u.pathname.endsWith("/currencies")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [
    { crcd: "USD", frcr_amt: "10000", estm_frcr_amt: "11000", ovrs_stck_vltn_amt: 40000000 }, { crcd: "JPY", frcr_amt: "250000", estm_frcr_amt: "260000" }] });
  assert.equal(u.pathname, "/trading/v1/overseas/orders/estimate");
  assert.equal(u.searchParams.get("intg_marg_iqry_yn"), "N");
  return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "12000" }] });
};
try {
  // Token gate first: no token, a wrong token, an unset or short relay token. Nothing reaches Meritz.
  assert.equal((await worker.fetch(req("/v1/snapshot", { token: null }), env)).status, 401);
  assert.equal((await worker.fetch(req("/v1/snapshot", { token: TOKEN + "x" }), env)).status, 401);
  assert.equal((await worker.fetch(req("/v1/snapshot", { token: "short" }), { ...env, RELAY_TOKEN: "short" })).status, 503, "a short relay token fails closed");
  assert.equal((await worker.fetch(req("/v1/snapshot"), { ...env, RELAY_TOKEN: undefined })).status, 503);
  assert.equal((await worker.fetch(req("/orders/buy"), env)).status, 404, "no order route");
  assert.equal((await worker.fetch(req("/v1/orders"), env)).status, 404);
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await worker.fetch(req("/v1/snapshot", { method }), env)).status, 405);
  assert.equal((await (await worker.fetch(req("/v1/status"), env)).json()).status, "ready");
  assert.equal((await (await worker.fetch(req("/v1/snapshot"), { RELAY_TOKEN: TOKEN })).json()).status, "unconfigured");
  assert.equal(calls.length, 0);

  const result = await worker.fetch(req("/v1/snapshot"), env);
  assert.match(result.headers.get("Cache-Control"), /no-store/);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), null, "server to server only");
  const text = await result.text();
  const body = JSON.parse(text);
  assert.doesNotMatch(text, /fake-|40000000|relay-token/);
  assert.equal(body.status, "ok");
  assert.equal(body.holdings.length, 31);
  assert.deepEqual([body.holdings[0].symbol, body.holdings[0].qty, body.holdings[0].market], ["X0", 1.1234567891, "0537"]);
  assert.equal(body.holdings[30].last, null);
  assert.deepEqual([body.currencies[0].cash, body.currencies[0].estimated, body.currencies[1].cash, body.buying_power[0].amount], [10000, 11000, 250000, 12000]);
  assert.equal(tokenCount, 1);
  assert.equal(new Set(calls.filter(call => call.path !== "/oauth2/token").map(call => call.options.headers.mac_address)).size, 1);
  await worker.fetch(req("/v1/snapshot"), env);
  assert.equal(tokenCount, 1, "the Meritz token is reused");
  mode = "partial";
  let bad = await worker.fetch(req("/v1/snapshot"), env);
  assert.equal(bad.status, 502);
  bad = await bad.json();
  assert.equal(bad.status, "error");
  assert.equal(bad.holdings, undefined, "a partial read is an error, never a smaller balance");
  mode = "redirect";
  const before = calls.length;
  bad = await (await worker.fetch(req("/v1/snapshot"), env)).json();
  assert.equal(bad.kind, "redirect");
  assert.equal(calls.length, before + 1, "the redirect is not followed");
  assert.ok(calls.every(call => !/orders\/(buy|sell|modify|cancel)|forex/.test(call.path)), "only inquiries are called");
  const source = await readFile("owner-broker-relay/dist/worker.js", "utf8");
  assert.doesNotMatch(source, /console\./, "the relay logs nothing");
  console.log("Meritz relay passed: token gate, read-only routes, mapping, paging, token reuse, device header, partial and redirect failures.");
} finally {
  globalThis.fetch = real;
}
