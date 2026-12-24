// Meritz read adapter, moved from owner-portfolio-site (#436) into the owner's separate relay (README.md). It never
// stores the App Key or Secret: they are used once per connect and the session keeps only the access token.
// Only the broker's documented token exchange and four inquiry routes are wired: no order, amend, cancel or FX route.
const MERITZ = "https://openapi.imeritz.com:9443";
const meritzQueries = Object.freeze({
  holdings: "/accounts/v1/me/overseas/holdings",
  cash: "/accounts/v1/me/overseas/currencies",
  deposit: "/accounts/v1/me/deposit",
  buying: "/trading/v1/overseas/orders/estimate",
});
const meritzPkgMessages = Object.freeze({
  network: "메리츠 서버에 연결하지 못했습니다.",
  redirect: "메리츠 서버가 다른 주소로 이동을 요청해 중단했습니다.",
  auth: "메리츠 인증이 거부되었습니다. 앱키와 시크릿을 확인하세요.",
  device: "메리츠가 호출 단말 정보를 승인하지 않았습니다.",
  format: "메리츠 응답이 불완전해 잔고를 갱신하지 않았습니다.",
  denied: "메리츠가 잔고 조회 요청을 거부했습니다.",
  deposit_denied: "메리츠가 원화 예수금 조회를 거부했습니다.",
  limit: "메리츠 조회 한도에 도달했습니다. 잠시 뒤 다시 시도하세요.",
  expired: "메리츠 연결 세션이 끝났습니다. 중계 서버 화면에서 다시 연결하세요.",
});
let meritzSnapshotPending = null;
class MeritzReadError extends Error {
  constructor(kind) { super(meritzPkgMessages[kind]); this.kind = kind; }
}
// `mac_address` is required on every call, but Meritz neither registers nor compares it (Meritz Open API FAQ, "IP·MAC");
// serverless callers send a fixed value. This one is derived one-way from the App Key at connect time.
async function meritzDeviceMac(appKey) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("gsr-owner-portfolio:" + appKey)));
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
// Connect: the App Key and Secret are used once for the token exchange and then dropped; only the access token (valid
// up to 12 hours), its expiry and the derived device header are kept as the session.
async function meritzConnect(appKey, appSecret) {
  const { body, ok, status } = await meritzFetch("/oauth2/token", {
    method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({grant_type:"client_credentials",client_id:appKey,client_secret:appSecret,scope:"login"}),
  });
  if (status === 429 || body.rsp_cd === "EGW00200") throw new MeritzReadError("limit");
  const expires = Number(body.expires_in);
  if (!ok || typeof body.access_token !== "string" || !/^[\x21-\x7E]{1,4000}$/.test(body.access_token) ||
      !(expires > 0 && Number.isFinite(expires))) throw new MeritzReadError("auth");
  return { token: body.access_token, until: Date.now() + Math.min(expires - 60, 12 * 3600) * 1000, mac: await meritzDeviceMac(appKey) };
}
async function meritzRead(session, route, query) {
  const path = meritzQueries[route] + (query ? "?" + new URLSearchParams(query) : "");
  const {body, status, ok} = await meritzFetch(path, {method:"GET",headers:{
    authorization:"Bearer " + session.token, mac_address:session.mac,
  }});
  const code = body.rsp_cd;
  // An expired or revoked token ends the session; the owner connects again.
  if (code === "EGW00123" || code === "EGW00121") throw new MeritzReadError("expired");
  if (code === "IGW50024") throw new MeritzReadError("device");
  if (status === 429 || code === "EGW00200") throw new MeritzReadError("limit");
  const finished = code === "0000" || code === "5766" || code === "5820" || (route === "holdings" && code === "5762");
  if (!finished) throw new MeritzReadError(route === "deposit" ? "deposit_denied" : "denied");
  // Some business responses use non-2xx; a recognized inquiry code and valid data are required.
  // The won deposit answers with one object; the other inquiries with a list.
  const single = route === "deposit";
  const data = body.data ?? (code === "5820" && !single ? [] : null);
  const shaped = single ? data !== null && typeof data === "object" && !Array.isArray(data) : Array.isArray(data);
  if (!shaped || (!ok && code !== "5820")) throw new MeritzReadError("format");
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
async function meritzSnapshot(session) {
  const rows = [], visited = new Set();
  let query = null;
  for (let i=0;;i++) {
    if (i >= 30) throw new MeritzReadError("format");
    const page = await meritzRead(session, "holdings", query);
    rows.push(...page.data);
    if (!page.more) break;
    if (visited.has(page.key) || !page.data.length) throw new MeritzReadError("format");
    visited.add(page.key);
    query = {tr_cont:"1",tr_cont_key:page.key};
  }
  const cash = await meritzRead(session, "cash");
  const buying = await meritzRead(session, "buying", {intg_marg_iqry_yn:"N"});
  const deposit = (await meritzRead(session, "deposit")).data;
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
  // `estimated` here is the broker's second statement of the same estimate; the Site only compares the two.
  const buyingPower = buying.data.map(x=>({currency:meritzCurrency(x),amount:meritzNumber(x.oder_crnc_oder_able_camt),
    estimated:meritzNumber(x.frcr_amt)}));
  // Won cash is not in the foreign-currency list: current deposit and the D+2 deposit (unsettled trades included).
  // A missing figure stays null, never zero and never an orderable amount.
  const krwDeposit = {cash:meritzNumber(deposit.tfam), estimated:meritzNumber(deposit.d2_aft_tfam),
    cross_margin:[deposit.ovrs_othr_crnc_marg, deposit.dmst_othr_crnc_marg].some(value => meritzNumber(value) > 0)};
  for (const list of [currencies,buyingPower]) {
    if (new Set(list.map(x=>x.currency)).size !== list.length) throw new MeritzReadError("format");
  }
  if (currencies.some(x=>x.cash === null) || buyingPower.some(x=>x.amount === null)) throw new MeritzReadError("format");
  return {status:"ok", fetched_at:new Date().toISOString(), holdings, currencies, krw_deposit:krwDeposit, buying_power:buyingPower};
}
