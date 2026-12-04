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
const env = {
  RADAR_INGEST_SECRET: "test-only",
  RADAR_OWNER_EMAIL: "owner@example.invalid",
  BUCKET: {
    get: async key => wrap(values.get(key)),
    head: async key => wrap(values.get(key)),
    list: async ({ prefix }) => ({
      truncated: false, objects: [...values].filter(([key]) => key.startsWith(prefix))
        .map(([key, entry]) => ({ key, ...wrap(entry) })),
    }),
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
const forbidden = await rpc("tools/call", { name: "publish", arguments: {} });
assert.equal(forbidden.isError, true);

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
  console.log("Synthetic refresh passed: blocked unauthorized and incomplete uploads, moved the overall snapshot, and retained China charts with their original date.");
} else {
  console.log(JSON.stringify({ coverage: catalog.coverage, latestDaily: catalog.latest_daily, shardedFiles: manifest.files.length,
    catalogMilliseconds, mcpTools: toolList.tools.map(tool => tool.name) }));
}
