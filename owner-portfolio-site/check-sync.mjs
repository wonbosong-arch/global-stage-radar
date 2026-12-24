// The Meritz balance as the reference for holdings and cash (README.md): the calculation, then the page in Chromium with
// a stand-in /api/meritz. Every value is fictional. Run after `node owner-portfolio-site/build.mjs`;
// RADAR_PORTFOLIO_BROWSER=0 skips the browser part.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const core = require("./src/portfolio-core.js");
const at = new Date().toISOString();
const holding = (symbol, qty, average, last, currency = "USD") => ({ code: symbol + ".X", symbol, market: "0537", kind: "보통", qty, currency, average, last, value: null, value_usd: null });
const money = (currency, cash, estimated = cash) => ({ currency, cash, estimated, cash_usd: null });
const snapshot = (holdings, currencies = [money("USD", 1000)], rates = []) => ({ status: "ok", fetched_at: at, holdings, currencies, buying_power: [],
  fx: { rates, missing: [], error: null }, usd: { cash: 1000, holdings: 0, total: 1000, partial: false, excluded_currencies: [], excluded_holdings: [] } });
const on = date => () => date;
const apply = (state, data, date) => core.cleanState(core.applyBroker(state, data, on(date)));
const plan = { tiers: [{ mode: "price", price: 90, qty_mode: "qty", qty: 5 }] };

// ---------- Calculation ----------
let state = core.cleanState({ ...core.emptyState(), cash: [{ currency: "USD", amount: 77 }],
  holdings: [{ id: "h1", asset_id: null, symbol: "AAA", name: "", currency: "USD", qty: 1, avg_price: 1, entry_date: "2026-10-01", lot: 1 }], position_plans: { AAA: plan } });
assert.equal(core.brokerOn(state), false, "the typed ledger is used until the first good read");
state = apply(state, snapshot([holding("AAA", 10, 80, 100), holding("AAA", 30, 100, 100), holding("BBB", 5, null, null), holding("7203", 100, 2500, 3000, "JPY"), holding("VNM", 3, 10, 11, "VND")],
  [money("USD", 1000), money("JPY", 15000), money("VND", 9)], [{ currency: "JPY", rate: 150, date: at.slice(0, 10), stale: false }]), "2026-12-01");
let open = core.positions(state).list;
assert.deepEqual(open.map(item => [item.key, item.qty, item.avg_price, item.entry_date]), [["AAA", 40, 95, "2026-10-01"], ["BBB", 5, null, null], ["7203.JPY", 100, 2500, null]],
  "rows of one stock are added up, and typed entry dates are kept");
assert.equal(state.position_plans.AAA.tiers.length, 1, "the typed stop plan is kept");
assert.deepEqual(core.cashBalances(state).map(item => [item.currency, item.amount]), [["USD", 1000], ["JPY", 15000]], "Meritz cash replaces typed cash");
assert.deepEqual(state.broker.skipped, ["VNM (VND)", "VND 현금"]);
const quotes = new Map(open.map(item => [item.key, { price: item.last }]));
const value = core.valuate(state, quotes, Date.now(), state.position_plans);
assert.equal(Math.round(value.equity_usd), 40 * 100 + 100 * 3000 / 150, "converted with the rate of the read");
assert(value.missing >= 1, "a holding without a price is reported, not counted as zero");
// A later read: a new holding is dated, a missing one keeps its plan, and the same average price means the same position.
state = apply(state, snapshot([holding("CCC", 1, 10, 10)], [money("USD", 1000), money("JPY", 0)]), "2026-12-02");
assert.deepEqual([state.broker_entries.CCC.entry_date, state.broker_entries.CCC.auto], ["2026-12-02", true]);
assert.equal(state.broker_entries.AAA.gone, "2026-12-02");
const missing = state;
state = apply(missing, snapshot([holding("AAA", 40, 95, 100)]), "2026-12-05");
assert.deepEqual([state.broker_entries.AAA.entry_date, state.position_plans.AAA.tiers.length, state.broker_entries.AAA.gone], ["2026-10-01", 1, null]);
state = apply(missing, snapshot([holding("AAA", 7, 120, 121)]), "2026-12-05");
assert.deepEqual([state.broker_entries.AAA.entry_date, state.broker_entries.AAA.auto, state.position_plans.AAA], ["2026-12-05", true, undefined], "bought again: a new position");
state = apply(missing, snapshot([holding("AAA", 7, 120, 121)]), "2026-12-02");
assert.equal(state.broker_entries.AAA.entry_date, "2026-10-01", "back on the same day is still the same position");
state.settings.broker_sync = false;
assert.deepEqual(core.positions(state).list.map(item => [item.symbol, item.qty]), [["AAA", 1]], "switched off: the typed ledger again");
assert.deepEqual(core.cashBalances(state).map(item => item.amount), [77]);
assert.throws(() => core.cleanState({ ...core.emptyState(), broker: { at, holdings: [{ key: "A", symbol: "A", currency: "USD", qty: -1 }], cash: [], fx: {} } }));

// ---------- Estimated cash is the basis (issue #463) ----------
const cashOf = data => core.cashBalances(data).map(item => [item.currency, item.amount]);
const totalOf = data => core.valuate(data, new Map([["AAA", { price: 100 }]]), Date.now());
const stock = (qty, currencies, extra = {}) => ({ ...snapshot(qty ? [holding("AAA", qty, 80, 100)] : [], currencies), ...extra });
let basis = apply(core.emptyState(), stock(0, [money("USD", 0, 10000)]), "2026-12-24");
assert.deepEqual([cashOf(basis), totalOf(basis).total_usd], [[["USD", 10000]], 10000], "sold, not settled: the proceeds are counted");
basis = apply(basis, stock(100, [money("USD", 10000, 0)]), "2026-12-24");
assert.deepEqual([totalOf(basis).total_usd, basis.broker.cash[0].current], [10000, 10000], "bought, not settled: not counted twice");
basis = apply(basis, stock(100, [money("USD", 0, 0)]), "2026-12-26");
assert.equal(totalOf(basis).total_usd, 10000, "settled: the same total");
assert.equal(totalOf(apply(basis, stock(100, [money("USD", 0, -500)]), "2026-12-26")).total_usd, 9500, "a negative estimate is subtracted");
// A read that lost an estimate keeps the whole complete balance; it is never zero or the current cash.
for (const lost of [stock(1, [money("USD", 9999, null)]), stock(1, [money("USD", 1, 1)], { krw_missing: true })]) {
  assert.ok(core.brokerHeld(basis, lost).length);
  assert.deepEqual(core.applyBroker(basis, lost, on("2026-12-27")), basis);
}
// With nothing complete to keep, holdings show, the currency is named and the day is not recorded.
const partial = apply(core.emptyState(), stock(10, [money("USD", 9999, null)], { krw_missing: true }), "2026-12-24");
const partialValue = totalOf(partial);
assert.deepEqual([partialValue.total_usd, partialValue.complete, partialValue.missing, partial.broker.unknown], [1000, false, 2, ["KRW", "USD"]]);
assert.equal(core.recordValuation(partial, partialValue, "2026-12-24", null), null);
assert.match(partialValue.errors.join(), /KRW 추정 예수금을 확인하지 못해/);
// A balance saved before this change is on the current cash: it is marked, and never preferred over a new read.
const legacy = () => core.cleanState({ ...core.emptyState(), broker: { at, holdings: [], cash: [{ currency: "USD", amount: 5 }], fx: {} } });
assert.deepEqual([legacy().broker.basis, core.brokerHeld(legacy(), stock(0, [money("USD", 0, null)]))], [null, []]);

// Estimates that disagree, or another currency used as margin, are not a confirmed total (WonBot review of #464).
for (const doubt of [{ mismatched: ["USD"] }, { cross_margin: true }]) {
  const lost = stock(1, [money("USD", 0, 1200)], doubt);
  assert.ok(core.brokerHeld(basis, lost).length, "a confirmed balance is kept");
  assert.deepEqual(core.applyBroker(basis, lost, on("2026-12-27")), basis);
  const first = apply(core.emptyState(), lost, "2026-12-27"), firstValue = totalOf(first);
  assert.deepEqual([firstValue.total_usd, firstValue.complete, firstValue.unverified.length], [1300, false, 1]);
  assert.equal(core.recordValuation(first, firstValue, "2026-12-27", null), null, "no automatic record");
  assert.equal(core.withToday(first, firstValue, "2026-12-27"), first);
  assert.equal(core.projection(firstValue, { key: "AAA", side: "buy", qty: 1, limit: 100, currency: "USD", stop: 90, fx_rate: 1 }).weight_after, null, "no weight");
  // It clears by itself with the next confirmed read.
  assert.equal(totalOf(apply(first, stock(1, [money("USD", 0, 1200)]), "2026-12-28")).complete, true);
}
assert.equal(totalOf(legacy()).complete, false, "a current-cash balance is not recorded or used for weights");

// A currency that drops out of both inquiries is not a zero (second review of #464).
const won = money("KRW", 0, 14000), rates = [{ currency: "KRW", rate: 1400, date: at.slice(0, 10), stale: false }];
const both = (currencies, extra = {}) => ({ ...snapshot([holding("AAA", 1, 80, 100)], currencies, rates), ...extra });
const had = apply(core.emptyState(), both([money("USD", 70), won]), "2026-12-24");
assert.equal(totalOf(had).total_usd, 180);
const dropped = both([won]);
assert.deepEqual([core.brokerVanished(had, dropped), core.brokerHeld(had, dropped)], [["USD"], ["USD 추정 예수금 확인 불가"]]);
assert.deepEqual(core.applyBroker(had, dropped, on("2026-12-25")), had, "the confirmed balance stays and nothing is recorded");
// Stated zeros, in either inquiry, are a normal result; so is the owner's own check.
for (const zero of [both([money("USD", 0), won]), both([won], { buying_power: [{ currency: "USD", amount: 0, estimated: 0 }] })])
  assert.deepEqual([core.brokerHeld(had, zero), totalOf(apply(had, zero, "2026-12-25")).total_usd, totalOf(apply(had, zero, "2026-12-25")).complete], [[], 110, true]);
const checked = core.cleanState(core.applyBroker(had, dropped, on("2026-12-25"), ["USD"]));
assert.deepEqual([totalOf(checked).total_usd, totalOf(checked).complete], [110, true]);
// Over an unconfirmed saved balance it is applied, but stays unknown until something says what it is.
let loose = apply(core.emptyState(), both([money("USD", 70), won], { cross_margin: true }), "2026-12-24");
for (const day of ["2026-12-25", "2026-12-26"]) {
  loose = apply(loose, dropped, day);
  assert.deepEqual([loose.broker.unknown, totalOf(loose).complete], [["USD"], false], day);
}
// With no saved balance, holding a USD stock does not imply USD cash.
assert.deepEqual([totalOf(apply(core.emptyState(), dropped, "2026-12-24")).complete], [true]);

// ---------- Matching holdings to GSR rows that often state no currency (issue #456) ----------
const watch = (symbol, exchange, extra = {}) => ({ asset_id: "us-research/" + exchange + ":" + symbol, symbol, name: "가상 " + symbol, currency: null, exchange,
  close: 99, last_daily_date: "2026-12-22", data_stale: false, level: null, ...extra });
const matchRows = [watch("NASQ", "NAS"), watch("NYSQ", "NYS"), watch("AMSQ", "AMS"), watch("TOKQ", "TSE"), watch("HKGQ", "HKS"), watch("SHAQ", "SHS"),
  watch("SZNQ", "SZS"), watch("SEOQ", "KRX"), watch("SAID", "NAS", { currency: "USD" }), watch("OTHR", "NAS", { currency: "EUR" }), watch("UNKN", "XXX"),
  watch("TWIN", "NAS"), watch("TWIN", "NAS", { asset_id: "us-etf/NAS:TWIN" }), watch("DUAL", "NAS"), watch("DUAL", "NYS")]
  .map(row => ({ ...row, id: row.asset_id, currency: core.watchCurrency(row) }));
const match = (symbol, code = "USD", market, assetId = null) => core.matchWatch({ symbol, currency: code, market, asset_id: assetId }, matchRows);
for (const [symbol, code] of [["NASQ", "USD"], ["NYSQ", "USD"], ["AMSQ", "USD"], ["TOKQ", "JPY"], ["HKGQ", "HKD"], ["SHAQ", "CNY"], ["SZNQ", "CNY"], ["SEOQ", "KRW"], ["SAID", "USD"]])
  assert.equal(match(symbol, code).row?.symbol, symbol, symbol);
assert.deepEqual([match("OTHR").reason, match("UNKN").reason, match("TWIN").reason, match("DUAL").reason, match("NONE").reason],
  ["mismatch", "mismatch", "ambiguous", "ambiguous", "absent"], "a stated other currency, an unknown code, two candidates and no candidate stay unlinked");
assert.equal(match("NASQ", "JPY").row, null);
assert.equal(match("DUAL", "USD", "0321").row.exchange, "NYS", "the confirmed Meritz market code picks the venue");
assert.equal(match("NASQ", "USD", "0321").reason, "mismatch");
assert.equal(match("NASQ", "USD", "9999").row.exchange, "NAS", "an unconfirmed market code is not guessed at");
assert.equal(match("TWIN", "USD", undefined, "us-etf/NAS:TWIN").row.id, "us-etf/NAS:TWIN", "a saved link is kept");
assert.ok(core.watchHeld({ data_stale: true }) && core.watchHeld({ hold: "transfer" }) && !core.watchHeld({ data_stale: false, hold: null }));

// ---------- Page ----------
if (process.env.RADAR_PORTFOLIO_BROWSER !== "0") {
  const { chromium } = require("playwright");
  const { default: site } = await import(pathToFileURL(resolve("owner-portfolio-site/dist/server/index.js")));
  const owner = "owner@example.invalid";
  const browser = await chromium.launch();
  try {
    await Promise.all([1440, 390].map(async width => {
      const db = new DatabaseSync(":memory:");
      for (const file of ["0000_owner_portfolio.sql", "0001_meritz_fx.sql", "0002_meritz_orders.sql"])
        db.exec((await readFile(new URL("./drizzle/" + file, import.meta.url), "utf8")).replaceAll("--> statement-breakpoint", ""));
      const prepare = sql => {
        const query = db.prepare(sql);
        const bound = (...args) => ({ all: async () => ({ results: query.all(...args) }), first: async () => query.get(...args) ?? null, run: async () => ({ meta: { changes: Number(query.run(...args).changes) } }) });
        return { ...bound(), bind: bound };
      };
      const items = [{ asset_id: "us-research/NAS:AAA", symbol: "AAA", name: "가상 회사", currency: "USD", exchange: "NAS", close: 99, last_daily_date: "2026-12-22", data_stale: false, level: null }];
      let feeds = [{ asset_id: "us-research/NAS:AAA", from: "2025-01-02", date: "2026-12-22", atr20: 4, highs: [["2026-11-10", 130], ["2026-12-10", 112]] }];
      let gsrDown = false;
      const env = { RADAR_OWNER_EMAIL: owner, DB: { prepare }, RADAR_GSR_URL: "https://gsr.example.invalid", RADAR_GSR_BYPASS_TOKEN: "b", RADAR_WATCHLIST_READ_SECRET: "w",
        GSR_FETCH: async url => gsrDown && !String(url).endsWith("stop-inputs") ? new Response("down", { status: 500 })
          : Response.json({ items: String(url).endsWith("stop-inputs") ? feeds : items }) };
      const server = createServer(async (incoming, outgoing) => {
        const options = { method: incoming.method, headers: { ...incoming.headers, "oai-authenticated-user-email": owner } };
        if (incoming.method !== "GET") Object.assign(options, { body: Readable.toWeb(incoming), duplex: "half" });
        const response = await site.fetch(new Request("http://" + incoming.headers.host + incoming.url, options), env);
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      });
      await new Promise(done => server.listen(0, "127.0.0.1", done));
      const origin = "http://127.0.0.1:" + server.address().port;
      const saved = async () => JSON.parse(db.prepare("SELECT body FROM owner_portfolio").get()?.body ?? "null");
      const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.stack));
      let reply = { status: 200, body: { status: "unconfigured" } }, reads = 0, hold = null;
      await page.route("**/api/meritz", async route => {
        reads += 1;
        const answer = reply;
        await hold;
        await route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
      });
      const shot = name => process.env.RADAR_SHOTS ? page.screenshot({ path: process.env.RADAR_SHOTS + "/sync-" + name + "-" + width + ".png", fullPage: true }) : null;
      const until = async (test, label) => { for (let i = 0; i < 100; i += 1) { if (await test()) return; await page.waitForTimeout(50); } assert.fail(label); };
      const main = page.locator("main");
      try {
        // Not connected, then failing: the page says so and never shows an empty account as a result.
        await page.goto(origin + "/");
        await main.getByText("메리츠 연결 설정이 등록되지 않았습니다.").waitFor();
        reply = { status: 502, body: { status: "error", error: "중계 서버에 연결하지 못했습니다." } };
        await page.reload();
        await main.getByText("메리츠 잔고를 가져오지 못했습니다: 중계 서버에 연결하지 못했습니다.").waitFor();
        assert.equal(await main.getByText("모든 손절이 걸리면").count(), 0, "no zero figures without a balance");
        assert.equal(await saved(), null, "a failed read stores nothing");
        await shot("failed");
        // Retry fills holdings and cash without typing, and records the day.
        reply = { status: 200, body: snapshot([holding("AAA", 10, 80, 100), holding("BBB", 5, 40, 50)], [money("USD", 1000, 800)]) };
        await main.getByRole("button", { name: "다시 시도" }).click();
        await main.getByText("$2,050", { exact: false }).first().waitFor();
        await until(async () => (await saved())?.valuations.length === 1, "the value of the day is recorded");
        assert.equal((await saved()).valuations[0].value_usd, 2050);
        // The cash behind the total is the estimate (800); the current deposit (1,000) is shown apart from it.
        if (width < 760) await page.locator(".fold-head").filter({ hasText: "메리츠 잔고" }).click();
        await main.getByText("USD 추정 예수금").waitFor();
        await main.getByText("USD 현재 예수금 (결제 전, 합계 미포함)").waitFor();
        await main.getByText("매수일을 적으면 고점이 자동으로 채워집니다: AAA, BBB").waitFor();
        await shot("filled");
        // The entry date fills the high since entry; a read during the save does not lose it.
        if (width < 760) { await page.locator(".holding .fold-head").first().click(); await page.getByRole("button", { name: "손절 계획 고치기" }).click(); }
        else await page.getByText("AAA", { exact: true }).first().click();
        await page.getByLabel("매수일").fill("2026-12-01");
        await page.getByLabel("매수일").blur();
        await until(async () => (await saved()).broker_entries.AAA.entry_date === "2026-12-01", "the entry date is saved");
        await until(() => page.getByLabel("매수 이후 고점").evaluate(node => Number(node.value || node.placeholder) === 112), "the high since entry fills itself");
        await shot("plan");
        // While a read is slow the last balance is on screen, and a save made meanwhile survives it.
        let release;
        hold = new Promise(done => { release = done; });
        reply = { status: 200, body: snapshot([holding("AAA", 20, 90, 110), holding("CCC", 1, 10, 10)]) };
        await page.reload();
        await main.getByText("메리츠 잔고를 새로 가져오는 중입니다.", { exact: false }).waitFor();
        await main.getByText("$2,050", { exact: false }).first().waitFor();
        release(); hold = null;
        await main.getByText("$3,210", { exact: false }).first().waitFor();
        await until(async () => (await saved()).broker_entries.CCC?.auto === true, "a new holding is dated by itself");
        assert.equal((await saved()).broker_entries.AAA.entry_date, "2026-12-01");
        assert.ok((await saved()).broker_entries.BBB.gone);
        // Failure afterwards keeps the last balance.
        reply = { status: 502, body: { status: "error", error: "중계 서버에 연결하지 못했습니다." } };
        await page.reload();
        await main.getByText(/가져오지 못했습니다: .* 잔고로 계산합니다\./).waitFor();
        await main.getByText("$3,210", { exact: false }).first().waitFor();
        assert.equal((await saved()).broker.holdings.length, 2);
        // A read without the estimate keeps the complete balance, says why, and leaves the record alone.
        const before = JSON.stringify([(await saved()).broker, (await saved()).valuations]);
        reply = { status: 200, body: snapshot([holding("AAA", 99, 90, 110)], [money("USD", 7777, null)]) };
        await page.reload();
        await main.getByText("새 잔고를 반영하지 않았습니다: USD 추정 예수금 확인 불가.", { exact: false }).waitFor();
        await main.getByText("$3,210", { exact: false }).first().waitFor();
        assert.equal(JSON.stringify([(await saved()).broker, (await saved()).valuations]), before);
        await shot("held");
        // While the latest read is held or has failed, a new order takes a quantity but no account weight.
        for (const [label, answer] of [["held", { status: 200, body: snapshot([holding("AAA", 99, 90, 110)], [money("USD", 7777, null)]) }],
          ["failed", { status: 502, body: { status: "error", error: "중계 서버에 연결하지 못했습니다." } }]]) {
          reply = answer;
          await page.goto(origin + "/?view=orders&id=AAA");
          await main.getByText("최신 메리츠 잔고를 확인하지 못해 비중은 계산하지 않습니다.", { exact: false }).waitFor();
          await main.getByText("총 평가액 $3,210", { exact: false }).waitFor();
          await page.getByLabel("계좌 비중(%)").fill("10");
          await main.getByText("USD 순자산을 확인할 수 없습니다.").waitFor();
          assert.equal(await page.getByLabel("수량(주)").inputValue(), "", label + ": no quantity from a weight");
          await page.getByLabel("수량(주)").fill("3");
          await main.getByText("주문 금액").first().waitFor();
          await shot("orders-" + label);
        }
        reply = { status: 200, body: snapshot([holding("AAA", 20, 90, 110), holding("CCC", 1, 10, 10)]) };
        await page.goto(origin + "/?view=orders&id=AAA");
        await main.getByText("총 평가액 $3,210 기준").waitFor();
        await page.goto(origin + "/");
        await main.getByText("$3,210", { exact: false }).first().waitFor();
        // A currency gone from the reply is held until the owner says it is empty.
        const beforeGone = (await saved()).broker;
        reply = { status: 200, body: snapshot([holding("AAA", 20, 90, 110), holding("CCC", 1, 10, 10)], []) };
        await page.reload();
        await main.getByText("USD 잔고가 메리츠 응답에서 사라졌습니다.", { exact: false }).waitFor();
        assert.deepEqual((await saved()).broker, beforeGone);
        await shot("gone");
        await main.getByRole("button", { name: "USD 0 확인" }).click();
        await until(async () => (await saved()).broker.cash.length === 0, "the checked zero is applied");
        await main.getByText("$2,210", { exact: false }).first().waitFor();
        // On a first read that is not confirmed the page says so and records nothing.
        const good = db.prepare("SELECT body FROM owner_portfolio").get().body;
        db.prepare("UPDATE owner_portfolio SET body = ?, version = version + 1").run(JSON.stringify(core.emptyState()));
        reply = { status: 200, body: { ...snapshot([holding("AAA", 20, 90, 110)], [money("USD", 0, 500)]), cross_margin: true } };
        await page.reload();
        await main.getByText("총 평가액과 비중은 미검증입니다", { exact: false }).waitFor();
        await until(async () => (await saved()).broker?.cross_margin === true, "the unconfirmed balance is stored as such");
        assert.equal((await saved()).valuations.length, 0);
        await shot("unverified");
        await page.goto(origin + "/?view=orders&id=AAA");
        await main.getByText("총 평가액을 확인할 수 없어 수량으로 적으세요").waitFor();
        db.prepare("UPDATE owner_portfolio SET body = ?, version = version + 1").run(good);
        reply = { status: 502, body: { status: "error", error: "중계 서버에 연결하지 못했습니다." } };
        // The order form sells what Meritz holds.
        await page.goto(origin + "/?view=orders&id=AAA");
        await main.getByRole("button", { name: "매도", exact: true }).click();
        await main.getByText("보유 20주", { exact: false }).first().waitFor();
        assert.equal(await main.getByText("기록상", { exact: false }).count(), 0);
        await shot("order");
        // The switch in the records goes back to the typed ledger.
        await page.goto(origin + "/?view=records");
        await main.getByText("보유 종목, 현금, 환율은 메리츠에서 가져오므로", { exact: false }).waitFor();
        await main.getByText("계좌 밖에서 들어오거나 나간 돈만 기록합니다.", { exact: false }).waitFor();
        await shot("records");
        await page.getByLabel("메리츠 잔고를 자동으로 반영").click();
        await until(async () => (await saved()).settings.broker_sync === false, "the setting is saved");
        await page.goto(origin + "/");
        await main.getByText("아직 보유 종목이 없습니다.", { exact: false }).waitFor();
        assert.ok(reads >= 5);
        // A Meritz USD holding links to a row without a currency: ATR at once, the high only once a date is entered.
        db.exec("DELETE FROM owner_portfolio");
        const names = ["NASQ", "NYSQ", "SAID", "OTHR", "TWIN", "UNKN", "HELD", "MOVE", "NONE"];
        items.splice(0, items.length, watch("NASQ", "NAS"), watch("NYSQ", "NYS"), watch("SAID", "NAS", { currency: "USD" }), watch("OTHR", "NAS", { currency: "EUR" }),
          watch("TWIN", "NAS"), watch("TWIN", "NAS", { asset_id: "us-etf/NAS:TWIN" }), watch("UNKN", "XXX"), watch("HELD", "NAS", { data_stale: true }),
          watch("MOVE", "NAS", { hold: "transfer" }));
        feeds = items.map(item => ({ asset_id: item.asset_id, from: "2025-01-02", date: "2026-12-22", atr20: 4, highs: [["2026-11-10", 130], ["2026-12-10", 112]] }));
        reply = { status: 200, body: snapshot(names.map(name => ({ ...holding(name, 10, 80, 100), market: name === "NYSQ" ? "0321" : "0537" }))) };
        await page.goto(origin + "/");
        await until(async () => (await saved())?.broker?.holdings.length === names.length, "the new balance is stored");
        const open = async name => {
          if (width < 760) {
            await page.locator(".holding .fold-head").filter({ has: page.getByText(name, { exact: true }) }).click();
            await page.getByRole("button", { name: "손절 계획 고치기" }).click();
          } else await page.locator(`[data-k^="row-"][data-k$="${name}"]`).click();
          await page.getByRole("heading", { name: name + " 손절 계획" }).waitFor();
        };
        const value = label => page.getByLabel(label, { exact: true }).evaluate(node => node.value || node.placeholder);
        for (const name of ["NASQ", "NYSQ", "SAID"]) {
          await open(name);
          await until(async () => await value("ATR(20일)") === "4", name + " ATR fills without a date");
          assert.equal(await value("매수 이후 고점"), "", name + ": no high without an entry date");
          await main.getByText("매수일을 적으면 고점을 계산합니다").waitFor();
        }
        await open("NASQ");
        await page.getByLabel("매수일").fill("2026-12-01");
        await page.getByLabel("매수일").blur();
        await until(async () => await value("매수 이후 고점") === "112", "high since the entry date");
        assert.equal(await value("ATR(20일)"), "4");
        await shot("matched");
        for (const [date, text] of [["2024-12-31", "저장 이력이 2025-01-02부터라"], ["2026-12-23", "저장 일봉이 2026-12-22까지라"]]) {
          await page.getByLabel("매수일").fill(date);
          await page.getByLabel("매수일").blur();
          await main.getByText(text, { exact: false }).waitFor();
          assert.equal(await value("매수 이후 고점"), "");
        }
        await page.getByLabel("ATR(20일)", { exact: true }).fill("7");
        await page.getByLabel("매수 이후 고점", { exact: true }).fill("150");
        assert.deepEqual([await value("ATR(20일)"), await value("매수 이후 고점")], ["7", "150"], "typed values win");
        for (const [name, text] of [["OTHR", "통화나 거래소가 맞는지 확인되지 않아"], ["TWIN", "후보가 둘 이상"], ["UNKN", "통화나 거래소가 맞는지 확인되지 않아"],
          ["HELD", "확인이 보류 중이라"], ["MOVE", "확인이 보류 중이라"], ["NONE", "GSR 관심 목록에 없는 종목입니다"]]) {
          await open(name);
          await main.getByText(text, { exact: false }).waitFor();
          assert.equal(await value("ATR(20일)"), "", name + " is not linked");
        }
        // A typed holding with a saved asset ID, through state changes: the link stays, only the automatic values stop.
        const kept = core.cleanState({ ...core.emptyState(), settings: { broker_sync: false, fx: {} },
          holdings: [{ id: "h1", asset_id: "us-research/NAS:SAVE", symbol: "SAVE", name: "", currency: "USD", qty: 10, avg_price: 80, entry_date: "2026-12-01", lot: 1 }],
          position_plans: { "us-research/NAS:SAVE": { tiers: [{ mode: "atr", atr_mult: 3, price: 90, qty_mode: "qty", qty: 5 }] } } });
        db.prepare("UPDATE owner_portfolio SET body = ?, version = version + 1").run(JSON.stringify(kept));
        const show = async (extra, down = false) => {
          gsrDown = down;
          items.splice(0, items.length, watch("SAVE", "NAS", extra));
          feeds = [{ asset_id: "us-research/NAS:SAVE", from: "2025-01-02", date: "2026-12-22", atr20: 4, highs: [["2026-12-10", 112]] }];
          await page.goto(origin + "/");
          await open("SAVE");
        };
        await show({ hold: null });
        await until(async () => await value("ATR(20일)") === "4" && await value("매수 이후 고점") === "112", "a saved link fills both");
        await main.getByText("보류 정보를 보내지 않아", { exact: false }).waitFor({ state: "detached" });
        await show({});
        await main.getByText("보류 정보를 보내지 않아", { exact: false }).waitFor();
        assert.equal(await value("ATR(20일)"), "4", "an older GSR still fills, and says what was not checked");
        for (const [extra, down, text] of [[{ data_stale: true }, false, "확인이 보류 중이라"], [{ hold: "ended" }, false, "확인이 보류 중이라"],
          [{ hold: "no_quote" }, false, "확인이 보류 중이라"], [{ hold: null }, true, "새로 읽지 못해"]]) {
          await show(extra, down);
          await main.getByText(text, { exact: false }).waitFor();
          assert.deepEqual([await value("ATR(20일)"), await value("매수 이후 고점")], ["", ""], text);
          await main.getByText("저장해 둔 값", { exact: false }).first().waitFor();
          await page.getByLabel("ATR(20일)", { exact: true }).fill("5");
          await page.getByLabel("매수 이후 고점", { exact: true }).fill("120");
          await main.getByText("105", { exact: false }).first().waitFor();
        }
        gsrDown = false;
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
        server.close();
      }
    }));
  } finally {
    await browser.close();
  }
}
console.log("Meritz balance sync checks passed" + (process.env.RADAR_PORTFOLIO_BROWSER === "0" ? " (calculation only)." : " (calculation; 1440 and 390 px)."));
