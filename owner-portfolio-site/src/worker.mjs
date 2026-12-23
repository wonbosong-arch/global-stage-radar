import { page, script, styles } from "./assets.mjs";

// Private portfolio Site (README.md). Sites admits only the invited owner; this Worker checks the Sites-verified
// email against RADAR_OWNER_EMAIL on every request as well. Other accounts get 404, a missing identity 401, and an
// unset owner email 503 (fail closed). The GSR watchlist is read server to server; no credential reaches the page.
const verifiedEmail = "oai-authenticated-user-email";
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;
const noCache = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", Vary: verifiedEmail };
const portfolioMaxBytes = 1024 * 1024;
const watchTimeoutMs = 8000;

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
  const headers = { ...noCache, "Content-Type": type };
  if (pageRequest) {
    headers["Content-Security-Policy"] = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  }
  return new Response(body, { headers });
}

function addressOf(value) {
  const address = typeof value === "string" ? value.trim().toLowerCase() : "";
  return emailPattern.test(address) ? address : null;
}

async function parseJson(request, max) {
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "요청 본문이 필요합니다.");
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) { await reader.cancel(); throw new HttpError(413, "요청 크기 제한을 초과했습니다."); }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder().decode(await new Blob(chunks).arrayBuffer()));
  } catch {
    throw new HttpError(400, "JSON 형식을 확인하세요.");
  }
}

async function portfolioRow(env) {
  return env.DB.prepare("SELECT version, body, updated_at FROM owner_portfolio WHERE user_id = ?").bind("owner").first();
}

function savedState(row) {
  return row ? portfolioCore.cleanState(JSON.parse(row.body)) : portfolioCore.emptyState();
}

async function writePortfolio(env, state, version) {
  let body;
  try {
    body = JSON.stringify(portfolioCore.cleanState(state));
  } catch (error) {
    if (error.invalid) throw new HttpError(400, error.message);
    throw error;
  }
  if (new TextEncoder().encode(body).byteLength > portfolioMaxBytes) throw new HttpError(413, "포트폴리오 저장 크기 제한을 넘었습니다.");
  const result = version === 0
    ? await env.DB.prepare("INSERT OR IGNORE INTO owner_portfolio(user_id, version, body) VALUES (?, 1, ?)").bind("owner", body).run()
    : await env.DB.prepare("UPDATE owner_portfolio SET version = version + 1, body = ?, updated_at = CURRENT_TIMESTAMP "
      + "WHERE user_id = ? AND version = ?").bind(body, "owner", version).run();
  if (!result?.meta?.changes) throw new HttpError(409, "다른 화면에서 먼저 저장했습니다. 새로 불러온 뒤 다시 저장하세요.");
  const row = await portfolioRow(env);
  return { version: row.version, updated_at: row.updated_at, state: savedState(row) };
}

async function portfolio(request, env, url) {
  const route = url.pathname.slice("/api/portfolio".length);
  if (route === "" && request.method === "GET") {
    const row = await portfolioRow(env);
    return json({ version: row?.version ?? 0, updated_at: row?.updated_at ?? null, state: savedState(row) });
  }
  if (route === "" && request.method === "PUT") {
    const body = await parseJson(request, portfolioMaxBytes + 4096);
    if (!Number.isInteger(body?.version) || body.version < 0) throw new HttpError(400, "저장 버전을 확인하세요.");
    return json(await writePortfolio(env, body.state, body.version));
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
    let next;
    try {
      next = portfolioCore.applyImport(state, preview);
    } catch (error) {
      if (error.invalid) throw new HttpError(400, error.message);
      throw error;
    }
    return json({ ...await writePortfolio(env, next, body.version), kind: preview.kind, counts: preview.counts, rows, committed: true });
  }
  if (route === "/export" && request.method === "GET") {
    const kind = url.searchParams.get("kind") ?? "";
    const csv = portfolioCore.toCsv(savedState(await portfolioRow(env)), kind);
    if (csv === null) throw new HttpError(400, "내보내기 종류를 확인하세요.");
    return new Response("\uFEFF" + csv, { headers: { ...noCache, "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="portfolio-' + kind + '.csv"' } });
  }
  throw new HttpError(405, "허용되지 않은 작업입니다.");
}

// GSR watchlist: GSR's /api/owner-watchlist with the GSR Site's bypass token (passes its sign-in gate) and the
// read-only watchlist secret. Only the fields the page needs are kept. The last good list is cached with its time.
const number = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const short = (value, max) => typeof value === "string" ? value.slice(0, max) : null;
function cleanWatch(body) {
  if (!body || !Array.isArray(body.items)) throw new Error("GSR 응답 형식이 올바르지 않습니다.");
  return body.items.slice(0, 500).map(item => ({
    asset_id: short(item.asset_id, 120), symbol: short(item.symbol, 40), name: short(item.name, 80), currency: short(item.currency, 3),
    exchange: short(item.exchange, 8), close: number(item.close), last_daily_date: short(item.last_daily_date, 10), data_stale: item.data_stale === true,
    hold: ["ended", "transfer", "no_quote"].includes(item.hold) ? item.hold : null, hold_checked: item.hold !== undefined,
    stage_label: short(item.stage_label, 40),
    level: item.level ? { pivot: number(item.level.pivot), stop: number(item.level.stop), pivot_kind: short(item.level.pivot_kind, 20),
      stop_kind: short(item.level.stop_kind, 20), ref_date: short(item.level.ref_date, 10), confirmed_at: short(item.level.confirmed_at, 30) } : null,
  })).filter(item => item.asset_id && item.symbol);
}

// Failures carry a kind (config, network, timeout, redirect, http, format) and at most an HTTP status, so the page and
// the log can tell them apart. Redirects are never followed: a 3xx would carry the credentials to another address.
class GsrError extends Error {
  constructor(kind, message, status = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

async function readGsr(env, path = "/api/owner-watchlist", clean = cleanWatch, timeoutMs = watchTimeoutMs) {
  const base = typeof env.RADAR_GSR_URL === "string" ? env.RADAR_GSR_URL.replace(/\/+$/, "") : "";
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) throw new GsrError("config", "GSR 주소 설정이 없습니다.");
  if (!env.RADAR_GSR_BYPASS_TOKEN || !env.RADAR_WATCHLIST_READ_SECRET) throw new GsrError("config", "GSR 읽기 권한 설정이 없습니다.");
  let response;
  try {
    response = await (env.GSR_FETCH ?? fetch)(base + path, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      headers: { "OAI-Sites-Authorization": "Bearer " + env.RADAR_GSR_BYPASS_TOKEN, Authorization: "Bearer " + env.RADAR_WATCHLIST_READ_SECRET },
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw new GsrError("timeout", "GSR 응답 시간 초과");
    throw new GsrError("network", "GSR 연결 실패(네트워크 오류)");
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw new GsrError("redirect", "GSR 리다이렉트 응답 " + (response.status || "3xx") + " · 따라가지 않음", response.status || null);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new GsrError("http", "GSR 응답 " + response.status, response.status);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new GsrError("format", "GSR 응답 형식이 올바르지 않습니다.", response.status);
  }
  try {
    return clean(body);
  } catch {
    throw new GsrError("format", "GSR 응답 형식이 올바르지 않습니다.", response.status);
  }
}

async function watchlist(request, env) {
  if (request.method !== "GET") throw new HttpError(405, "읽기 전용입니다.");
  const now = new Date().toISOString();
  try {
    const items = await readGsr(env);
    await env.DB.prepare("INSERT INTO gsr_watch_cache(id, body, success_at, attempt_at, error) VALUES (1, ?, ?, ?, NULL) "
      + "ON CONFLICT(id) DO UPDATE SET body = excluded.body, success_at = excluded.success_at, attempt_at = excluded.attempt_at, error = NULL")
      .bind(JSON.stringify(items), now, now).run();
    return json({ status: "ok", fetched_at: now, items });
  } catch (error) {
    const failure = error instanceof GsrError ? error : new GsrError("internal", "GSR 조회 처리 오류");
    // Diagnostics only: the kind and HTTP status. Never tokens, header values, response bodies or watchlist rows.
    console.warn("GSR watchlist read failed", JSON.stringify({ kind: failure.kind, status: failure.status }));
    await env.DB.prepare("INSERT INTO gsr_watch_cache(id, attempt_at, error) VALUES (1, ?, ?) "
      + "ON CONFLICT(id) DO UPDATE SET attempt_at = excluded.attempt_at, error = excluded.error").bind(now, failure.message).run();
    const cached = await env.DB.prepare("SELECT body, success_at FROM gsr_watch_cache WHERE id = 1").first();
    return json({ status: "error", error: failure.message, error_kind: failure.kind, http_status: failure.status, attempted_at: now,
      last_success_at: cached?.success_at ?? null, items: cached?.body ? JSON.parse(cached.body) : [] });
  }
}

// Highs and ATR(20) for the stop calculator, read apart from the list so a failure here never hides it. Not stored:
// on failure each tier falls back to the stop price saved with the plan. The answer names no holding to GSR.
const dayText = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
function cleanStopInputs(body) {
  if (!body || !Array.isArray(body.items)) throw new Error("GSR 응답 형식이 올바르지 않습니다.");
  return body.items.slice(0, 500).map(item => ({ asset_id: short(item.asset_id, 120), from: dayText(item.from), date: dayText(item.date),
    atr20: number(item.atr20), highs: (Array.isArray(item.highs) ? item.highs : []).slice(0, 1500)
      .filter(entry => Array.isArray(entry) && dayText(entry[0]) && number(entry[1]) !== null).map(entry => [entry[0], entry[1]]) }))
    .filter(item => item.asset_id && item.from && item.date);
}
async function stopInputs(request, env) {
  if (request.method !== "GET") throw new HttpError(405, "읽기 전용입니다.");
  try {
    return json({ status: "ok", items: await readGsr(env, "/api/owner-watchlist/stop-inputs", cleanStopInputs, 25000) });
  } catch (error) {
    const failure = error instanceof GsrError ? error : new GsrError("internal", "GSR 조회 처리 오류");
    console.warn("GSR stop inputs read failed", JSON.stringify({ kind: failure.kind, status: failure.status }));
    return json({ status: "error", error: failure.message, error_kind: failure.kind, items: [] });
  }
}

async function handler(request, env) {
  const url = new URL(request.url);
  const ownerEmail = addressOf(env.RADAR_OWNER_EMAIL);
  if (!ownerEmail) throw new HttpError(503, "소유자 계정 설정이 필요합니다.");
  const email = addressOf(request.headers.get(verifiedEmail));
  if (!email) throw new HttpError(401, "ChatGPT 계정 로그인이 필요합니다.");
  if (email !== ownerEmail) throw new HttpError(404, "페이지를 찾을 수 없습니다.");
  if (url.pathname === "/api/portfolio" || url.pathname.startsWith("/api/portfolio/")) return portfolio(request, env, url);
  if (url.pathname === "/api/watchlist") return watchlist(request, env);
  if (url.pathname === "/api/stop-inputs") return stopInputs(request, env);
  if (url.pathname === "/api/meritz" || url.pathname === "/api/meritz/status")
    return meritzHandler(request, env, url.pathname.endsWith("/status"));
  if (url.pathname === "/api/orders" || url.pathname.startsWith("/api/orders/")) return ordersHandler(request, env, url.pathname.slice("/api/orders/".length));
  if (request.method !== "GET") throw new HttpError(405, "허용되지 않은 작업입니다.");
  if (url.pathname === "/") return staticResponse(page, "text/html; charset=utf-8", true);
  if (url.pathname === "/app.js") return staticResponse(script, "text/javascript; charset=utf-8");
  if (url.pathname === "/app.css") return staticResponse(styles, "text/css; charset=utf-8");
  throw new HttpError(404, "페이지를 찾을 수 없습니다.");
}

export default {
  async fetch(request, env) {
    try {
      return await handler(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error("Portfolio request failed", new URL(request.url).pathname.split("/").slice(0, 3).join("/"), error?.name);
      return json({ error: "요청을 처리하지 못했습니다." }, 500);
    }
  },
};
