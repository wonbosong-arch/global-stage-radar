// Worker checks for the US pivot-alert endpoints (docs/us-pivot-alerts.md) on the built Worker, with the
// checked-in D1 migrations applied to an in-memory SQLite database. Run after `node sites/build.mjs`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const { default: worker } = await import(pathToFileURL(resolve("sites/dist/server/index.js")));
const sqlite = new DatabaseSync(":memory:");
for (const file of ["0000_favorites.sql", "0001_favorite_levels.sql", "0002_pivot_alerts.sql"]) {
  for (const statement of (await readFile(new URL("drizzle/" + file, import.meta.url), "utf8")).split("--> statement-breakpoint")) {
    sqlite.exec(statement);
  }
}
const DB = {
  prepare: sql => {
    const run = args => ({
      all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
      first: async () => sqlite.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    });
    return { bind: (...args) => run(args), ...run([]) };
  },
};
const objects = new Map();
const blob = value => ({ body: new Blob([value]).stream(), json: async () => JSON.parse(new TextDecoder().decode(value)) });
const env = {
  RADAR_INGEST_SECRET: "test-only", RADAR_OWNER_EMAIL: "owner@example.invalid", DB,
  BUCKET: { get: async key => objects.has(key) ? blob(objects.get(key)) : null, head: async key => objects.has(key) ? {} : null },
};
const id = "1797638400-" + "a".repeat(40);
const put = (key, value) => objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value);
const us = "us-research/NAS:RBRK", tokyo = "japan-research/TSE:7203", unstarred = "us-research/NYS:OLD";
const conflicting = "us-research/NAS:WRONG", moved = "us-research/NYS:GM", carried = "us-research/NYS:HALT";
const daily = Array.from({ length: 600 }, (_, index) => [new Date(Date.UTC(2025, 0, 1) + index * 86_400_000).toISOString().slice(0, 10),
  95, 96, 94, 95, 1000]);
put("current.json", JSON.stringify({ id }));
put("snapshots/" + id + "/catalog.json.gz", gzipSync(JSON.stringify({ as_of: "2026-12-19T00:00:00+00:00", rows: [
  { id: us, symbol: "RBRK", exchange: "NAS", currency: null, display_name: "Rubrik", price_available: true, last_daily_date: "2026-08-23" },
  { id: tokyo, symbol: "7203", exchange: "TSE", price_available: true },
  { id: conflicting, symbol: "WRONG", exchange: "NAS", currency: "CAD", price_available: true },
  { id: moved, symbol: "GM", exchange: "NAS", price_available: true, previous_listing: "NYS:GM", listing_transfer_pending: true },
  { id: carried, symbol: "HALT", exchange: "NYS", price_available: true, quote_carried: true },
  { id: unstarred, symbol: "OLD", exchange: "NYS", currency: "USD", price_available: true },
] })));
const shard = key => "snapshots/" + id + "/bars-" + createHash("sha256").update(key).digest("hex").slice(0, 2) + ".json.gz";
put(shard(us), gzipSync(JSON.stringify({ [us]: { daily, weekly: [] } })));

const level = (user, asset, pivot) => sqlite.prepare("INSERT INTO favorite_levels(user_id, asset_id, pivot, pivot_kind, ref_date, ref_close) "
  + "VALUES (?, ?, ?, 'user', '2026-08-23', 95)").run(user, asset, pivot);
const star = (user, asset) => sqlite.prepare("INSERT INTO favorites(user_id, asset_id) VALUES (?, ?)").run(user, asset);
star("owner", us); level("owner", us, 100);
star("owner", tokyo); level("owner", tokyo, 3000);
star("owner", conflicting); level("owner", conflicting, 100);
star("owner", moved); level("owner", moved, 80);
star("owner", carried); level("owner", carried, 20);
level("owner", unstarred, 50);                         // a confirmed level kept after removing the star
star("owner", "us-research/NAS:AUTO");                 // starred, automatic candidate only (no confirmed row)
star("viewer:abc", us); level("viewer:abc", us, 80);   // another account

const writer = { Authorization: "Bearer test-only", "Content-Type": "application/json" };
const invoke = (path, options = {}) => worker.fetch(new Request("https://private.invalid/api/ingest/pivot-alerts/" + path, options), env);
const call = async (path, method = "GET", body) => {
  const response = await invoke(path, { method, headers: writer, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};

// Writer credentials only: the signed-in owner page and anonymous requests are refused.
assert.equal((await invoke("watch")).status, 403);
assert.equal((await invoke("watch", { headers: { "oai-authenticated-user-email": "owner@example.invalid" } })).status, 403);

// Only the owner's starred US assets with a confirmed pivot, even when the US listing omits currency.
// A missing currency on a non-US venue or an explicitly contradictory currency is never accepted.
const watch = await call("watch");
assert.equal(watch.status, 200);
assert.equal(watch.body.snapshot_id, id);
assert.deepEqual(watch.body.assets.map(item => [item.id, item.pivot, item.symbol, item.exchange]), [[us, 100, "RBRK", "NAS"]]);
assert.equal(watch.body.assets[0].bars.length, 500);
assert.deepEqual(watch.body.assets[0].bars.at(-1), daily.at(-1));
assert.equal(watch.body.assets[0].ref_close, 95);
assert.equal(watch.body.assets[0].last_daily_date, "2026-08-23");

// An unverified new venue and a quote that only repeats an old close never alert; the owner's star and level remain.
assert.deepEqual(watch.body.blocked, [{ asset_id: moved, reason: "listing_transfer_unverified" },
  { asset_id: carried, reason: "no_valid_recent_quote" }]);
assert.equal(sqlite.prepare("SELECT count(*) AS n FROM favorite_levels WHERE asset_id IN (?, ?)").get(moved, carried).n, 2);

// One claim per key; a release (failed send) frees it; a sent key stays claimed; an unsent stale claim is taken over.
const key = "pivot:2026-12-21:" + us;
assert.deepEqual((await call("claim", "POST", { key })).body, { claimed: true });
assert.deepEqual((await call("claim", "POST", { key })).body, { claimed: false });
await call("release", "POST", { key });
assert.deepEqual((await call("claim", "POST", { key })).body, { claimed: true });
await call("sent", "POST", { key });
sqlite.prepare("UPDATE alert_log SET claimed_at = 0").run();
assert.deepEqual((await call("claim", "POST", { key })).body, { claimed: false }, "a sent alert is never sent again");
const stale = "notice:connected:v1";
await call("claim", "POST", { key: stale });
sqlite.prepare("UPDATE alert_log SET claimed_at = 0 WHERE alert_key = ?").run(stale);
assert.deepEqual((await call("claim", "POST", { key: stale })).body, { claimed: true }, "an abandoned claim is taken over");
assert.equal((await call("claim", "POST", { key: "<script>" })).status, 400);

// The watcher proves a marker was sent by claiming it again 122 seconds later (#499): by then an unsent claim
// must be free to take over, while a sent one stays refused.
const probe = "pivot:2026-12-22:" + us;
for (const marked of [false, true]) {
  await call("claim", "POST", { key: probe + ":" + marked });
  if (marked) await call("sent", "POST", { key: probe + ":" + marked });
  sqlite.prepare("UPDATE alert_log SET claimed_at = claimed_at - 122 WHERE alert_key = ?").run(probe + ":" + marked);
  assert.deepEqual((await call("claim", "POST", { key: probe + ":" + marked })).body, { claimed: !marked });
}

// Volume-update and opening-marker keys (issue #495) fit the deployed key rule and are claimed separately.
for (const suffix of [":m5", ":m60", ":open:100.25:20261221143200"]) {
  assert.deepEqual((await call("claim", "POST", { key: key + suffix })).body, { claimed: true });
  assert.deepEqual((await call("claim", "POST", { key: key + suffix })).body, { claimed: false });
}

// Turnover by elapsed minute: saved and read back; invalid records are refused.
const minutes = [1000, 2500, null, 4000];
assert.equal((await call("turnover", "PUT", { asset_id: us, us_date: "2026-12-18", source: "provider", complete: false,
  minutes, base: { tamt: 0, tvol: 0, provider_ok: true } })).status, 200);
await call("turnover", "PUT", { asset_id: us, us_date: "2026-12-18", source: "sum", complete: true, minutes: [1, 2, 3, 4], base: null });
const days = await call("turnover?ids=" + encodeURIComponent(us) + "&from=2026-10-01");
assert.deepEqual(days.body.map(day => [day.us_date, day.source, day.complete, day.minutes, day.base]),
  [["2026-12-18", "sum", true, [1, 2, 3, 4], null]]);
assert.equal((await call("turnover?ids=" + encodeURIComponent(us) + "&from=2026-12-19")).body.length, 0);
assert.equal((await call("turnover", "PUT", { asset_id: us, us_date: "2026-12-18", source: "guess", minutes })).status, 400);
assert.equal((await call("turnover", "PUT", { asset_id: us, us_date: "2026-12-18", source: "sum", minutes: [-1] })).status, 400);
assert.equal((await call("turnover?ids=bad&from=2026-10-01")).status, 400);
// Minute-bar history (#507, #509): the real module against the built Worker and D1, saved and read back.
const { MinuteVolume, cacheId } = await import(pathToFileURL(resolve("automation/pivot-minute-volume.mjs")));
const session = { date: "2026-12-21", open: "2026-12-21T14:30:00Z", close: "2026-12-21T21:00:00Z",
  previous: [{ date: "2026-12-18", early: false }, { date: "2026-12-17", early: false }] };
const bar = (xymd, index) => ({ xymd, eamt: "1000", evol: "10", last: "100",
  xhms: String(Math.floor((570 + index) / 60)).padStart(2, "0") + String((570 + index) % 60).padStart(2, "0") + "00" });
const source = ["20261218", "20261217"].flatMap(xymd => Array.from({ length: xymd === "20261217" ? 380 : 390 },
  (_, index) => bar(xymd, index)).concat(bar(xymd, -1))).sort((a, b) => (b.xymd + b.xhms).localeCompare(a.xymd + a.xhms));
const viaWorker = async (method, path, body) => {
  const response = await call(path, method, body);
  assert.equal(response.status, 200, path);
  return response.body;
};
const fill = async () => {
  let requests = 0;
  const volume = new MinuteVolume({ session, call: viaWorker, limits: { today: 0 },
    fetchPage: async ({ key }) => (requests++, source.filter(row => row.xymd + row.xhms <= key).slice(0, 120)) });
  volume.track([{ id: us, exchange: "NAS", symbol: "RBRK" }]);
  while (await volume.step()) { /* until nothing is due */ }
  return { requests, days: volume.states.get(us).history.days };
};
const liveRow = () => call("turnover?ids=" + encodeURIComponent(us) + "&from=2026-10-01").then(result => result.body);
const liveBefore = await liveRow();
assert.equal((await fill()).days.size, 1);
const cached = (await call("turnover?ids=" + encodeURIComponent(cacheId(us)) + "&from=2026-10-01")).body;
assert.deepEqual(cached.map(day => [day.us_date, day.complete, day.minutes.length, day.base.tries ?? null]),
  [["2026-12-17", false, 1, 1], ["2026-12-18", true, 390, null]]);
assert.equal(cached[1].minutes.at(-1), 390_000);
const again = await fill();
assert.deepEqual([again.days.size, again.days.get("2026-12-18").at(-1)], [1, 390_000]);
assert.ok(again.requests > 0 && again.requests < 6, "only the incomplete session is read again");
assert.deepEqual(await liveRow(), liveBefore, "live-feed rows are untouched");
console.log("Pivot alert Worker checks passed.");
