import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

const bundle = process.argv[2];
const { default: worker } = await import(pathToFileURL(resolve("sites/dist/server/index.js")));
const values = new Map();
let seq = 0;
const wrap = entry => entry && ({
  ...entry, size: entry.value.length, httpEtag: '"' + entry.etag + '"',
  body: new Blob([entry.value]).stream(),
  json: () => JSON.parse(new TextDecoder().decode(entry.value)),
});
// Minimal D1 stand-in for the three favorites statements the Worker issues.
const saved = new Map();
const DB = {
  prepare: sql => ({ bind: (user, asset) => ({
    all: async () => ({ results: [...(saved.get(user) ?? [])].map(asset_id => ({ asset_id })) }),
    run: async () => {
      const list = saved.get(user) ?? new Set();
      if (sql.startsWith("INSERT")) list.add(asset); else if (sql.startsWith("DELETE")) list.delete(asset);
      else throw new Error("unexpected statement");
      saved.set(user, list);
    },
  }) }),
};
const env = {
  RADAR_INGEST_SECRET: "test-only",
  RADAR_OWNER_EMAIL: "owner@example.invalid",
  DB,
  BUCKET: {
    get: async key => wrap(values.get(key)),
    head: async key => wrap(values.get(key)),
    list: async ({ prefix, delimiter, startAfter }) => {
      const keys = [...values.keys()].filter(key => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
      if (delimiter) {
        const prefixes = [...new Set(keys.map(key => key.slice(prefix.length)).filter(rest => rest.includes(delimiter))
          .map(rest => prefix + rest.slice(0, rest.indexOf(delimiter) + 1)))];
        return { truncated: false, objects: [], delimitedPrefixes: prefixes };
      }
      return { truncated: false, objects: keys.map(key => ({ key, ...wrap(values.get(key)) })) };
    },
    put: async (key, value, options) => {
      const current = values.get(key);
      if ((current && options?.onlyIf?.etagDoesNotMatch === "*")
          || (options?.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches)) return null;
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      const entry = { value: bytes, etag: String(++seq), customMetadata: options?.customMetadata };
      values.set(key, entry);
      return wrap(entry);
    },
  },
};
const headers = { "oai-authenticated-user-email": "owner@example.invalid" };
const invoke = (path, options) => worker.fetch(new Request("https://private.invalid" + path, options), env);
const writer = { Authorization: "Bearer test-only" };
const ownerUpload = { ...headers, Origin: "https://private.invalid", "X-Radar-Initial-Upload": "1" };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const chinaId = "china-research/SHS:510300";
const chinaChart = `bars-${digest(chinaId).slice(0, 2)}.json.gz`;
const prefix = id => `/api/ingest/${id}/`;
const publish = (manifest, auth = writer) => invoke(prefix(manifest.id) + "publish", {
  method: "POST", headers: auth, body: JSON.stringify(manifest),
});
const put = (manifest, file, body, auth = writer) => invoke(prefix(manifest.id) + file.name, {
  method: "PUT", headers: { ...auth, "X-Radar-SHA256": file.sha256 }, body,
});

function snapshot(catalog, charts) {
  const { source_commit, as_of, coverage } = catalog;
  const files = new Map(charts);
  files.set("catalog.json.gz", gzipSync(JSON.stringify(catalog)));
  const manifest = {
    version: 1, id: `${Date.parse(as_of) / 1000}-${source_commit}`, source_commit, as_of, coverage,
    files: [...files].map(([name, bytes]) => ({ name, size: bytes.length, sha256: digest(bytes) })),
  };
  return { manifest, files };
}

async function loadSnapshot() {
  if (bundle) {
    const manifest = JSON.parse(await readFile(resolve(bundle, "manifest.json"), "utf8"));
    const files = new Map(await Promise.all(manifest.files.map(async ({ name }) =>
      [name, await readFile(resolve(bundle, name))])));
    return { manifest, files };
  }
  const id = "operating/US:SPY";
  const catalog = {
    source_commit: "a".repeat(40), as_of: "2026-01-23T00:00:00Z",
    coverage: { operating: 1, china_hk_research_histories: 1 },
    sources: { china_hong_kong: true },
    rows: [{ id, symbol: "SPY", scope: "operating", price_available: true,
      stage_label: "Stage 2B-", stage_weeks: 42, stage2_candidate: false, stage2_new_entry: false },
      { id: chinaId, symbol: "510300", scope: "china-research", price_available: true, stage2_new_entry: true }],
    ended_listings: [{ id: "us-research/NYS:ENDED", symbol: "ENDED", name: "Ended Inc", exchange: "NYS", scope: "us-research",
      price_available: true, data_stale: true, listing_status: "listing_ended", listing_end_date: "2026-01-20" }],
  };
  const weekly = ["2026-01-09", "2026-01-16", "2026-01-23"].map((date, index) =>
    [date, 100 + index, 101 + index, 99 + index, 100 + index, 1000, null, null]);
  const filename = `bars-${digest(id).slice(0, 2)}.json.gz`;
  return snapshot(catalog, [[filename, gzipSync(JSON.stringify({ [id]: { weekly } }))],
    [chinaChart, gzipSync(JSON.stringify({ [chinaId]: { weekly } }))]]);
}

const { manifest, files } = await loadSnapshot();
const rpc = async (method, params, path = "/mcp") => {
  const response = await invoke(path, { method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await response.json()).result;
};
assert.equal((await invoke("/")).status, 401);
assert.equal((await invoke("/api/catalog", { headers })).status, 503);
assert.equal((await invoke("/api/ingest/current", { headers })).status, 403);
assert.equal((await invoke("/api/site-tools", { method: "POST" })).status, 401);
const sourcePath = "/api/ingest/china-source/current.json";
const sourceFile = "/api/ingest/china-source/generations/" + "a".repeat(32) + "/china_market_fx.csv";
const writeSource = (path, value, conditions, auth = writer) => invoke(path, {
  method: "PUT", body: value, headers: { ...auth, "X-Radar-SHA256": digest(value), ...conditions },
});
assert.equal((await invoke(sourcePath, { headers })).status, 403);
assert.equal((await invoke(sourcePath, { headers: writer })).status, 404);
assert.equal((await writeSource(sourceFile, "synthetic", { "If-None-Match": "*" }, ownerUpload)).status, 403);
assert.equal((await writeSource(sourceFile, "synthetic", { "If-None-Match": "*", "X-Radar-SHA256": "0".repeat(64) })).status, 422);
assert.equal((await writeSource(sourceFile, "synthetic", { "If-None-Match": "*" })).status, 200);
assert.equal((await writeSource(sourceFile, "replacement", { "If-None-Match": "*" })).status, 409);
assert.equal((await (await invoke(sourceFile, { headers: writer })).text()), "synthetic");
assert.equal((await writeSource(sourcePath, "first", { "If-None-Match": "*" })).status, 200);
const privateSource = await invoke(sourcePath, { headers: writer });
assert.equal(privateSource.headers.get("Cache-Control"), "private, no-store");
const version = privateSource.headers.get("ETag");
assert.equal(await privateSource.text(), "first");
assert.equal((await writeSource(sourcePath, "second", { "If-Match": version })).status, 200);
assert.equal((await writeSource(sourcePath, "outdated", { "If-Match": version })).status, 409);
assert.equal((await writeSource(sourceFile, "replacement", { "If-Match": version })).status, 400);
assert.equal((await invoke("/api/ingest/china-source/global-prices.csv", { headers: writer })).status, 400);
for (const name of ["china_stocks.json", "china_stock_prices_shs.csv.gz", "china_stock_prices_hks.csv.gz"]) {
  const stockSource = "/api/ingest/china-source/" + name;
  assert.equal((await invoke(stockSource, { headers })).status, 403);
  assert.deepEqual(await (await invoke(stockSource, { headers: writer })).json(), { missing: true });
  assert.equal((await writeSource(stockSource, "synthetic stock", { "If-None-Match": "*" })).status, 200);
  const stored = await invoke(stockSource, { headers: writer });
  assert.equal(stored.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await writeSource(stockSource, "next", { "If-Match": stored.headers.get("ETag") })).status, 200);
  assert.equal((await writeSource(stockSource, "outdated", { "If-Match": stored.headers.get("ETag") })).status, 409);
}
assert.equal((await invoke("/api/ingest/china-source/china_stock_prices_xxx.csv.gz", { headers: writer })).status, 400);
const japanSource = "/api/ingest/japan-source/japan_candidate_prices.csv";
assert.equal((await invoke(japanSource, { headers })).status, 403);
assert.equal((await invoke(japanSource, { headers: writer })).status, 404);
assert.equal((await writeSource(japanSource, "synthetic", { "If-None-Match": "*" })).status, 200);
const japanInput = await invoke(japanSource, { headers: writer });
assert.equal(await japanInput.text(), "synthetic");
assert.equal(japanInput.headers.get("Cache-Control"), "private, no-store");
assert.equal((await writeSource(japanSource, "next", { "If-Match": '"stale"' })).status, 409);
assert.equal((await writeSource(japanSource, "next", { "If-Match": japanInput.headers.get("ETag") })).status, 200);
const japanStocks = "/api/ingest/japan-source/japan_stock_prices.csv";
assert.equal((await invoke(japanStocks, { headers })).status, 403);
assert.deepEqual(await (await invoke(japanStocks, { headers: writer })).json(), { missing: true });
assert.equal((await writeSource(japanStocks, "synthetic stock", { "If-None-Match": "*" })).status, 200);
const stockInput = await invoke(japanStocks, { headers: writer });
assert.equal(await stockInput.text(), "synthetic stock");
assert.equal(stockInput.headers.get("Cache-Control"), "private, no-store");
assert.equal((await writeSource(japanStocks, "replacement", { "If-Match": '"stale"' })).status, 409);
assert.equal(await (await invoke(japanSource, { headers: writer })).text(), "next");
for (const name of ["topix500.json", "topix500_prices.csv.gz"]) {
  const topixSource = "/api/ingest/japan-source/" + name;
  assert.equal((await invoke(topixSource, { headers })).status, 403);
  assert.equal((await invoke(topixSource, { headers: writer })).status, 404);
  assert.equal((await writeSource(topixSource, "synthetic topix", { "If-None-Match": "*" })).status, 200);
  const stored = await invoke(topixSource, { headers: writer });
  assert.equal(stored.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await stored.text(), "synthetic topix");
  assert.equal((await writeSource(topixSource, "replacement", { "If-Match": '"stale"' })).status, 409);
}
const activeId = async () => (await (await invoke("/api/ingest/current", { headers: writer })).json()).id;
assert.equal(await activeId(), null);
assert.equal((await invoke("/", { headers: { "oai-authenticated-user-id": "foreign-user" } })).status, 401);
const unauthenticatedTool = await invoke("/mcp", { method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "market_data_status" } }) });
assert.equal((await unauthenticatedTool.json()).error.code, -32001);
assert.equal((await publish(manifest, headers)).status, 403);
assert.equal((await publish(manifest, { ...ownerUpload, Origin: "https://foreign.invalid" })).status, 403);
assert.equal((await publish(manifest, { ...ownerUpload, "oai-authenticated-user-email": "foreign@example.invalid" })).status, 403);
assert.equal((await publish(manifest, ownerUpload)).status, 409);
for (const [index, file] of manifest.files.entries()) {
  assert.equal((await put(manifest, file, files.get(file.name), index === 0 ? writer : ownerUpload)).status, 200);
}
assert.equal((await publish(manifest, ownerUpload)).status, 200);
assert.equal((await publish(manifest)).status, 200);
assert.equal(await activeId(), manifest.id);
assert.equal((await put(manifest, manifest.files[0], "already published", ownerUpload)).status, 409);
const startedAt = performance.now();
const response = await invoke("/api/catalog", { headers });
assert.equal(response.headers.get("Cache-Control"), "private, no-store");
const catalog = await response.json();
const catalogMilliseconds = Math.round(performance.now() - startedAt);
assert.deepEqual(catalog.coverage, manifest.coverage);
assert.equal((await invoke("/", { headers })).status, 200);
const toolList = await rpc("tools/list");
assert.ok(toolList.tools.every(tool => tool.annotations.readOnlyHint));
assert.deepEqual(await rpc("tools/list", undefined, "/api/site-tools"), toolList);
const found = await rpc("tools/call", { name: "search_market_assets", arguments: { query: "SPY", scope: "operating", limit: 10 } });
const market = JSON.parse(found.content[0].text).rows.find(row => row.symbol === "SPY");
assert.ok(market?.price_available);
if (!bundle) {
  // An ended listing reaches the page for the favorites menu only; MCP search and status never show it.
  assert.equal(catalog.ended_listings[0].symbol, "ENDED");
  assert.equal(catalog.rows.some(row => row.symbol === "ENDED"), false);
  const ended = await rpc("tools/call", { name: "search_market_assets", arguments: { query: "ENDED", limit: 10 } });
  assert.equal(JSON.parse(ended.content[0].text).rows.length, 0);
  const status = await rpc("tools/call", { name: "market_data_status", arguments: {} });
  assert.equal(status.content[0].text.includes("ENDED"), false);
}
assert.deepEqual(market, catalog.rows.find(row => row.id === market.id));
const toolArgs = { name: "search_market_assets", arguments: {
  query: "SPY", scope: "operating", stage: market.stage_label ?? undefined, limit: 10,
} };
assert.deepEqual(await rpc("tools/call", toolArgs, "/api/site-tools"), await rpc("tools/call", toolArgs));
if (!bundle) assert.equal(market.stage_weeks, 42);
const result = await rpc("tools/call", { name: "market_price_history", arguments: { id: market.id, limit: 3 } });
const history = JSON.parse(result.content[0].text);
assert.deepEqual(await rpc("tools/call", { name: "market_price_history", arguments: { id: market.id, limit: 3 } },
  "/api/site-tools"), result);
assert.equal(history.rows.length, 3);
assert.ok(history.rows[2][0] > history.rows[1][0]);
// Study-candidate tracking: private ledger path, retained catalogs and the read-only tool.
const trackingPath = "/api/ingest/tracking-source/study_tracking.json.gz";
const trackingCall = async args => JSON.parse((await rpc("tools/call", { name: "study_candidate_tracking", arguments: args })).content[0].text);
assert.ok(toolList.tools.some(tool => tool.name === "study_candidate_tracking"));
assert.equal((await rpc("tools/call", { name: "study_candidate_tracking", arguments: {} })).isError, true);
assert.equal((await invoke(trackingPath, { headers })).status, 403);
assert.deepEqual(await (await invoke(trackingPath, { headers: writer })).json(), { missing: true });
assert.equal((await invoke("/api/ingest/tracking-source/other.json.gz", { headers: writer })).status, 400);
// RS Rating private files share the tracking path family; other names stay refused.
const rsPath = "/api/ingest/tracking-source/rs_rating_us_actual.json.gz";
assert.equal((await invoke(rsPath, { headers })).status, 403);
assert.deepEqual(await (await invoke(rsPath, { headers: writer })).json(), { missing: true });
assert.equal((await invoke("/api/ingest/tracking-source/rs_rating_xx_actual.json.gz", { headers: writer })).status, 400);
const rsBytes = gzipSync(JSON.stringify({ schema: "gsr-rs-rating/1", sessions: {} }));
assert.equal((await writeSource(rsPath, rsBytes, { "If-None-Match": "*" })).status, 200);
assert.equal(Buffer.from(await (await invoke(rsPath, { headers: writer })).arrayBuffer()).equals(rsBytes), true);
// Screener MTT: private file in the same path family; only the Site catalog carries it, MCP rows stay plain.
assert.equal(catalog.mtt, null);
assert.equal(catalog.rows.some(row => Object.hasOwn(row, "mtt")), false);
const mttPath = "/api/ingest/tracking-source/mtt_screen.json.gz";
assert.equal((await invoke(mttPath, { headers })).status, 403);
assert.deepEqual(await (await invoke(mttPath, { headers: writer })).json(), { missing: true });
const mttResult = { d: "2026-01-23", s: "formal", r: null, f: Array(8).fill(true), x: [true, true], nf: true, nr: true, v: { rs: 90 } };
const mttBytes = gzipSync(JSON.stringify({ schema: "gsr-mtt/1", version: "mtt-v1", snapshot_id: manifest.id,
  snapshot_as_of: manifest.as_of, generated_at: "2026-01-24T00:00:00+00:00", rows: { [market.id]: mttResult } }));
assert.equal((await writeSource(mttPath, mttBytes, { "If-None-Match": "*" })).status, 200);
const screened = await (await invoke("/api/catalog", { headers })).json();
assert.deepEqual(screened.rows.find(row => row.id === market.id).mtt, mttResult);
assert.deepEqual(screened.mtt, { version: "mtt-v1", snapshot_id: manifest.id, snapshot_as_of: manifest.as_of,
  generated_at: "2026-01-24T00:00:00+00:00" });
assert.equal(screened.rows.filter(row => row.mtt).length, 1);
const plain = JSON.parse((await rpc("tools/call", { name: "search_market_assets",
  arguments: { query: "SPY", scope: "operating", limit: 10 } })).content[0].text).rows.find(row => row.id === market.id);
assert.equal(Object.hasOwn(plain, "mtt"), false);
// A corrupt file never breaks the catalog: MTT is then pending for every row.
values.set("tracking-source/mtt_screen.json.gz", { value: new TextEncoder().encode("not gzip"), etag: String(++seq) });
const unreadable = await invoke("/api/catalog", { headers });
assert.equal(unreadable.status, 200);
assert.equal((await unreadable.json()).mtt, null);
values.delete("tracking-source/mtt_screen.json.gz");
const opportunity = (id, symbol, selected, tracking) => ({ opportunity_id: id, asset_id: "NAS:" + symbol, base_id: "NAS:" + symbol + ":2026-01-02",
  symbol, name: symbol + " Inc", selected_at: selected, tracking });
const ledger = { schema: "gsr-study-tracking/1", updated_at: "2026-01-24T00:00:00+00:00", backfill: { status: "complete" },
  opportunities: {
    "SO-aaaaaaaaaaaa": opportunity("SO-aaaaaaaaaaaa", "AAA", "2026-01-05T08:00:00+09:00", { status: "holding", breakout_date: "2026-01-12" }),
    "SO-bbbbbbbbbbbb": opportunity("SO-bbbbbbbbbbbb", "BBB", "2026-01-06T08:00:00+09:00", { status: "stopped", breakout_date: "2026-01-08",
      evaluation_complete: true }),
    "SO-cccccccccccc": opportunity("SO-cccccccccccc", "CCC", "2026-01-07T08:00:00+09:00", { status: "not_broken" }),
    "SO-dddddddddddd": opportunity("SO-dddddddddddd", "DDD", "2026-01-04T08:00:00+09:00", { status: "watch_expired" }),
  } };
const ledgerBytes = gzipSync(JSON.stringify(ledger));
assert.equal((await writeSource(trackingPath, ledgerBytes, { "If-None-Match": "*" }, ownerUpload)).status, 403);
assert.equal((await writeSource(trackingPath, ledgerBytes, { "If-None-Match": "*" })).status, 200);
const savedLedger = await invoke(trackingPath, { headers: writer });
assert.equal(savedLedger.headers.get("Cache-Control"), "private, no-store");
assert.equal((await writeSource(trackingPath, ledgerBytes, { "If-None-Match": "*" })).status, 409);
assert.equal((await writeSource(trackingPath, ledgerBytes, { "If-Match": '"stale"' })).status, 409);
assert.equal((await writeSource(trackingPath, ledgerBytes, { "If-Match": savedLedger.headers.get("ETag") })).status, 200);
const everything = await trackingCall({});
assert.equal(everything.total, 4);
assert.deepEqual(everything.rows.map(row => row.symbol), ["CCC", "BBB", "AAA", "DDD"]);
assert.deepEqual(everything.summary.statuses, { holding: 1, stopped: 1, not_broken: 1, watch_expired: 1 });
assert.equal(everything.summary.status_total, everything.summary.opportunities);
assert.deepEqual((await trackingCall({ phase: "tracking" })).rows.map(row => row.symbol), ["CCC", "AAA"]);
assert.deepEqual((await trackingCall({ phase: "closed" })).rows.map(row => row.symbol), ["BBB", "DDD"]);
assert.deepEqual((await trackingCall({ status: "watch_expired" })).rows.map(row => row.symbol), ["DDD"]);
assert.deepEqual((await trackingCall({ breakout_from: "2026-01-10", breakout_to: "2026-01-31" })).rows.map(row => row.symbol), ["AAA"]);
assert.deepEqual((await trackingCall({ selected_to: "2026-01-05" })).rows.map(row => row.symbol), ["AAA", "DDD"]);
assert.deepEqual((await trackingCall({ query: "nas:bbb" })).rows.map(row => row.opportunity_id), ["SO-bbbbbbbbbbbb"]);
assert.deepEqual((await trackingCall({ opportunity_id: "SO-cccccccccccc" })).rows.map(row => row.symbol), ["CCC"]);
const firstPage = await trackingCall({ limit: 2 });
assert.equal(firstPage.next_offset, 2);
assert.deepEqual((await trackingCall({ limit: 2, offset: 2 })).rows.map(row => row.symbol), ["AAA", "DDD"]);
assert.equal((await rpc("tools/call", { name: "study_candidate_tracking", arguments: { breakout_from: "2026/01/01" } })).isError, true);
assert.equal((await rpc("tools/call", { name: "study_candidate_tracking", arguments: { status: "won" } })).isError, true);
assert.equal((await invoke("/api/ingest/snapshots", { headers })).status, 403);
const retained = await (await invoke("/api/ingest/snapshots", { headers: writer })).json();
assert.deepEqual(retained, { ids: [manifest.id], cursor: null });
assert.deepEqual(await (await invoke("/api/ingest/snapshots?after=" + manifest.id, { headers: writer })).json(), { ids: [], cursor: null });
assert.equal((await invoke("/api/ingest/snapshots?after=bad", { headers: writer })).status, 400);
assert.equal((await invoke(prefix(manifest.id) + "catalog.json.gz", { headers })).status, 403);
const retainedCatalog = await invoke(prefix(manifest.id) + "catalog.json.gz", { headers: writer });
assert.equal(retainedCatalog.status, 200);
assert.deepEqual(Buffer.from(await retainedCatalog.arrayBuffer()), files.get("catalog.json.gz"));
assert.equal((await invoke(prefix("1".repeat(10) + "-" + "b".repeat(40)) + "catalog.json.gz", { headers: writer })).status, 404);
const forbidden = await rpc("tools/call", { name: "publish", arguments: {} });
assert.equal(forbidden.isError, true);

// Worker roles after the Sites invitation check.
{
  const as = (email, path, options = {}, which = env) => worker.fetch(new Request("https://private.invalid" + path, {
    ...options, headers: { ...(email === undefined ? {} : { "oai-authenticated-user-email": email }), ...options.headers },
  }), which);
  const friend = "friend@example.invalid", second = "second@example.invalid", other = "other@example.invalid";
  const owner = "OWNER@example.invalid";
  const viewerPaths = ["/", "/app.js", "/app.css", "/api/catalog", "/api/favorites",
    "/api/history?" + new URLSearchParams({ snapshot: catalog.snapshot_id, id: market.id })];
  for (const path of viewerPaths) {
    assert.equal((await as(owner, path)).status, 200, "owner " + path);
    assert.equal((await as(friend, path)).status, 200, "viewer " + path);
    assert.equal((await as(other, path)).status, 200, "another admitted viewer " + path);
    const signedOut = await as(undefined, path);
    assert.equal(signedOut.status, 401, "signed out " + path);
    assert.match((await signedOut.json()).error, /로그인이 필요합니다/);
    // A second copy of the identity header, or a non-address value, never matches anyone.
    for (const forged of [owner + ", " + other, other + ", " + owner, friend + " " + owner, "owner", "<owner@example.invalid>"]) {
      assert.equal((await as(forged, path)).status, 401, "forged " + forged + " " + path);
    }
    assert.equal((await worker.fetch(new Request("https://private.invalid" + path, {
      headers: { "oai-authenticated-user-id": "anyone" } }), env)).status, 401);
  }
  // Without the owner address the Site serves nobody instead of every signed-in account.
  const unset = { ...env, RADAR_OWNER_EMAIL: "" };
  for (const path of ["/", "/api/catalog", "/api/favorites"]) {
    assert.equal((await as(owner, path, {}, unset)).status, 503);
    assert.equal((await worker.fetch(new Request("https://private.invalid" + path, {
      headers: { "oai-authenticated-user-id": "anyone" } }), unset)).status, 503);
  }
  // Favorites stay separate per account, and the owner's saved list is the same key as before.
  saved.set("owner", new Set(["operating/US:QQQ"]));
  const favorites = async email => (await as(email, "/api/favorites")).json();
  const change = (email, method, id) => as(email, "/api/favorites", { method, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }) });
  assert.deepEqual(await favorites(owner), ["operating/US:QQQ"]);
  assert.deepEqual(await favorites(friend), []);
  assert.equal((await change(friend, "PUT", market.id)).status, 200);
  assert.equal((await change(second, "PUT", "operating/US:IWM")).status, 200);
  assert.deepEqual(await favorites(friend), [market.id]);
  assert.deepEqual(await favorites("FRIEND@example.invalid"), [market.id]);
  assert.deepEqual(await favorites(second), ["operating/US:IWM"]);
  assert.deepEqual(await favorites(owner), ["operating/US:QQQ"]);
  assert.equal((await change(friend, "DELETE", "operating/US:QQQ")).status, 200);
  assert.deepEqual(await favorites(owner), ["operating/US:QQQ"]);
  assert.deepEqual(await favorites(other), []);
  assert.equal((await change(undefined, "PUT", market.id)).status, 401);
  assert.ok([...saved.keys()].every(key => !key.includes("@")), "no address is stored");
  // Viewers cannot reach the ChatGPT connector, the page tools, diagnostics or any upload route.
  const call = (email, path) => as(email, path, { method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "market_data_status" } }) });
  for (const email of [friend, other]) {
    for (const path of ["/mcp", "/api/site-tools"]) {
      const blocked = await call(email, path);
      assert.equal(blocked.status, 403, email + " " + path);
      assert.equal((await blocked.text()).includes("snapshot"), false);
    }
    const listed = await as(email, "/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(listed.status, 403);
  }
  assert.equal((await as(friend, "/api/runtime")).status, 403);
  assert.notEqual((await as(owner, "/api/runtime")).status, 403);
  assert.equal((await call(owner, "/mcp")).status, 200);
  assert.ok(!(await (await call(owner, "/api/site-tools")).json()).result.isError);
  assert.equal((await (await call(undefined, "/mcp")).json()).error.code, -32001);
  const viewerUpload = { "Origin": "https://private.invalid", "X-Radar-Initial-Upload": "1", "X-Radar-SHA256": "0".repeat(64) };
  for (const email of [friend, other, undefined]) {
    assert.equal((await as(email, "/api/ingest/current")).status, 403);
    assert.equal((await as(email, "/api/ingest/probe")).status, 403);
    assert.equal((await as(email, prefix(manifest.id) + "publish", { method: "POST", headers: viewerUpload,
      body: JSON.stringify(manifest) })).status, 403);
    assert.equal((await as(email, prefix(manifest.id) + manifest.files[0].name, { method: "PUT", headers: viewerUpload,
      body: "x" })).status, 403);
    assert.equal((await as(email, "/api/ingest/pension-source/pension_etf_status.json")).status, 403);
  }
  // The unattended writer keeps working through the bypass token, which carries no identity.
  assert.equal((await as(undefined, "/api/ingest/current", { headers: writer })).status, 200);
}

if (!bundle) {
  const activeCatalog = JSON.parse(gunzipSync(files.get("catalog.json.gz")));
  const newCatalog = { ...activeCatalog, source_commit: "b".repeat(40), as_of: "2026-01-24T00:00:00Z",
    coverage: { operating: 1, china_hk_research_histories: 0 }, sources: { china_hong_kong: false },
    rows: activeCatalog.rows.map(row => row.id === chinaId ? { ...row, price_available: false } : row) };
  const next = snapshot(newCatalog, [...files].filter(([name]) => name !== chinaChart));
  const catalogFile = next.manifest.files.find(file => file.name === "catalog.json.gz");
  assert.equal((await publish(next.manifest, { Authorization: "Bearer invalid" })).status, 403);
  assert.equal((await put(next.manifest, catalogFile, "corrupt")).status, 422);
  assert.equal((await put(next.manifest, catalogFile, next.files.get(catalogFile.name))).status, 200);
  assert.equal((await publish(next.manifest)).status, 409);
  assert.equal(await activeId(), manifest.id);
  assert.deepEqual(await (await invoke("/api/catalog", { headers })).json(), catalog);
  for (const file of next.manifest.files) {
    assert.equal((await put(next.manifest, file, next.files.get(file.name))).status, 200);
  }
  // The current deployed pointer can predate the China snapshot reference.
  await env.BUCKET.put("current.json", JSON.stringify(manifest));
  assert.equal((await publish(next.manifest)).status, 200);
  assert.equal((await publish(manifest)).status, 409);
  assert.equal(await activeId(), next.manifest.id);
  const updated = await (await invoke("/api/catalog", { headers })).json();
  assert.equal(updated.snapshot_id, next.manifest.id);
  assert.equal(updated.sources.china_hong_kong, false);
  assert.equal(updated.sources.china_retained.id, manifest.id);
  assert.equal(updated.coverage.china_hk_research_histories, 1);
  const retained = updated.rows.filter(row => row.id === chinaId);
  assert.equal(retained.length, 1);
  assert.equal(retained[0].price_available, true);
  assert.equal(retained[0].data_stale, true);
  assert.equal(retained[0].stage2_new_entry, false);
  const oldChina = await rpc("tools/call", { name: "market_price_history", arguments: { id: chinaId, limit: 3 } });
  const oldHistory = JSON.parse(oldChina.content[0].text);
  assert.equal(oldHistory.as_of, manifest.as_of);
  assert.equal(oldHistory.refresh_status, "retained_history");
  assert.equal(oldHistory.rows.length, 3);
  const nextAgain = snapshot({ ...newCatalog, as_of: "2026-01-25T00:00:00Z" }, next.files);
  for (const file of nextAgain.manifest.files) {
    assert.equal((await put(nextAgain.manifest, file, nextAgain.files.get(file.name))).status, 200);
  }
  assert.equal((await publish(nextAgain.manifest)).status, 200);
  assert.equal((await (await invoke("/api/catalog", { headers })).json()).sources.china_retained.id, manifest.id);
  // Synthetic search checks: filters, dedupe, ranking, paging and snapshot changes.
  const stock = (n, extra = {}) => ({ id: `us-research/NAS:S${n}`, symbol: "S" + n, exchange: "NAS", scope: "us-research",
    asset_type_norm: "stock", market: "US", price_available: true, study_new_entry: false, stage2_new_entry: false,
    breakout_watch_new_entry: false, ret26_pct: null, ...extra });
  const search = async (args, path = "/mcp") => {
    const answer = await rpc("tools/call", { name: "search_market_assets", arguments: args }, path);
    return answer.isError ? { error: answer.content[0].text } : JSON.parse(answer.content[0].text);
  };
  const fresh = [];
  for (let n = 0; n < 240; n++) {
    fresh.push(stock(n, { study_new_entry: n % 2 === 0, stage2_new_entry: n % 5 === 0, breakout_watch_new_entry: n % 7 === 0,
      ret26_pct: n % 11 === 0 ? null : (n % 13) * 3.5 + (n % 3) }));
  }
  fresh.push({ ...fresh[2], id: "operating/NAS:S2", scope: "operating", price_available: false, ret26_pct: null });
  fresh.push({ ...fresh[4], id: "operating/NAS:S4", scope: "operating" });
  fresh.push(stock(2, { id: "us-research/NYS:S2", exchange: "NYS", study_new_entry: true, ret26_pct: 500 }));
  fresh.push({ ...stock(900, { study_new_entry: true, ret26_pct: 400 }), id: "operating/NAS:ETF900", symbol: "ETF900", asset_type_norm: "market_etf" });
  const base = { ...newCatalog, as_of: "2026-02-01T00:00:00Z", source_commit: "c".repeat(40), rows: fresh };
  const big = snapshot(base, next.files);
  for (const file of big.manifest.files) assert.equal((await put(big.manifest, file, big.files.get(file.name))).status, 200);
  assert.equal((await publish(big.manifest)).status, 200);
  const unique = new Map();
  for (const row of fresh) {
    const key = [row.asset_type_norm, row.exchange, row.symbol].join("|");
    const kept = unique.get(key);
    // A copy with prices wins; otherwise the operating copy is canonical.
    if (!kept || (row.price_available && !kept.price_available)
        || (row.price_available === kept.price_available && row.scope === "operating")) unique.set(key, row);
  }
  const expected = [...unique.values()].filter(row => row.asset_type_norm === "stock" && row.study_new_entry);
  const ranked = [...expected].sort((a, b) => (a.ret26_pct === null) - (b.ret26_pct === null)
    || b.ret26_pct - a.ret26_pct || (a.id < b.id ? -1 : 1));
  const everything = { asset_type: "stock", study_new_entry: true, sort_by: "ret26_pct", limit: 100 };
  const pages = [];
  let page = await search(everything);
  assert.equal(page.total, expected.length);
  assert.ok(page.total > 100 && page.has_more && page.returned === 100);
  assert.equal(page.snapshot_id, big.manifest.id);
  assert.equal(page.source_commit, base.source_commit);
  assert.equal(page.as_of, base.as_of);
  assert.ok("latest_week" in page && "latest_daily" in page);
  for (;;) {
    pages.push(...page.rows);
    if (!page.has_more) break;
    assert.equal((await search({ ...everything, cursor: page.next_cursor })).snapshot_id, page.snapshot_id);
    page = await search({ ...everything, cursor: page.next_cursor });
  }
  assert.equal(page.next_cursor, null);
  assert.deepEqual(pages.map(row => row.id), ranked.map(row => row.id));
  assert.equal(new Set(pages.map(row => row.id)).size, pages.length);
  const top = await search({ ...everything, limit: 5 });
  assert.deepEqual(top.rows.map(row => row.id), ranked.slice(0, 5).map(row => row.id));
  assert.equal(top.rows[0].id, "us-research/NYS:S2");
  assert.ok(pages.some(row => row.id === "us-research/NYS:S2") && pages.some(row => row.id === "us-research/NAS:S2"));
  assert.ok(pages.every(row => row.asset_type_norm === "stock"));
  assert.equal(pages.find(row => row.symbol === "S4").scope, "operating");
  assert.equal(pages.find(row => row.id.endsWith("NAS:S2")).scope, "us-research");
  assert.equal(pages.at(-1).ret26_pct, null);
  const ascending = await search({ ...everything, sort_order: "asc", limit: 100 });
  assert.equal(ascending.rows[0].ret26_pct, Math.min(...expected.filter(row => row.ret26_pct !== null).map(row => row.ret26_pct)));
  assert.deepEqual(await search(everything, "/api/site-tools"), await search(everything));
  for (const field of ["stage2_new_entry", "breakout_watch_new_entry"]) {
    const only = await search({ [field]: true, asset_type: "stock", limit: 100 });
    assert.equal(only.total, new Set(fresh.filter(row => row[field] && row.asset_type_norm === "stock").map(row => row.exchange + row.symbol)).size);
    assert.ok(only.rows.every(row => row[field] === true));
    const rest = await search({ [field]: false, asset_type: "stock", limit: 100 });
    assert.ok(rest.rows.every(row => row[field] !== true));
  }
  assert.equal((await search({ asset_type: "market_etf" })).total, 1);
  assert.equal((await search({ query: "no-such-symbol", study_new_entry: true })).total, 0);
  assert.deepEqual((await search({ query: "no-such-symbol", sort_by: "ret26_pct" })).rows, []);
  assert.equal((await search({ query: "no-such-symbol" })).has_more, false);
  const plain = await search({ scope: "operating" });
  assert.equal(plain.rows.length, 2);
  assert.ok(plain.rows.every(row => row.scope === "operating"));
  for (const bad of [{ study_new_entry: "yes" }, { sort_by: "close" }, { sort_order: "up", sort_by: "ret26_pct" },
    { sort_order: "asc" }, { limit: 101 }, { cursor: "nope" }, { cursor: page.snapshot_id }]) {
    assert.ok((await search(bad)).error, JSON.stringify(bad));
  }
  const first = await search({ ...everything, limit: 10 });
  assert.ok((await search({ ...everything, limit: 10, study_new_entry: false, cursor: first.next_cursor })).error);
  // A new generation invalidates the old cursor instead of mixing two snapshots.
  const later = snapshot({ ...base, as_of: "2026-02-08T00:00:00Z", source_commit: "d".repeat(40) }, next.files);
  for (const file of later.manifest.files) assert.equal((await put(later.manifest, file, later.files.get(file.name))).status, 200);
  assert.equal((await publish(later.manifest)).status, 200);
  const stale = await search({ ...everything, limit: 10, cursor: first.next_cursor });
  assert.match(stale.error, /스냅샷이 바뀌었습니다/);
  assert.equal((await search({ ...everything, limit: 10 })).snapshot_id, later.manifest.id);
  console.log("Synthetic refresh passed: blocked unauthorized and incomplete uploads, moved the overall snapshot, and retained China charts with their original date.");
} else {
  console.log(JSON.stringify({ coverage: catalog.coverage, latestDaily: catalog.latest_daily, shardedFiles: manifest.files.length,
    catalogMilliseconds, mcpTools: toolList.tools.map(tool => tool.name) }));
}
