import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const bundle = resolve(process.argv[2]);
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
const manifest = JSON.parse(await readFile(resolve(bundle, "manifest.json"), "utf8"));
const prefix = "/api/ingest/" + manifest.id + "/";
const writer = { Authorization: "Bearer test-only" };
const ownerUpload = { ...headers, Origin: "https://private.invalid", "X-Radar-Initial-Upload": "1" };
const publish = (auth = writer) => invoke(prefix + "publish", {
  method: "POST", headers: auth, body: JSON.stringify(manifest),
});
const rpc = async (method, params) => {
  const response = await invoke("/mcp", { method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await response.json()).result;
};
assert.equal((await invoke("/")).status, 401);
assert.equal((await invoke("/api/catalog", { headers })).status, 503);
assert.equal((await invoke("/", { headers: { "oai-authenticated-user-id": "foreign-user" } })).status, 401);
const unauthenticatedTool = await invoke("/mcp", { method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "market_data_status" } }) });
assert.equal((await unauthenticatedTool.json()).error.code, -32001);
assert.equal((await invoke(prefix + "publish", { method: "POST", headers, body: "{}" })).status, 403);
assert.equal((await publish({ ...ownerUpload, Origin: "https://foreign.invalid" })).status, 403);
assert.equal((await publish({ ...ownerUpload, "oai-authenticated-user-email": "foreign@example.invalid" })).status, 403);
assert.equal((await publish(ownerUpload)).status, 409);
for (const [index, file] of manifest.files.entries()) {
  const bytes = await readFile(resolve(bundle, file.name));
  const options = { method: "PUT", body: bytes, headers: { ...(index === 0 ? writer : ownerUpload), "X-Radar-SHA256": file.sha256 } };
  assert.equal((await invoke(prefix + file.name, options)).status, 200);
}
assert.equal((await publish(ownerUpload)).status, 200);
assert.equal((await publish()).status, 200);
assert.equal((await invoke(prefix + manifest.files[0].name, {
  method: "PUT", headers: ownerUpload, body: "already published",
})).status, 409);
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
console.log(JSON.stringify({ coverage: catalog.coverage, latestDaily: catalog.latest_daily, shardedFiles: manifest.files.length,
  catalogMilliseconds, mcpTools: toolList.tools.map(tool => tool.name) }));
