import { page, script, styles, fonts, privateScript, privateStyles } from "./assets.mjs";

const verifiedEmail = "oai-authenticated-user-email";
// One plain address only: a joined or padded value means a second, untrusted copy of the header.
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;
const filePattern = /^(catalog|bars-[a-f\d]{2})\.json\.gz$/;
const shaPattern = /^[a-f\d]{64}$/;
const idPattern = /^[0-9]{10}-[a-f\d]{40}$/;
const assetPattern = /^(operating|us-research|japan-research|china-research|china-stock-research|pension)\/[A-Z0-9._-]{1,40}:[A-Z0-9._/-]{1,40}$/;
const scopes = ["operating", "us-research", "japan-research", "china-research", "china-stock-research", "pension"];
const trackingStatuses = ["not_broken", "holding", "stopped", "expired", "watch_expired", "data_check", "superseded"];
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const noCache = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

const tools = [
  {
    name: "market_data_status",
    description: "Read the current Global Stage Radar saved snapshot date, source coverage and collection status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_market_assets",
    description: "Find instruments and read saved Stage, closes and returns. Operating and research scope are explicit.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", maxLength: 80 }, scope: { enum: scopes },
      market: { type: "string", maxLength: 80 }, stage: { type: "string", maxLength: 80 },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      asset_type: { type: "string", maxLength: 40, description: "Asset type such as stock, market_etf or sector_etf." },
      study_new_entry: { type: "boolean", description: "true: only stocks newly entering the study candidates; false: all others." },
      stage2_new_entry: { type: "boolean", description: "true: only new Stage 2 entries; false: all others." },
      breakout_watch_new_entry: { type: "boolean", description: "true: only new breakout-watch entries; false: all others." },
      sort_by: { enum: ["ret26_pct"], description: "Sort the full filtered result by 26-week return. Missing values are always last." },
      sort_order: { enum: ["asc", "desc"], description: "Default desc. Used with sort_by." },
      cursor: { type: "string", maxLength: 300, description: "next_cursor from the previous page; repeat the same filters." },
    }, additionalProperties: false },
  },
  {
    name: "market_price_history",
    description: "Read chronological OHLCV and 30-week SMA for an exact asset ID returned by search, from saved market data.",
    inputSchema: { type: "object", properties: {
      id: { type: "string", maxLength: 100 }, period: { enum: ["daily", "weekly"] },
      limit: { type: "integer", minimum: 1, maximum: 250 },
    }, required: ["id"], additionalProperties: false },
  },
  {
    name: "study_candidate_tracking",
    description: "Read the saved study-candidate history: each base (investment opportunity) with its fixed resistance, the first daily close above it, and the simulated trade (buy at the breakout close, exit at a close of -7% or worse, or at the last session within 13 weeks). Filter by listing, opportunity, status or dates.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", maxLength: 80, description: "Ticker, name, asset ID such as NAS:NVDA, or base ID." },
      opportunity_id: { type: "string", maxLength: 40 },
      status: { enum: trackingStatuses },
      phase: { enum: ["tracking", "closed"], description: "tracking: evaluation still open; closed: 13-week evaluation finished, base superseded, or 91-day watch expired without a breakout." },
      selected_from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      selected_to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      breakout_from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      breakout_to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      offset: { type: "integer", minimum: 0, description: "next_offset from the previous page; repeat the same filters." },
    }, additionalProperties: false },
  },
].map(tool => ({ ...tool, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: noCache });
}

function staticResponse(body, type, pageRequest = false) {
  const headers = { ...noCache, "Content-Type": type, Vary: verifiedEmail };
  if (pageRequest) {
    headers["Content-Security-Policy"] = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'";
  }
  return new Response(body, { headers });
}

function limit(value, fallback, max) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new HttpError(400, "조회 범위를 확인하세요.");
  return value;
}

async function boundedBody(request, size) {
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "요청 본문이 필요합니다.");
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > size) {
        await reader.cancel();
        throw new HttpError(413, "요청 크기 제한을 초과했습니다.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function parseJson(request, max = 65536) {
  const body = await boundedBody(request, max);
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new HttpError(400, "JSON 형식을 확인하세요.");
  }
}

async function hash(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function isWriter(request, env) {
  const offered = request.headers.get("authorization");
  if (!env.RADAR_INGEST_SECRET || !offered || offered.length > 512) return false;
  const expected = await hash("Bearer " + env.RADAR_INGEST_SECRET);
  const actual = await hash(offered);
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return mismatch === 0;
}

function verifyManifest(value) {
  if (!value || value.version !== 1 || !idPattern.test(value.id)
      || !/^[a-f\d]{40}$/.test(value.source_commit)
      || value.id !== Math.floor(Date.parse(value.as_of) / 1000) + "-" + value.source_commit
      || !Array.isArray(value.files) || value.files.length < 2 || value.files.length > 257) {
    throw new HttpError(400, "스냅샷 명세를 확인하세요.");
  }
  const names = new Set(value.files.map(item => item?.name));
  if (names.size !== value.files.length || !names.has("catalog.json.gz") || value.files.some(item =>
    !filePattern.test(item.name) || !shaPattern.test(item.sha256)
      || !Number.isInteger(item.size) || item.size < 1 || item.size > 4 * 1024 * 1024)) {
    throw new HttpError(400, "스냅샷 파일 명세를 확인하세요.");
  }
  return value;
}

function inputKey(id, file) {
  return "snapshots/" + id + "/" + file;
}

async function current(env) {
  const object = await env.BUCKET.get("current.json");
  if (!object) throw new HttpError(503, "아직 게시된 시장 스냅샷이 없습니다.");
  return { pointer: await object.json(), etag: object.etag };
}

async function readGzip(env, key) {
  const object = await env.BUCKET.get(key);
  if (!object) throw new HttpError(404, "저장된 자료를 찾을 수 없습니다.");
  return new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).json();
}

async function data(env) {
  const { pointer } = await current(env);
  const catalog = await readGzip(env, inputKey(pointer.id, "catalog.json.gz"));
  const china = pointer.china_snapshot;
  if (china && china.id !== pointer.id) {
    const saved = await readGzip(env, inputKey(china.id, "catalog.json.gz"));
    const retained = new Map(chinaHistoryRows(saved).map(row => [row.id, {
      ...row, data_stale: true, stage_label: "저장 이력 · 갱신 미확인", stage_ready: false, stage2_new_entry: false,
      stage2_candidate: false, stage2_rs_new_qualification: false, stage_weeks: null,
      breakout_watch_status: "stale", breakout_price: null, breakout_gap_pct: null,
      study_status: "stale", study_breakout_price: null, study_breakout_gap_pct: null, study_peak_date: null,
      stage_comparable: false, previous_stage_label: null, market_rs_26w_pct: null, hk_wide_rs_26w_pct: null,
    }]));
    catalog.rows = [...catalog.rows.filter(row => !retained.has(row.id)), ...retained.values()];
    catalog.coverage.china_hk_research_histories = [...retained.values()].filter(row => row.scope === "china-research").length;
    catalog.coverage.china_hk_research_stage_ready = 0;
    catalog.sources = { ...catalog.sources, china_hong_kong: false, china_retained: china };
  }
  return { ...catalog, snapshot_id: pointer.id };
}

const chinaScopes = new Set(["china-research", "china-stock-research"]);
const chinaEtfScope = new Set(["china-research"]);

function chinaHistoryRows(catalog, scopes = chinaScopes) {
  return catalog.rows.filter(row => scopes.has(row.scope) && row.price_available === true);
}

function snapshotReference({ id, as_of, source_commit }) {
  return { id, as_of, source_commit };
}

async function history(env, pointerId, assetId) {
  if (!assetPattern.test(assetId) || !idPattern.test(pointerId)) throw new HttpError(400, "자산 식별자를 확인하세요.");
  const bucket = (await hash(assetId)).slice(0, 2);
  const group = await readGzip(env, inputKey(pointerId, "bars-" + bucket + ".json.gz"));
  if (!Object.hasOwn(group, assetId)) throw new HttpError(404, "이 자산의 저장된 차트가 없습니다.");
  return group[assetId];
}

const chinaSourcePath = /^\/api\/ingest\/china-source\/(current\.json|china_stocks\.json|china_stock_prices_(?:shs|szs|hks)\.csv\.gz|generations\/[a-f0-9]{32}\/(?:china_candidate_prices\.csv|kis_stage_manifest\.json|csi300_kis_history\.json|hong_kong_etf_stage\.json|china_market_fx\.csv))$/;
// Private CSI 800/HSCI roster and per-venue price files are updated in place.
const chinaStockFile = /^(?:china_stocks\.json|china_stock_prices_(?:shs|szs|hks)\.csv\.gz)$/;

const japanSourcePath = /^\/api\/ingest\/japan-source\/(japan_candidate_prices\.csv|japan_stock_prices\.csv|topix500\.json|topix500_prices\.csv\.gz)$/;

const pensionSourcePath = /^\/api\/ingest\/pension-source\/(pension_etf_list\.csv|pension_etf_prices_[0-7]\.csv\.gz|pension_etf_status\.json)$/;

// Study-candidate tracking ledger, updated in place after each published snapshot.
// RS Rating daily records, restored estimates and population history (docs/rs-rating.md).
// Screener MTT results of the latest published snapshot (docs/mtt.md).
// Weekly KIS market caps of overseas stocks and their collection status (README, market-cap policy).
const trackingSourcePath = /^\/api\/ingest\/tracking-source\/(study_tracking\.json\.gz|mtt_screen\.json\.gz|market_caps\.csv\.gz|market_caps_status\.json|rs_rating_(?:us|kr|jp|cn|hk)_(?:actual|estimated|populations)\.json\.gz)$/;
const trackingKey = "tracking-source/study_tracking.json.gz";
const mttKey = "tracking-source/mtt_screen.json.gz";

// The screener catalog: stock rows get their MTT result (formal/relaxed, eight conditions). Only the
// Site screener reads it; MCP tools keep the plain catalog. A missing or unreadable file leaves MTT pending.
async function screenerCatalog(env) {
  const catalog = await data(env);
  let screen = null;
  try {
    screen = await readGzip(env, mttKey);
  } catch {
    screen = null;
  }
  const results = screen?.rows && typeof screen.rows === "object" ? screen.rows : {};
  for (const row of catalog.rows) {
    if (Object.hasOwn(results, row.id)) row.mtt = results[row.id];
  }
  catalog.mtt = screen ? { version: screen.version ?? null, snapshot_id: screen.snapshot_id ?? null,
    snapshot_as_of: screen.snapshot_as_of ?? null, generated_at: screen.generated_at ?? null } : null;
  return catalog;
}

async function ingestSource(request, env, url) {
  if (!await isWriter(request, env)) throw new HttpError(403, "비공개 저장 권한이 필요합니다.");
  const match = chinaSourcePath.exec(url.pathname);
  const japan = japanSourcePath.exec(url.pathname);
  const pension = pensionSourcePath.exec(url.pathname);
  const tracking = trackingSourcePath.exec(url.pathname);
  if (!match && !japan && !pension && !tracking) throw new HttpError(400, "비공개 저장 경로를 확인하세요.");
  const file = (tracking || pension || japan || match)[1];
  const key = (tracking ? "tracking-source/" : pension ? "pension-source/" : japan ? "japan-source/" : "china-source/") + file;
  if (request.method === "GET") {
    const object = await env.BUCKET.get(key);
    if (!object) return json({ missing: true }, 404);
    return new Response(object.body, {
      headers: { ...noCache, "Content-Type": "application/octet-stream", ETag: object.httpEtag },
    });
  }
  if (request.method !== "PUT") throw new HttpError(405, "지원하지 않는 저장 작업입니다.");
  const previous = request.headers.get("if-match");
  const create = request.headers.get("if-none-match") === "*";
  if (create === Boolean(previous) || (previous && ((!japan && !pension && !tracking && file !== "current.json" && !chinaStockFile.test(file)) || !/^"[a-z0-9]+"$/i.test(previous)))) {
    throw new HttpError(400, "비공개 저장 조건을 확인하세요.");
  }
  const expected = request.headers.get("x-radar-sha256");
  const body = await boundedBody(request, file === "current.json" ? 4096 : 16 * 1024 * 1024);
  if (!shaPattern.test(expected ?? "") || await hash(body) !== expected) {
    throw new HttpError(422, "비공개 저장 파일 검증에 실패했습니다.");
  }
  const stored = await env.BUCKET.put(key, body, {
    onlyIf: create ? { etagDoesNotMatch: "*" } : { etagMatches: previous.slice(1, -1) },
  });
  if (!stored) throw new HttpError(409, "비공개 저장본이 갱신되었습니다.");
  return json({ stored: true });
}

async function ingest(request, env, url, owner) {
  const writer = await isWriter(request, env);
  const ownerBootstrap = !writer && owner && request.headers.get("origin") === url.origin
    && request.headers.get("x-radar-initial-upload") === "1"
    && ["PUT", "POST"].includes(request.method);
  if (!writer && !ownerBootstrap) throw new HttpError(403, "스냅샷 게시 권한이 필요합니다.");
  if (request.method === "GET" && url.pathname === "/api/ingest/probe") return json(await runtime(env));
  if (request.method === "GET" && url.pathname === "/api/ingest/current") {
    const object = await env.BUCKET.get("current.json");
    return json({ id: object ? (await object.json()).id : null });
  }
  if (request.method === "GET" && url.pathname === "/api/ingest/snapshots") {
    if (!writer) throw new HttpError(403, "스냅샷 게시 권한이 필요합니다.");
    return json(await retainedGenerations(env, url.searchParams));
  }
  const parts = url.pathname.split("/").slice(3);
  if (parts.length !== 2 || !idPattern.test(parts[0])) throw new HttpError(400, "스냅샷 경로를 확인하세요.");
  const [id, file] = parts;
  if (request.method === "GET" && file === "catalog.json.gz") {
    // Read-back of a catalog that was actually published, for the tracking backfill.
    if (!writer) throw new HttpError(403, "스냅샷 게시 권한이 필요합니다.");
    const object = await env.BUCKET.head(inputKey(id, "manifest.json"))
      && await env.BUCKET.get(inputKey(id, "catalog.json.gz"));
    if (!object) return json({ missing: true }, 404);
    return new Response(object.body, { headers: { ...noCache, "Content-Type": "application/gzip" } });
  }
  if (request.method === "PUT" && filePattern.test(file)) {
    if (ownerBootstrap && await env.BUCKET.head("current.json")) {
      throw new HttpError(409, "이미 시장 스냅샷이 게시되어 있습니다.");
    }
    const expected = request.headers.get("x-radar-sha256");
    const body = await boundedBody(request, 4 * 1024 * 1024);
    if (!shaPattern.test(expected ?? "") || await hash(body) !== expected) {
      throw new HttpError(422, "스냅샷 파일 검증에 실패했습니다.");
    }
    const key = inputKey(id, file);
    const put = await env.BUCKET.put(key, body, { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { sha256: expected } });
    if (!put && (await env.BUCKET.head(key))?.customMetadata?.sha256 !== expected) {
      throw new HttpError(409, "기존 스냅샷 파일의 해시가 다릅니다.");
    }
    return json({ stored: true });
  }
  if (request.method === "POST" && file === "publish") {
    const manifest = verifyManifest(await parseJson(request));
    if (manifest.id !== id) throw new HttpError(400, "스냅샷 ID가 일치하지 않습니다.");
    // List the generation rather than making a subrequest for every shard.
    const files = new Map();
    let cursor;
    do {
      const page = await env.BUCKET.list({
        prefix: inputKey(id, ""), cursor, include: ["customMetadata"], limit: 100,
      });
      for (const object of page.objects) files.set(object.key, object);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    for (const entry of manifest.files) {
      const stored = files.get(inputKey(id, entry.name));
      if (stored?.size !== entry.size || stored?.customMetadata?.sha256 !== entry.sha256) {
        throw new HttpError(409, "업로드가 끝나지 않은 스냅샷입니다.");
      }
    }
    const catalog = await readGzip(env, inputKey(id, "catalog.json.gz"));
    if (catalog.source_commit !== manifest.source_commit || catalog.as_of !== manifest.as_of
        || !Array.isArray(catalog.rows) || !catalog.rows.length) {
      throw new HttpError(422, "분석 카탈로그 검증에 실패했습니다.");
    }
    const previous = await env.BUCKET.get("current.json");
    let china = chinaHistoryRows(catalog, chinaEtfScope).length ? snapshotReference(manifest) : null;
    if (previous) {
      const active = await previous.json();
      if (active.id === id) return json({ published: true, id });
      if (ownerBootstrap) throw new HttpError(409, "이미 시장 스냅샷이 게시되어 있습니다.");
      if (Date.parse(active.as_of) >= Date.parse(manifest.as_of)) throw new HttpError(409, "현재 스냅샷이 더 최신입니다.");
      if (!china) {
        if (Object.hasOwn(active, "china_snapshot")) china = active.china_snapshot;
        else {
          const activeCatalog = await readGzip(env, inputKey(active.id, "catalog.json.gz"));
          if (chinaHistoryRows(activeCatalog, chinaEtfScope).length) china = snapshotReference(active);
        }
      }
    }
    // Keep the committed manifest so a retained generation is reproducible.
    const body = JSON.stringify(manifest);
    await env.BUCKET.put(inputKey(id, "manifest.json"), body, { onlyIf: { etagDoesNotMatch: "*" } });
    const result = await env.BUCKET.put("current.json", JSON.stringify({ ...manifest, china_snapshot: china }), {
      onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
    });
    if (!result) throw new HttpError(409, "동시에 스냅샷이 바뀌었습니다. 다시 확인하세요.");
    return json({ published: true, id });
  }
  throw new HttpError(405, "허용되지 않은 작업입니다.");
}

async function retainedGenerations(env, params) {
  const after = params.get("after");
  const cursor = params.get("cursor");
  if ((after && !idPattern.test(after)) || (cursor && cursor.length > 1024)) throw new HttpError(400, "조회 범위를 확인하세요.");
  const page = await env.BUCKET.list({
    prefix: "snapshots/", delimiter: "/", limit: 1000,
    ...(cursor ? { cursor } : after ? { startAfter: inputKey(after, "~") } : {}),
  });
  const ids = (page.delimitedPrefixes ?? []).map(prefix => prefix.slice("snapshots/".length, -1))
    .filter(id => idPattern.test(id) && (!after || id > after));
  return { ids, cursor: page.truncated ? page.cursor : null };
}

function trackingDate(value, name) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !datePattern.test(value)) throw new HttpError(400, name + " 날짜 형식(YYYY-MM-DD)을 확인하세요.");
  return value;
}

async function studyTracking(args, env) {
  const count = limit(args.limit, 50, 100);
  const offset = args.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, "조회 위치를 확인하세요.");
  if (args.status !== undefined && !trackingStatuses.includes(args.status)) throw new HttpError(400, "추적 상태를 확인하세요.");
  if (args.phase !== undefined && !["tracking", "closed"].includes(args.phase)) throw new HttpError(400, "추적 구분을 확인하세요.");
  if (args.opportunity_id !== undefined && (typeof args.opportunity_id !== "string" || args.opportunity_id.length > 40)) {
    throw new HttpError(400, "투자 기회 ID를 확인하세요.");
  }
  const query = queryText(args.query);
  const dates = Object.fromEntries(["selected_from", "selected_to", "breakout_from", "breakout_to"]
    .map(name => [name, trackingDate(args[name], name)]));
  const object = await env.BUCKET.get(trackingKey);
  if (!object) throw new HttpError(404, "아직 저장된 스터디 후보 추적 기록이 없습니다.");
  const ledger = await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).json();
  const closed = record => record.tracking?.evaluation_complete === true
    || ["superseded", "watch_expired"].includes(record.tracking?.status);
  const rows = Object.values(ledger.opportunities ?? {}).filter(record => {
    const selected = String(record.selected_at ?? "").slice(0, 10);
    const breakout = record.tracking?.breakout_date ?? null;
    return (!args.opportunity_id || record.opportunity_id === args.opportunity_id)
      && (!args.status || record.tracking?.status === args.status)
      && (!args.phase || (args.phase === "closed") === closed(record))
      && (!dates.selected_from || selected >= dates.selected_from) && (!dates.selected_to || selected <= dates.selected_to)
      && (!(dates.breakout_from || dates.breakout_to) || (breakout
        && (!dates.breakout_from || breakout >= dates.breakout_from) && (!dates.breakout_to || breakout <= dates.breakout_to)))
      && (!query || [record.symbol, record.name, record.asset_id, record.base_id]
        .some(value => typeof value === "string" && value.toLowerCase().includes(query)));
  }).sort((a, b) => String(b.selected_at).localeCompare(String(a.selected_at)) || a.opportunity_id.localeCompare(b.opportunity_id));
  const page = rows.slice(offset, offset + count);
  const statuses = {};
  for (const record of Object.values(ledger.opportunities ?? {})) {
    const status = record.tracking?.status ?? "not_broken";
    statuses[status] = (statuses[status] ?? 0) + 1;
  }
  return {
    updated_at: ledger.updated_at, last_snapshot: ledger.last_snapshot, backfill: ledger.backfill,
    rules: { breakout: "first daily close above the fixed resistance after the selection data date",
      entry: "breakout-day close", stop: "first daily close at or below -7% from entry; exit at that close",
      max_holding: "last session on or before breakout date + 91 calendar days (13 weeks)",
      watch_period: "an unbroken base is watched until the last session on or before the first selection data date + 91 days, then watch_expired",
      costs: "none; simulated research fills, not executions" },
    summary: { opportunities: Object.keys(ledger.opportunities ?? {}).length,
      status_total: Object.values(statuses).reduce((sum, count) => sum + count, 0), statuses },
    total: rows.length, offset, returned: page.length,
    next_offset: offset + page.length < rows.length ? offset + page.length : null, rows: page,
  };
}

function queryText(value) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > 80) throw new HttpError(400, "검색어를 확인하세요.");
  return value.trim().toLowerCase();
}

const scopeRank = new Map(scopes.map((scope, index) => [scope, index]));

function finiteReturn(row) {
  return typeof row.ret26_pct === "number" && Number.isFinite(row.ret26_pct);
}

// One asset is one asset type on one exchange with one symbol, so different
// venues and share classes are never merged. Rows from several scopes collapse
// to the most complete one.
function assetKey(row) {
  return [row.asset_type_norm ?? "", row.exchange ?? "", row.symbol ?? row.id].join("|");
}

function betterRow(candidate, kept) {
  const score = row => [row.price_available === true, finiteReturn(row)];
  const [a, b] = [score(candidate), score(kept)];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i];
  return (scopeRank.get(candidate.scope) ?? 99) < (scopeRank.get(kept.scope) ?? 99);
}

function dedupe(rows) {
  const kept = new Map();
  for (const row of rows) {
    const key = assetKey(row);
    const previous = kept.get(key);
    if (!previous || betterRow(row, previous)) kept.set(key, row);
  }
  return [...kept.values()];
}

function flag(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, "신규 진입 조건은 true 또는 false여야 합니다.");
  return value;
}

function encodeCursor(value) {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(text) {
  try {
    const value = JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/")));
    if (typeof value?.s === "string" && typeof value.f === "string" && Number.isInteger(value.o) && value.o >= 0) return value;
  } catch { /* fall through */ }
  throw new HttpError(400, "페이지 커서를 확인하세요.");
}

async function searchAssets(args, env) {
  const query = queryText(args.query);
  const market = queryText(args.market);
  const stage = queryText(args.stage);
  const assetType = queryText(args.asset_type);
  const count = limit(args.limit, 25, 100);
  if (args.scope && !scopes.includes(args.scope)) throw new HttpError(400, "분석 범위를 확인하세요.");
  const entries = {
    study_new_entry: flag(args.study_new_entry), stage2_new_entry: flag(args.stage2_new_entry),
    breakout_watch_new_entry: flag(args.breakout_watch_new_entry),
  };
  if (args.sort_by !== undefined && args.sort_by !== "ret26_pct") throw new HttpError(400, "정렬 기준을 확인하세요.");
  if (args.sort_order !== undefined && !["asc", "desc"].includes(args.sort_order)) throw new HttpError(400, "정렬 방향을 확인하세요.");
  if (args.sort_order !== undefined && args.sort_by === undefined) throw new HttpError(400, "정렬 방향에는 정렬 기준이 필요합니다.");
  if (args.cursor !== undefined && (typeof args.cursor !== "string" || args.cursor.length > 300)) {
    throw new HttpError(400, "페이지 커서를 확인하세요.");
  }
  const order = args.sort_order ?? "desc";
  const fingerprint = (await hash(JSON.stringify([args.scope ?? null, market, stage, query, assetType, entries,
    args.sort_by ?? null, order, count]))).slice(0, 16);
  const cursor = args.cursor === undefined ? null : decodeCursor(args.cursor);
  const catalog = await data(env);
  if (cursor && cursor.s !== catalog.snapshot_id) {
    throw new HttpError(409, "조회 중 스냅샷이 바뀌었습니다. 커서 없이 처음부터 다시 조회하세요.");
  }
  if (cursor && cursor.f !== fingerprint) throw new HttpError(400, "커서는 같은 검색 조건에서만 사용할 수 있습니다.");
  const matched = catalog.rows.filter(row => (!args.scope || row.scope === args.scope)
    && (!market || row.market?.toLowerCase() === market)
    && (!stage || row.stage_label?.toLowerCase() === stage)
    && (!assetType || row.asset_type_norm?.toLowerCase() === assetType)
    && Object.entries(entries).every(([field, want]) => want === undefined || (row[field] === true) === want)
    && (!query || [row.symbol, row.name, row.display_name, row.sector, row.sub_industry, row.native_industry]
      .some(value => typeof value === "string" && value.toLowerCase().includes(query))));
  const rows = dedupe(matched);
  if (args.sort_by) {
    const sign = order === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const [x, y] = [finiteReturn(a), finiteReturn(b)];
      if (x !== y) return x ? -1 : 1;
      if (x && a.ret26_pct !== b.ret26_pct) return sign * (a.ret26_pct - b.ret26_pct);
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
  }
  const offset = cursor?.o ?? 0;
  const page = rows.slice(offset, offset + count);
  const end = offset + page.length;
  const more = end < rows.length;
  return {
    snapshot_id: catalog.snapshot_id, as_of: catalog.as_of, latest_daily: catalog.latest_daily ?? null,
    latest_week: catalog.latest_week ?? null, source_commit: catalog.source_commit,
    total: rows.length, duplicates_removed: matched.length - rows.length, returned: page.length, offset,
    has_more: more, next_cursor: more ? encodeCursor({ s: catalog.snapshot_id, f: fingerprint, o: end }) : null,
    rows: page,
  };
}

async function callTool(name, args, env) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new HttpError(400, "도구 입력을 확인하세요.");
  if (name === "market_data_status") {
    const { rows, ...status } = await data(env);
    return status;
  }
  if (name === "search_market_assets") {
    return searchAssets(args, env);
  }
  if (name === "study_candidate_tracking") {
    return studyTracking(args, env);
  }
  if (name === "market_price_history") {
    const n = limit(args.limit, 40, 250);
    const period = args.period ?? "weekly";
    if (!["weekly", "daily"].includes(period)) throw new HttpError(400, "차트 기간을 확인하세요.");
    const { pointer } = await current(env);
    const retained = typeof args.id === "string" && chinaScopes.has(args.id.split("/")[0])
      && pointer.china_snapshot && pointer.china_snapshot.id !== pointer.id;
    const source = retained ? pointer.china_snapshot : pointer;
    const prices = await history(env, source.id, args.id ?? "");
    return { as_of: source.as_of, source_commit: source.source_commit, id: args.id, period,
      ...(retained ? { refresh_status: "retained_history" } : {}),
      columns: ["date", "open", "high", "low", "close", "volume", "ma30", "ret26_pct"],
      rows: prices[period].slice(-n) };
  }
  throw new HttpError(404, "등록된 읽기 전용 도구가 아닙니다.");
}

async function mcp(request, env, role) {
  const body = await parseJson(request, 16384);
  const { id, method, params } = body ?? {};
  const respond = result => json({ jsonrpc: "2.0", id: id ?? null, result });
  const error = (code, message) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (body?.jsonrpc !== "2.0" || typeof method !== "string") return error(-32600, "Invalid Request");
  if (method === "server/discover") return respond({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
  if (method === "initialize") return respond({
    protocolVersion: "2026-07-28", serverInfo: { name: "global-stage-radar", version: "1.0.0" },
    capabilities: { tools: {} },
  });
  if (method === "notifications/initialized") return new Response(null, { status: 202, headers: noCache });
  if (method === "tools/list") return respond({ tools });
  if (method === "tools/call") {
    if (!role) return error(-32001, "Authentication required");
    try {
      const result = await callTool(params?.name, params?.arguments ?? {}, env);
      return respond({ content: [{ type: "text", text: JSON.stringify(result) }] });
    } catch (err) {
      const message = err instanceof HttpError ? err.message : "시장 스냅샷을 읽지 못했습니다.";
      return respond({ isError: true, content: [{ type: "text", text: message }] });
    }
  }
  return error(-32601, "Method not found");
}

async function watchlist(request, env, user) {
  // D1 reads and writes use the Sites-provided identity and permit only an individual asset change.
  if (request.method === "GET") {
    const result = await env.DB.prepare("SELECT asset_id FROM favorites WHERE user_id = ? ORDER BY added_at, asset_id").bind(user).all();
    return json(result.results.map(row => row.asset_id));
  }
  if (request.method !== "PUT" && request.method !== "DELETE") throw new HttpError(405, "허용되지 않은 작업입니다.");
  const { id } = await parseJson(request, 1024);
  if (!assetPattern.test(id)) throw new HttpError(400, "자산 식별자를 확인하세요.");
  if (request.method === "PUT") {
    await env.DB.prepare("INSERT OR IGNORE INTO favorites(user_id, asset_id) VALUES (?, ?)").bind(user, id).run();
  } else {
    await env.DB.prepare("DELETE FROM favorites WHERE user_id = ? AND asset_id = ?").bind(user, id).run();
  }
  return json({ saved: request.method === "PUT" });
}

// Confirmed watchlist pivot and structural stop per account (docs/watchlist-levels.md). The same Sites-provided
// identity as favorites keys every read and write, so one account never sees another account's values.
const pivotKinds = ["base", "handle", "user"];
const stopKinds = ["base_low", "pullback_low", "handle_low", "user"];
const levelColumns = "asset_id, pivot, stop, pivot_date, stop_date, pivot_kind, stop_kind, ref_date, ref_close, confirmed_at";

function levelPrice(value, optional = false) {
  if (optional && value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1e12) {
    throw new HttpError(400, "가격을 확인하세요.");
  }
  return value;
}

function levelDate(value, optional = true) {
  if (optional && value === null) return null;
  if (typeof value !== "string" || !datePattern.test(value)) throw new HttpError(400, "날짜를 확인하세요.");
  return value;
}

async function favoriteLevels(request, env, user) {
  if (request.method === "GET") {
    const result = await env.DB.prepare("SELECT " + levelColumns + " FROM favorite_levels WHERE user_id = ? ORDER BY asset_id")
      .bind(user).all();
    return json(result.results);
  }
  if (request.method !== "PUT" && request.method !== "DELETE") throw new HttpError(405, "허용되지 않은 작업입니다.");
  const body = await parseJson(request, 2048);
  if (!assetPattern.test(body?.id)) throw new HttpError(400, "자산 식별자를 확인하세요.");
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM favorite_levels WHERE user_id = ? AND asset_id = ?").bind(user, body.id).run();
    return json({ saved: false });
  }
  const pivot = levelPrice(body.pivot);
  const stop = levelPrice(body.stop ?? null, true);
  if (stop !== null && stop >= pivot) throw new HttpError(400, "구조적 손절가는 피벗보다 낮아야 합니다.");
  if (!pivotKinds.includes(body.pivot_kind) || (stop !== null && !stopKinds.includes(body.stop_kind ?? "user"))) {
    throw new HttpError(400, "후보 유형을 확인하세요.");
  }
  const values = [user, body.id, pivot, stop, levelDate(body.pivot_date ?? null), levelDate(body.stop_date ?? null),
    body.pivot_kind, stop === null ? null : body.stop_kind ?? "user", levelDate(body.ref_date, false), levelPrice(body.ref_close)];
  await env.DB.prepare("INSERT INTO favorite_levels(user_id, asset_id, pivot, stop, pivot_date, stop_date, pivot_kind, stop_kind, "
    + "ref_date, ref_close) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, asset_id) DO UPDATE SET pivot = excluded.pivot, "
    + "stop = excluded.stop, pivot_date = excluded.pivot_date, stop_date = excluded.stop_date, pivot_kind = excluded.pivot_kind, "
    + "stop_kind = excluded.stop_kind, ref_date = excluded.ref_date, ref_close = excluded.ref_close, confirmed_at = CURRENT_TIMESTAMP")
    .bind(...values).run();
  return json({ saved: true });
}

// US pivot-proximity alerts (docs/us-pivot-alerts.md): the unattended watcher reads the owner's starred US assets
// with a confirmed pivot and their saved daily bars, claims each alert once per key, and keeps the regular-session
// turnover by elapsed minute. Writer credentials only; nothing here is visible to the page, MCP or viewers.
const alertKeyPattern = /^(?:pivot:\d{4}-\d{2}-\d{2}:[A-Za-z0-9._/:-]{1,90}|notice:[a-z0-9:_-]{1,60})$/;
const alertOwner = "owner";
const alertBars = 500;
const alertLease = 120;

async function pivotAlerts(request, env, url) {
  if (!await isWriter(request, env)) throw new HttpError(403, "비공개 저장 권한이 필요합니다.");
  const route = url.pathname.slice("/api/ingest/pivot-alerts/".length);
  if (request.method === "GET" && route === "watch") {
    const levels = await env.DB.prepare("SELECT l.asset_id, l.pivot, l.pivot_kind, l.ref_date, l.ref_close, l.confirmed_at "
      + "FROM favorite_levels l JOIN favorites f ON f.user_id = l.user_id AND f.asset_id = l.asset_id WHERE l.user_id = ? "
      + "ORDER BY l.asset_id").bind(alertOwner).all();
    const catalog = await data(env);
    const rows = new Map(catalog.rows.map(row => [row.id, row]));
    const assets = [];
    for (const level of levels.results) {
      const row = rows.get(level.asset_id);
      if (!row || row.currency !== "USD" || !["NAS", "NYS", "AMS"].includes(row.exchange)) continue;
      let bars = [];
      if (row.price_available) {
        try {
          bars = ((await history(env, catalog.snapshot_id, row.id)).daily ?? []).slice(-alertBars);
        } catch {
          bars = [];
        }
      }
      assets.push({ ...level, id: row.id, symbol: row.symbol, exchange: row.exchange, name: row.display_name ?? row.name ?? null,
        last_daily_date: row.last_daily_date ?? null, bars });
    }
    return json({ snapshot_id: catalog.snapshot_id, as_of: catalog.as_of ?? null, assets });
  }
  if (request.method === "POST" && ["claim", "release", "sent"].includes(route)) {
    const { key } = await parseJson(request, 1024);
    if (typeof key !== "string" || !alertKeyPattern.test(key)) throw new HttpError(400, "알림 키를 확인하세요.");
    const now = Math.floor(Date.now() / 1000);
    if (route === "claim") {
      // A claim that was never marked sent can be taken over after the lease (a watcher stopped mid-send).
      const result = await env.DB.prepare("INSERT INTO alert_log(user_id, alert_key, claimed_at) VALUES (?, ?, ?) "
        + "ON CONFLICT(user_id, alert_key) DO UPDATE SET claimed_at = excluded.claimed_at "
        + "WHERE alert_log.sent_at IS NULL AND alert_log.claimed_at < ?").bind(alertOwner, key, now, now - alertLease).run();
      return json({ claimed: (result.meta?.changes ?? 0) > 0 });
    }
    if (route === "release") {
      await env.DB.prepare("DELETE FROM alert_log WHERE user_id = ? AND alert_key = ? AND sent_at IS NULL").bind(alertOwner, key).run();
      return json({ released: true });
    }
    await env.DB.prepare("UPDATE alert_log SET sent_at = ? WHERE user_id = ? AND alert_key = ?").bind(now, alertOwner, key).run();
    return json({ sent: true });
  }
  if (request.method === "GET" && route === "turnover") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
    const from = url.searchParams.get("from") ?? "";
    if (ids.length > 100 || ids.some(id => !assetPattern.test(id)) || !datePattern.test(from)) {
      throw new HttpError(400, "조회 조건을 확인하세요.");
    }
    const days = [];
    for (const id of ids) {
      const result = await env.DB.prepare("SELECT asset_id, us_date, source, complete, minutes, base FROM pivot_turnover "
        + "WHERE asset_id = ? AND us_date >= ? ORDER BY us_date").bind(id, from).all();
      for (const row of result.results) {
        days.push({ ...row, complete: Boolean(row.complete), minutes: JSON.parse(row.minutes), base: row.base ? JSON.parse(row.base) : null });
      }
    }
    return json(days);
  }
  if (request.method === "PUT" && route === "turnover") {
    const body = await parseJson(request, 256 * 1024);
    const day = body?.us_date, minutes = body?.minutes;
    if (!assetPattern.test(body?.asset_id) || !datePattern.test(day ?? "") || !["provider", "sum", "estimate"].includes(body.source)
        || !Array.isArray(minutes) || minutes.length < 1 || minutes.length > 400
        || minutes.some(value => value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0))) {
      throw new HttpError(400, "거래대금 기록을 확인하세요.");
    }
    const base = body.base ?? null;
    if (base !== null && (typeof base !== "object" || JSON.stringify(base).length > 200)) throw new HttpError(400, "거래대금 기록을 확인하세요.");
    await env.DB.prepare("INSERT INTO pivot_turnover(asset_id, us_date, source, complete, minutes, base) VALUES (?, ?, ?, ?, ?, ?) "
      + "ON CONFLICT(asset_id, us_date) DO UPDATE SET source = excluded.source, complete = excluded.complete, "
      + "minutes = excluded.minutes, base = excluded.base, updated_at = CURRENT_TIMESTAMP")
      .bind(body.asset_id, day, body.source, body.complete === true ? 1 : 0, JSON.stringify(minutes), base === null ? null : JSON.stringify(base)).run();
    return json({ saved: true });
  }
  throw new HttpError(404, "페이지를 찾을 수 없습니다.");
}

async function runtime(env) {
  const start = performance.now();
  const [external, db, r2] = await Promise.all([
    fetch("https://api.exchange.coinbase.com/time", { signal: AbortSignal.timeout(6000) })
      .then(response => response.ok, () => false),
    env.DB?.prepare("SELECT 1 AS ready").first().then(row => row.ready === 1, () => false),
    env.BUCKET?.head("current.json").then(() => true, () => false),
  ]);
  const result = { worker: true, external_http: external, d1: Boolean(db), r2: Boolean(r2),
    writer_configured: Boolean(env.RADAR_INGEST_SECRET), elapsed_ms: Math.round(performance.now() - start) };
  console.info("Sites runtime check", JSON.stringify(result));
  return result;
}

function addressOf(value) {
  if (typeof value !== "string") return null;
  const address = value.trim().toLowerCase();
  return address.length <= 254 && emailPattern.test(address) ? address : null;
}

// Owner-only portfolio and order plans (docs/owner-portfolio.md). Only the verified owner receives the menu script,
// the page tags that load it and the data routes; every other account gets the same 404 as an unknown path.
// The data stays locked until the live identity check below has passed once on the operating Site.
const probePattern = /^gsr-identity-probe-[a-f\d]{16}@example\.invalid$/;
const portfolioMaxBytes = 1024 * 1024;
const ownerTags = '<link rel="stylesheet" href="/portfolio.css">\n  <script src="/portfolio.js" defer></script>\n  <script src="/app.js" defer></script>';

function ownerPage() {
  return page.replace('<script src="/app.js" defer></script>', ownerTags);
}

async function identityCheck(env) {
  return env.DB.prepare("SELECT result, checked_at FROM owner_identity_check WHERE id = 1").first();
}

// The owner page sends a made-up probe address in the identity header. If Sites replaces client identity headers,
// the Worker still sees the owner (pass). If the probe address arrives, a client could claim any account (fail, and
// the feature stays locked). A fail is never replaced by a pass.
async function identityProbe(request, env, role, email) {
  if (request.method !== "POST") throw new HttpError(405, "허용되지 않은 작업입니다.");
  const body = await parseJson(request, 1024);
  const probe = typeof body?.probe === "string" ? body.probe : "";
  if (!probePattern.test(probe)) throw new HttpError(404, "페이지를 찾을 수 없습니다.");
  if (email === probe) {
    await env.DB.prepare("INSERT INTO owner_identity_check(id, result) VALUES (1, 'fail') "
      + "ON CONFLICT(id) DO UPDATE SET result = 'fail', checked_at = CURRENT_TIMESTAMP").run();
    return json({ result: "fail" });
  }
  if (role !== "owner") throw new HttpError(404, "페이지를 찾을 수 없습니다.");
  await env.DB.prepare("INSERT OR IGNORE INTO owner_identity_check(id, result) VALUES (1, 'pass')").run();
  return json({ result: (await identityCheck(env))?.result ?? null });
}

async function portfolioRow(env) {
  return env.DB.prepare("SELECT version, body, updated_at FROM owner_portfolio WHERE user_id = ?").bind("owner").first();
}

function savedState(row) {
  return row ? portfolioCore.cleanState(JSON.parse(row.body)) : portfolioCore.emptyState();
}

async function writePortfolio(env, state, version) {
  const body = JSON.stringify(portfolioCore.cleanState(state));
  if (new TextEncoder().encode(body).byteLength > portfolioMaxBytes) throw new HttpError(413, "포트폴리오 저장 크기 제한을 넘었습니다.");
  const result = version === 0
    ? await env.DB.prepare("INSERT OR IGNORE INTO owner_portfolio(user_id, version, body) VALUES (?, 1, ?)").bind("owner", body).run()
    : await env.DB.prepare("UPDATE owner_portfolio SET version = version + 1, body = ?, updated_at = CURRENT_TIMESTAMP "
      + "WHERE user_id = ? AND version = ?").bind(body, "owner", version).run();
  if (!result?.meta?.changes && !result?.changes) throw new HttpError(409, "다른 화면에서 먼저 저장했습니다. 새로 불러온 뒤 다시 저장하세요.");
  const row = await portfolioRow(env);
  return { version: row.version, updated_at: row.updated_at, state: savedState(row) };
}

async function portfolio(request, env, url) {
  const check = await identityCheck(env);
  if (check?.result !== "pass") {
    return json({ locked: true, check: check?.result ?? null, message: check?.result === "fail"
      ? "본인 확인 점검에서 계정 헤더 위조가 가능한 것으로 확인되어 잠겨 있습니다."
      : "본인 확인 점검 전이라 잠겨 있습니다." }, 423);
  }
  const route = url.pathname.slice("/api/portfolio".length);
  if (route === "" && request.method === "GET") {
    const row = await portfolioRow(env);
    return json({ version: row?.version ?? 0, updated_at: row?.updated_at ?? null, state: savedState(row) });
  }
  if (route === "" && request.method === "PUT") {
    const body = await parseJson(request, portfolioMaxBytes + 4096);
    if (!Number.isInteger(body?.version) || body.version < 0) throw new HttpError(400, "저장 버전을 확인하세요.");
    try {
      return json(await writePortfolio(env, body.state, body.version));
    } catch (error) {
      if (error.invalid) throw new HttpError(400, error.message);
      throw error;
    }
  }
  if (route === "/import" && request.method === "POST") {
    const body = await parseJson(request, 600000);
    if (typeof body?.csv !== "string" || !Number.isInteger(body.version)) throw new HttpError(400, "가져올 CSV를 확인하세요.");
    const row = await portfolioRow(env);
    if ((row?.version ?? 0) !== body.version) throw new HttpError(409, "다른 화면에서 먼저 저장했습니다. 새로 불러온 뒤 다시 시도하세요.");
    const state = savedState(row);
    let counter = 0;
    const stamp = Date.now().toString(36);
    const preview = portfolioCore.previewImport(state, body.kind, body.csv, () => "csv-" + stamp + "-" + (++counter));
    if (preview.error) throw new HttpError(400, preview.error);
    const rows = preview.rows.map(({ line, status, errors, raw }) => ({ line, status, errors, raw }));
    if (body.commit !== true) return json({ kind: preview.kind, counts: preview.counts, rows });
    try {
      const saved = await writePortfolio(env, portfolioCore.applyImport(state, preview), body.version);
      return json({ ...saved, kind: preview.kind, counts: preview.counts, rows, committed: true });
    } catch (error) {
      if (error.invalid) throw new HttpError(400, error.message);
      throw error;
    }
  }
  if (route === "/export" && request.method === "GET") {
    const kind = url.searchParams.get("kind") ?? "";
    const csv = portfolioCore.toCsv(savedState(await portfolioRow(env)), kind);
    if (csv === null) throw new HttpError(400, "내보내기 종류를 확인하세요.");
    return new Response("\uFEFF" + csv, { headers: { ...noCache, "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="gsr-' + kind + '.csv"' } });
  }
  throw new HttpError(405, "허용되지 않은 작업입니다.");
}

// Sites admits invited accounts. The verified email distinguishes the owner and
// preserves existing favorites keys. Missing or malformed identity is signed out.
async function principal(request, env) {
  const ownerEmail = addressOf(env.RADAR_OWNER_EMAIL);
  if (!ownerEmail) return { configured: false, role: null };
  const email = addressOf(request.headers.get(verifiedEmail));
  if (!email) return { configured: true, role: null };
  if (email === ownerEmail) return { configured: true, role: "owner", user: "owner", email };
  return { configured: true, role: "viewer", user: "viewer:" + await hash(email), email };
}

const signInRequired = "ChatGPT 계정 로그인이 필요합니다.";
const ownerOnly = "소유자 전용 기능입니다.";

async function handler(request, env) {
  const url = new URL(request.url);
  if (japanSourcePath.test(url.pathname) || pensionSourcePath.test(url.pathname)
      || url.pathname.startsWith("/api/ingest/china-source/") || url.pathname.startsWith("/api/ingest/tracking-source/")) {
    return ingestSource(request, env, url);
  }
  if (url.pathname.startsWith("/api/ingest/pivot-alerts/")) return pivotAlerts(request, env, url);
  const { configured, role, user, email } = await principal(request, env);
  const owner = role === "owner";
  if (url.pathname.startsWith("/api/ingest/")) return ingest(request, env, url, owner);
  if (!configured) throw new HttpError(503, "접근 설정이 완료되지 않았습니다. 소유자 계정 설정이 필요합니다.");
  if (url.pathname === "/mcp" && request.method === "POST") {
    // Viewers may use the dashboard but not the ChatGPT connector or its tools.
    if (role && !owner) return json({ jsonrpc: "2.0", id: null, error: { code: -32003, message: ownerOnly } }, 403);
    return mcp(request, env, role);
  }
  if (!role) throw new HttpError(401, signInRequired);
  if (url.pathname === "/api/portfolio-identity-check") return identityProbe(request, env, role, email);
  const privateRoute = url.pathname === "/portfolio.js" || url.pathname === "/portfolio.css"
    || url.pathname === "/api/portfolio" || url.pathname.startsWith("/api/portfolio/");
  if (privateRoute && !owner) throw new HttpError(404, "페이지를 찾을 수 없습니다.");
  if (url.pathname === "/api/portfolio" || url.pathname.startsWith("/api/portfolio/")) return portfolio(request, env, url);
  if (url.pathname === "/api/favorites") return watchlist(request, env, user);
  if (url.pathname === "/api/favorites/levels") return favoriteLevels(request, env, user);
  if (url.pathname === "/api/site-tools" || url.pathname === "/api/runtime") {
    if (!owner) throw new HttpError(403, ownerOnly);
    if (url.pathname === "/api/site-tools" && request.method === "POST") return mcp(request, env, role);
  }
  if (request.method !== "GET") throw new HttpError(405, "허용되지 않은 작업입니다.");
  if (url.pathname === "/") return staticResponse(owner ? ownerPage() : page, "text/html; charset=utf-8", true);
  if (url.pathname === "/portfolio.js") return staticResponse(privateScript, "text/javascript; charset=utf-8");
  if (url.pathname === "/portfolio.css") return staticResponse(privateStyles, "text/css; charset=utf-8");
  if (url.pathname === "/app.js") return staticResponse(script, "text/javascript; charset=utf-8");
  if (url.pathname === "/app.css") return staticResponse(styles, "text/css; charset=utf-8");
  if (url.pathname.startsWith("/fonts/")) {
    const filename = url.pathname.slice("/fonts/".length);
    if (Object.hasOwn(fonts, filename)) return staticResponse(Uint8Array.from(atob(fonts[filename]), c => c.charCodeAt(0)), "font/woff2");
  }
  if (url.pathname === "/api/catalog") return json(await screenerCatalog(env));
  if (url.pathname === "/api/runtime") return json(await runtime(env));
  if (url.pathname === "/api/history") {
    return json(await history(env, url.searchParams.get("snapshot") ?? "", url.searchParams.get("id") ?? ""));
  }
  throw new HttpError(404, "페이지를 찾을 수 없습니다.");
}

export default {
  async fetch(request, env) {
    try {
      return await handler(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error("Radar request failed", new URL(request.url).pathname.split("/").slice(0, 3).join("/"), error.name);
      return json({ error: "저장된 데이터를 읽지 못했습니다." }, 500);
    }
  },
};
