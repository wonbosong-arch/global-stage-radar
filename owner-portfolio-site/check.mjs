// Private portfolio Site (README.md): calculations with made-up data, the access matrix for the owner, another
// signed-in account and a signed-out request, the read-only GSR watchlist link (against the real GSR Worker build), and
// the page in Chromium. Every value is fictional. Run after `node sites/build.mjs` and `node owner-portfolio-site/build.mjs`;
// RADAR_PORTFOLIO_BROWSER=0 skips the browser part.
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
const core = require("./src/portfolio-core.js");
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
  // Owner's sheet (2026-12-23): high since entry − 3 × ATR(20), high × 0.88, average cost × 0.92.
  const position = { qty: 100, lot: 1, avg_price: 192.35, entry_date: "2026-11-02" };
  const feed = { from: "2026-10-01", date: "2026-12-18", atr20: 9.65, highs: [["2026-10-20", 300], ["2026-11-02", 269.33], ["2026-12-18", 250]] };
  const context = core.stopContext(position, { tiers: [] }, feed);
  assert.deepEqual(context.high, { price: 269.33, date: "2026-11-02" }, "the entry day counts, an earlier high does not");
  near(core.stopCandidate({ mode: "atr", atr_mult: 3 }, context), 240.38);
  near(core.stopCandidate({ mode: "pct", pct: 12 }, context), 237.0104);
  near(core.stopCandidate({ mode: "initial", pct: 8 }, context), 176.962);
  assert.equal(core.feedHigh({ ...feed, from: "2026-11-03" }, "2026-11-02"), null, "bars that start after the entry cannot give the high");
  // A calculated stop follows its inputs both ways; a typed price stays; without inputs the saved price is used and marked.
  const plan = { tiers: [{ mode: "atr", atr_mult: 3, price: 200, qty_mode: "share", share: 50 }, { mode: "price", price: 230, qty_mode: "qty", qty: 30 }] };
  near(core.stopRisk(position, 260, plan, context).loss, (260 - 240.38) * 50 + 30 * 30);
  near(core.stopRisk(position, 260, plan, core.stopContext(position, plan, { ...feed, atr20: 12 })).tiers[0].stop, 233.33);
  const missing = core.stopRisk(position, 260, plan, core.stopContext(position, plan, null));
  assert.deepEqual([missing.tiers[0].stop, missing.tiers[0].from_saved], [200, true]);
  // A typed high or ATR wins over the automatic one.
  near(core.stopCandidate({ mode: "atr", atr_mult: 2 }, core.stopContext(position, { high: { price: 280, date: null }, atr_override: 10 }, feed)), 260);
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
  // Where the account stands against its record low, now and if every stop is hit.
  const low = core.lowPosition(dd, 10);
  assert.equal(low.date, "2026-12-03");
  near(low.now_pct, 20);
  near(low.after_pct, 8);
  // Editing the record: a changed value is manual and remembers the automatic one; going back restores it; a new flow is a USD move.
  let ids = 0;
  const recorded = core.cleanState({ ...core.emptyState(), valuations: [{ date: "2026-12-01", value_usd: 100, source: "auto" }, { date: "2026-12-02", value_usd: 120, source: "auto" }],
    flows: [{ id: "k", date: "2026-12-01", kind: "deposit", currency: "KRW", amount: 1400, amount_usd: 1 }] });
  const editRows = change => core.performanceRows(recorded).map(row => ({ key: row.key, date: row.date, value: row.value, flow: row.flow, ...change(row) }));
  const changed = core.cleanState(core.applyPerformanceRows(recorded, editRows(row => row.date === "2026-12-02" ? { value: 130, flow: -20 } : {}), () => "n" + (++ids)));
  assert.deepEqual([changed.valuations[1].value_usd, changed.valuations[1].source, changed.valuations[1].auto_usd], [130, "manual", 120]);
  assert.deepEqual(changed.flows.map(item => [item.date, item.kind, item.currency, item.amount]).sort(), [["2026-12-01", "deposit", "KRW", 1400], ["2026-12-02", "withdrawal", "USD", 20]]);
  const restored = core.cleanState(core.applyPerformanceRows(changed, core.performanceRows(changed).map(row => ({ key: row.key, date: row.date, value: row.auto ?? row.value, flow: row.flow })), () => "n" + (++ids)));
  assert.deepEqual([restored.valuations[1].value_usd, restored.valuations[1].source], [120, "auto"]);
  assert.deepEqual(core.applyPerformanceRows(recorded, editRows(() => ({})), () => "x").valuations, recorded.valuations, "untouched rows stay as they were");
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

// ---------- GSR (real Worker build) with a fictional owner watchlist ----------
const { default: gsr } = await import(pathToFileURL(resolve("sites/dist/server/index.js")));
const gsrDb = new DatabaseSync(":memory:");
for (const file of ["0000_favorites.sql", "0001_favorite_levels.sql", "0002_pivot_alerts.sql"]) {
  gsrDb.exec((await readFile("sites/drizzle/" + file, "utf8")).replaceAll("--> statement-breakpoint", ""));
}
const d1 = database => statement => {
  const query = database.prepare(statement);
  const bound = (...args) => ({
    all: async () => ({ results: query.all(...args) }),
    first: async () => query.get(...args) ?? null,
    run: async () => { const result = query.run(...args); return { meta: { changes: Number(result.changes) } }; },
  });
  return { ...bound(), bind: bound };
};
const snapshotId = "1797724800-" + "a".repeat(40);
const rows = [
  { id: "us-research/NAS:AAA", symbol: "AAA", name: "가상 미국", exchange: "NAS", market: "United States", scope: "us-research",
    currency: "USD", price_available: true, close: 100, last_daily_date: "2026-12-18", stage_label: "Stage 2" },
  { id: "japan-research/TSE:BBB", symbol: "BBB", name: "가상 일본", exchange: "TSE", market: "Japan", scope: "japan-research",
    currency: "JPY", quote_carried: true, price_available: true, close: 3000, last_daily_date: "2026-12-18", stage_label: "Stage 1" },
  { id: "us-research/NAS:CCC", symbol: "CCC", name: "다른 계정 종목", exchange: "NAS", market: "United States", scope: "us-research",
    currency: "USD", price_available: true, close: 50, last_daily_date: "2026-12-18", stage_label: "Stage 3" },
];
const objects = new Map([["current.json", Buffer.from(JSON.stringify({ id: snapshotId }))],
  ["snapshots/" + snapshotId + "/catalog.json.gz", gzipSync(JSON.stringify({ rows, coverage: {}, sources: { china_notes: [] },
    latest_daily: "2026-12-18", dashboard: null }))]]);
const gsrEnv = {
  RADAR_OWNER_EMAIL: "owner@example.invalid", RADAR_INGEST_SECRET: "writer-only", RADAR_WATCHLIST_READ_SECRET: "watch-read-only",
  DB: { prepare: d1(gsrDb) },
  BUCKET: { async get(key) { const bytes = objects.get(key); return bytes ? { body: new Blob([bytes]).stream(), etag: key,
    json: async () => JSON.parse(bytes.toString("utf8")) } : null; }, async head(key) { return this.get(key); } },
};
// The owner stars AAA and BBB and confirms a pivot on AAA in GSR; another account stars CCC with its own level.
const gsrCall = (path, options = {}) => gsr.fetch(new Request("https://gsr.example.invalid" + path, options), gsrEnv);
const asOwner = { "oai-authenticated-user-email": "owner@example.invalid", "Content-Type": "application/json" };
const asOther = { "oai-authenticated-user-email": "someone@example.invalid", "Content-Type": "application/json" };
for (const id of ["us-research/NAS:AAA", "japan-research/TSE:BBB"]) {
  assert.equal((await gsrCall("/api/favorites", { method: "PUT", headers: asOwner, body: JSON.stringify({ id }) })).status, 200);
}
assert.equal((await gsrCall("/api/favorites", { method: "PUT", headers: asOther, body: JSON.stringify({ id: "us-research/NAS:CCC" }) })).status, 200);
const level = (pivot, stop) => JSON.stringify({ id: "us-research/NAS:AAA", pivot, stop, pivot_kind: "base", stop_kind: "base_low",
  pivot_date: "2026-12-01", stop_date: "2026-12-05", ref_date: "2026-12-18", ref_close: 100 });
assert.equal((await gsrCall("/api/favorites/levels", { method: "PUT", headers: asOwner, body: level(105, 92) })).status, 200);
assert.equal((await gsrCall("/api/favorites/levels", { method: "PUT", headers: asOther, body: JSON.stringify({ id: "us-research/NAS:CCC",
  pivot: 55, stop: 45, pivot_kind: "base", stop_kind: "base_low", ref_date: "2026-12-18", ref_close: 50 }) })).status, 200);

// GSR read route: only the read secret, GET only; the secret opens nothing else in GSR.
const read = { Authorization: "Bearer watch-read-only" };
assert.equal((await gsrCall("/api/owner-watchlist")).status, 403);
assert.equal((await gsrCall("/api/owner-watchlist", { headers: { Authorization: "Bearer writer-only" } })).status, 403);
assert.equal((await gsrCall("/api/owner-watchlist", { headers: { ...asOther } })).status, 403, "a signed-in account alone is refused");
for (const method of ["PUT", "POST", "DELETE"]) {
  assert.equal((await gsrCall("/api/owner-watchlist", { method, headers: read, body: "{}" })).status, 405);
}
assert.equal((await gsrCall("/api/favorites", { method: "PUT", headers: { ...read, "Content-Type": "application/json" },
  body: JSON.stringify({ id: "us-research/NAS:CCC" }) })).status, 401, "the read secret cannot write favorites");
assert.equal((await gsrCall("/api/favorites/levels", { method: "PUT", headers: { ...read, "Content-Type": "application/json" }, body: level(1, null) })).status, 401);
assert.equal((await gsrCall("/api/ingest/pivot-alerts/watch", { headers: read })).status, 403, "the read secret is not a writer");
assert.equal((await gsrCall("/api/catalog", { headers: read })).status, 401);
const sameSecret = { ...gsrEnv, RADAR_WATCHLIST_READ_SECRET: "writer-only" };
assert.equal((await gsr.fetch(new Request("https://gsr.example.invalid/api/owner-watchlist", { headers: { Authorization: "Bearer writer-only" } }), sameSecret)).status, 403,
  "a read secret equal to the writer secret is refused");
const direct = await (await gsrCall("/api/owner-watchlist", { headers: read })).json();
const bySymbol = items => Object.fromEntries(items.map(item => [item.symbol, item]));
assert.deepEqual(direct.items.map(item => item.symbol).sort(), ["AAA", "BBB"], "only the owner's list, never another account's");
assert.equal(bySymbol(direct.items).AAA.level.pivot, 105);
assert.deepEqual([bySymbol(direct.items).AAA.hold, bySymbol(direct.items).BBB.hold], [null, "no_quote"], "a carried close is marked so it is not linked by ticker");
// The other account's pivot (55) as a value: a bare 55 also matches the seconds of a read time.
assert.doesNotMatch(JSON.stringify(direct), /CCC|someone|"pivot":55\b/);
// Stop inputs for the private Site's calculator: same secret and refusals, starred assets with saved bars only.
const barDay = index => new Date(Date.UTC(2026, 9, 1 + index)).toISOString().slice(0, 10);
const aaaBars = Array.from({ length: 30 }, (_, i) => [barDay(i), 98, 100 + (i === 10 ? 40 : i === 20 ? 25 : i === 25 ? 25 : 0), 96, 98, 1000]);
for (const [id, daily] of [["us-research/NAS:AAA", aaaBars], ["us-research/NAS:CCC", aaaBars]]) {
  objects.set("snapshots/" + snapshotId + "/bars-" + createHash("sha256").update(id).digest("hex").slice(0, 2) + ".json.gz",
    gzipSync(JSON.stringify({ [id]: { daily, weekly: [] } })));
}
assert.equal((await gsrCall("/api/owner-watchlist/stop-inputs")).status, 403);
assert.equal((await gsrCall("/api/owner-watchlist/stop-inputs", { headers: asOwner })).status, 403, "a sign-in alone is refused");
assert.equal((await gsrCall("/api/owner-watchlist/stop-inputs", { method: "POST", headers: read, body: "{}" })).status, 405);
const stopFeed = await (await gsrCall("/api/owner-watchlist/stop-inputs", { headers: read })).json();
assert.deepEqual(stopFeed.items.map(item => item.asset_id), ["us-research/NAS:AAA"], "BBB has no readable bars, CCC is another account's");
// Last 20 sessions: 17 ranges of 4 (100 − 96), one of 44 and two of 29; a simple mean, not Wilder.
near(stopFeed.items[0].atr20, (17 * 4 + 44 + 2 * 29) / 20);
// Highs no later session reached: 140, then the later of the two equal 125s, then the last session.
assert.deepEqual(stopFeed.items[0].highs, [[barDay(10), 140], [barDay(25), 125], [barDay(29), 100]]);
assert.deepEqual([stopFeed.items[0].from, stopFeed.items[0].date], [barDay(0), barDay(29)]);
// Stale or held rows give no high or ATR, even with saved bars.
const catalogKey = "snapshots/" + snapshotId + "/catalog.json.gz", savedCatalog = objects.get(catalogKey);
for (const held of [{ data_stale: true }, { listing_status: "listing_ended" }, { listing_transfer_pending: true }, { quote_carried: true }]) {
  objects.set(catalogKey, gzipSync(JSON.stringify({ rows: rows.map(row => row.symbol === "AAA" ? { ...row, ...held } : row), coverage: {},
    sources: { china_notes: [] }, latest_daily: "2026-12-18", dashboard: null })));
  assert.deepEqual((await (await gsrCall("/api/owner-watchlist/stop-inputs", { headers: read })).json()).items, [], JSON.stringify(held));
}
objects.set(catalogKey, savedCatalog);
console.log("GSR read-only watchlist route passed.");

// ---------- Private Site Worker ----------
const { default: site } = await import(pathToFileURL(resolve("owner-portfolio-site/dist/server/index.js")));
const siteDb = new DatabaseSync(":memory:");
for (const file of ["0000_owner_portfolio.sql", "0001_meritz_fx.sql", "0002_meritz_orders.sql"])
  siteDb.exec((await readFile("owner-portfolio-site/drizzle/" + file, "utf8")).replaceAll("--> statement-breakpoint", ""));
let gsrDown = false;
// GSR answer override for failure checks: "redirect" (302 to another host), "opaque" (an opaque redirect), "forbidden" (403).
let gsrMode = null;
const gsrRequests = [];
const env = {
  RADAR_OWNER_EMAIL: "owner@example.invalid", DB: { prepare: d1(siteDb) }, RADAR_GSR_URL: "https://gsr.example.invalid",
  RADAR_GSR_BYPASS_TOKEN: "bypass-test", RADAR_WATCHLIST_READ_SECRET: "watch-read-only",
  // Stand-in for the Sites gate in front of GSR: the bypass token is consumed there and never reaches the Worker.
  GSR_FETCH: async (url, options) => {
    gsrRequests.push({ url: String(url), headers: options.headers, method: options.method, redirect: options.redirect });
    if (gsrDown) throw new TypeError("network down");
    if (gsrMode === "redirect") return new Response("moved", { status: 302, headers: { Location: "https://elsewhere.example.invalid/login" } });
    if (gsrMode === "opaque") return { type: "opaqueredirect", status: 0, ok: false, body: null };
    if (gsrMode === "forbidden") return new Response(JSON.stringify({ error: "secret owner@example.invalid" }), { status: 403 });
    if (options.headers["OAI-Sites-Authorization"] !== "Bearer bypass-test") return new Response("sign in", { status: 401 });
    const headers = { ...options.headers };
    delete headers["OAI-Sites-Authorization"];
    return gsr.fetch(new Request(url, { method: options.method, headers }), gsrEnv);
  },
};
const accounts = { owner: "owner@example.invalid", other: "someone@example.invalid", signedOut: undefined };
const call = (account, path, options = {}) => site.fetch(new Request("https://portfolio.example.invalid" + path, { ...options,
  headers: { ...(accounts[account] ? { "oai-authenticated-user-email": accounts[account] } : {}), ...options.headers } }), env);
const jsonBody = value => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
const results = [];
async function expect(account, label, path, options, status) {
  const response = await call(account, path, options);
  assert.equal(response.status, status, account + " " + label + " → " + response.status);
  assert.match(response.headers.get("cache-control") || "", /no-store/, label + " must not be cached");
  results.push([account, label, status]);
  return response;
}
const routes = [
  ["화면 /", "/", {}, 200], ["화면 스크립트 /app.js", "/app.js", {}, 200], ["조회 GET /api/portfolio", "/api/portfolio", {}, 200],
  ["저장 PUT /api/portfolio", "/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 0, state: core.emptyState() }) }, 200],
  ["CSV 가져오기 미리보기", "/api/portfolio/import", jsonBody({ kind: "cash", csv: "currency,amount\nUSD,1\n", version: 1 }), 200],
  ["CSV 내보내기", "/api/portfolio/export?kind=holdings", {}, 200], ["GSR 관심종목 GET /api/watchlist", "/api/watchlist", {}, 200],
  ["고점·ATR GET /api/stop-inputs", "/api/stop-inputs", {}, 200],
];
for (const [label, path, options, ok] of routes) {
  await expect("owner", label, path, options, ok);
  await expect("other", label, path, options, 404);
  await expect("signedOut", label, path, options, 401);
}
assert.equal((await site.fetch(new Request("https://portfolio.example.invalid/", { headers: { "oai-authenticated-user-email": "owner@example.invalid" } }),
  { ...env, RADAR_OWNER_EMAIL: "" })).status, 503, "an unset owner email fails closed");
// No credential in anything the page receives.
const pageText = await (await call("owner", "/")).text() + await (await call("owner", "/app.js")).text();
assert.doesNotMatch(pageText, /watch-read-only|bypass-test|RADAR_WATCHLIST_READ_SECRET|BYPASS/);
// Version check and import commit.
assert.equal((await call("owner", "/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ version: 0, state: core.emptyState() }) })).status, 409);
const committed = await (await call("owner", "/api/portfolio/import", jsonBody({ kind: "holdings", version: 1, commit: true,
  csv: "symbol,name,currency,qty,avg_price,entry_date,asset_id\nAAA,가상 미국,USD,10,80,2026-10-20,us-research/NAS:AAA\nBBB,가상 일본,JPY,100,2500,2026-10-22,japan-research/TSE:BBB\nBAD,,USD,,1,2026-10-01,\n" }))).json();
assert.deepEqual(committed.counts, { ok: 2, duplicate: 0, error: 1 });
assert.match(await (await call("owner", "/api/portfolio/export?kind=holdings")).text(), /AAA,가상 미국,USD,10,80,2026-10-20/);
// Watchlist link: read-only; a GSR pivot change shows on the next read; failures show the error and last success time.
const first = await (await call("owner", "/api/watchlist")).json();
assert.equal(first.status, "ok");
assert.deepEqual(first.items.map(item => [item.symbol, item.level?.pivot ?? null]).sort(), [["AAA", 105], ["BBB", null]]);
assert.doesNotMatch(JSON.stringify(first), /CCC|someone/);
assert.ok(gsrRequests.every(request => request.method === "GET" && /^https:\/\/gsr\.example\.invalid\/api\/owner-watchlist(\/stop-inputs)?$/.test(request.url)),
  "the Site only ever sends GET to the two read routes");
// High and ATR come through as GSR gives them; a failure is an empty list with a status, never an error page.
const feedReply = await (await call("owner", "/api/stop-inputs")).json();
assert.deepEqual([feedReply.status, feedReply.items.map(item => [item.asset_id, item.atr20])], ["ok", [["us-research/NAS:AAA", 8.5]]]);
await expect("owner", "고점·ATR POST", "/api/stop-inputs", { method: "POST", body: "{}" }, 405);
assert.equal((await gsrCall("/api/favorites/levels", { method: "PUT", headers: asOwner, body: level(108.5, 95) })).status, 200);
const second = await (await call("owner", "/api/watchlist")).json();
assert.equal(bySymbol(second.items).AAA.level.pivot, 108.5);
assert.equal(bySymbol(second.items).AAA.level.stop, 95);
for (const method of ["PUT", "POST", "DELETE"]) await expect("owner", "GSR 관심종목 " + method, "/api/watchlist", { method, body: "{}" }, 405);
const before = gsrDb.prepare("SELECT COUNT(*) AS n FROM favorites").get().n;
// Failure kinds: network, redirect (never followed), opaque redirect, HTTP 403. The log holds only kind and status.
const logged = [];
const realWarn = console.warn, realError = console.error;
console.warn = console.error = (...parts) => logged.push(parts.map(String).join(" "));
const failures = {};
try {
  for (const [label, set] of [["network", () => { gsrDown = true; }], ["redirect", () => { gsrMode = "redirect"; }],
    ["opaque", () => { gsrMode = "opaque"; }], ["forbidden", () => { gsrMode = "forbidden"; }]]) {
    set();
    const count = gsrRequests.length;
    failures[label] = await (await call("owner", "/api/watchlist")).json();
    assert.equal(gsrRequests.length, count + 1, label + ": exactly one request, no follow-up");
    assert.equal(gsrRequests.at(-1).redirect, "manual");
    assert.equal(gsrRequests.at(-1).url, "https://gsr.example.invalid/api/owner-watchlist");
    gsrDown = false;
    gsrMode = null;
  }
} finally {
  console.warn = realWarn;
  console.error = realError;
}
assert.ok(!gsrRequests.some(request => request.url.includes("elsewhere")), "a 3xx Location is never requested");
assert.deepEqual(Object.fromEntries(Object.entries(failures).map(([label, value]) => [label, [value.status, value.error_kind, value.http_status, value.error]])), {
  network: ["error", "network", null, "GSR 연결 실패(네트워크 오류)"],
  redirect: ["error", "redirect", 302, "GSR 리다이렉트 응답 302 · 따라가지 않음"],
  opaque: ["error", "redirect", null, "GSR 리다이렉트 응답 3xx · 따라가지 않음"],
  forbidden: ["error", "http", 403, "GSR 응답 403"],
});
const failed = failures.network;
assert.equal(failed.last_success_at, second.fetched_at);
assert.equal(bySymbol(failed.items).AAA.level.pivot, 108.5, "the last good list stays visible, marked as failed");
assert.deepEqual(logged, ['GSR watchlist read failed {"kind":"network","status":null}', 'GSR watchlist read failed {"kind":"redirect","status":302}',
  'GSR watchlist read failed {"kind":"redirect","status":null}', 'GSR watchlist read failed {"kind":"http","status":403}']);
assert.doesNotMatch(logged.join("\n") + JSON.stringify(failures.forbidden.error), /bypass-test|watch-read-only|Bearer|owner@example|elsewhere|AAA|108/);
// A normal 200 after the failures restores the list.
const recovered = await (await call("owner", "/api/watchlist")).json();
assert.equal(recovered.status, "ok");
assert.equal(bySymbol(recovered.items).AAA.level.pivot, 108.5);
assert.equal(gsrDb.prepare("SELECT COUNT(*) AS n FROM favorites").get().n, before);
async function quietly(run) {
  const real = console.warn;
  console.warn = () => {};
  try { return await run(); } finally { console.warn = real; }
}
const wrongSecret = await (await site.fetch(new Request("https://portfolio.example.invalid/api/watchlist",
  { headers: { "oai-authenticated-user-email": "owner@example.invalid" } }), { ...env, RADAR_WATCHLIST_READ_SECRET: "guess" })).json();
gsrMode = "forbidden";
const feedFailed = await quietly(() => call("owner", "/api/stop-inputs"));
gsrMode = null;
assert.deepEqual([feedFailed.status, (await feedFailed.json()).items], [200, []]);
assert.deepEqual([wrongSecret.status, wrongSecret.error, wrongSecret.error_kind], ["error", "GSR 응답 403", "http"]);
console.log("Access matrix passed:");
const matrix = new Map();
for (const [account, label, status] of results) {
  if (!matrix.has(label)) matrix.set(label, {});
  matrix.get(label)[account] = status;
}
for (const [label, cells] of matrix) console.log("  " + label.padEnd(34) + " owner " + (cells.owner ?? "-") + " · other " + (cells.other ?? "-") + " · signed-out " + (cells.signedOut ?? "-"));

// ---------- Browser ----------
if (process.env.RADAR_PORTFOLIO_BROWSER !== "0") {
  const { chromium } = require("playwright");
  let account = "owner";
  const server = createServer(async (incoming, outgoing) => {
    const headers = { ...incoming.headers };
    delete headers["oai-authenticated-user-email"];
    // Stand-in for Sites: only the signed-in identity is forwarded.
    if (accounts[account]) headers["oai-authenticated-user-email"] = accounts[account];
    const options = { method: incoming.method, headers };
    if (!["GET", "HEAD"].includes(incoming.method)) { options.body = Readable.toWeb(incoming); options.duplex = "half"; }
    const result = await site.fetch(new Request(origin + incoming.url, options), env);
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
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const failures = [];
      page.on("pageerror", error => failures.push(error.message));
      await page.goto(origin + "/?view=portfolio");
      const narrow = width === 390, menu = name => page.locator("#navigation").getByRole("button", { name, exact: true }).click();
      const figure = (label, scope = page) => scope.locator(".fig").filter({ hasText: label });
      // Pick a holding: any cell of its row on a wide screen; on a phone its line, then the button that opens the plan.
      const pick = async symbol => {
        if (!narrow) return page.getByRole("table", { name: "보유 종목" }).locator("tbody tr").filter({ hasText: symbol }).locator("td").nth(3).click();
        await page.locator(".holding .fold-head").filter({ hasText: symbol }).click();
        await page.getByRole("button", { name: "손절 계획 고치기" }).click();
      };
      const savePlan = async () => { await page.getByRole("button", { name: "손절 계획 저장" }).click(); await page.getByText(/손절 계획을 저장했습니다/).waitFor(); };
      const summary = page.getByRole("region", { name: "계좌 요약" }), stopPlan = page.getByRole("region", { name: "손절 계획" });
      await summary.waitFor();
      await page.getByText(/GSR 관심종목 2개/).first().waitFor();
      // FX for JPY, then the list sorts by USD value: BBB 300,000 JPY = 2,000 USD before AAA 1,000 USD (GSR closes).
      await menu("기록");
      await page.getByRole("tab", { name: "환율" }).click();
      await page.locator("form.pf-form-row select").first().selectOption("JPY");
      await page.getByLabel("1 USD당 금액").fill("150");
      await page.getByRole("button", { name: "환율 저장" }).click();
      await page.getByText("JPY 환율을 저장했습니다.").waitFor();
      await menu("포트폴리오");
      const names = narrow ? page.locator(".holding .fold-left b") : page.getByRole("table", { name: "보유 종목" }).locator("tbody .name b");
      await names.first().waitFor();
      assert.deepEqual(await names.allTextContents(), ["BBB", "AAA"]);
      await figure("총 평가액", summary).getByText("$3,000").waitFor();
      await page.getByText(/^손절 없는 물량: BBB 100주, AAA 10주/).waitFor();
      // BBB: a typed 1st stop of 2,800 JPY on 50% of the holding → 10,000 JPY ≈ 66.67 USD = 2.22%; the other half stays without a stop.
      await pick("BBB");
      await stopPlan.getByRole("heading", { name: "BBB 손절 계획" }).waitFor();
      await stopPlan.getByRole("button", { name: /^직접 입력/ }).click();
      await stopPlan.getByLabel("1차 가격").fill("2800");
      await stopPlan.getByLabel("1차 보유 물량 대비 %").fill("50");
      assert.equal(await stopPlan.getByLabel("1차 수량").inputValue(), "50");
      await figure("모든 손절이 걸리면", summary).getByText("−2.22%").waitFor();
      await savePlan();
      // Typing a share count changes the share the other way; 33% of 100 is 33 whole shares.
      await stopPlan.getByLabel("1차 수량").fill("40");
      assert.equal(await stopPlan.getByLabel("1차 보유 물량 대비 %").inputValue(), "40");
      await stopPlan.getByRole("button", { name: "33%" }).click();
      assert.equal(await stopPlan.getByLabel("1차 수량").inputValue(), "33");
      await page.getByRole("button", { name: "되돌리기" }).click();
      assert.equal(await stopPlan.getByLabel("1차 수량").inputValue(), "50");
      // AAA: the high since entry (125) and ATR(20) (8.5) come from GSR. Each tier has its own method and quantity.
      await pick("AAA");
      await stopPlan.getByRole("heading", { name: "AAA 손절 계획" }).waitFor();
      assert.deepEqual([await stopPlan.getByLabel("매수 이후 고점").inputValue(), await stopPlan.getByLabel("ATR(20일)").inputValue()], ["125", "8.5"]);
      await stopPlan.getByRole("button", { name: /ATR ×3 99\.50/ }).click();
      await stopPlan.getByRole("button", { name: "50%", exact: true }).click();
      await stopPlan.getByRole("button", { name: /매수가 대비 −8% 73\.60/ }).click();
      await stopPlan.getByRole("button", { name: "남은 전부" }).click();
      assert.equal(await stopPlan.getByLabel("2차 수량").inputValue(), "5");
      // (100 − 99.5) × 5 + (100 − 73.6) × 5 = 134.5 USD, with BBB's 66.67: 201.17 of 3,000 = 6.71%.
      await figure("모든 손절이 걸리면", summary).getByText("−6.71%").waitFor();
      await figure("그때 남는 평가액", summary).getByText("$2,799").waitFor();
      // The 1st tier folds to one line while the 2nd is edited; a bigger multiple moves its stop; 5% off the high (118.75) is already passed.
      await stopPlan.getByRole("button", { name: "1차 고치기" }).click();
      await stopPlan.getByLabel("1차 ATR 배수").fill("4");
      await stopPlan.getByText("91.00", { exact: true }).waitFor();
      await stopPlan.getByLabel("1차 스탑 방식").selectOption("pct");
      await stopPlan.getByLabel("1차 하락률").fill("5");
      await stopPlan.getByText("118.75", { exact: true }).waitFor();
      await page.getByText(/이미 스탑 아래/).first().waitFor();
      await stopPlan.getByLabel("1차 하락률").fill("30");
      await stopPlan.getByText("87.50", { exact: true }).waitFor();
      await savePlan();
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/site-portfolio-" + width + ".png", fullPage: true });
      await page.reload();
      await figure("모든 손절이 걸리면", summary).getByText("−8.71%").waitFor();
      // Amounts instead of shares of the account.
      await page.getByRole("group", { name: "손실 표시" }).getByRole("button", { name: "금액" }).click();
      await page.getByText(narrow ? /손절 시 −\$194\.50/ : "−$194.50").first().waitFor();
      // Performance is edited by hand and the automatic value can come back.
      const perf = page.getByRole("region", { name: "성과" });
      if (narrow) await perf.locator(".fold-head").click();
      await perf.getByRole("button", { name: "직접 수정" }).click();
      await perf.getByRole("button", { name: "기록 추가" }).click();
      await perf.getByLabel(/새 기록 날짜|날짜$/).last().fill("2026-12-01");
      await perf.getByLabel(/평가액\(\$\)$/).last().fill("2500");
      await perf.getByRole("button", { name: "수정 마치기" }).click();
      await perf.locator(".fig").getByText("+20.0%").first().waitFor();
      await figure("저점 대비", summary).getByText("+9.6%").waitFor();
      // Orders from the GSR watchlist: AAA shows the confirmed pivot and defaults the new-share stop to the GSR stop.
      await menu("주문");
      await page.getByRole("button", { name: "AAA 주문" }).click();
      const order = page.getByRole("region", { name: "주문 입력" });
      await order.getByRole("heading", { name: /^AAA/ }).waitFor();
      await order.getByText(/확정 피벗 108\.50/).waitFor();
      assert.equal(await order.getByLabel("손절가").inputValue(), "95");
      assert.equal(await order.getByLabel("지정가").inputValue(), "100");
      await order.getByText(/계획을 만들어도 주문은 나가지 않습니다/).waitFor();
      // 11.5% of 3,000 USD at 100 USD → 3 whole shares, 10% in fact; the weight follows a new limit price; a typed quantity moves the weight.
      const weight = order.getByLabel("계좌 비중(%)"), quantity = order.getByLabel("수량(주)");
      await weight.fill("11.5");
      assert.equal(await quantity.inputValue(), "3");
      await order.getByText("1주 단위로 맞춰 3주, 실제 10.00%").waitFor();
      await order.getByLabel("지정가").fill("50");
      assert.equal(await quantity.inputValue(), "6");
      await order.getByLabel("지정가").fill("100");
      await quantity.fill("6");
      assert.equal(await weight.inputValue(), "20");
      await order.getByRole("button", { name: "5%", exact: true }).click();
      assert.equal(await quantity.inputValue(), "1");
      await quantity.fill("400");
      // Buy 400 × (100 − 95) = 2,000 USD added risk on top of 261.17: 8.71% → 75.37%.
      await order.locator(".kv").filter({ hasText: "모든 손절 시 손실" }).getByText("75.37%").waitFor();
      await order.getByText("기록상 현금보다 큰 주문입니다. 수량을 줄이세요.").waitFor();
      if (narrow) await order.locator(".fold-head").filter({ hasText: "분할" }).first().click();
      await order.getByLabel("분할 횟수").fill("4");
      await order.getByLabel("간격(분)").fill("5");
      await order.locator(".fold-head").filter({ hasText: "분할 기록 직접 남기기" }).click();
      const slices = await page.locator('table[aria-label="분할 일정"] tbody tr').evaluateAll(trs => trs.map(tr => [...tr.cells].slice(1, 3).map(td => td.textContent)));
      assert.deepEqual(slices, [["09:30", "100주"], ["09:35", "100주"], ["09:40", "100주"], ["09:45", "100주"]]);
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/site-orders-" + width + ".png", fullPage: true });
      await order.getByRole("button", { name: "메모로 저장" }).click();
      await page.getByText("AAA 주문 메모를 저장했습니다.").waitFor();
      // Search switches the asset; nothing carries over.
      await page.locator("#search").fill("BBB");
      await page.locator("#search-results [role=option]").first().click();
      await order.getByRole("heading", { name: /^BBB/ }).waitFor();
      assert.equal(await quantity.inputValue(), "");
      assert.equal(await order.getByLabel("지정가").inputValue(), "3000");
      await order.getByRole("button", { name: "종목 바꾸기" }).click();
      await page.getByRole("button", { name: "AAA 주문" }).click();
      assert.equal(await quantity.inputValue(), "400");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no page-wide sideways scroll");
      // Meritz panel with fictional relay replies: success, empty holdings, error (regression: stamp() was out of scope).
      const fxInfo = (stale = false) => ({ source: "ECB 일별 기준환율", via: "Frankfurter", kind: "daily", fetched_at: "2026-12-21T01:00:00Z",
        error: stale ? "환율 출처에 연결하지 못했습니다." : null, missing: [],
        rates: [{ currency: "HKD", rate: 8, date: "2026-12-18", stale }, { currency: "JPY", rate: 160, date: "2026-12-18", stale }] });
      let meritzReply = { status: 200, body: { status: "ok", fetched_at: "2026-12-20T05:00:00Z",
        holdings: [{ code: "AAA.OQ", symbol: "AAA", market: "0537", kind: "보통", qty: 3, currency: "USD", average: 41.05, last: 52, value: 156, value_usd: 156 },
          { code: "7203.T", symbol: "7203", market: "TSE", kind: "보통", qty: 100, currency: "JPY", average: 3000, last: 3200, value: 320000, value_usd: 2000 }],
        currencies: [{ currency: "USD", cash: 1234.5, estimated: 1300, cash_usd: 1234.5 }, { currency: "JPY", cash: 16000, estimated: 17000, cash_usd: 100 }],
        buying_power: [{ currency: "USD", amount: 987.65 }], fx: fxInfo(),
        usd: { cash: 1334.5, holdings: 2156, total: 3490.5, partial: false, excluded_currencies: [], excluded_holdings: [] } } };
      await page.route("**/api/meritz", async route => {
        // Slow enough that the read on open and the one after a click are both seen loading.
        await new Promise(done => setTimeout(done, 150));
        await route.fulfill({ status: meritzReply.status, contentType: "application/json", body: JSON.stringify(meritzReply.body) });
      });
      await page.goto(origin + "/?view=records");
      await page.getByRole("heading", { name: "기록", exact: true }).waitFor();
      const meritz = page.locator(".pf-card").filter({ has: page.getByRole("heading", { name: "메리츠 해외주식 · 읽기 전용" }) });
      await meritz.getByRole("button", { name: "메리츠 잔고 불러오기" }).click();
      await meritz.getByText(/^조회 \d/).waitFor();
      await meritz.getByText("잔고를 불러오는 중입니다.").waitFor({ state: "detached" });
      await meritz.getByText("합계에는 추정 예수금(결제 전 매매 반영)을 씁니다. 참고(합계 미포함): 달러 현재 예수금 1,234.50 USD · 달러 주문가능액(일반 기준) 987.65 USD").waitFor();
      await meritz.locator(".pf-kpi").filter({ hasText: "메리츠 해외계좌 평가액(USD)" }).getByText("3,490.50 USD").waitFor();
      await meritz.locator(".pf-kpi").filter({ hasText: "추정 예수금 소계" }).getByText("1,334.50 USD").waitFor();
      await meritz.locator(".pf-kpi").filter({ hasText: "보유 주식 소계" }).getByText("2,156.00 USD").waitFor();
      await meritz.getByText(/환율 출처: ECB 일별 기준환율 \(Frankfurter 경유, 일별 고시환율, 실시간 아님\) · 1 USD = 8 HKD \(기준일 2026-12-18\)/).waitFor();
      assert.deepEqual(await meritz.locator('table[aria-label="메리츠 해외 보유종목"] tbody tr td:first-child').allTextContents(), ["7203.T", "AAA.OQ"]);
      assert.deepEqual(await meritz.locator('table[aria-label="메리츠 해외 보유종목"] tbody tr td:last-child').allTextContents(), ["2,000.00 USD", "156.00 USD"]);
      assert.equal(await meritz.getByText("부분 합계", { exact: false }).count(), 0);
      assert.equal(await meritz.getByRole("button", { name: "메리츠 잔고 불러오기" }).isEnabled(), true);
      // FX source down with a missing JPY rate and an unvalued holding: previous rate shown, partial total listed.
      meritzReply = { status: 200, body: { ...meritzReply.body, fx: { ...fxInfo(true), rates: [fxInfo(true).rates[0]], missing: ["JPY"] },
        holdings: [{ ...meritzReply.body.holdings[0] }, { ...meritzReply.body.holdings[1], value_usd: null }, { code: "ZERO.O", symbol: "ZERO", market: "0537", kind: "보통",
          qty: 1, currency: "USD", average: 1, last: null, value: null, value_usd: null }],
        currencies: [meritzReply.body.currencies[0], { ...meritzReply.body.currencies[1], cash_usd: null }],
        usd: { cash: 1234.5, holdings: 156, total: 1390.5, partial: true, excluded_currencies: ["JPY"],
          excluded_holdings: [{ code: "7203.T", currency: "JPY", reason: "JPY 환율 없음" }, { code: "ZERO.O", currency: "USD", reason: "평가액 없음" }] } } };
      await meritz.getByRole("button", { name: "메리츠 잔고 불러오기" }).click();
      await meritz.locator(".pf-kpi").filter({ hasText: "메리츠 해외계좌 평가액(USD) · 부분 합계" }).getByText("1,390.50 USD").waitFor();
      await meritz.getByText(/부분 합계입니다\. 0으로 넣지 않고 합계에서 뺐습니다\. 환율 없는 통화: JPY · 제외 종목: 7203\.T\(JPY 환율 없음\), ZERO\.O\(평가액 없음\)/).waitFor();
      await meritz.getByText(/1 USD = 8 HKD \(이전 환율, 기준일 2026-12-18\)/).waitFor();
      await meritz.getByText(/환율 조회 실패: 환율 출처에 연결하지 못했습니다\. 마지막으로 성공한 자동 환율\(이전 환율\)을 사용합니다\./).waitFor();
      assert.deepEqual(await meritz.locator('table[aria-label="메리츠 해외 보유종목"] tbody tr td:last-child').allTextContents(), ["156.00 USD", "환율 없음", "평가액 없음"]);
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/site-meritz-partial-" + width + ".png", fullPage: true });
      // A real empty account: zero total, not a failure.
      meritzReply = { status: 200, body: { status: "ok", fetched_at: "2026-12-20T06:00:00Z", holdings: [], currencies: [{ currency: "USD", cash: 0, estimated: 0, cash_usd: 0 }],
        buying_power: [], fx: { ...fxInfo(), rates: [] }, usd: { cash: 0, holdings: 0, total: 0, partial: false, excluded_currencies: [], excluded_holdings: [] } } };
      await meritz.getByRole("button", { name: "메리츠 잔고 불러오기" }).click();
      await meritz.getByText("메리츠에서 조회된 보유 종목이 없습니다.").waitFor();
      await meritz.locator(".pf-kpi").filter({ hasText: "메리츠 해외계좌 평가액(USD)" }).getByText("0.00 USD").waitFor();
      assert.equal(await meritz.locator(".notice").count(), 0, "an empty account shows no error");
      meritzReply = { status: 502, body: { status: "error", kind: "network", error: "메리츠 서버에 연결하지 못했습니다." } };
      await meritz.getByRole("button", { name: "메리츠 잔고 불러오기" }).click();
      await meritz.getByText("메리츠 서버에 연결하지 못했습니다. 이전 조회값을 표시합니다.").waitFor();
      await meritz.getByText(/^이전 조회 \d/).waitFor();
      await meritz.getByText("잔고를 불러오는 중입니다.").waitFor({ state: "detached" });
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/site-meritz-" + width + ".png", fullPage: true });
      await page.unroute("**/api/meritz");
      assert.deepEqual(failures, [], "no page error after Meritz reads");
      // A GSR failure shows the error and the last update time.
      gsrDown = true;
      await page.reload();
      await page.getByText(/GSR 관심종목을 가져오지 못했습니다: GSR 연결 실패\(네트워크 오류\) · 마지막 갱신/).first().waitFor();
      gsrDown = false;
      gsrMode = "redirect";
      await page.reload();
      await page.getByText(/GSR 관심종목을 가져오지 못했습니다: GSR 리다이렉트 응답 302 · 따라가지 않음 · 마지막 갱신/).first().waitFor();
      gsrMode = null;
      assert.doesNotMatch(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })), /2800|AAA|BBB/);
      // Other account and signed out in the same browser: blocked, nothing from before.
      account = "other";
      const otherPage = await page.goto(origin + "/?view=portfolio");
      assert.equal(otherPage.status(), 404);
      assert.doesNotMatch(await page.content(), /포트폴리오|AAA|BBB|2800|108/);
      assert.deepEqual(await page.evaluate(async () => [(await fetch("/app.js")).status, (await fetch("/api/portfolio")).status,
        (await fetch("/api/portfolio/export?kind=holdings")).status, (await fetch("/api/watchlist")).status]), [404, 404, 404, 404]);
      await page.goBack();
      assert.doesNotMatch(await page.content(), /AAA|BBB|2800|108/);
      account = "signedOut";
      assert.equal((await page.goto(origin + "/?view=orders")).status(), 401);
      assert.doesNotMatch(await page.content(), /AAA|BBB|2800/);
      assert.deepEqual(failures, []);
      await context.close();
      const current = siteDb.prepare("SELECT version FROM owner_portfolio WHERE user_id = 'owner'").get();
      const reset = core.cleanState({ ...core.emptyState(), holdings: [
        { id: "a1", asset_id: "us-research/NAS:AAA", symbol: "AAA", name: "가상 미국", currency: "USD", qty: 10, avg_price: 80, entry_date: "2026-10-20", lot: 1 },
        { id: "b1", asset_id: "japan-research/TSE:BBB", symbol: "BBB", name: "가상 일본", currency: "JPY", qty: 100, avg_price: 2500, entry_date: "2026-10-22", lot: 1 }] });
      siteDb.prepare("UPDATE owner_portfolio SET body = ?, version = ? WHERE user_id = 'owner'").run(JSON.stringify(reset), current.version + 1);
    }
    // The total row: stocks as a share of the whole account (cash included), "미확인" when it cannot be stated.
    account = "owner";
    const stock = { id: "a1", asset_id: "us-research/NAS:AAA", symbol: "AAA", name: "가상 미국", currency: "USD", qty: 6500, avg_price: 80, entry_date: "2026-10-20", lot: 1 };
    const unpriced = { ...stock, id: "n1", asset_id: "us-research/NAS:NONE", symbol: "NONE", qty: 1 };
    const unrated = { ...stock, id: "k1", asset_id: "korea-research/KRX:NONE", symbol: "KKK", currency: "KRW", qty: 1 };
    const cash = [{ currency: "USD", amount: 350000 }];
    const shares = [["stocks and cash", [stock], cash, "$650,000", "65%"], ["cash only", [], cash, "$0", "0%"], ["stocks only", [stock], [], "$650,000", "100%"],
      ["a price is missing", [stock, unpriced], cash, "$650,000", "미확인"], ["a rate is missing", [stock, unrated], cash, "$650,000", "미확인"],
      ["the total is zero", [unpriced], [], "$0", "미확인"]];
    for (const width of [1440, 390]) for (const [label, holdings, held, amount, expected] of shares) {
      const current = siteDb.prepare("SELECT version FROM owner_portfolio WHERE user_id = 'owner'").get();
      const state = core.cleanState({ ...core.emptyState(), holdings, cash: held });
      siteDb.prepare("UPDATE owner_portfolio SET body = ?, version = ? WHERE user_id = 'owner'").run(JSON.stringify(state), current.version + 1);
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      await page.goto(origin + "/?view=portfolio");
      await page.getByText(/GSR 관심종목 2개|메리츠 잔고를 가져오면|아직 보유 종목이 없습니다/).first().waitFor();
      const total = !holdings.length ? page.locator(".empty .holding-total")
        : width === 390 ? page.getByRole("region", { name: "보유 종목" }).locator(".holding-total")
          : page.getByRole("table", { name: "보유 종목" }).locator("tfoot td").first();
      await total.locator(".two b").filter({ hasText: amount }).waitFor();
      assert.deepEqual(await total.locator(".two > *").allTextContents(), [amount, expected], label + " at " + width);
      const [top, bottom] = await Promise.all(["b", "small"].map(tag => total.locator(".two " + tag).boundingBox()));
      assert.ok(bottom.y >= top.y + top.height - 1, label + ": the weight is under the amount");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no page-wide sideways scroll");
      if (process.env.RADAR_SHOTS && label === "stocks and cash") await page.screenshot({ path: process.env.RADAR_SHOTS + "/site-total-" + width + ".png", fullPage: true });
      await context.close();
    }
    console.log("Private Site browser checks passed (owner, other account, signed out, GSR failure; 1440 and 390 px).");
  } finally {
    await browser.close();
    server.close();
  }
}
