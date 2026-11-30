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
  ...entry, size: entry.value.length,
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
    source_commit: "a".repeat(40), as_of: "2026-01-23T00:00:00Z", coverage: { operating: 1 },
    rows: [{ id, symbol: "SPY", scope: "operating", price_available: true }],
  };
  const weekly = ["2026-01-09", "2026-01-16", "2026-01-23"].map((date, index) =>
    [date, 100 + index, 101 + index, 99 + index, 100 + index, 1000, null, null]);
  const filename = `bars-${digest(id).slice(0, 2)}.json.gz`;
  return snapshot(catalog, [[filename, gzipSync(JSON.stringify({ [id]: { weekly } }))]]);
}

const { manifest, files } = await loadSnapshot();
const rpc = async (method, params) => {
  const response = await invoke("/mcp", { method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await response.json()).result;
};
assert.equal((await invoke("/")).status, 401);
assert.equal((await invoke("/api/catalog", { headers })).status, 503);
assert.equal((await invoke("/api/ingest/current", { headers })).status, 403);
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
const found = await rpc("tools/call", { name: "search_market_assets", arguments: { query: "SPY", scope: "operating", limit: 10 } });
const market = JSON.parse(found.content[0].text).rows.find(row => row.symbol === "SPY");
assert.ok(market?.price_available);
const result = await rpc("tools/call", { name: "market_price_history", arguments: { id: market.id, limit: 3 } });
const history = JSON.parse(result.content[0].text);
assert.equal(history.rows.length, 3);
assert.ok(history.rows[2][0] > history.rows[1][0]);
const forbidden = await rpc("tools/call", { name: "publish", arguments: {} });
assert.equal(forbidden.isError, true);

if (!bundle) {
  const activeCatalog = JSON.parse(gunzipSync(files.get("catalog.json.gz")));
  const newCatalog = { ...activeCatalog, source_commit: "b".repeat(40), as_of: "2026-01-24T00:00:00Z" };
  const next = snapshot(newCatalog, files);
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
  assert.equal((await publish(next.manifest)).status, 200);
  assert.equal((await publish(manifest)).status, 409);
  assert.equal(await activeId(), next.manifest.id);
  assert.deepEqual(await (await invoke("/api/catalog", { headers })).json(), {
    ...newCatalog, snapshot_id: next.manifest.id,
  });
  console.log("Synthetic refresh passed: rejected unauthorized and corrupt writes, retained the active catalog after incomplete upload, committed the retry, and rejected a stale publish.");
} else {
  console.log(JSON.stringify({ coverage: catalog.coverage, latestDaily: catalog.latest_daily, shardedFiles: manifest.files.length,
    catalogMilliseconds, mcpTools: toolList.tools.map(tool => tool.name) }));
}
