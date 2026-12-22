// Owner's Meritz relay (README.md). The owner either types the Meritz App Key and Secret on this relay's connect page
// (used once for the token exchange and dropped) or stores them as Cloudflare secrets for automatic reconnection.
// The session keeps only the Meritz access token (at most 12 hours), encrypted in KV with an expiry. The private
// portfolio Site reads one route with a shared bearer token and receives balances only. No order or FX route exists.
// Responses are never cached and nothing is logged (no key, token, account or balance).
const relayHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const reply = (value, status = 200) => Response.json(value, { status, headers: relayHeaders });
const sessionKey = "meritz-session";
const encoder = new TextEncoder();

function relayToken(env) {
  const value = typeof env.RELAY_TOKEN === "string" ? env.RELAY_TOKEN.trim() : "";
  return value.length >= 32 ? value : null;
}

// Constant-time comparison through fixed-length digests.
async function sameSecret(presented, expected) {
  const [a, b] = await Promise.all([presented, expected].map(value => crypto.subtle.digest("SHA-256", encoder.encode(value))));
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

// The session is AES-GCM encrypted with a key derived from RELAY_TOKEN, so KV alone cannot reveal the access token,
// and changing RELAY_TOKEN ends every session.
async function sessionCipher(env) {
  const raw = await crypto.subtle.digest("SHA-256", encoder.encode("gsr-relay-session:" + relayToken(env)));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function saveSession(env, session) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sessionCipher(env), encoder.encode(JSON.stringify(session))));
  const ttl = Math.max(60, Math.floor((session.until - Date.now()) / 1000));
  await env.SESSIONS.put(sessionKey, btoa(String.fromCharCode(...iv, ...sealed)), { expirationTtl: ttl });
}
async function loadSession(env) {
  const stored = await env.SESSIONS.get(sessionKey);
  if (!stored) return null;
  try {
    const bytes = Uint8Array.from(atob(stored), char => char.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await sessionCipher(env), bytes.slice(12));
    const session = JSON.parse(new TextDecoder().decode(plain));
    return typeof session?.token === "string" && /^[0-9A-F]{12}$/.test(session.mac) && session.until > Date.now() ? session : null;
  } catch {
    return null;
  }
}
const endSession = env => env.SESSIONS.delete(sessionKey);

// ---- Connect page (owner): passphrase + App Key + Secret, posted only to this origin.
const pageStyle = "body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#182640}"
  + "label{display:block;margin:.7rem 0 .2rem}input{width:100%;padding:.45rem;font:inherit;box-sizing:border-box}"
  + "button{margin-top:1rem;padding:.5rem 1rem;font:inherit}.note{color:#485b76;font-size:.9rem}.box{padding:.7rem;border-radius:.5rem;background:#eef5ff}";
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
function page(message = "", connectedUntil = null) {
  const status = connectedUntil
    ? "연결됨 · " + new Date(connectedUntil).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) + "까지 (한국시간)"
    : "연결 안 됨";
  const html = "<!doctype html><html lang=ko><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
    + "<meta name=robots content='noindex,nofollow'><title>메리츠 조회 연결</title><style>" + pageStyle + "</style></head><body>"
    + "<h1>메리츠 조회 연결</h1><p class=box>" + escapeHtml(status) + "</p>"
    + (message ? "<p><b>" + escapeHtml(message) + "</b></p>" : "")
    + "<form method=post action=/connect autocomplete=off><label>중계 서버 비밀문구<input name=passphrase type=password required></label>"
    + "<label>메리츠 앱키<input name=app_key type=password required></label><label>메리츠 시크릿<input name=app_secret type=password required></label>"
    + "<button>연결</button></form>"
    + "<p class=note>앱키와 시크릿은 메리츠 접근 토큰을 받는 데 한 번만 쓰고 저장하지 않습니다. 연결은 최대 12시간 유지되고, 끝나면 다시 연결합니다. 잔고·외화·주문가능액 조회만 합니다.</p>"
    + "<form method=post action=/disconnect autocomplete=off><label>연결 끊기 (비밀문구)<input name=passphrase type=password required></label><button>연결 끊기</button></form>"
    + "</body></html>";
  // same-origin (not no-referrer) so the browser sends a real Origin on the form post.
  return new Response(html, { headers: { ...relayHeaders, "Referrer-Policy": "same-origin", "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
}

async function form(request, url) {
  // Browsers send Origin "null" under some referrer policies; then rely on Sec-Fetch-Site.
  const origin = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return null;
  if (origin && origin !== "null" && origin !== url.origin) return null;
  if (origin === "null" && site !== "same-origin") return null;
  if (!(request.headers.get("content-type") || "").startsWith("application/x-www-form-urlencoded")) return null;
  const text = await request.text();
  if (text.length > 4096) return null;
  return new URLSearchParams(text);
}

// Optional stored keys (owner decision 2026-12-20): Cloudflare secrets MERITZ_APP_KEY / MERITZ_APP_SECRET let the relay
// connect again by itself when the 12-hour token ends. Without them the owner connects on the page as before.
function storedKeys(env) {
  const key = typeof env.MERITZ_APP_KEY === "string" ? env.MERITZ_APP_KEY.trim() : "";
  const secret = typeof env.MERITZ_APP_SECRET === "string" ? env.MERITZ_APP_SECRET.trim() : "";
  return key && secret ? { key, secret } : null;
}
let autoConnectPending = null;
async function autoConnect(env) {
  const keys = storedKeys(env);
  if (!keys) return null;
  if (!autoConnectPending) autoConnectPending = (async () => {
    const session = await meritzConnect(keys.key, keys.secret);
    await saveSession(env, session);
    return session;
  })().finally(() => { autoConnectPending = null; });
  return autoConnectPending;
}
async function snapshotOnce(session) {
  if (meritzSnapshotPending?.session.token === session.token) return meritzSnapshotPending.promise;
  const promise = meritzSnapshot(session);
  meritzSnapshotPending = { session, promise };
  try { return await promise; }
  finally { if (meritzSnapshotPending?.promise === promise) meritzSnapshotPending = null; }
}

async function relay(request, env) {
  const url = new URL(request.url);
  const expected = relayToken(env);
  if (!expected || !env.SESSIONS) return reply({ status: "error", kind: "relay_config", error: "중계 서버 설정(비밀문구·저장소)이 필요합니다." }, 503);

  if (url.pathname === "/" && request.method === "GET") return page("", (await loadSession(env))?.until);
  if ((url.pathname === "/connect" || url.pathname === "/disconnect") && request.method === "POST") {
    const fields = await form(request, url);
    if (!fields) return page("이 화면에서 보낸 요청만 받습니다.");
    if (!await sameSecret(fields.get("passphrase") || "", expected)) return page("비밀문구가 맞지 않습니다.");
    if (url.pathname === "/disconnect") {
      await endSession(env);
      return page("연결을 끊었습니다.");
    }
    const appKey = (fields.get("app_key") || "").trim(), appSecret = (fields.get("app_secret") || "").trim();
    if (!appKey || !appSecret || appKey.length > 200 || appSecret.length > 200) return page("앱키와 시크릿을 입력하세요.");
    try {
      const session = await meritzConnect(appKey, appSecret);
      await saveSession(env, session);
      return page("연결했습니다.", session.until);
    } catch (error) {
      return page(error instanceof MeritzReadError ? error.message : "연결하지 못했습니다.");
    }
  }

  // ---- Order routes (orders.mjs): their own token rules; writes locked unless ORDER_MODE is "live".
  if (url.pathname.startsWith("/v1/orders/")) return orderRoute(request, env, url, expected);

  // ---- Site route: bearer token, GET only.
  const header = request.headers.get("authorization") || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (url.pathname !== "/v1/snapshot" && url.pathname !== "/v1/status") return reply({ error: "없는 경로입니다." }, 404);
  if (!presented || !await sameSecret(presented, expected)) return reply({ error: "인증이 필요합니다." }, 401);
  if (request.method !== "GET") return reply({ error: "읽기 전용입니다." }, 405);
  try {
    let session = await loadSession(env) ?? await autoConnect(env);
    if (url.pathname === "/v1/status" || !session) return reply({ status: session ? "ready" : "unconfigured", until: session?.until ?? null });
    try { return reply(await snapshotOnce(session)); }
    catch (error) {
      // A token Meritz no longer accepts ends the session; with stored keys, reconnect once and read again.
      if (!(error instanceof MeritzReadError) || error.kind !== "expired") throw error;
      await endSession(env);
      session = await autoConnect(env);
      if (!session) throw error;
      return reply(await snapshotOnce(session));
    }
  } catch (error) {
    const kind = error instanceof MeritzReadError ? error.kind : "format";
    if (kind === "expired") await endSession(env);
    return reply({ status: "error", kind, error: meritzPkgMessages[kind] }, 502);
  }
}

export default {
  async fetch(request, env) {
    try {
      return await relay(request, env);
    } catch {
      return reply({ status: "error", kind: "format", error: "중계 서버 처리 오류" }, 500);
    }
  },
};
