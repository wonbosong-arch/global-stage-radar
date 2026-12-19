// Owner-only portfolio and order plans (docs/owner-portfolio.md): calculations with made-up data, the access matrix
// for the owner, another signed-in account and a signed-out request, and the owner/other-account pages in Chromium.
// Every value here is fictional. Run after `node sites/build.mjs`; RADAR_PORTFOLIO_BROWSER=0 skips the browser part.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const core = require("./worker/portfolio-core.js");
const near = (actual, expected, digits = 6) => assert(Math.abs(actual - expected) < 10 ** -digits, actual + " != " + expected);
const now = Date.parse("2026-12-19T00:00:00Z");
const fresh = "2026-12-18T09:00:00Z";

// ---------- Calculations ----------
function sample() {
  const state = core.emptyState();
  state.settings.fx = { JPY: { rate: 150, as_of: fresh }, KRW: { rate: 1400, as_of: fresh } };
  state.cash = [{ currency: "USD", amount: 1000 }, { currency: "JPY", amount: 150000 }];
  state.holdings = [
    { id: "h1", asset_id: null, symbol: "AAA", name: "가상 미국", currency: "USD", qty: 10, avg_price: 80, entry_date: "2026-11-02", lot: 1 },
    { id: "h2", asset_id: null, symbol: "BBB", name: "가상 일본", currency: "JPY", qty: 100, avg_price: 2500, entry_date: "2026-11-05", lot: 100 },
    { id: "h3", asset_id: null, symbol: "CCC", name: "가상 한국", currency: "KRW", qty: 5, avg_price: 70000, entry_date: "2026-11-09", lot: 1 },
  ];
  return core.cleanState(state);
}
const quotes = new Map([["AAA", { price: 100 }], ["BBB", { price: 3000 }], ["CCC", { price: 84000 }]]);
{
  const state = sample();
  // USD-converted value order: BBB 300,000 JPY = 2,000 USD, AAA 1,000 USD, CCC 420,000 KRW = 300 USD.
  const value = core.valuate(state, quotes, now);
  assert.deepEqual(value.rows.map(row => row.symbol), ["BBB", "AAA", "CCC"]);
  near(value.rows[0].value_usd, 2000);
  near(value.cash_usd, 2000);
  near(value.total_usd, 5300);
  near(value.equity_pct, 3300 / 5300 * 100);
  // No stop planned: risk unassessed for every holding, never 0 counted as safe.
  assert.equal(value.unassessed_positions, 3);
  near(value.risk_usd, 0);

  // JPY stop: (3000 − 2800) × 50 = 10,000 JPY = 66.67 USD; AAA (100 − 90) × 10 = 100 USD. USD total 166.67.
  state.position_plans.BBB = { tiers: [{ mode: "price", price: 2800, qty_mode: "qty", qty: 50 }] };
  state.position_plans.AAA = { tiers: [{ mode: "price", price: 90, qty_mode: "share", share: 100 }] };
  const risked = core.valuate(core.cleanState(state), quotes, now);
  const bbb = risked.rows.find(row => row.symbol === "BBB");
  near(bbb.risk.loss, 10000);
  near(bbb.risk_usd, 10000 / 150);
  assert.equal(bbb.risk.unassessed_qty, 50);
  near(risked.risk_usd, 100 + 10000 / 150);
  near(risked.risk_pct, (100 + 10000 / 150) / 5300 * 100);
  near(risked.after_risk_usd, 5300 - 100 - 10000 / 150);
  assert.equal(risked.unassessed_positions, 2, "BBB half and CCC stay unassessed");

  // Tier totals: two tiers sum; a passed stop is breached (not 0 risk); an unset price is unassessed.
  const position = { qty: 100, lot: 1 };
  const tiers = core.stopRisk(position, 50, { tiers: [
    { mode: "price", price: 45, qty_mode: "qty", qty: 30 }, { mode: "price", price: 40, qty_mode: "qty", qty: 30 },
    { mode: "price", price: 55, qty_mode: "qty", qty: 20 }, { mode: "price", price: null, qty_mode: "qty", qty: 20 }] });
  near(tiers.loss, 5 * 30 + 10 * 30);
  assert.deepEqual(tiers.tiers.map(tier => tier.status), ["ok", "ok", "breached", "unset"]);
  assert.equal(tiers.breached_qty, 20);
  assert.equal(tiers.unassessed_qty, 20);
  // Assigning more than the holding (overlapping quantities) is an error and leaves the whole position unassessed.
  const over = core.stopRisk(position, 50, { tiers: [{ price: 45, qty_mode: "qty", qty: 60 }, { price: 40, qty_mode: "share", share: 50 }] });
  assert.equal(over.loss, null);
  assert.deepEqual(over.errors, ["차수별 수량 합계가 보유량을 넘습니다."]);
  // Breached stop in the account total: flagged, not added.
  state.position_plans.AAA = { tiers: [{ mode: "price", price: 105, qty_mode: "qty", qty: 10 }] };
  const breached = core.valuate(core.cleanState(state), quotes, now);
  assert.equal(breached.breached_positions, 1);
  near(breached.risk_usd, 10000 / 150);
  // Missing exchange rate: no USD value and the total says something is missing.
  const noFx = core.cleanState({ ...state, settings: { ...state.settings, fx: { JPY: state.settings.fx.JPY } } });
  const partial = core.valuate(noFx, quotes, now);
  assert.equal(partial.complete, false);
  assert.equal(partial.rows.find(row => row.symbol === "CCC").value_usd, null);
  // An old exchange rate is flagged stale.
  const old = core.cleanState({ ...state, settings: { ...state.settings, fx: { ...state.settings.fx, JPY: { rate: 150, as_of: "2026-12-01T00:00:00Z" } } } });
  assert.equal(core.valuate(old, quotes, now).stale, true);
}
{
  // Initial stop % and price recalculate each other; a price at or above the entry is refused.
  near(core.initialStop(80, { pct: 10 }).price, 72);
  near(core.initialStop(80, { price: 76 }).pct, 5);
  assert.ok(core.initialStop(80, { price: 80 }).error);
  // Candidates: ATR = high − ATR × multiple; trailing = high × (1 − %). Applying never lowers a saved stop.
  const context = { high: { price: 120 }, atr: 4, atr_mult: 3, trail_pct: 10 };
  near(core.stopCandidate({ mode: "atr" }, context), 108);
  near(core.stopCandidate({ mode: "pct" }, context), 108);
  near(core.stopCandidate({ mode: "atr", atr_mult: 2 }, { ...context, atr: 8 }), 104);
  assert.equal(core.applyCandidate(108, 104), 108, "a larger ATR never lowers the stop");
  assert.equal(core.applyCandidate(100, 104), 104);
  // The entry-day high is excluded (it may precede the fill).
  const daily = [["2026-11-02", 80, 130, 79, 82], ["2026-11-03", 82, 95, 81, 94], ["2026-11-04", 94, 99, 92, 98]];
  assert.deepEqual(core.highSinceEntry(daily, "2026-11-02"), { price: 99, date: "2026-11-04" });
}
{
  // Performance: a deposit-only day returns 0; a flow between valuations is estimated; interest is excluded by default.
  const state = core.emptyState();
  state.valuations = [{ date: "2026-12-01", value_usd: 10000 }, { date: "2026-12-02", value_usd: 11000 },
    { date: "2026-12-03", value_usd: 11550 }, { date: "2026-12-05", value_usd: 11000 }, { date: "2026-12-08", value_usd: 12100 }];
  state.flows = [{ id: "f1", date: "2026-12-02", kind: "deposit", currency: "USD", amount: 1000 },
    { id: "f2", date: "2026-12-06", kind: "withdrawal", currency: "USD", amount: 500 }];
  state.transactions = [{ id: "t1", date: "2026-12-03", type: "interest", currency: "USD", amount: 50 },
    { id: "t2", date: "2026-12-03", type: "dividend", currency: "USD", amount: 100, symbol: "AAA" }];
  const clean = core.cleanState(state);
  const result = core.performance(clean);
  near(result.points[1].index, 100, 9);
  assert.equal(result.points[1].estimated, false);
  // 12-03: (11550 − 50 interest) / 11000 = +4.545% (dividend 100 stays in the return).
  near(result.points[2].index, 100 * 11500 / 11000);
  near(result.points[3].index, 100 * 11500 / 11000 * 11000 / 11550);
  // 12-08: the 12-06 withdrawal has no valuation just before it → estimated, (12100 + 500) / 11000.
  assert.equal(result.points[4].estimated, true);
  near(result.points[4].index, result.points[3].index * 12600 / 11000);
  near(result.drawdown_pct, 0);
  assert.equal(result.peak.date, "2026-12-08");
  const withInterest = core.performance(core.cleanState({ ...state, settings: { ...state.settings, include_interest: true } }));
  near(withInterest.points[2].index, 105);
  // Drawdown and recovery from the index peak and the trough after it.
  const dd = core.performance(core.cleanState({ ...core.emptyState(), valuations: [
    { date: "2026-12-01", value_usd: 100 }, { date: "2026-12-02", value_usd: 120 }, { date: "2026-12-03", value_usd: 90 },
    { date: "2026-12-04", value_usd: 108 }] }));
  near(dd.drawdown_pct, -10);
  near(dd.recovery_pct, 20);
  assert.equal(dd.trough.date, "2026-12-03");
  // No invented history: one valuation is not enough.
  assert.equal(core.performance(core.cleanState({ ...core.emptyState(), valuations: [{ date: "2026-12-01", value_usd: 100 }] })).enough, false);
  // Manual past peak/trough: edited reference values, separate from the index.
  const manual = core.cleanState({ ...core.emptyState(), manual_extremes: { peak: { value: 20000, date: "2025-03-01" }, trough: { value: 8000, date: "2025-08-01" } } });
  assert.deepEqual(manual.manual_extremes.peak, { value: 20000, date: "2025-03-01" });
  near(core.manualReference(manual.manual_extremes, 15000).drawdown_pct, -25);
  near(core.manualReference(manual.manual_extremes, 15000).recovery_pct, 87.5);
  const edited = core.cleanState({ ...manual, manual_extremes: { ...manual.manual_extremes, peak: { value: 18000, date: "2025-04-01" } } });
  near(core.manualReference(edited.manual_extremes, 15000).drawdown_pct, (15000 / 18000 - 1) * 100);
  // Automatic valuation: only when complete, once a day, never over a manual value.
  const complete = { complete: true, total_usd: 5300 };
  assert.equal(core.recordValuation(core.emptyState(), { complete: false, total_usd: 5300 }, "2026-12-19", null), null);
  assert.deepEqual(core.recordValuation(core.emptyState(), complete, "2026-12-19", "2026-12-18"),
    [{ date: "2026-12-19", value_usd: 5300, source: "auto", price_basis: "2026-12-18" }]);
  assert.equal(core.recordValuation({ valuations: [{ date: "2026-12-19", value_usd: 1, source: "manual" }] }, complete, "2026-12-19", null), null);
}
{
  // Share ↔ quantity: 5% of 100,000 USD = 750,000 JPY at 3,000 JPY, lot 100 → 200 shares (600,000 JPY, 4%).
  const byShare = core.orderQuantity({ mode: "pct", pct: 5, nav_usd: 100000, fx_rate: 150, limit: 3000, lot: 100 });
  assert.equal(byShare.qty, 200);
  near(byShare.amount, 600000);
  near(byShare.amount_usd, 4000);
  near(byShare.pct, 4);
  // A typed quantity is kept; amount and share follow.
  const byQty = core.orderQuantity({ mode: "qty", qty: 300, nav_usd: 100000, fx_rate: 150, limit: 3000, lot: 100 });
  assert.equal(byQty.qty, 300);
  near(byQty.pct, 6);
  assert.ok(core.orderQuantity({ mode: "qty", qty: 250, nav_usd: 100000, fx_rate: 150, limit: 3000, lot: 100 }).error);
  assert.ok(core.orderQuantity({ mode: "pct", pct: 5, nav_usd: null, fx_rate: 150, limit: 3000, lot: 100 }).error, "unknown net assets never computes");
  // Split: 500 shares, 4 times in 20 minutes → 125 each at start, +5, +10, +15.
  const split = core.splitSchedule({ qty: 500, count: 4, lot: 1, start: "09:30", duration: 20 });
  assert.deepEqual(split.slices.map(slice => [slice.time, slice.qty]), [["09:30", 125], ["09:35", 125], ["09:40", 125], ["09:45", 125]]);
  assert.equal(split.end, "09:50");
  // Remainder lots go to the earliest slices; the total always matches.
  const uneven = core.splitSchedule({ qty: 510, count: 4, lot: 10, start: "22:00", duration: 30 });
  assert.deepEqual(uneven.slices.map(slice => slice.qty), [130, 130, 130, 120]);
  assert.equal(uneven.total, 510);
  assert.deepEqual(uneven.slices.map(slice => slice.time), ["22:00", "22:07:30", "22:15", "22:22:30"]);
  assert.ok(core.splitSchedule({ qty: 3, count: 4 }).error);
  // Projection: the buy's added risk is unassessed without a stop for the new shares.
  const state = sample();
  state.position_plans.BBB = { tiers: [{ mode: "price", price: 2800, qty_mode: "qty", qty: 100 }] };
  const value = core.valuate(core.cleanState(state), quotes, now);
  const plain = core.projection(value, { key: "BBB", side: "buy", qty: 100, limit: 3000, currency: "JPY", stop: null, fx_rate: 150 });
  near(plain.weight_before, 2000 / 5300 * 100);
  near(plain.weight_after, 4000 / 5300 * 100);
  assert.equal(plain.risk_after, null);
  const stopped = core.projection(value, { key: "BBB", side: "buy", qty: 100, limit: 3000, currency: "JPY", stop: 2700, fx_rate: 150 });
  near(stopped.risk_after, value.risk_usd + 300 * 100 / 150);
}
{
  // CSV: preview flags duplicates (saved and within the file) and error rows; only valid rows are applied.
  const state = sample();
  let n = 0;
  const csv = "symbol,currency,qty,avg_price,entry_date\nAAA,USD,1,1,2026-01-01\nDDD,USD,5,20,2026-12-01\nDDD,USD,5,20,2026-12-01\nEEE,XXX,1,1,2026-12-01\nFFF,USD,abc,1,2026-12-01\n";
  const preview = core.previewImport(state, "holdings", csv, () => "t" + (++n));
  assert.deepEqual(preview.rows.map(row => row.status), ["duplicate", "ok", "duplicate", "error", "error"]);
  const applied = core.applyImport(state, preview);
  assert.deepEqual(applied.holdings.map(item => item.symbol), ["AAA", "BBB", "CCC", "DDD"]);
  assert.ok(core.previewImport(state, "holdings", "symbol,password\nA,1").error, "unknown columns are refused");
  // Export escapes spreadsheet formulas.
  const risky = core.cleanState({ ...state, flows: [{ id: "x", date: "2026-12-01", kind: "deposit", currency: "USD", amount: 5, note: "=HYPERLINK(1)" }] });
  assert.match(core.toCsv(risky, "flows"), /'=HYPERLINK\(1\)/);
  // Withdrawals given as negative amounts are imported as withdrawals.
  const flows = core.previewImport(state, "flows", "date,currency,amount\n2026-12-02,USD,-300\n", () => "f" + (++n));
  assert.equal(flows.rows[0].record.kind, "withdrawal");
  assert.equal(flows.rows[0].record.amount, 300);
}
console.log("Portfolio calculations passed.");

// ---------- Access matrix (Worker) ----------
const { default: worker } = await import(pathToFileURL(resolve("sites/dist/server/index.js")));
const db = new DatabaseSync(":memory:");
for (const file of ["0000_favorites.sql", "0001_favorite_levels.sql", "0002_pivot_alerts.sql", "0003_owner_portfolio.sql"]) {
  db.exec((await readFile("sites/drizzle/" + file, "utf8")).replaceAll("--> statement-breakpoint", ""));
}
const d1 = statement => {
  const query = db.prepare(statement);
  const bound = (...args) => ({
    all: async () => ({ results: query.all(...args) }),
    first: async () => query.get(...args) ?? null,
    run: async () => { const result = query.run(...args); return { meta: { changes: Number(result.changes) } }; },
  });
  return { ...bound(), bind: bound };
};
// Minimal snapshot: one US and one Japanese listing with daily bars (fictional).
const snapshotId = "1797724800-" + "a".repeat(40);
const days = Array.from({ length: 60 }, (_, index) => new Date(Date.UTC(2026, 9, 1) + index * 86400000).toISOString().slice(0, 10));
const series = base => days.map((day, index) => [day, base + index, base + index + 2, base + index - 2, base + index + 1, 1000, null, null]);
const rows = [
  { id: "us-research/NAS:AAA", symbol: "AAA", name: "가상 미국", exchange: "NAS", market: "United States", scope: "us-research",
    currency: "USD", asset_type_norm: "stock", price_available: true, close: 100, last_daily_date: days.at(-1), stage_label: "Stage 2" },
  { id: "japan-research/TSE:BBB", symbol: "BBB", name: "가상 일본", exchange: "TSE", market: "Japan", scope: "japan-research",
    currency: "JPY", asset_type_norm: "stock", price_available: true, close: 3000, last_daily_date: days.at(-1), stage_label: "Stage 1" },
];
const catalog = { rows, coverage: {}, sources: { china_notes: [] }, latest_daily: days.at(-1), latest_week: days.at(-1), dashboard: null };
const objects = new Map([["current.json", Buffer.from(JSON.stringify({ id: snapshotId }))],
  ["snapshots/" + snapshotId + "/catalog.json.gz", gzipSync(JSON.stringify(catalog))]]);
const groups = new Map();
for (const row of rows) {
  const name = "bars-" + createHash("sha256").update(row.id).digest("hex").slice(0, 2) + ".json.gz";
  groups.set(name, { ...(groups.get(name) || {}), [row.id]: { daily: series(row.close - 60), weekly: series(row.close - 60) } });
}
for (const [name, group] of groups) objects.set("snapshots/" + snapshotId + "/" + name, gzipSync(JSON.stringify(group)));
const env = {
  RADAR_OWNER_EMAIL: "owner@example.invalid", RADAR_INGEST_SECRET: "test-only", DB: { prepare: d1 },
  BUCKET: {
    async get(key) {
      const bytes = objects.get(key);
      return bytes ? { body: new Blob([bytes]).stream(), etag: key, json: async () => JSON.parse(bytes.toString("utf8")) } : null;
    },
    async head(key) { return this.get(key); },
  },
};
const accounts = { owner: "owner@example.invalid", other: "someone@example.invalid", signedOut: undefined };
const call = (account, path, options = {}) => worker.fetch(new Request("https://private.invalid" + path, { ...options,
  headers: { ...(accounts[account] ? { "oai-authenticated-user-email": accounts[account] } : {}), ...options.headers } }), env);
const jsonBody = value => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
const probe = "gsr-identity-probe-0123456789abcdef@example.invalid";
const results = [];
async function expect(account, label, path, options, status) {
  const response = await call(account, path, options);
  assert.equal(response.status, status, account + " " + label + " → " + response.status);
  assert.match(response.headers.get("cache-control") || "", /no-store/, label + " must not be cached");
  results.push([account, label, status]);
  return response;
}
const routeList = version => [
  ["GET /portfolio.js", "/portfolio.js", {}],
  ["GET /portfolio.css", "/portfolio.css", {}],
  ["GET /api/portfolio", "/api/portfolio", {}],
  ["PUT /api/portfolio", "/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version, state: core.emptyState() }) }],
  ["CSV import preview", "/api/portfolio/import", jsonBody({ kind: "cash", csv: "currency,amount\nUSD,1\n", version: version + 1 })],
  ["CSV export", "/api/portfolio/export?kind=holdings", {}],
];
// Before the live identity check the owner's data routes are locked (423); other accounts get 404, signed out 401.
for (const [route, path, options] of routeList(0)) {
  const label = route + " (점검 전)";
  await expect("owner", label, path, options, route.includes("/portfolio.") ? 200 : 423);
  await expect("other", label, path, options, 404);
  await expect("signedOut", label, path, options, 401);
}
// Page: only the owner's HTML loads the private script; the shared script and styles never name the menus.
for (const account of ["owner", "other"]) {
  const page = await (await expect(account, "GET /", "/", {}, 200)).text();
  assert.equal(page.includes("/portfolio.js"), account === "owner");
  assert.equal((await call(account, "/")).headers.get("vary"), "oai-authenticated-user-email");
  const shared = await (await call(account, "/app.js")).text() + await (await call(account, "/app.css")).text();
  assert.doesNotMatch(shared, /portfolio|포트폴리오|주문 관리/);
}
await expect("signedOut", "GET /", "/", {}, 401);
// A forged probe header from another account is detected (fail) and keeps everything locked, even after an owner pass.
const forgedDb = new DatabaseSync(":memory:");
forgedDb.exec((await readFile("sites/drizzle/0003_owner_portfolio.sql", "utf8")).replaceAll("--> statement-breakpoint", ""));
{
  const original = env.DB;
  env.DB = { prepare: statement => {
    const query = forgedDb.prepare(statement);
    const bound = (...args) => ({ first: async () => query.get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(query.run(...args).changes) } }), all: async () => ({ results: query.all(...args) }) });
    return { ...bound(), bind: bound };
  } };
  const forged = await worker.fetch(new Request("https://private.invalid/api/portfolio-identity-check", { method: "POST",
    headers: { "oai-authenticated-user-email": probe, "Content-Type": "application/json" }, body: JSON.stringify({ probe }) }), env);
  assert.deepEqual(await forged.json(), { result: "fail" });
  const later = await call("owner", "/api/portfolio-identity-check", jsonBody({ probe }));
  assert.deepEqual(await later.json(), { result: "fail" });
  assert.equal((await call("owner", "/api/portfolio")).status, 423);
  env.DB = original;
}
// Identity check: invalid probes are 404; another account cannot pass it; the owner's pass unlocks the routes.
await expect("other", "identity check", "/api/portfolio-identity-check", jsonBody({ probe }), 404);
await expect("signedOut", "identity check", "/api/portfolio-identity-check", jsonBody({ probe }), 401);
await expect("owner", "identity check (bad probe)", "/api/portfolio-identity-check", jsonBody({ probe: "x@example.invalid" }), 404);
const pass = await expect("owner", "identity check", "/api/portfolio-identity-check", jsonBody({ probe }), 200);
assert.deepEqual(await pass.json(), { result: "pass" });
for (const [label, path, options] of routeList(0)) {
  await expect("owner", label, path, options, 200);
  await expect("other", label, path, options, 404);
  await expect("signedOut", label, path, options, 401);
}
// Version check: a stale write is refused; an invalid state is refused; the import commits only valid rows.
assert.equal((await call("owner", "/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ version: 0, state: core.emptyState() }) })).status, 409);
assert.equal((await call("owner", "/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ version: 1, state: { ...core.emptyState(), cash: [{ currency: "USD", amount: "x" }] } }) })).status, 400);
const committed = await (await call("owner", "/api/portfolio/import", jsonBody({ kind: "holdings", version: 1, commit: true,
  csv: "symbol,name,currency,qty,avg_price,entry_date,asset_id\nAAA,가상 미국,USD,10,80,2026-10-20,us-research/NAS:AAA\nBBB,가상 일본,JPY,100,2500,2026-10-22,japan-research/TSE:BBB\nBAD,,USD,,1,2026-10-01,\n" }))).json();
assert.deepEqual(committed.counts, { ok: 2, duplicate: 0, error: 1 });
assert.equal(committed.version, 2);
const exported = await (await call("owner", "/api/portfolio/export?kind=holdings")).text();
assert.match(exported, /AAA,가상 미국,USD,10,80,2026-10-20/);
assert.equal((await call("other", "/api/portfolio/export?kind=holdings")).status, 404);
// Nothing private is in the shared snapshot routes.
const sharedCatalog = await (await call("other", "/api/catalog")).text();
assert.doesNotMatch(sharedCatalog, /avg_price|owner_portfolio/);
console.log("Access matrix passed:");
const matrix = new Map();
for (const [account, label, status] of results) {
  if (!matrix.has(label)) matrix.set(label, {});
  matrix.get(label)[account] = status;
}
for (const [label, cells] of matrix) console.log("  " + label.padEnd(36) + " owner " + (cells.owner ?? "-") + " · other " + (cells.other ?? "-") + " · signed-out " + (cells.signedOut ?? "-"));

// ---------- Browser (owner, other account, account switch) ----------
if (process.env.RADAR_PORTFOLIO_BROWSER !== "0") {
  const { chromium } = require("playwright");
  let account = "owner";
  const server = createServer(async (incoming, outgoing) => {
    const headers = { ...incoming.headers };
    delete headers["oai-authenticated-user-email"];
    // Stand-in for Sites: the signed-in identity replaces any identity header the page sends.
    if (accounts[account]) headers["oai-authenticated-user-email"] = accounts[account];
    const options = { method: incoming.method, headers };
    if (!["GET", "HEAD"].includes(incoming.method)) { options.body = Readable.toWeb(incoming); options.duplex = "half"; }
    const result = await worker.fetch(new Request(origin + incoming.url, options), env);
    outgoing.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) Readable.fromWeb(result.body).pipe(outgoing); else outgoing.end();
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({ ...(process.env.RADAR_CHROMIUM ? { executablePath: process.env.RADAR_CHROMIUM } : {}), args: ["--no-sandbox"] });
  try {
    for (const width of [1440, 390]) {
      account = "owner";
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const failures = [];
      page.on("pageerror", error => failures.push(error.message));
      // Owner: the two menus exist from the first paint.
      await page.goto(origin + "/?view=portfolio");
      await page.getByRole("heading", { name: "내 포트폴리오" }).first().waitFor();
      assert.equal(await page.locator('#navigation [data-view="portfolio"]').count(), 1);
      assert.equal(await page.locator('#navigation [data-view="orders"]').count(), 1);
      await page.locator(".pf-kpis").first().waitFor();
      // FX for JPY, then the table sorts by USD value: BBB 300,000 JPY = 2,000 USD before AAA 1,000 USD.
      await page.getByRole("tab", { name: "환율" }).click();
      await page.locator("form.pf-form-row select").first().selectOption("JPY");
      await page.getByLabel("1 USD당 금액").fill("150");
      await page.getByRole("button", { name: "환율 저장" }).click();
      await page.getByText("JPY 환율을 저장했습니다.").waitFor();
      const order = await page.locator('table[aria-label="보유 종목"] tbody tr td:first-child b').allTextContents();
      assert.deepEqual(order, ["BBB", "AAA"]);
      await page.locator(".pf-kpi").filter({ hasText: "총 평가액" }).getByText("3,000.00 USD").waitFor();
      // Detail panel: BBB 1st tier 2,800 JPY × 50 → 10,000 JPY ≈ 66.67 USD; the rest unassessed.
      await page.locator('table[aria-label="보유 종목"] tbody tr').first().click();
      await page.getByRole("heading", { name: "BBB 상세" }).waitFor();
      await page.getByLabel("1차 스탑 가격").fill("2800");
      await page.getByLabel("1차 수량").fill("50");
      await page.getByRole("button", { name: "스탑 계획 저장" }).click();
      await page.getByText("BBB 스탑 계획을 저장했습니다.").waitFor();
      await page.locator(".pf-kpi").filter({ hasText: "스탑 위험" }).getByText("66.67 USD · 2.22%").waitFor();
      await page.locator(".pf-kpi").filter({ hasText: "스탑 위험" }).getByText("미산정 2종목").waitFor();
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/portfolio-" + width + ".png", fullPage: true });
      // Initial stop % ↔ price stay in step.
      await page.getByLabel("초기 손절 %").fill("10");
      assert.equal(await page.getByLabel("초기 손절 가격").inputValue(), "2250");
      // Orders: from the holding, 10% of 3,000 USD net assets = 45,000 JPY at the 3,000 JPY limit → 15 shares.
      await page.getByRole("button", { name: "주문 계획 →" }).click();
      await page.getByRole("heading", { name: "BBB 주문 계획" }).waitFor();
      await page.locator(".pf-banner").filter({ hasText: "증권사로 주문을 보내거나" }).waitFor();
      await page.getByLabel("포트폴리오 대비 주문 비중(%)").fill("10");
      await page.getByLabel("포트폴리오 대비 주문 비중(%)").dispatchEvent("change");
      await page.locator(".pf-fact").filter({ hasText: "주문 수량" }).getByText("15주").waitFor();
      await page.getByLabel("분할 횟수").fill("4");
      await page.getByLabel("분할 횟수").dispatchEvent("change");
      await page.getByLabel("분할 시간(분)").fill("20");
      await page.getByLabel("분할 시간(분)").dispatchEvent("change");
      const sliceQty = () => page.locator('table[aria-label="분할 일정"] tbody tr').evaluateAll(trs => trs.map(tr => [...tr.cells].slice(1, 3).map(td => td.textContent)));
      assert.deepEqual(await sliceQty(), [["09:30", "4주"], ["09:35", "4주"], ["09:40", "4주"], ["09:45", "3주"]]);
      // Lot 100 makes 10% less than one lot: refused, never rounded up.
      await page.getByLabel("거래단위").fill("100");
      await page.getByLabel("거래단위").dispatchEvent("change");
      await page.getByText("비중이 작아 거래단위 1개도 되지 않습니다.").waitFor();
      await page.getByLabel("수량(주)").fill("400");
      await page.getByLabel("수량(주)").dispatchEvent("change");
      assert.deepEqual(await sliceQty(), [["09:30", "100주"], ["09:35", "100주"], ["09:40", "100주"], ["09:45", "100주"]]);
      await page.locator(".pf-kpi").filter({ hasText: "계좌 스탑 위험" }).getByText("신규 매수분 스탑 미설정 · 추가 위험 미산정").waitFor();
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/orders-" + width + ".png", fullPage: true });
      await page.getByRole("button", { name: "계획 저장" }).click();
      await page.getByText("BBB 주문 계획을 저장했습니다.").waitFor({ timeout: 5000 }).catch(async error => { console.log(await page.locator(".pf-status, .notice").allTextContents()); throw error; });
      // Switching the asset by search changes the chart and plan; no price or quantity is carried over.
      await page.locator("#search").fill("AAA");
      await page.locator("#global-search-results [role=option]").first().click();
      await page.getByRole("heading", { name: "AAA 주문 계획" }).waitFor();
      assert.equal(await page.getByLabel("수량(주)").inputValue(), "");
      assert.equal(await page.getByLabel("지정가").inputValue(), "100");
      assert.equal(await page.locator(".pf-order-chart .chart-title h2").textContent(), "AAA");
      // Back to BBB: the saved plan is kept as saved.
      await page.locator(".pf-picker").getByRole("button", { name: "BBB" }).click();
      assert.equal(await page.getByLabel("수량(주)").inputValue(), "400");
      assert.equal(await page.getByLabel("지정가").inputValue(), "3000");
      // A chart in a shared menu offers the owner-only shortcut.
      await page.goto(origin + "/?view=stocks&id=" + encodeURIComponent("us-research/NAS:AAA"));
      await page.getByRole("button", { name: "가상 미국 주문 계획" }).first().waitFor();
      // Nothing private in browser storage.
      const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
      assert.doesNotMatch(stored, /2800|BBB|avg_price/);

      // Account switch in the same browser: the next page shows no menus, cards or data.
      account = "other";
      await page.goto(origin + "/?view=portfolio");
      await page.locator("#main").waitFor();
      await page.waitForLoadState("networkidle");
      const html = await page.content();
      assert.doesNotMatch(html, /포트폴리오|주문 관리|주문 계획|2800|2,800/);
      assert.equal(await page.locator('[data-view="portfolio"], [data-view="orders"]').count(), 0);
      await page.goBack();
      await page.waitForLoadState("networkidle");
      assert.doesNotMatch(await page.content(), /포트폴리오|주문 관리|주문 계획|2800/);
      await page.locator("#search").fill("BBB");
      assert.doesNotMatch(await page.locator("#global-search-results").innerText(), /주문|포트폴리오/);
      const direct = await page.evaluate(async () => [(await fetch("/portfolio.js")).status, (await fetch("/api/portfolio")).status,
        (await fetch("/api/portfolio/export?kind=holdings")).status]);
      assert.deepEqual(direct, [404, 404, 404]);
      // Signed out.
      account = "signedOut";
      const signedOut = await page.goto(origin + "/?view=portfolio");
      assert.equal(signedOut.status(), 401);
      assert.doesNotMatch(await page.content(), /포트폴리오|주문 관리/);
      assert.deepEqual(failures, []);
      await context.close();
      // Reset the owner's saved data for the next width.
      account = "owner";
      const current = db.prepare("SELECT version FROM owner_portfolio WHERE user_id = 'owner'").get();
      const reset = core.cleanState({ ...core.emptyState(), holdings: [
        { id: "a1", asset_id: "us-research/NAS:AAA", symbol: "AAA", name: "가상 미국", currency: "USD", qty: 10, avg_price: 80, entry_date: "2026-10-20", lot: 1 },
        { id: "b1", asset_id: "japan-research/TSE:BBB", symbol: "BBB", name: "가상 일본", currency: "JPY", qty: 100, avg_price: 2500, entry_date: "2026-10-22", lot: 1 }] });
      db.prepare("UPDATE owner_portfolio SET body = ?, version = ? WHERE user_id = 'owner'").run(JSON.stringify(reset), current.version + 1);
    }
    console.log("Portfolio browser checks passed (owner, other account, signed out, account switch; 1440 and 390 px).");
  } finally {
    await browser.close();
    server.close();
  }
}
