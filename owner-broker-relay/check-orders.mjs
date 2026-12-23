// Order routes of the relay against a fictional Meritz gateway (no real call, no account). Run after the relay build.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { default: worker } = await import(pathToFileURL(resolve("owner-broker-relay/dist/worker.js")));
const READ = "read-token-0123456789abcdefghijklmnopqrstu", ORDER = "order-token-0123456789abcdefghijklmnopqrs";
const map = new Map();
const kv = { get: async k => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); }, delete: async k => { map.delete(k); } };
const base = { RELAY_TOKEN: READ, SESSIONS: kv, MERITZ_APP_KEY: "fake-key", MERITZ_APP_SECRET: "fake-secret" };
const NOW = Date.parse("2026-12-22T15:00:00Z"); // Tuesday 10:00 New York, 00:00 Wednesday Korea
base.RELAY_CLOCK = () => now;
let now = NOW, quoteAge = 30;
const kst = at => { const d = new Date(at + 9 * 3600000).toISOString(); return { korea_date: d.slice(0, 10).replaceAll("-", ""), korea_hour: d.slice(11, 19).replaceAll(":", "") }; };
const live = { ...base, ORDER_MODE: "live", ORDER_TOKEN: ORDER };
const writes = [];
let marketState = "004", sendMode = "ok", price = "100", closes = "0600", row77 = {}, hoursCalls = 0, closeAfter = Infinity;
const todayRow = { oder_date: "20261222", oder_no: 77, orgl_oder_no: 0, ovrs_stck_symb_iscd: "AAA", iscd: "AAA.OQ", ovrs_exch_vndr_idno: "0537",
  seln_byov_clcd: "2", aspr_type_code: "2", odqt: 5, ovrs_stck_oder_prc: "99", cntg_qty: 2, ncnt_qty: 3, oder_able_qty: 3, oder_rctf_cncl_cls_code: "0",
  ovrs_stck_oder_stat_cls_code: "0", oder_exec_ymdh: "2026-12-22 23:40:00" };
const real = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  assert.equal(u.origin, "https://openapi.imeritz.com:9443");
  if (u.pathname === "/oauth2/token") return Response.json({ access_token: "fake-token", expires_in: "3600" });
  if (options.method === "POST") {
    writes.push({ path: u.pathname, body: JSON.parse(options.body) });
    if (sendMode === "drop") throw new TypeError("connection reset after send");
    return Response.json({ rsp_cd: "0001", data: { oder_no: 1000 + writes.length, warn_cls_code: "0" } });
  }
  if (u.pathname.endsWith("/market-hours")) return Response.json({ rsp_cd: "5766", data: { ovrs_mkop_cls_code: ++hoursCalls > closeAfter ? "012" : marketState, mrkt_begn_time: "2330", mrkt_fin_time: closes } });
  if (u.pathname.endsWith("/today")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ ...todayRow, ...row77 }] });
  if (u.pathname.endsWith("/trades/minutes")) return Response.json({ rsp_cd: "0000", data: price ? [{ ...kst(now - quoteAge * 1000), prpr: price }, { ...kst(now - 900000), prpr: "50" }] : [] });
  if (u.pathname.endsWith("/estimate")) return Response.json({ rsp_cd: "5766", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "1000" }] });
  return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ ovrs_stck_symb_iscd: "AAA", ovrs_exch_vndr_idno: "0537", rmnd_clcd: "1", seln_able_dqty: "4.0000000000" }] });
};
const call = async (path, body, env = live, token = READ, method = body ? "POST" : "GET") => {
  const r = await worker.fetch(new Request("https://relay.example.invalid" + path, { method, headers: token ? { Authorization: "Bearer " + token } : {},
    body: body ? JSON.stringify(body) : undefined }), env);
  return [r.status, await r.json()];
};
const buy = { action: "buy", market: "NASDAQ", symbol: "AAA", qty: 5, limit: "101.5" };
try {
  // Locked by default, even with a valid token: no write, no Meritz call for the order.
  for (const env of [base, { ...base, ORDER_TOKEN: ORDER }, { ...base, ORDER_MODE: "live" }, { ...live, ORDER_MODE: "LIVE" }, { ...base, ORDER_MODE: "live", ORDER_TOKEN: READ }]) {
    const [, out] = await call("/v1/orders/submit", buy, env, ORDER);
    assert.equal(out.sent, false);
  }
  // The read token cannot submit; the order token is required.
  assert.equal((await call("/v1/orders/submit", buy, live, READ))[0], 401);
  assert.equal((await call("/v1/orders/check", buy, live, "wrong-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxx"))[0], 401);
  assert.equal(writes.length, 0);
  // Reads and the preview work while locked.
  let [, out] = await call("/v1/orders/today", null, base);
  assert.deepEqual([out.live, out.orders[0].orderNo, out.orders[0].filled, out.orders[0].remaining], [false, "77", 2, 3]);
  [, out] = await call("/v1/orders/check", buy, base);
  assert.deepEqual([out.live, out.reasons, out.info.price, out.info.orderable, out.info.openSame], [false, [], 100, 1000, 1]);
  // Refusals before the write.
  for (const [change, pattern] of [[{ qty: 20 }, /주문가능금액/], [{ limit: "150" }, /10%/], [{ qty: 2000, limit: "1" }, /수량 상한/], [{ qty: 60, limit: "100" }, /금액 상한/],
    [{ action: "sell" }, /매도 가능 수량 4주/]]) {
    [, out] = await call("/v1/orders/submit", { ...buy, ...change }, live, ORDER);
    assert.equal(out.sent, false); assert.match(out.reason, pattern);
  }
  // Only the broker's regular-session code, and only inside New York hours.
  for (const state of ["012", "002", ""]) {
    marketState = state;
    [, out] = await call("/v1/orders/submit", buy, live, ORDER);
    assert.match(out.reason, /정규장\(004\)이 아닙니다/);
  }
  marketState = "004";
  now = Date.parse("2026-12-22T21:00:00Z");
  [, out] = await call("/v1/orders/submit", buy, live, ORDER);
  assert.match(out.reason, /정규장 시간/);
  now = NOW;
  // The broker's own close (early close included) and unreadable hours refuse.
  now = NOW + 3 * 3600000;
  for (const [value, pattern] of [["0200", /조기 폐장/], ["0000", /마감 시각을 확인하지/], ["", /마감 시각을 확인하지/]]) {
    closes = value;
    [, out] = await call("/v1/orders/submit", buy, live, ORDER);
    assert.match(out.reason, pattern);
  }
  closes = "0600"; now = NOW;
  // The session is read again right before the write: a market that closed meanwhile gets nothing.
  hoursCalls = 0; closeAfter = 1;
  [, out] = await call("/v1/orders/submit", buy, live, ORDER);
  assert.match(out.reason, /정규장\(004\)이 아닙니다/);
  assert.equal(hoursCalls, 2); closeAfter = Infinity;
  // Cancel: US orders only, and never held back by the new-order caps.
  const cancel = { action: "cancel", date: "20261222", orderNo: "77", qty: 3, limit: "99" };
  row77 = { ovrs_exch_vndr_idno: "0401" };
  [, out] = await call("/v1/orders/submit", cancel, live, ORDER);
  assert.match(out.reason, /미국 주식 주문만/);
  row77 = {};
  [, out] = await call("/v1/orders/check", cancel, { ...live, ORDER_MAX_QTY: "1", ORDER_MAX_USD: "1" });
  assert.deepEqual(out.reasons, []);
  // Quote time: a 15-minute delayed or missing quote is never sent.
  [, out] = await call("/v1/orders/check", buy, base);
  assert.deepEqual([out.info.quoteAgeSeconds, out.info.quoteAt], [30, new Date(NOW - 30000).toISOString()]);
  quoteAge = 900;
  [, out] = await call("/v1/orders/submit", buy, live, ORDER);
  assert.match(out.reason, /900초 전/);
  quoteAge = 30; price = "";
  [, out] = await call("/v1/orders/submit", buy, live, ORDER);
  assert.match(out.reason, /시세 시각을 확인하지 못했습니다/);
  price = "100";
  for (const bad of [{ ...buy, qty: 1.5 }, { ...buy, symbol: "a a" }, { ...buy, market: "TSE" }, { ...buy, action: "short" }, { ...buy, limit: 101 }])
    assert.equal((await call("/v1/orders/submit", bad, live, ORDER))[0], 400);
  assert.equal(writes.length, 0);
  // One request, one write, body built by the relay.
  [, out] = await call("/v1/orders/submit", { ...buy, warn_cnfr_yn: "Y", oder_cls_code: "05" }, live, ORDER);
  assert.equal(out.sent, true); assert.equal(out.reply.data.oder_no, 1001);
  assert.deepEqual(writes, [{ path: "/trading/v1/overseas/orders/buy", body: { ovrs_stck_symb_iscd: "AAA", ovrs_exch_vndr_idno: "0537",
    oder_cls_code: "01", oder_cond_cls_code: "0", odqt: 5, ovrs_stck_oder_prc: 101.5, warn_cnfr_yn: "N" } }]);
  // Modify and cancel need a changeable order in today's list.
  [, out] = await call("/v1/orders/submit", { action: "cancel", date: "20261222", orderNo: "77", qty: 4, limit: "99" }, live, ORDER);
  assert.match(out.reason, /가능 수량 3주/);
  [, out] = await call("/v1/orders/submit", { action: "cancel", date: "20261222", orderNo: "78", qty: 1, limit: "99" }, live, ORDER);
  assert.match(out.reason, /찾지 못했습니다/);
  [, out] = await call("/v1/orders/submit", { action: "modify", date: "20261222", orderNo: "77", qty: 3, limit: "100.5" }, live, ORDER);
  assert.equal(out.sent, true);
  assert.deepEqual(writes[1], { path: "/trading/v1/overseas/orders/modify", body: { oder_date: "20261222", orgl_oder_no: 77, oder_cls_code: "01", odqt: 3,
    warn_cnfr_yn: "N", ovrs_stck_oder_prc: 100.5, oder_cond_cls_code: "0" } });
  [, out] = await call("/v1/orders/submit", { action: "cancel", date: "20261222", orderNo: "77", qty: 3, limit: "99" }, live, ORDER);
  assert.equal(writes[2].path, "/trading/v1/overseas/orders/cancel");
  // A lost reply is reported as unknown and never retried.
  sendMode = "drop";
  [, out] = await call("/v1/orders/submit", buy, live, ORDER);
  assert.deepEqual(out, { sent: true, reply: null });
  assert.equal(writes.length, 4);
  console.log("Meritz relay order routes passed: locked by default, separate order token, server checks, one write per request, modify/cancel, no retry.");
} finally { globalThis.fetch = real; }
