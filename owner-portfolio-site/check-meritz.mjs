// The 내 포트폴리오 Meritz panel through the owner's relay (owner-broker-relay), end to end with the real relay build and
// a fictional Meritz gateway. Run from the repository root after both builds. Checks: owner gate, read-only route,
// relay token and address handling, field validation, failures passed on as errors (never as smaller balances), no
// redirect following, and that this Site never calls Meritz or holds a Meritz key.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const { default: worker } = await import(pathToFileURL(resolve("owner-portfolio-site/dist/server/index.js")));
const { default: relay } = await import(pathToFileURL(resolve("owner-broker-relay/dist/worker.js")));
const owner = "self@example.invalid";
const TOKEN = "relay-token-0123456789abcdefghijklmnopqrstuv";
const kv = () => { const map = new Map(); return { get: async k => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); }, delete: async k => { map.delete(k); } }; };
const relayEnv = { RELAY_TOKEN: TOKEN, SESSIONS: kv() };
const emptyRelayEnv = { RELAY_TOKEN: TOKEN, SESSIONS: kv() };
let relayMode = "ok", mixedSnapshot = null;
const relayCalls = [];
const relayFetch = async (url, options) => {
  relayCalls.push({ url: String(url), options });
  assert.equal(options.redirect, "manual");
  if (relayMode === "down") throw new TypeError("network down");
  if (relayMode === "redirect") return new Response("", { status: 302, headers: { Location: "https://example.invalid/leak" } });
  if (relayMode === "mixed") return Response.json(mixedSnapshot);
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
  if (u.pathname.endsWith("/deposit")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: { tfam: 0, d2_aft_tfam: 0 } });
  return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "12000", frcr_amt: "11000" }] });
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
  // USD-only account: no FX call, total = cash + holdings.
  assert.deepEqual([body.usd.total, body.usd.cash, body.usd.holdings, body.usd.partial, body.fx.rates.length, body.fx.fetched_at],
    [12000, 11000, 1000, false, 0, null], "the estimated cash, not the current cash");
  assert.deepEqual([body.usd.unknown_cash, body.mismatched, body.krw_missing], [[], [], false]);

  // Mixed USD·JPY·HKD account with automatic FX (fictional ECB rates through the provider route), D1 cache.
  const db = new DatabaseSync(":memory:");
  for (const file of ["0000_owner_portfolio.sql", "0001_meritz_fx.sql"])
    db.exec((await readFile("owner-portfolio-site/drizzle/" + file, "utf8")).replaceAll("--> statement-breakpoint", ""));
  const d1 = statement => { const q = db.prepare(statement); const b = (...a) => ({ first: async () => q.get(...a) ?? null, run: async () => q.run(...a) }); return { ...b(), bind: b }; };
  let fxMode = "ok", fxRates = { JPY: 160, HKD: 8 };
  const fxCalls = [];
  const fxFetch = async (url, options) => {
    fxCalls.push(String(url));
    assert.equal(options.redirect, "manual");
    if (fxMode === "down") throw new TypeError("fx down");
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, "https://api.frankfurter.dev/v2/providers/ecb/rates");
    assert.deepEqual([...u.searchParams.keys()], ["base", "quotes"], "only currency codes leave the Site");
    return Response.json(u.searchParams.get("quotes").split(",").filter(q => fxRates[q]).map(q => ({ date: "2026-12-18", base: "USD", quote: q, rate: fxRates[q] })));
  };
  const fxEnv = { ...env, DB: { prepare: d1 }, MERITZ_FX_FETCH: fxFetch };
  const h = (code, currency, value, qty = 10) => ({ code, symbol: code, market: "X", kind: "보통", qty, currency, average: 1, last: value === null ? null : 1, value });
  mixedSnapshot = { status: "ok", fetched_at: "2026-12-21T01:00:00Z",
    holdings: [h("AAA.O", "USD", 1000), h("7203.T", "JPY", 320000), h("0700.HK", "HKD", 16000), h("ZERO.O", "USD", null)],
    currencies: [{ currency: "USD", cash: 500, estimated: 600 }, { currency: "JPY", cash: 16000, estimated: 99999 }, { currency: "HKD", cash: 0, estimated: 0 }],
    buying_power: [{ currency: "USD", amount: 450 }, { currency: "JPY", amount: 15000 }] };
  relayMode = "mixed";
  let [code, mixed] = await read(fxEnv);
  assert.equal(code, 200);
  assert.equal(fxCalls.length, 1);
  assert.equal(new URL(fxCalls[0]).searchParams.get("quotes"), "HKD,JPY", "only needed non-USD currencies (HKD cash 0 still needed for its holding)");
  // cash 600 + 99999/160 = 1224.99 (estimated); stocks 1000 + 320000/160 + 16000/8 = 5000; current and orderable amounts never added.
  assert.deepEqual([mixed.usd.cash, mixed.usd.holdings, mixed.usd.total], [1224.99, 5000, 6224.99]);
  assert.deepEqual(mixed.usd.unknown_cash, ["KRW"], "a relay that sends no won deposit leaves it unknown, not zero");
  assert.deepEqual(mixed.usd.excluded_holdings, [{ code: "ZERO.O", currency: "USD", reason: "평가액 없음" }]);
  assert.equal(mixed.usd.partial, true, "a holding without valuation makes it a partial total");
  assert.deepEqual(mixed.holdings.map(x => [x.code, x.value_usd]), [["0700.HK", 2000], ["7203.T", 2000], ["AAA.O", 1000], ["ZERO.O", null]]);
  assert.deepEqual(mixed.fx.rates.map(x => [x.currency, x.rate, x.date, x.stale]), [["HKD", 8, "2026-12-18", false], ["JPY", 160, "2026-12-18", false]]);
  assert.deepEqual([mixed.fx.source, mixed.fx.kind], ["ECB 일별 기준환율", "daily"]);
  const originals = m => JSON.stringify([m.holdings.map(x => [x.code, x.qty, x.value]).sort(), m.currencies.map(x => [x.currency, x.cash, x.estimated]), m.buying_power]);
  const before = originals(mixed);
  // A new rate changes only the USD figures.
  fxRates = { JPY: 200, HKD: 8 };
  [code, mixed] = await read(fxEnv);
  assert.equal(originals(mixed), before, "original-currency amounts unchanged");
  assert.deepEqual([mixed.usd.cash, mixed.usd.holdings, mixed.usd.total], [1099.99, 4600, 5700]);
  // FX source down: last automatic rates, marked stale with their date.
  fxMode = "down";
  [code, mixed] = await read(fxEnv);
  assert.equal(code, 200);
  assert.match(mixed.fx.error, /환율 출처에 연결하지 못했습니다/);
  assert.deepEqual(mixed.fx.rates.map(x => [x.currency, x.rate, x.stale, x.date]), [["HKD", 8, true, "2026-12-18"], ["JPY", 200, true, "2026-12-18"]]);
  assert.deepEqual([mixed.usd.total, mixed.usd.excluded_currencies], [5700, []]);
  // No rate at all for a currency (source down, nothing cached): partial total, currency and holding listed, never zero.
  db.exec("DELETE FROM meritz_fx_cache");
  [code, mixed] = await read(fxEnv);
  assert.deepEqual(mixed.usd.excluded_currencies, ["HKD", "JPY"]);
  assert.deepEqual(mixed.usd.excluded_holdings.map(x => x.reason).sort(), ["HKD 환율 없음", "JPY 환율 없음", "평가액 없음"]);
  assert.deepEqual([mixed.usd.cash, mixed.usd.holdings, mixed.usd.total, mixed.usd.partial], [600, 1000, 1600, true]);
  assert.equal(mixed.currencies.find(x => x.currency === "JPY").cash_usd, null);
  assert.equal(mixed.currencies.find(x => x.currency === "HKD").cash_usd, 0, "zero cash needs no rate");
  // Source up but a currency unsupported: only that one is excluded.
  fxMode = "ok"; fxRates = { JPY: 160 };
  [code, mixed] = await read(fxEnv);
  assert.deepEqual([mixed.usd.excluded_currencies, mixed.fx.missing, mixed.fx.error], [["HKD"], ["HKD"], null]);
  // Unsettled trades, every case on the same basis: sold (current 0, estimated 10,000), bought (current 10,000,
  // estimated 0), settled, a negative estimate, a missing estimate, and won cash with no rate or listed twice.
  fxMode = "ok"; fxRates = { KRW: 1000 };
  const cashCase = async (currencies, krw_deposit = { cash: 0, estimated: 0 }) => {
    mixedSnapshot = { status: "ok", fetched_at: "2026-12-21T01:00:00Z", holdings: [h("AAA.O", "USD", 1000)], currencies, krw_deposit, buying_power: [] };
    return (await read(fxEnv))[1];
  };
  const usdRow = (cash, estimated) => [{ currency: "USD", cash, estimated }];
  for (const [label, cash, estimated, total] of [["sold", 0, 10000, 11000], ["bought", 10000, 0, 1000], ["settled", 500, 500, 1500], ["negative", 200, -300, 700]])
    assert.equal((await cashCase(usdRow(cash, estimated))).usd.total, total, label);
  let result = await cashCase(usdRow(9000, null));
  assert.deepEqual([result.usd.total, result.usd.partial, result.usd.unknown_cash, result.currencies[0].cash_usd], [1000, true, ["USD"], null]);
  result = await cashCase(usdRow(0, 100), { cash: 0, estimated: 2000000 });
  assert.deepEqual([result.usd.cash, result.usd.total, result.usd.partial], [2100, 3100, false], "won D+2 deposit, converted");
  result = await cashCase([...usdRow(0, 100), { currency: "KRW", cash: 1, estimated: 2000000 }], { cash: 0, estimated: 2000000 });
  assert.deepEqual([result.usd.cash, result.currencies.filter(x => x.currency === "KRW").length], [2100, 1], "won is counted once");
  result = await cashCase(usdRow(0, 100), { cash: 3000, estimated: null });
  assert.deepEqual([result.usd.unknown_cash, result.usd.total], [["KRW"], 1100]);
  db.exec("DELETE FROM meritz_fx_cache"); fxMode = "down";
  result = await cashCase(usdRow(0, 100), { cash: 0, estimated: 2000000 });
  assert.deepEqual([result.usd.excluded_currencies, result.usd.total, result.usd.partial], [["KRW"], 1100, true], "no won rate: named, not zero");
  fxMode = "ok";
  mixedSnapshot.buying_power = [{ currency: "USD", amount: 1, estimated: 150 }];
  let [, doubted] = await read(fxEnv);
  assert.deepEqual([doubted.mismatched, doubted.usd.unverified], [["USD"], true], "two statements of one estimate that differ are named");
  // A currency only in the orderable-amount inquiry: missing unless its estimate there is a stated zero.
  for (const [estimated, unknown] of [[10000, ["JPY"]], [undefined, ["JPY"]], [0, []]]) {
    mixedSnapshot.buying_power = [{ currency: "JPY", amount: 0, estimated }, { currency: "KRW", amount: 0, estimated: 5 }];
    [, doubted] = await read(fxEnv);
    assert.deepEqual([doubted.usd.unknown_cash, doubted.usd.partial, doubted.usd.cash, doubted.mismatched], [unknown, unknown.length > 0, 2100, []], "JPY " + estimated);
  }
  mixedSnapshot.buying_power = [];
  mixedSnapshot.cross_margin = false;
  mixedSnapshot.krw_deposit.cross_margin = true;
  [, doubted] = await read(fxEnv);
  assert.deepEqual([doubted.cross_margin, doubted.usd.unverified], [true, true]);
  // Empty account is a real zero, not a failure; a failed read has no total.
  mixedSnapshot = { status: "ok", fetched_at: "2026-12-21T01:00:00Z", holdings: [], currencies: [{ currency: "USD", cash: 0, estimated: 0 }], krw_deposit: { cash: 0, estimated: 0 }, buying_power: [] };
  const callsBefore = fxCalls.length;
  [code, mixed] = await read(fxEnv);
  assert.deepEqual([code, mixed.status, mixed.usd.total, mixed.usd.partial, fxCalls.length], [200, "ok", 0, false, callsBefore]);
  relayMode = "down";
  [code, mixed] = await read(fxEnv);
  assert.deepEqual([code, mixed.status, mixed.usd], [502, "error", undefined]);
  relayMode = "ok";

  const js = await (await worker.fetch(req("/app.js"), base)).text();
  assert.match(js, /메리츠 잔고 불러오기/);
  assert.doesNotMatch(js, /MERITZ_|oauth2\/token|relay\.example/);
  console.log("Meritz panel via relay passed: USD total with automatic FX (mixed USD/JPY/HKD, rate change, stale, missing, empty, failure), owner gate, read-only route, relay token/address, validation, failure kinds, no redirect, no Meritz key or call in this Site.");
} finally { globalThis.fetch = real; }
