// Meritz balances for the 내 포트폴리오 panel, read from the owner's separate relay (owner-broker-relay/README.md).
// This Site never holds the Meritz App Key or Secret and never calls Meritz: it holds only the relay address and the
// relay's access token, sends one GET server to server, and passes on a validated read-only snapshot. No order route.
const meritzRelayTimeoutMs = 12000;
const meritzPkgMessages = Object.freeze({
  network: "메리츠 중계 서버에 연결하지 못했습니다.",
  timeout: "메리츠 중계 서버 응답 시간 초과",
  redirect: "메리츠 중계 서버가 다른 주소로 이동을 요청해 중단했습니다.",
  relay_auth: "메리츠 중계 서버가 이 사이트의 접근 토큰을 거부했습니다.",
  relay_config: "메리츠 중계 서버 설정이 끝나지 않았습니다.",
  relay_unconfigured: "메리츠 연결이 없습니다. 중계 서버 화면에서 앱키로 연결하세요 (최대 12시간 유지).",
  expired: "메리츠 연결 세션이 끝났습니다. 중계 서버 화면에서 다시 연결하세요.",
  auth: "메리츠 인증이 거부되었습니다. 중계 서버에서 다시 연결하세요.",
  device: "메리츠가 호출 단말 정보를 승인하지 않았습니다.",
  format: "메리츠 응답이 불완전해 잔고를 갱신하지 않았습니다.",
  denied: "메리츠가 잔고 조회 요청을 거부했습니다.",
  limit: "메리츠 조회 한도에 도달했습니다. 잠시 뒤 다시 시도하세요.",
});
class MeritzReadError extends Error {
  constructor(kind) { super(meritzPkgMessages[kind] ?? meritzPkgMessages.format); this.kind = Object.hasOwn(meritzPkgMessages, kind) ? kind : "format"; }
}
function meritzRelayBase(env) {
  const base = typeof env.MERITZ_RELAY_URL === "string" ? env.MERITZ_RELAY_URL.trim().replace(/\/+$/, "") : "";
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base) ? base : null;
}
function meritzConfiguration(env) {
  return Boolean(meritzRelayBase(env)) && typeof env.MERITZ_RELAY_TOKEN === "string" && env.MERITZ_RELAY_TOKEN.trim().length >= 32;
}
const meritzText = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
const meritzNum = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const meritzCurrency = value => {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) throw new MeritzReadError("format");
  return value;
};
// Only the fields the panel shows, with types checked; anything else in the relay reply is dropped.
function meritzClean(body) {
  if (!body || body.status !== "ok" || !Array.isArray(body.holdings) || !Array.isArray(body.currencies) || !Array.isArray(body.buying_power)
    || body.holdings.length > 2000 || body.currencies.length > 50 || body.buying_power.length > 50) throw new MeritzReadError("format");
  const holdings = body.holdings.map(x => {
    const code = meritzText(x?.code, 40), qty = meritzNum(x?.qty);
    if (!code || qty === null) throw new MeritzReadError("format");
    return { code, symbol: meritzText(x.symbol, 40) || code, market: meritzText(x.market, 6), kind: meritzText(x.kind, 40), qty,
      currency: meritzCurrency(x.currency), average: meritzNum(x.average), last: meritzNum(x.last), value: meritzNum(x.value) };
  });
  const currencies = body.currencies.map(x => ({ currency: meritzCurrency(x?.currency), cash: meritzNum(x.cash), estimated: meritzNum(x.estimated) }));
  const buyingPower = body.buying_power.map(x => ({ currency: meritzCurrency(x?.currency), amount: meritzNum(x.amount) }));
  if (currencies.some(x => x.cash === null) || buyingPower.some(x => x.amount === null)) throw new MeritzReadError("format");
  const fetched = typeof body.fetched_at === "string" && !Number.isNaN(Date.parse(body.fetched_at)) ? body.fetched_at : new Date().toISOString();
  return { status: "ok", fetched_at: fetched, holdings, currencies, buying_power: buyingPower };
}
async function meritzSnapshot(env) {
  let res;
  try {
    res = await (env.MERITZ_RELAY_FETCH ?? fetch)(meritzRelayBase(env) + "/v1/snapshot", {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(meritzRelayTimeoutMs),
      headers: { Authorization: "Bearer " + env.MERITZ_RELAY_TOKEN.trim(), "User-Agent": "gsr-owner-portfolio/1" },
    });
  } catch (error) {
    throw new MeritzReadError(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network");
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw new MeritzReadError("redirect");
  }
  if (res.status === 401) { await res.body?.cancel().catch(() => {}); throw new MeritzReadError("relay_auth"); }
  let body;
  try { body = await res.json(); } catch { throw new MeritzReadError(res.status >= 500 ? "network" : "format"); }
  if (res.status === 503 && body?.kind === "relay_config") throw new MeritzReadError("relay_config");
  if (body?.status === "unconfigured") throw new MeritzReadError("relay_unconfigured");
  if (body?.status === "error") throw new MeritzReadError(typeof body.kind === "string" && !body.kind.startsWith("relay") ? body.kind : "format");
  if (!res.ok) throw new MeritzReadError("format");
  return meritzClean(body);
}
async function meritzHandler(request, env, summaryOnly) {
  if (request.method !== "GET") return json({ error: "읽기 전용입니다." }, 405);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site") return json({ error: "사이트 안에서만 조회할 수 있습니다." }, 403);
  const enabled = meritzConfiguration(env);
  if (summaryOnly || !enabled) return json({ status: enabled ? "ready" : "unconfigured" });
  try {
    return json(await meritzSnapshot(env));
  } catch (error) {
    const failure = error instanceof MeritzReadError ? error : new MeritzReadError("format");
    // Diagnostics only: the kind. Never the token, the relay reply or balances.
    console.warn("Meritz relay read failed", JSON.stringify({ kind: failure.kind }));
    return json({ status: "error", kind: failure.kind, error: failure.message }, 502);
  }
}
