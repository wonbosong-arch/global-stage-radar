// Owner's Meritz relay (README.md): the only place that holds the Meritz App Key and Secret. It answers one
// read-only route for the private portfolio Site, server to server, with a shared bearer token. No order route
// exists. Responses are never cached and nothing is logged (no key, token, account or balance).
const relayHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const reply = (value, status = 200) => Response.json(value, { status, headers: relayHeaders });

// Constant-time comparison of the presented token with RELAY_TOKEN (at least 32 characters, or the relay refuses all).
async function tokenMatches(presented, expected) {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([presented, expected].map(value => crypto.subtle.digest("SHA-256", encoder.encode(value))));
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

async function relay(request, env) {
  const url = new URL(request.url);
  const expected = typeof env.RELAY_TOKEN === "string" ? env.RELAY_TOKEN.trim() : "";
  if (expected.length < 32) return reply({ status: "error", kind: "relay_config", error: "중계 서버 접근 토큰 설정이 필요합니다." }, 503);
  const header = request.headers.get("authorization") || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!presented || !await tokenMatches(presented, expected)) return reply({ error: "인증이 필요합니다." }, 401);
  if (url.pathname !== "/v1/snapshot" && url.pathname !== "/v1/status") return reply({ error: "없는 경로입니다." }, 404);
  if (request.method !== "GET") return reply({ error: "읽기 전용입니다." }, 405);
  const configured = meritzConfiguration(env);
  if (url.pathname === "/v1/status" || !configured) return reply({ status: configured ? "ready" : "unconfigured" });
  try {
    if (meritzSnapshotPending?.env === env) return reply(await meritzSnapshotPending.promise);
    const promise = meritzSnapshot(env);
    meritzSnapshotPending = { env, promise };
    try { return reply(await promise); }
    finally { if (meritzSnapshotPending?.promise === promise) meritzSnapshotPending = null; }
  } catch (error) {
    const kind = error instanceof MeritzReadError ? error.kind : "format";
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
