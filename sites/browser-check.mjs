import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const bundle = resolve(process.argv[2]);
const packagePath = process.argv[3];
const { default: worker } = await import(pathToFileURL(resolve("sites/dist/server/index.js")));
const manifestBytes = await readFile(resolve(bundle, "manifest.json"));
const manifest = JSON.parse(manifestBytes.toString("utf8"));
const db = new DatabaseSync(":memory:");
const uploadedObjects = new Map();
function storedObject({ body, digest, etag }) {
  return { etag, size: body.byteLength, customMetadata: { sha256: digest },
    body: new Blob([body]).stream(), json: () => JSON.parse(new TextDecoder().decode(body)) };
}
db.exec(await readFile("sites/drizzle/0000_favorites.sql", "utf8"));
const env = {
  RADAR_OWNER_EMAIL: "owner@example.invalid",
  DB: {
    prepare(statement) {
      const query = db.prepare(statement);
      return { first: async () => query.get(), bind: (...args) => ({
        all: async () => ({ results: query.all(...args) }),
        run: async () => query.run(...args),
      }) };
    },
  },
  BUCKET: {
    async get(key) {
      if (packagePath) return uploadedObjects.has(key) ? storedObject(uploadedObjects.get(key)) : null;
      const filename = key === "current.json" ? "manifest.json" : key.split("/").at(-1);
      if (!manifest.files.some(item => item.name === filename) && filename !== "manifest.json") return null;
      const bytes = filename === "manifest.json" ? manifestBytes : await readFile(resolve(bundle, filename));
      return { body: new Blob([bytes]).stream(), json: () => JSON.parse(bytes.toString("utf8")) };
    },
    async head(key) { return this.get(key); },
    async put(key, body, options) {
      const existing = uploadedObjects.get(key);
      if ((existing && options.onlyIf.etagDoesNotMatch === "*")
          || (options.onlyIf.etagMatches && existing?.etag !== options.onlyIf.etagMatches)) return null;
      const stored = { body: typeof body === "string" ? new TextEncoder().encode(body) : body,
        etag: key, digest: options.customMetadata?.sha256 };
      uploadedObjects.set(key, stored);
      return storedObject(stored);
    },
    async list({ prefix }) {
      return { truncated: false, objects: [...uploadedObjects].filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, ...storedObject(value) })) };
    },
  },
};

const server = createServer(async (incoming, outgoing) => {
  const headers = { ...incoming.headers, "oai-authenticated-user-email": "owner@example.invalid" };
  const options = { method: incoming.method, headers };
  if (incoming.method !== "GET") {
    options.body = Readable.toWeb(incoming);
    options.duplex = "half";
  }
  const result = await worker.fetch(new Request(origin + incoming.url, options), env);
  outgoing.writeHead(result.status, Object.fromEntries(result.headers));
  if (result.body) Readable.fromWeb(result.body).pipe(outgoing);
  else outgoing.end();
});
await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({
  ...(process.env.RADAR_CHROMIUM ? { executablePath: process.env.RADAR_CHROMIUM } : {}),
  args: ["--no-sandbox"],
});
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const failures = [];
    page.on("pageerror", error => failures.push(error.message));
    const startup = performance.now();
    await page.goto(origin);
    if (packagePath && width === 1440) {
      const upload = page.getByLabel("시장 스냅샷 파일");
      const publish = page.getByRole("button", { name: "스냅샷 게시" });
      await upload.setInputFiles({ name: "invalid.radar", mimeType: "application/octet-stream", buffer: Buffer.from("invalid") });
      await publish.click();
      await page.getByText("게시 실패 · 스냅샷 파일 형식을 확인하세요.").waitFor();
      await upload.setInputFiles(packagePath);
      await publish.click();
    }
    await page.getByRole("heading", { name: "주간 브리핑", exact: true }).waitFor();
    assert.equal(await page.getByLabel("시장 스냅샷 파일").count(), 0);
    const briefingMs = Math.round(performance.now() - startup);
    const navigate = async label => {
      await page.getByRole("navigation").getByRole("button", { name: label, exact: true }).click();
      await page.getByRole("heading", { name: label, exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, label);
    };
    await navigate("국가 및 원자재");
    await page.getByRole("button", { name: "히트맵", exact: true }).click();
    await page.locator(".heat-grid button").first().waitFor();
    await page.getByRole("button", { name: "3×3", exact: true }).click();
    assert.equal(await page.locator(".grid-card").count(), 9);
    await navigate("업종");
    await navigate("종목");
    await navigate("Stage 2 후보");
    await navigate("차트 비교");
    await page.locator("canvas").first().waitFor();
    await page.locator(".readout").first().getByText(/거래량/).waitFor();
    assert.equal(await page.locator(".compare canvas").count(), 2);
    await page.getByLabel("차트 주기").selectOption("daily");
    await page.locator(".readout").first().getByText(/거래량/).waitFor();
    await navigate("데이터 상태");
    await page.getByRole("searchbox", { name: "전체 자산 검색" }).fill("SPY");
    await page.getByRole("button", { name: "검색", exact: true }).click();
    await page.getByRole("heading", { name: "전체 자산 검색" }).waitFor();
    await page.locator(".chart-title button").click();
    await page.locator(".chart-title button[aria-pressed=true]").waitFor();
    await navigate("관심종목");
    await page.locator("tbody tr").first().waitFor();
    await page.reload();
    await page.locator("tbody tr").first().waitFor();
    await page.locator(".chart-title button").click();
    await page.getByText("조건에 해당하는 자산이 없습니다.").waitFor();
    assert.deepEqual(failures, []);
    console.log(JSON.stringify({ width, briefingMs, menus: 8, charts: "weekly/daily and comparison", favorites: "add/reload/remove" }));
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
  db.close();
}
