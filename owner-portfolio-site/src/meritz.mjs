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
  deposit_denied: "메리츠가 원화 예수금 조회를 거부했습니다.",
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
  let currencies = body.currencies.map(x => ({ currency: meritzCurrency(x?.currency), cash: meritzNum(x.cash), estimated: meritzNum(x.estimated) }));
  const buyingPower = body.buying_power.map(x => ({ currency: meritzCurrency(x?.currency), amount: meritzNum(x.amount), estimated: meritzNum(x.estimated) }));
  if (currencies.some(x => x.cash === null) || buyingPower.some(x => x.amount === null)) throw new MeritzReadError("format");
  // The won deposit is the only source of won cash, so a won row in the foreign list is never added on top of it.
  const krw = body.krw_deposit && typeof body.krw_deposit === "object" ? body.krw_deposit : null;
  if (krw) currencies = [...currencies.filter(x => x.currency !== "KRW"), { currency: "KRW", cash: meritzNum(krw.cash), estimated: meritzNum(krw.estimated) }];
  // A currency seen only in the orderable-amount inquiry is missing from the balance unless its estimate is a stated zero.
  const listed = new Set(currencies.map(x => x.currency));
  for (const x of buyingPower) if (x.currency !== "KRW" && !listed.has(x.currency) && x.estimated !== 0)
    currencies.push({ currency: x.currency, cash: null, estimated: null });
  const fetched = typeof body.fetched_at === "string" && !Number.isNaN(Date.parse(body.fetched_at)) ? body.fetched_at : new Date().toISOString();
  // A relay from before the won deposit sends none: won cash is then unknown, not zero.
  return { status: "ok", fetched_at: fetched, holdings, currencies, buying_power: buyingPower,
    krw_missing: !currencies.some(x => x.currency === "KRW"), cross_margin: krw?.cross_margin === true };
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
// ---- USD valuation with automatic FX (owner request 2026-12-21). Source: ECB euro foreign exchange reference rates,
// published once per TARGET business day around 16:00 CET, read as USD crosses through Frankfurter's ECB provider route.
// Only currency codes are sent; never account data, quantities or amounts. No manual rate is read or accepted.
const meritzFxSource = Object.freeze({ name: "ECB 일별 기준환율", via: "Frankfurter", kind: "daily",
  url: "https://api.frankfurter.dev/v2/providers/ecb/rates" });
const meritzFxTimeoutMs = 8000;
async function meritzFxFetch(env, codes) {
  const url = meritzFxSource.url + "?base=USD&quotes=" + codes.join(",");
  let res;
  try {
    res = await (env.MERITZ_FX_FETCH ?? fetch)(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(meritzFxTimeoutMs),
      headers: { Accept: "application/json", "User-Agent": "gsr-owner-portfolio/1" } });
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" || error?.name === "AbortError" ? "환율 조회 시간 초과" : "환율 출처에 연결하지 못했습니다.");
  }
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error("환율 출처 응답 " + res.status); }
  let body;
  try { body = await res.json(); } catch { throw new Error("환율 응답 형식 오류"); }
  if (!Array.isArray(body)) throw new Error("환율 응답 형식 오류");
  const rates = new Map();
  for (const row of body) {
    if (row?.base !== "USD" || !codes.includes(row.quote) || !(typeof row.rate === "number" && Number.isFinite(row.rate) && row.rate > 0)
      || typeof row.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new Error("환율 응답 형식 오류");
    rates.set(row.quote, { rate: row.rate, date: row.date });
  }
  return rates;
}
// Fresh rates where available; otherwise the last automatic rate for that currency, marked stale; otherwise missing.
async function meritzFx(env, codes) {
  const now = new Date().toISOString();
  let cache = {};
  try {
    const row = env.DB ? await env.DB.prepare("SELECT body FROM meritz_fx_cache WHERE id = 1").first() : null;
    if (row?.body) cache = JSON.parse(row.body) ?? {};
  } catch { cache = {}; }
  let fresh = new Map(), error = null;
  if (codes.length) {
    try { fresh = await meritzFxFetch(env, codes); }
    catch (failure) { error = failure.message; }
  }
  if (fresh.size) {
    for (const [code, value] of fresh) cache[code] = { ...value, fetched_at: now };
    try {
      if (env.DB) await env.DB.prepare("INSERT INTO meritz_fx_cache(id, body, updated_at) VALUES (1, ?, ?) "
        + "ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at").bind(JSON.stringify(cache), now).run();
    } catch { /* the cache is a fallback only */ }
  }
  const rates = [];
  for (const code of codes) {
    const live = fresh.get(code), old = cache[code];
    if (live) rates.push({ currency: code, rate: live.rate, date: live.date, fetched_at: now, stale: false });
    else if (old && typeof old.rate === "number" && old.rate > 0) rates.push({ currency: code, rate: old.rate, date: old.date, fetched_at: old.fetched_at, stale: true });
  }
  return { source: meritzFxSource.name, via: meritzFxSource.via, kind: meritzFxSource.kind, url: meritzFxSource.url,
    fetched_at: codes.length ? now : null, error, rates, missing: codes.filter(code => !rates.some(rate => rate.currency === code)) };
}
const meritzRound = value => Math.round(value * 100) / 100;
// Totals: estimated cash (all currencies, unsettled trades included, the same basis as the holdings) + holdings
// valuation, each converted to USD. Current cash and orderable amounts are reference only and never added. Anything
// without an estimate, a usable rate or a valuation is excluded and listed, never zero or replaced by another figure.
function meritzUsd(snapshot, fx) {
  const rate = new Map(fx.rates.map(x => [x.currency, x.rate]));
  const toUsd = (amount, code) => amount === 0 ? 0 : code === "USD" ? amount : rate.has(code) ? amount / rate.get(code) : null;
  const excludedCurrencies = new Set(), excludedHoldings = [], unknownCash = new Set(snapshot.krw_missing ? ["KRW"] : []);
  let cash = 0, stocks = 0;
  const currencies = snapshot.currencies.map(x => {
    const usd = x.estimated === null ? null : toUsd(x.estimated, x.currency);
    if (x.estimated === null) unknownCash.add(x.currency);
    else if (usd === null) excludedCurrencies.add(x.currency);
    else cash += usd;
    return { ...x, cash_usd: usd === null ? null : meritzRound(usd) };
  });
  const holdings = snapshot.holdings.map(x => {
    const usd = x.value === null ? null : toUsd(x.value, x.currency);
    if (x.value === null) excludedHoldings.push({ code: x.code, currency: x.currency, reason: "평가액 없음" });
    else if (usd === null) { excludedHoldings.push({ code: x.code, currency: x.currency, reason: x.currency + " 환율 없음" }); excludedCurrencies.add(x.currency); }
    else stocks += usd;
    return { ...x, value_usd: usd === null ? null : meritzRound(usd) };
  });
  holdings.sort((a, b) => (b.value_usd ?? -Infinity) - (a.value_usd ?? -Infinity) || a.code.localeCompare(b.code));
  // The two broker statements of one estimate should agree; a difference is named, not resolved by guessing.
  const estimates = new Map(snapshot.currencies.map(x => [x.currency, x.estimated]));
  // Won is left out: its only source is the won deposit.
  const mismatched = snapshot.buying_power.filter(x => x.currency !== "KRW" && typeof x.estimated === "number" && typeof estimates.get(x.currency) === "number"
    && Math.abs(x.estimated - estimates.get(x.currency)) >= 1).map(x => x.currency);
  return { ...snapshot, currencies, holdings, fx, mismatched, usd: { cash: meritzRound(cash), holdings: meritzRound(stocks), total: meritzRound(cash + stocks),
    partial: excludedCurrencies.size > 0 || excludedHoldings.length > 0 || unknownCash.size > 0, unverified: mismatched.length > 0 || snapshot.cross_margin === true, unknown_cash: [...unknownCash].sort(), excluded_currencies: [...excludedCurrencies].sort(), excluded_holdings: excludedHoldings } };
}
function meritzFxNeeds(snapshot) {
  const codes = new Set();
  for (const x of snapshot.currencies) if (x.estimated !== null && x.estimated !== 0) codes.add(x.currency);
  for (const x of snapshot.holdings) if (x.value !== null && x.value !== 0) codes.add(x.currency);
  codes.delete("USD");
  return [...codes].sort();
}

async function meritzHandler(request, env, summaryOnly) {
  if (request.method !== "GET") return json({ error: "읽기 전용입니다." }, 405);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site") return json({ error: "사이트 안에서만 조회할 수 있습니다." }, 403);
  const enabled = meritzConfiguration(env);
  if (summaryOnly || !enabled) return json({ status: enabled ? "ready" : "unconfigured" });
  try {
    const snapshot = await meritzSnapshot(env);
    return json(meritzUsd(snapshot, await meritzFx(env, meritzFxNeeds(snapshot))));
  } catch (error) {
    const failure = error instanceof MeritzReadError ? error : new MeritzReadError("format");
    // Diagnostics only: the kind. Never the token, the relay reply or balances.
    console.warn("Meritz relay read failed", JSON.stringify({ kind: failure.kind }));
    return json({ status: "error", kind: failure.kind, error: failure.message }, 502);
  }
}
