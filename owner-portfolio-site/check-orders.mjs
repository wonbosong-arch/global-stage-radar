// 메리츠 주문: the private Site + the real relay build + a fictional Meritz gateway (no real call, no account).
// Run after both builds. Set RADAR_PORTFOLIO_BROWSER=0 to skip the browser part.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

const { default: site } = await import(pathToFileURL(resolve("owner-portfolio-site/dist/server/index.js")));
const { default: relay } = await import(pathToFileURL(resolve("owner-broker-relay/dist/worker.js")));
const require = createRequire(import.meta.url);
const owner = "self@example.invalid";
const READ = "read-token-0123456789abcdefghijklmnopqrstu", ORDER = "order-token-0123456789abcdefghijklmnopqrs";
const db = new DatabaseSync(":memory:");
for (const file of ["0000_owner_portfolio.sql", "0001_meritz_fx.sql", "0002_meritz_orders.sql"])
  db.exec((await readFile("owner-portfolio-site/drizzle/" + file, "utf8")).replaceAll("--> statement-breakpoint", ""));
const d1 = statement => { const q = db.prepare(statement); const b = (...a) => ({ first: async () => q.get(...a) ?? null,
  all: async () => ({ results: q.all(...a) }), run: async () => ({ meta: { changes: Number(q.run(...a).changes) } }) }); return { ...b(), bind: b }; };
const map = new Map();
const relayEnv = { RELAY_TOKEN: READ, ORDER_TOKEN: ORDER, ORDER_MODE: "live", MERITZ_APP_KEY: "fake-key", MERITZ_APP_SECRET: "fake-secret",
  RELAY_CLOCK: () => now, SESSIONS: { get: async k => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); }, delete: async k => { map.delete(k); } } };
let now = Date.parse("2026-12-22T15:00:00Z"); // Tuesday 10:00 New York
let sendMode = "ok", relayDown = false;
const writes = [], today = [];
const real = globalThis.fetch;
const kst = at => { const d = new Date(at + 9 * 3600000).toISOString(); return d.slice(0, 10) + " " + d.slice(11, 19); };
const gateway = async (url, options) => {
  const u = new URL(url);
  if (u.hostname === "127.0.0.1") return real(url, options);
  assert.equal(u.origin, "https://openapi.imeritz.com:9443");
  if (u.pathname === "/oauth2/token") return Response.json({ access_token: "fake-token", expires_in: "3600" });
  if (options.method === "POST") {
    const body = JSON.parse(options.body);
    writes.push({ path: u.pathname, body });
    const orderNo = 100 + writes.length;
    if (body.ovrs_stck_symb_iscd) today.push({ oder_date: "20261222", oder_no: orderNo, ovrs_stck_symb_iscd: body.ovrs_stck_symb_iscd, ovrs_exch_vndr_idno: body.ovrs_exch_vndr_idno,
      seln_byov_clcd: u.pathname.endsWith("/buy") ? "2" : "1", aspr_type_code: "2", odqt: body.odqt, ovrs_stck_oder_prc: String(body.ovrs_stck_oder_prc),
      cntg_qty: 1, ncnt_qty: body.odqt - 1, oder_able_qty: body.odqt - 1, oder_rctf_cncl_cls_code: "0", ovrs_stck_oder_stat_cls_code: "0", oder_exec_ymdh: kst(now) });
    if (sendMode === "drop") throw new TypeError("lost reply");
    return Response.json({ rsp_cd: "0001", data: { oder_no: orderNo, warn_cls_code: "0" } });
  }
  if (u.pathname.endsWith("/market-hours")) return Response.json({ rsp_cd: "5766", data: { ovrs_mkop_cls_code: "004", mrkt_begn_time: "2330", mrkt_fin_time: "0600" } });
  if (u.pathname.endsWith("/today")) return Response.json({ rsp_cd: today.length ? "5766" : "5820", tr_cont: "0", data: today });
  if (u.pathname.endsWith("/trades/minutes")) { const [date, time] = kst(now - 20000).split(" ");
    return Response.json({ rsp_cd: "0000", data: [{ korea_date: date.replaceAll("-", ""), korea_hour: time.replaceAll(":", ""), prpr: "100" }] }); }
  if (u.pathname.endsWith("/estimate")) return Response.json({ rsp_cd: "5766", data: [{ crcd: "USD", oder_crnc_oder_able_camt: "50000" }] });
  if (u.pathname.endsWith("/currencies")) return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [{ crcd: "USD", frcr_amt: "10000", estm_frcr_amt: "10000" }] });
  return Response.json({ rsp_cd: "5766", tr_cont: "0", data: [] });
};
globalThis.fetch = gateway;
const env = { RADAR_OWNER_EMAIL: owner, DB: { prepare: d1 }, MERITZ_RELAY_URL: "https://relay.example.invalid", MERITZ_RELAY_TOKEN: READ,
  MERITZ_ORDER_TOKEN: ORDER, MERITZ_CLOCK: () => now, MERITZ_RELAY_FETCH: async (url, options) => {
    if (relayDown && String(url).endsWith("/submit")) { await relay.fetch(new Request(url, options), relayEnv); throw new TypeError("reply lost"); }
    return relay.fetch(new Request(url, { method: options.method, headers: options.headers, body: options.body }), relayEnv);
  } };
const origin = "https://portfolio.example.invalid";
const call = async (path, body, { e = env, email = owner, headers = { Origin: origin }, method } = {}) => {
  const r = await site.fetch(new Request(origin + path, { method: method ?? (body ? "POST" : "GET"), headers: { ...(email ? { "oai-authenticated-user-email": email } : {}),
    ...(body ? { "Content-Type": "application/json", ...headers } : {}) }, body: body ? JSON.stringify(body) : undefined }), e);
  return [r.status, await r.json().catch(() => null)];
};
const plan = { side: "buy", market: "NASDAQ", symbol: "AAA", limit: "101.5", qty: 5, count: 1, intervalMinutes: 5 };
const reset = () => db.exec("DELETE FROM meritz_order_intents; DELETE FROM meritz_order_plans");
const myLimits = { maxOrderUsd: 2000, maxOrderQty: 100, dailyCount: 20, dailyUsd: 20000 };
try {
  // Owner only, own origin only.
  for (const [email, code] of [[null, 401], ["other@example.invalid", 404]]) {
    assert.equal((await call("/api/orders", null, { email }))[0], code);
    assert.equal((await call("/api/orders/submit", { id: "x", confirm: true }, { email }))[0], code);
  }
  for (const headers of [{}, { Origin: "https://evil.example.invalid" }, { Origin: origin, "Sec-Fetch-Site": "cross-site" }, { Origin: origin, "Content-Type": "text/plain" }])
    assert.equal((await call("/api/orders/plan", plan, { headers }))[0], 403);
  assert.equal((await call("/api/orders/plan", { ...plan, qty: 1.5 }))[0], 400);

  // Nothing can be confirmed until the owner saves limits.
  let [, state] = await call("/api/orders/plan", plan);
  let [, first] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  assert.equal(first.state, "blocked"); assert.match(first.reasons.join(), /상한을 먼저 저장/);
  assert.equal((await call("/api/orders/limits", { ...myLimits, dailyCount: -1 }))[0], 400);
  [, state] = await call("/api/orders/limits", myLimits);
  assert.deepEqual(state.limits, myLimits);
  // Single order: preview never sends; two concurrent clicks send once.
  [, state] = await call("/api/orders/plan", plan);
  const planId = state.plan.id;
  let [, p] = await call("/api/orders/prepare", { planId, index: 1 });
  assert.equal(p.state, "prepared"); assert.equal(writes.length, 0);
  assert.equal((await call("/api/orders/submit", { id: p.id }))[0], 400);
  const both = await Promise.all([1, 2].map(() => call("/api/orders/submit", { id: p.id, confirm: true })));
  assert.deepEqual(both.map(x => x[1].result.state).sort(), ["accepted", "already_used_or_expired"]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.ovrs_stck_oder_prc, 101.5);
  assert.equal((await call("/api/orders/prepare", { planId, index: 1 }))[1].state, "existing");
  // Submit ignores anything but the stored id: no free-form order.
  assert.equal((await call("/api/orders/submit", { id: crypto.randomUUID(), confirm: true, qty: 999 }))[1].result.state, "already_used_or_expired");

  // Expired preview does not send; a fresh preview may replace it.
  reset(); [, state] = await call("/api/orders/plan", plan);
  [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  now += 46000;
  assert.equal((await call("/api/orders/submit", { id: p.id, confirm: true }))[1].result.state, "already_used_or_expired");
  assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 1 }))[1].state, "prepared");
  assert.equal(writes.length, 1);

  // Replacing the plan or changing limits voids an unused confirmation.
  for (const change of [() => call("/api/orders/plan", { ...plan, symbol: "BBB" }), () => call("/api/orders/limits", myLimits)]) {
    reset(); await call("/api/orders/limits", myLimits);
    [, state] = await call("/api/orders/plan", plan);
    [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
    assert.equal(p.state, "prepared");
    await change();
    assert.equal((await call("/api/orders/submit", { id: p.id, confirm: true }))[1].result.state, "already_used_or_expired");
  }
  assert.equal(writes.length, 1);
  // The owner's per-order limit applies at preview and again at submit.
  reset(); [, state] = await call("/api/orders/plan", { ...plan, qty: 30 });
  [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  assert.equal(p.state, "blocked"); assert.match(p.reasons.join(), /1건 금액 상한 2000/);

  // Locks: no order token on the Site, or the relay not live → check only, nothing stored or sent.
  reset(); [, state] = await call("/api/orders/plan", plan);
  const locked = { ...env, MERITZ_ORDER_TOKEN: undefined };
  assert.equal((await call("/api/orders", null, { e: locked }))[1].armed, false);
  assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 1 }, { e: locked }))[1].state, "locked");
  relayEnv.ORDER_MODE = undefined;
  assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 1 }))[1].state, "locked");
  relayEnv.ORDER_MODE = "live";
  [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  relayEnv.ORDER_MODE = undefined;
  assert.equal((await call("/api/orders/submit", { id: p.id, confirm: true }))[1].result.state, "blocked", "relay lock at submit time");
  relayEnv.ORDER_MODE = "live";
  assert.equal(writes.length, 1);

  // Equal slices: due window, no catching up, no carry-over.
  reset(); now = Date.parse("2026-12-22T15:00:00Z");
  assert.equal((await call("/api/orders/plan", { ...plan, qty: 10, count: 3, intervalMinutes: 500 }))[0], 400);
  [, state] = await call("/api/orders/plan", { ...plan, qty: 10, count: 3, intervalMinutes: 10 });
  assert.deepEqual(state.plan.slices.map(x => x.qty), [4, 3, 3]);
  assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 2 }))[0], 409);
  now += 21 * 60000;
  assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 1 }))[0], 409);
  assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 2 }))[0], 409);
  [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 3 });
  assert.equal(p.preview.qty, 3);
  assert.equal((await call("/api/orders/submit", { id: p.id, confirm: true }))[1].result.state, "accepted");
  assert.equal(writes.length, 2); assert.equal(writes[1].body.odqt, 3);
  now = Date.parse("2026-12-22T21:30:00Z");
  assert.equal((await call("/api/orders/plan", { ...plan, count: 2 }))[0], 409, "no slice plan outside the session");

  // Today's fills, modify and cancel.
  now = Date.parse("2026-12-22T15:40:00Z");
  let [, list] = await call("/api/orders/today");
  const open = list.orders.at(-1);
  assert.deepEqual([open.filled, open.remaining], [1, 2]);
  [, p] = await call("/api/orders/prepare", { key: crypto.randomUUID(), change: { action: "modify", date: open.date, orderNo: open.orderNo, qty: 2, limit: "100" } });
  assert.equal(p.state, "prepared");
  assert.equal((await call("/api/orders/submit", { id: p.id, confirm: true }))[1].result.state, "accepted");
  assert.equal(writes[2].path, "/trading/v1/overseas/orders/modify");
  [, p] = await call("/api/orders/prepare", { key: crypto.randomUUID(), change: { action: "cancel", date: open.date, orderNo: open.orderNo, qty: 2, limit: "100" } });
  await call("/api/orders/submit", { id: p.id, confirm: true });
  assert.equal(writes[3].path, "/trading/v1/overseas/orders/cancel");

  // Lost reply after the broker received it: unknown, blocks others, and reconciliation keeps the broker's real state.
  for (const drop of ["broker", "relay"]) {
    reset(); today.length = 0; if (drop === "broker") sendMode = "drop"; else relayDown = true;
    [, state] = await call("/api/orders/plan", plan);
    [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
    const count = writes.length;
    const [, out] = await call("/api/orders/submit", { id: p.id, confirm: true });
    assert.equal(out.result.state, "unknown", drop);
    sendMode = "ok"; relayDown = false;
    const [, next] = await call("/api/orders/plan", plan);
    const [, q] = await call("/api/orders/prepare", { planId: next.plan.id, index: 1 });
    assert.equal((await call("/api/orders/submit", { id: q.id, confirm: true }))[1].result.state, "already_used_or_expired", "blocked while unresolved");
    assert.equal(writes.length, count + 1);
    // Reconciliation never links by itself, and "not found" cannot override an order the broker does list.
    now += 61000;
    const [, offered] = await call("/api/orders/reconcile", { id: p.id, notFound: true, checkedHistory: true });
    assert.deepEqual([offered.outcome, offered.candidates.length, offered.attempts[0].state], ["choose", 1, "unknown"]);
    const row = offered.candidates[0];
    // Two clicks at once settle it once.
    const both = await Promise.all([1, 2].map(() => call("/api/orders/reconcile", { id: p.id, orderNo: row.orderNo, date: row.date })));
    assert.ok(both.every(([status]) => status === 200 || status === 409));
    const [, matched] = await call("/api/orders");
    const kept = matched.attempts.find(x => x.id === p.id);
    assert.deepEqual([kept.state, kept.orderId], ["accepted", String(100 + writes.length)]);
    assert.match(kept.message, /체결 1 \/ 미체결 4 .*거래일 \d{8}/);
    assert.equal(JSON.parse(db.prepare("SELECT broker_row FROM meritz_order_intents WHERE id=?").get(p.id).broker_row).date, row.date);
    assert.equal(writes.length, count + 1, "reconciliation sends nothing");
    now -= 61000;
  }
  // Not in the broker list: stays blocked until the owner says so after a minute. A refused order is kept as refused.
  for (const listed of ["nothing", "refused", "two", "other-time", "next-day"]) {
    reset(); today.length = 0; sendMode = "drop";
    [, state] = await call("/api/orders/plan", plan);
    [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
    await call("/api/orders/submit", { id: p.id, confirm: true });
    sendMode = "ok";
    if (listed === "nothing" || listed === "next-day") today.length = 0;
    if (listed === "refused") Object.assign(today[0], { ovrs_stck_oder_stat_cls_code: "1", ovrs_stck_rfus_reas: "잔고 부족" });
    if (listed === "two") today.push({ ...today[0], oder_no: 999 });
    if (listed === "other-time") today[0].oder_exec_ymdh = kst(now - 6 * 3600000);
    const sentAt = now;
    let [, got] = await call("/api/orders/reconcile", { id: p.id });
    const pick = orderNo => call("/api/orders/reconcile", { id: p.id, orderNo, date: today[0].oder_date });
    if (listed === "other-time") {
      // Any possible match keeps it locked, whatever its time says.
      assert.deepEqual([got.outcome, got.candidates.length], ["choose", 1]);
      now += 61000;
      assert.equal((await call("/api/orders/reconcile", { id: p.id, notFound: true, checkedHistory: true }))[1].attempts[0].state, "unknown");
    } else if (listed === "nothing") {
      assert.deepEqual([got.outcome, got.earlier, got.attempts[0].state], ["none", false, "unknown"]);
      assert.equal((await call("/api/orders/reconcile", { id: p.id, notFound: true }))[0], 409, "too soon");
      now += 61000;
      [, got] = await call("/api/orders/reconcile", { id: p.id, notFound: true });
      assert.equal(got.attempts[0].state, "not_found");
      assert.equal((await call("/api/orders/prepare", { planId: state.plan.id, index: 1 }))[1].state, "existing", "same slice is never resent");
    } else if (listed === "next-day") {
      // Today's list proves nothing about an earlier trade date: it needs its own confirmation, and it keeps counting.
      now += 86400000;
      [, got] = await call("/api/orders/reconcile", { id: p.id, notFound: true });
      assert.deepEqual([got.outcome, got.earlier, got.attempts[0].state], ["none", true, "unknown"]);
      const limited = { ...myLimits, dailyCount: 1 };
      await call("/api/orders/limits", limited);
      const [, fresh] = await call("/api/orders/plan", plan);
      const [, q] = await call("/api/orders/prepare", { planId: fresh.plan.id, index: 1 });
      assert.match(q.reasons.join(), /하루 상한/, "unconfirmed orders keep counting");
      [, got] = await call("/api/orders/reconcile", { id: p.id, notFound: true, checkedHistory: true });
      assert.equal(got.attempts.find(x => x.id === p.id).state, "not_found");
    } else if (listed === "refused") {
      [, got] = await pick(String(today[0].oder_no));
      assert.equal(got.attempts[0].state, "rejected"); assert.match(got.attempts[0].message, /잔고 부족/);
    } else {
      assert.deepEqual([got.outcome, got.candidates.length, got.attempts[0].state], ["choose", 2, "unknown"]);
      assert.equal((await pick("12345"))[1].outcome, "choose");
      [, got] = await pick("999");
      assert.deepEqual([got.attempts[0].state, got.attempts[0].orderId], ["accepted", "999"]);
    }
    now = sentAt;
  }

  // Two different confirmations clicked at the same moment: only one is sent while the other is in flight.
  reset(); today.length = 0;
  [, state] = await call("/api/orders/plan", plan);
  const [, one] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  today.push({ oder_date: "20261222", oder_no: 5, orgl_oder_no: 0, ovrs_stck_symb_iscd: "AAA", ovrs_exch_vndr_idno: "0537", seln_byov_clcd: "2",
    aspr_type_code: "2", odqt: 3, ovrs_stck_oder_prc: "90", cntg_qty: 0, ncnt_qty: 3, oder_able_qty: 3, oder_rctf_cncl_cls_code: "0", ovrs_stck_oder_stat_cls_code: "0" });
  const [, two] = await call("/api/orders/prepare", { change: { action: "cancel", date: "20261222", orderNo: "5", qty: 1, limit: "90" }, key: crypto.randomUUID() });
  assert.deepEqual([one.state, two.state], ["prepared", "prepared"]);
  const sentBefore = writes.length;
  const clicks = await Promise.all([one.id, two.id].map(id => call("/api/orders/submit", { id, confirm: true })));
  assert.equal(writes.length, sentBefore + 1);
  assert.deepEqual(clicks.map(([, x]) => x.result.state).sort(), ["accepted", "already_used_or_expired"]);

  // A modification counts toward the daily amount; a cancel is not held back by any limit.
  reset();
  db.prepare("INSERT INTO meritz_order_intents(id, owner, execution_key, expires, attempted_at, request_json, state) VALUES (?,'owner','seed',0,?,?,'accepted')")
    .run(crypto.randomUUID(), now, JSON.stringify({ action: "buy", qty: 10, limit: "100" }));
  await call("/api/orders/limits", { ...myLimits, dailyUsd: 1200 });
  today.length = 0;
  today.push({ oder_date: "20261222", oder_no: 5, orgl_oder_no: 0, ovrs_stck_symb_iscd: "AAA", ovrs_exch_vndr_idno: "0537", seln_byov_clcd: "2",
    aspr_type_code: "2", odqt: 3, ovrs_stck_oder_prc: "90", cntg_qty: 0, ncnt_qty: 3, oder_able_qty: 3, oder_rctf_cncl_cls_code: "0", ovrs_stck_oder_stat_cls_code: "0" });
  const change = action => call("/api/orders/prepare", { change: { action, date: "20261222", orderNo: "5", qty: 3, limit: "100" }, key: crypto.randomUUID() });
  assert.match((await change("modify"))[1].reasons.join(), /하루 상한/);
  assert.equal((await change("cancel"))[1].state, "prepared");
  db.exec("DELETE FROM meritz_order_limits");
  assert.equal((await change("cancel"))[1].state, "prepared", "cancel needs no saved limits");
  await call("/api/orders/limits", myLimits);

  // Daily cap.
  reset();
  const insert = db.prepare("INSERT INTO meritz_order_intents(id, owner, execution_key, expires, attempted_at, request_json, state) VALUES (?,'owner',?,0,?,?,'accepted')");
  [, state] = await call("/api/orders/plan", plan);
  [, p] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  assert.equal(p.state, "prepared");
  // The cap fills up after the preview: refused at submit, and at the next preview.
  for (let i = 0; i < 20; i++) insert.run(crypto.randomUUID(), "k" + i, now, JSON.stringify({ action: "buy", qty: 1, limit: "1" }));
  const before = writes.length;
  const [, capped] = await call("/api/orders/submit", { id: p.id, confirm: true });
  assert.equal(capped.result.state, "blocked"); assert.match(capped.result.message, /하루 상한/);
  const [, again] = await call("/api/orders/prepare", { planId: state.plan.id, index: 1 });
  assert.equal(again.state, "blocked"); assert.match(again.reasons.join(), /하루 상한/);
  assert.equal(writes.length, before);
  const js = await (await site.fetch(new Request(origin + "/app.js", { headers: { "oai-authenticated-user-email": owner } }), env)).text();
  assert.doesNotMatch(js, /MERITZ_|order-token|oauth2\/token|setInterval/);
  console.log("Meritz orders passed: owner/origin gate, preview never sends, one send per confirmation, locks, equal slices, fills, modify/cancel, owner limits, voided confirmations, broker reconciliation, unknown blocks.");

  if (process.env.RADAR_PORTFOLIO_BROWSER !== "0") {
    const { chromium } = require("playwright");
    reset(); today.length = 0; now = Date.parse("2026-12-22T15:00:00Z");
    let planHold = null;
    const server = createServer(async (incoming, outgoing) => {
      const headers = { ...incoming.headers, "oai-authenticated-user-email": owner };
      const options = { method: incoming.method, headers };
      if (!["GET", "HEAD"].includes(incoming.method)) { options.body = Readable.toWeb(incoming); options.duplex = "half"; }
      const result = await site.fetch(new Request(local + incoming.url, options), env);
      if (incoming.url === "/api/orders/plan" && planHold) await planHold;
      outgoing.writeHead(result.status, Object.fromEntries(result.headers));
      if (result.body) Readable.fromWeb(result.body).pipe(outgoing); else outgoing.end();
    });
    await new Promise(done => server.listen(0, "127.0.0.1", done));
    const local = "http://127.0.0.1:" + server.address().port;
    const browser = await chromium.launch({ args: ["--no-sandbox"] });
    try {
      for (const width of [1440, 390]) {
        reset(); today.length = 0; db.exec("DELETE FROM meritz_order_limits");
        const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
        const failures = [];
        page.on("pageerror", error => failures.push(error.message));
        page.setDefaultTimeout(8000);
        const narrow = width === 390, order = page.getByRole("region", { name: "주문 입력" }), progress = page.getByRole("region", { name: "분할 주문 진행" }), todayList = page.getByRole("region", { name: "당일 주문" });
        const open = async (scope, text) => { const head = scope.locator(".fold-head").filter({ hasText: text }).first(); if (await head.getAttribute("aria-expanded") !== "true") await head.click(); };
        // An address kept from before the screens were joined still opens the orders.
        await page.goto(local + "/?view=meritz");
        await page.getByLabel("미국 티커 직접 입력").fill("aaa");
        await page.getByRole("button", { name: "열기" }).click();
        await order.getByRole("heading", { name: /^AAA/ }).waitFor();
        await order.getByLabel("지정가").fill("101.5");
        await order.getByLabel("수량(주)").fill("7");
        if (narrow) await open(order, "분할");
        await order.getByLabel("분할 횟수").fill("2");
        // The exchange is never guessed for a typed ticker.
        await order.getByRole("button", { name: /^이대로 주문 계획/ }).click();
        await page.getByText("거래소를 고르세요.").waitFor();
        await order.getByLabel("거래소").selectOption("NASDAQ");
        let release;
        planHold = new Promise(done => { release = done; });
        await order.getByRole("button", { name: /^이대로 주문 계획/ }).click();
        // The reply redraws the screen, so nothing can be typed into it while the request is running.
        assert.equal(await page.getByLabel("1건 수량").isDisabled(), true);
        assert.equal(await order.getByLabel("지정가").isDisabled(), true);
        release(); planHold = null;
        const count = writes.length;
        await progress.getByRole("heading", { name: "AAA 7주를 2번에 나눠 매수" }).waitFor();
        await page.getByText("상한을 저장하기 전에는 주문을 보낼 수 없습니다.").waitFor();
        for (const [label, value] of [["1건 금액", "2000"], ["1건 수량", "100"], ["하루 건수", "20"], ["하루 금액", "20000"]]) await page.getByLabel(label).fill(value);
        await page.getByRole("button", { name: "상한 저장", exact: true }).click();
        await page.getByText("주문 상한을 저장했습니다.").waitFor();
        assert.equal(await page.getByLabel("1건 금액").count(), 0, "saved limits fold away");
        // The plan made from this form is not offered again until the form differs from it.
        assert.equal(await order.getByRole("button", { name: /^이대로 주문 계획/ }).count(), 0);
        await progress.getByRole("button", { name: "1회차 4주 확인하기" }).click();
        const confirm = page.getByRole("group", { name: "주문 확인" });
        await confirm.getByText("AAA 4주, $406").waitFor();
        await confirm.getByText(/1회차 매수/).waitFor();
        await confirm.getByText("$101.50").waitFor();
        assert.equal(writes.length, count, "preview sends nothing");
        // On a phone the confirmation stands alone, without the form above it.
        assert.equal(await order.count(), narrow ? 0 : 1);
        if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/orders-preview-" + width + ".png", fullPage: true });
        await confirm.getByRole("button", { name: "AAA 4주 매수 주문 보내기" }).dblclick();
        await page.getByText(/주문이 접수됐습니다\. 주문번호/).waitFor();
        assert.equal(writes.length, count + 1, "double click sends once");
        assert.equal(await confirm.count(), 0);
        if (narrow) await progress.getByRole("button", { name: "모든 회차 보기" }).click();
        const rounds = progress.getByRole("list", { name: "회차" });
        await rounds.getByText("일부 체결 1 / 4주").waitFor();
        await progress.getByText("체결 1 / 7주").waitFor();
        assert.equal(await progress.getByRole("button", { name: "2회차 3주 확인하기" }).isDisabled(), true, "next slice not due");
        if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/orders-" + width + ".png", fullPage: true });
        if (narrow) await open(todayList, "당일 주문");
        await todayList.getByRole("button", { name: "취소", exact: true }).click();
        await page.getByRole("button", { name: "취소 확인하기" }).click();
        await confirm.getByRole("button", { name: /취소 보내기$/ }).click();
        await page.getByText(/주문이 접수됐습니다/).waitFor();
        assert.equal(writes.at(-1).path, "/trading/v1/overseas/orders/cancel");
        // An unknown result locks new orders and is compared with the broker list from the screen.
        if (narrow) await open(order, "분할");
        await order.getByLabel("분할 횟수").fill("1");
        await order.getByRole("button", { name: /^이대로 주문 계획/ }).click();
        await progress.getByRole("button", { name: "1회차 7주 확인하기" }).click();
        await confirm.getByText("정규장").waitFor();
        await confirm.getByText(/^\$100 \(\d+초 전\)$/).waitFor();
        sendMode = "drop";
        await confirm.getByRole("button", { name: /주문 보내기$/ }).click();
        await page.getByRole("alert").getByText(/접수됐는지 아직 모릅니다/).waitFor();
        assert.equal(await progress.getByRole("button", { name: /확인하기$/ }).count(), 0, "no next order while a result is unknown");
        if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/orders-unknown-" + width + ".png", fullPage: true });
        await page.getByRole("button", { name: "증권사 내역과 대조" }).click();
        sendMode = "ok";
        await page.getByRole("button", { name: /^주문번호 \d+, AAA/ }).click();
        await page.getByText("대조 결과: 접수됨").waitFor();
        // The other views still render.
        await page.locator("#navigation").getByRole("button", { name: "기록" }).click();
        await page.getByRole("heading", { name: "메리츠 해외주식 · 읽기 전용" }).waitFor();
        await page.locator("#navigation").getByRole("button", { name: "주문" }).click();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no page-wide sideways scroll");
        assert.deepEqual(failures, []);
        await page.context().close();
      }
      console.log("Meritz orders browser checks passed (1440 and 390 px).");
    } finally { await browser.close(); server.close(); }
  }
} finally { globalThis.fetch = real; }
