// The browser cannot choose a broker host, route, authorization header, or order.
// Only the broker's documented token exchange and three inquiry routes are wired.
const MERITZ = "https://openapi.imeritz.com:9443";
const meritzQueries = Object.freeze({
  holdings: "/accounts/v1/me/overseas/holdings",
  cash: "/accounts/v1/me/overseas/currencies",
  buying: "/trading/v1/overseas/orders/estimate",
});
const meritzPkgMessages = Object.freeze({
  network: "메리츠 서버에 연결하지 못했습니다.",
  redirect: "메리츠 서버가 다른 주소로 이동을 요청해 중단했습니다.",
  auth: "메리츠 인증이 거부되었습니다. 서버에 등록한 키와 단말 설정을 확인하세요.",
  device: "메리츠가 호출 단말 정보를 승인하지 않았습니다.",
  format: "메리츠 응답이 불완전해 잔고를 갱신하지 않았습니다.",
  denied: "메리츠가 잔고 조회 요청을 거부했습니다.",
  limit: "메리츠 조회 한도에 도달했습니다. 잠시 뒤 다시 시도하세요.",
});
let meritzToken = null;
let meritzTokenPending = null;
let meritzSnapshotPending = null;
class MeritzReadError extends Error {
  constructor(kind) { super(meritzPkgMessages[kind]); this.kind = kind; }
}
function meritzConfiguration(env) {
  return env.MERITZ_READ_ENABLED === "true" && typeof env.MERITZ_APP_KEY === "string" &&
    !!env.MERITZ_APP_KEY.trim() && typeof env.MERITZ_APP_SECRET === "string" &&
    !!env.MERITZ_APP_SECRET.trim() && (env.MERITZ_DEVICE_MAC === undefined || env.MERITZ_DEVICE_MAC === "" ||
    /^[0-9A-F]{12}$/.test(env.MERITZ_DEVICE_MAC));
}
// `mac_address` is required on every call, but Meritz neither registers nor compares it (Meritz Open API FAQ, "IP·MAC");
// serverless callers send a fixed value. MERITZ_DEVICE_MAC is optional; without it a fixed value derived one-way from
// the App Key is used, so no extra setting is needed.
async function meritzDeviceMac(env) {
  if (/^[0-9A-F]{12}$/.test(env.MERITZ_DEVICE_MAC ?? "")) return env.MERITZ_DEVICE_MAC;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("gsr-owner-portfolio:" + env.MERITZ_APP_KEY.trim())));
  return [0x02, ...digest.slice(0, 5)].map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}
async function meritzFetch(path, options) {
  let res;
  // The Meritz web firewall blocks requests without a User-Agent (FAQ); Workers send none by default.
  try { res = await fetch(MERITZ + path, { ...options, headers:{ ...options.headers, "User-Agent":"gsr-owner-portfolio/1" },
    redirect:"manual", signal:AbortSignal.timeout(7000) }); }
  catch { throw new MeritzReadError("network"); }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {}); throw new MeritzReadError("redirect");
  }
  let body;
  try { body = await res.json(); }
  catch { throw new MeritzReadError(res.status === 429 ? "limit" : res.status >= 500 ? "network" : "format"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new MeritzReadError("format");
  return { body, status:res.status, ok:res.ok };
}
async function meritzAuth(env) {
  if (meritzToken?.env === env && meritzToken.until > Date.now()) return meritzToken.value;
  if (meritzTokenPending?.env === env) return meritzTokenPending.promise;
  const promise = (async () => {
    const { body, ok, status } = await meritzFetch("/oauth2/token", {
      method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({grant_type:"client_credentials",client_id:env.MERITZ_APP_KEY,client_secret:env.MERITZ_APP_SECRET,scope:"login"}),
    });
    if (status === 429 || body.rsp_cd === "EGW00200") throw new MeritzReadError("limit");
    const expires = Number(body.expires_in);
    if (!ok || typeof body.access_token !== "string" || !/^[\x21-\x7E]{1,4000}$/.test(body.access_token) ||
        !(expires > 0 && Number.isFinite(expires))) throw new MeritzReadError("auth");
    meritzToken = {env, value:body.access_token, until:Date.now()+Math.min(expires-15, 86400)*1000};
    return meritzToken.value;
  })();
  meritzTokenPending = {env,promise};
  try { return await promise; }
  finally { if (meritzTokenPending?.promise === promise) meritzTokenPending = null; }
}
async function meritzRead(env, route, query, retry = true) {
  const token = await meritzAuth(env);
  const path = meritzQueries[route] + (query ? "?" + new URLSearchParams(query) : "");
  const {body, status, ok} = await meritzFetch(path, {method:"GET",headers:{
    authorization:"Bearer " + token, mac_address:await meritzDeviceMac(env),
  }});
  const code = body.rsp_cd;
  if (code === "EGW00123" || code === "EGW00121") {
    if (meritzToken?.value === token) meritzToken = null;
    if (retry) return meritzRead(env, route, query, false);
    throw new MeritzReadError("auth");
  }
  if (code === "IGW50024") throw new MeritzReadError("device");
  if (status === 429 || code === "EGW00200") throw new MeritzReadError("limit");
  const finished = code === "0000" || code === "5766" || code === "5820" || (route === "holdings" && code === "5762");
  if (!finished) throw new MeritzReadError("denied");
  // Some business responses use non-2xx; a recognized inquiry code and valid data are required.
  const data = body.data ?? (code === "5820" ? [] : null);
  if (!Array.isArray(data) || (!ok && code !== "5820")) throw new MeritzReadError("format");
  const more = String(body.tr_cont ?? "0") === "1";
  if ((more || code === "5762") && (!more || route !== "holdings" || typeof body.tr_cont_key !== "string" || !body.tr_cont_key.trim()))
    throw new MeritzReadError("format");
  return {data, more, key:body.tr_cont_key};
}
function meritzCurrency(x) {
  if (!x || typeof x.crcd !== "string" || !/^[A-Z]{3}$/.test(x.crcd)) throw new MeritzReadError("format");
  return x.crcd;
}
function meritzNumber(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && !/^-?\d+(\.\d+)?$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
async function meritzSnapshot(env) {
  const rows = [], visited = new Set();
  let query = null;
  for (let i=0;;i++) {
    if (i >= 30) throw new MeritzReadError("format");
    const page = await meritzRead(env, "holdings", query);
    rows.push(...page.data);
    if (!page.more) break;
    if (visited.has(page.key) || !page.data.length) throw new MeritzReadError("format");
    visited.add(page.key);
    query = {tr_cont:"1",tr_cont_key:page.key};
  }
  const cash = await meritzRead(env, "cash");
  const buying = await meritzRead(env, "buying", {intg_marg_iqry_yn:"N"});
  const holdings = rows.map(x => {
    const currency = meritzCurrency(x), code = typeof x.iscd === "string" ? x.iscd.trim() : "";
    const qty = meritzNumber(x.rmnd_dqty);
    if (!code || qty === null) throw new MeritzReadError("format");
    const last = meritzNumber(x.psnt_prc);
    return {code, symbol:typeof x.ovrs_stck_symb_iscd === "string" ? x.ovrs_stck_symb_iscd.trim() || code : code,
      market:typeof x.ovrs_exch_vndr_idno === "string" ? x.ovrs_exch_vndr_idno : "",
      kind:typeof x.prod_cls_name === "string" ? x.prod_cls_name : "", qty, currency, average:meritzNumber(x.avrg_unpr),
      last:last > 0 ? last : null, value:last > 0 ? meritzNumber(x.frcr_vltn_amt) : null};
  });
  const currencies = cash.data.map(x=>({currency:meritzCurrency(x),cash:meritzNumber(x.frcr_amt),
    estimated:meritzNumber(x.estm_frcr_amt)}));
  const buyingPower = buying.data.map(x=>({currency:meritzCurrency(x),amount:meritzNumber(x.oder_crnc_oder_able_camt)}));
  for (const list of [currencies,buyingPower]) {
    if (new Set(list.map(x=>x.currency)).size !== list.length) throw new MeritzReadError("format");
  }
  if (currencies.some(x=>x.cash === null) || buyingPower.some(x=>x.amount === null)) throw new MeritzReadError("format");
  return {status:"ok", fetched_at:new Date().toISOString(), holdings, currencies, buying_power:buyingPower};
}
async function meritzHandler(request, env, summaryOnly) {
  if (request.method !== "GET") return json({error:"읽기 전용입니다."},405);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site") return json({error:"사이트 안에서만 조회할 수 있습니다."},403);
  const enabled = meritzConfiguration(env);
  if (summaryOnly || !enabled) return json({status:enabled?"ready":"unconfigured"});
  try {
    if (meritzSnapshotPending?.env === env) return json(await meritzSnapshotPending.promise);
    const promise = meritzSnapshot(env);
    meritzSnapshotPending = {env,promise};
    try { return json(await promise); }
    finally { if (meritzSnapshotPending?.promise === promise) meritzSnapshotPending = null; }
  } catch (error) {
    if (error instanceof MeritzReadError) return json({status:"error",kind:error.kind,error:error.message},502);
    return json({status:"error",kind:"format",error:meritzPkgMessages.format},502);
  }
}
