// Meritz Securities Open API for the owner's own account (README.md "Meritz account").
// The App Key is bound to one real account (Meritz has no paper environment), so:
// - reads (balances, holdings, today's orders) need only MERITZ_APP_KEY and MERITZ_APP_SECRET;
// - orders are limit orders only, prepared as a preview first and sent only by a separate owner confirmation of that
//   preview; a preview is single-use, expires, and repeats of the same order are refused for a while;
// - nothing is sent to the market unless MERITZ_ORDER_MODE is exactly "live" (otherwise a dry run is recorded);
// - per-order amount and quantity caps and a daily live-order cap are checked on the server;
// - no key, token or account number is written to logs, D1 or responses. Nothing here runs on a schedule.
const meritzDefaultBase = "https://openapi.imeritz.com:9443";
const meritzTimeoutMs = 10000;
const meritzOkCodes = new Set(["0000", "0001", "5620", "5762", "5766", "5820", "5822"]);
const meritzTokenDead = new Set(["EGW00121", "EGW00123"]);
const meritzResendOk = { domestic: new Set("134679acdfg"), overseas: new Set("13") };
const meritzExchanges = { "0537": "나스닥", "0321": "뉴욕(NYSE)", "0066": "아멕스" };
const previewTtlMs = 3 * 60 * 1000;
const repeatBlockMs = 2 * 60 * 1000;
const unknownBlockMs = 30 * 60 * 1000;
const brokerDefaults = { max_usd: 5000, max_krw: 5000000, max_qty: 1000, max_daily: 20 };
let meritzToken = null; // { value, expires, key } in this isolate's memory only; Meritz returns the same token while valid.

class BrokerError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind;
    Object.assign(this, extra);
  }
}

function brokerConfig(env) {
  const key = typeof env.MERITZ_APP_KEY === "string" ? env.MERITZ_APP_KEY.trim() : "";
  const secret = typeof env.MERITZ_APP_SECRET === "string" ? env.MERITZ_APP_SECRET.trim() : "";
  const cap = (name, fallback) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const base = typeof env.MERITZ_BASE_URL === "string" && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(env.MERITZ_BASE_URL.trim())
    ? env.MERITZ_BASE_URL.trim() : meritzDefaultBase;
  return {
    configured: Boolean(key && secret), key, secret, base,
    live: env.MERITZ_ORDER_MODE === "live",
    limits: { max_usd: cap("MERITZ_MAX_ORDER_USD", brokerDefaults.max_usd), max_krw: cap("MERITZ_MAX_ORDER_KRW", brokerDefaults.max_krw),
      max_qty: cap("MERITZ_MAX_ORDER_QTY", brokerDefaults.max_qty), max_daily: cap("MERITZ_MAX_DAILY_ORDERS", brokerDefaults.max_daily) },
  };
}

// `mac_address` is a required header, but Meritz neither registers nor compares it (FAQ "IP·MAC"); serverless callers
// send one fixed value. This one is derived from the App Key (one-way) so it stays the same across requests.
async function macAddress(config) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("gsr-owner-portfolio:" + config.key)));
  const bytes = [0x02, ...digest.slice(0, 5)]; // locally administered, unicast
  return bytes.map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

async function meritzFetch(env, url, init) {
  try {
    return await (env.MERITZ_FETCH ?? fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(meritzTimeoutMs) });
  } catch (error) {
    throw new BrokerError(error?.name === "TimeoutError" ? "timeout" : "network",
      error?.name === "TimeoutError" ? "메리츠 응답 시간 초과" : "메리츠 서버에 연결하지 못했습니다.");
  }
}

async function meritzJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    // An HTML page here is usually the Meritz web firewall; its content is not shown (it names internal equipment).
    throw new BrokerError("format", "메리츠 응답을 읽지 못했습니다 (HTTP " + response.status + ").");
  }
}

function meritzMessage(body) {
  const main = String(body?.rsp_msg ?? "").trim();
  const sub = String(body?.rsp_sub_msg ?? "").trim();
  return sub && sub !== main ? (main ? main + " — " + sub : sub) : main;
}

async function meritzAccessToken(env, config, renew = false) {
  if (!renew && meritzToken && meritzToken.key === config.key && Date.now() < meritzToken.expires) return meritzToken.value;
  const response = await meritzFetch(env, config.base + "/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "User-Agent": "gsr-owner-portfolio/1" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: config.key, client_secret: config.secret, scope: "login" }).toString(),
  });
  const body = await meritzJson(response);
  if (response.status !== 200 || typeof body?.access_token !== "string") {
    const code = String(body?.rsp_cd ?? body?.error ?? "").slice(0, 20);
    throw new BrokerError("auth", "메리츠 접근 토큰 발급 실패" + (code ? " (" + code + ")" : "") + (meritzMessage(body) ? ": " + meritzMessage(body) : "")
      + ". 앱키·시크릿 값을 확인하세요.");
  }
  // A token issued again while valid is the same token and `expires_in` is not the remaining time, so expires_date
  // (KST) wins when present.
  const fromDate = typeof body.expires_date === "string" ? Date.parse(body.expires_date.replace(" ", "T") + "+09:00") : NaN;
  const expires = Number.isFinite(fromDate) ? fromDate : Date.now() + (Number(body.expires_in) || 3600) * 1000;
  meritzToken = { value: body.access_token, expires: expires - 5 * 60 * 1000, key: config.key };
  return meritzToken.value;
}

async function meritzCall(env, config, method, path, { query, body } = {}, retried = false) {
  const token = await meritzAccessToken(env, config, retried);
  const url = new URL(config.base + path);
  for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined && value !== "") url.searchParams.set(name, value);
  const response = await meritzFetch(env, url.toString(), {
    method,
    headers: { authorization: "Bearer " + token, mac_address: await macAddress(config), "content-type": "application/json; charset=utf-8",
      "User-Agent": "gsr-owner-portfolio/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status >= 300 && response.status < 400) throw new BrokerError("redirect", "메리츠 응답이 다른 주소로 넘어갔습니다.");
  const parsed = await meritzJson(response);
  const code = String(parsed?.rsp_cd ?? "");
  // A rejected token means the gateway refused the request before it reached the account, so one retry is safe.
  if (meritzTokenDead.has(code) && !retried) return meritzCall(env, config, method, path, { query, body }, true);
  return parsed;
}

function rowsOf(body) {
  const data = body?.data;
  return Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
}

function ensureOk(body) {
  const code = String(body?.rsp_cd ?? "");
  if (!meritzOkCodes.has(code)) {
    throw new BrokerError(code === "0760" ? "permission" : "rejected", (code ? "[" + code + "] " : "") + (meritzMessage(body) || "메리츠가 요청을 거절했습니다."));
  }
  return body;
}

// Account-series paging: rsp_cd 5762 means another page; tr_cont_key goes back unchanged as a query value.
async function meritzRows(env, config, path, query = {}) {
  let rows = [];
  let next = null;
  for (let page = 0; page < 5; page += 1) {
    const body = ensureOk(await meritzCall(env, config, "GET", path, { query: next ? { ...query, tr_cont: "1", tr_cont_key: next } : query }));
    rows = rows.concat(rowsOf(body));
    if (String(body.rsp_cd) !== "5762" || typeof body.tr_cont_key !== "string" || !body.tr_cont_key) break;
    next = body.tr_cont_key;
  }
  return rows;
}

const num = value => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(parsed) ? parsed : null;
};
const text = (value, max = 60) => typeof value === "string" || typeof value === "number" ? String(value).trim().slice(0, max) : "";

const brokerSections = {
  overseas_holdings: async (env, config) => (await meritzRows(env, config, "/accounts/v1/me/overseas/holdings")).map(row => ({
    symbol: text(row.ovrs_stck_symb_iscd || row.iscd, 20), name: text(row.isnm, 80), exchange: text(row.ovrs_exch_vndr_idno, 6),
    currency: text(row.crcd, 3), qty: num(row.rmnd_dqty), sellable: num(row.seln_able_dqty), avg_price: num(row.avrg_unpr),
    price: num(row.psnt_prc), value: num(row.frcr_vltn_amt), pnl: num(row.vltn_prls_camt), pnl_pct: num(row.vltn_ert),
  })).filter(row => row.symbol && row.qty),
  overseas_cash: async (env, config) => (await meritzRows(env, config, "/accounts/v1/me/overseas/currencies")).map(row => ({
    currency: text(row.crcd, 3), cash: num(row.frcr_amt), cash_estimated: num(row.estm_frcr_amt), stock_value: num(row.ovrs_stck_vltn_amt),
    fx: num(row.vltn_exrt), value_krw: num(row.excl_wncr_vltn_amt),
  })).filter(row => row.currency),
  overseas_orderable: async (env, config) => (await meritzRows(env, config, "/trading/v1/overseas/orders/estimate")).map(row => ({
    currency: text(row.crcd, 3), orderable: num(row.oder_crnc_oder_able_camt), orderable_krw: num(row.pcur_oder_able_camt), fx: num(row.exrt),
  })).filter(row => row.currency),
  domestic_holdings: async (env, config) => (await meritzRows(env, config, "/accounts/v1/me/holdings", { nthn_rmnd_incu_yn: "N" })).map(row => ({
    symbol: text(row.iscd, 12).replace(/^A/, ""), name: text(row.isnm, 80), qty: num(row.rmnd_qty), avg_price: num(row.byng_unpr),
    price: num(row.psnt_prc), value: num(row.vltn_amt), pnl: num(row.vltn_prls_amt), pnl_pct: num(row.ert),
  })).filter(row => row.symbol && row.qty),
  domestic_cash: async (env, config) => (await meritzRows(env, config, "/accounts/v1/me/deposit")).slice(0, 1).map(row => ({
    cash: num(row.tfam), cash_d2: num(row.d2_aft_tfam), orderable: num(row.oder_able_cash_amt), withdrawable: num(row.drng_able_amt),
  })),
};

const kstDate = (time = Date.now()) => new Date(time + 9 * 3600 * 1000).toISOString().slice(0, 10).replaceAll("-", "");

const orderSections = {
  overseas_today: async (env, config) => (await meritzRows(env, config, "/trading/v1/overseas/orders/today",
    { cntg_cls_code: "0", seln_byov_clcd: "0" })).map(row => ({
    order_no: text(row.oder_no, 20), symbol: text(row.ovrs_stck_symb_iscd || row.iscd, 20), name: text(row.iscd_name, 80),
    side: text(row.seln_byov_clcd, 1) === "1" ? "sell" : "buy", qty: num(row.odqt), price: num(row.ovrs_stck_oder_prc),
    filled: num(row.cntg_qty), unfilled: num(row.ncnt_qty), fill_price: num(row.cntg_crnc_prc), time: text(row.oder_exec_ymdh, 20),
    refused: text(row.ovrs_stck_rfus_reas, 120),
  })).filter(row => row.order_no),
  domestic_today: async (env, config) => (await meritzRows(env, config, "/trading/v1/orders/history",
    { oder_date: kstDate(), deal_cls_code: "0", cntg_cls_code: "0", sort_stnd_code: "1" })).map(row => ({
    order_no: text(row.oder_no, 20), symbol: text(row.iscd, 12).replace(/^A/, ""), name: text(row.kor_issu_abwr_name, 80),
    side: text(row.deal_cls_code, 1) === "1" ? "sell" : "buy", qty: num(row.odqt), price: num(row.oder_unpr),
    filled: num(row.total_cntg_qty), unfilled: num(row.ncnt_qty), fill_price: num(row.cntg_unpr), time: text(row.oder_pros_sta_time, 20),
    refused: "",
  })).filter(row => row.order_no && row.order_no !== "0"),
};

async function runSections(env, config, sections) {
  const out = {};
  for (const [name, read] of Object.entries(sections)) {
    try {
      out[name] = { ok: true, rows: await read(env, config) };
    } catch (error) {
      if (!(error instanceof BrokerError)) throw error;
      out[name] = { ok: false, rows: [], kind: error.kind, error: error.message };
      if (error.kind === "auth") break; // nothing else can work without a token
    }
  }
  return out;
}

function brokerStatus(config) {
  return { configured: config.configured, mode: config.live ? "live" : "dry_run", limits: config.limits };
}

// ---- Orders: preview → confirm (single use) → send.
function orderInput(raw, limits) {
  const market = raw?.market === "kr" ? "kr" : raw?.market === "us" ? "us" : null;
  if (!market) throw new HttpError(400, "시장(미국·한국)을 고르세요.");
  const side = raw.side === "buy" || raw.side === "sell" ? raw.side : null;
  if (!side) throw new HttpError(400, "매수·매도를 고르세요.");
  const symbol = typeof raw.symbol === "string" ? raw.symbol.trim().toUpperCase() : "";
  const qty = Number(raw.qty);
  const price = Number(raw.price);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, "수량은 1 이상의 정수로 입력하세요.");
  if (!Number.isFinite(price) || price <= 0) throw new HttpError(400, "지정가를 입력하세요. 시장가 주문은 받지 않습니다.");
  const order = { market, side, symbol, qty, price, exchange: null, currency: market === "us" ? "USD" : "KRW", warn_ack: raw.warn_ack === true };
  if (market === "us") {
    if (!/^[A-Z][A-Z0-9.\-]{0,11}$/.test(symbol)) throw new HttpError(400, "미국 종목 심볼을 확인하세요 (예: AAPL).");
    if (!Object.hasOwn(meritzExchanges, raw.exchange)) throw new HttpError(400, "거래소를 고르세요.");
    order.exchange = raw.exchange;
    if (!/^\d+(?:\.\d{1,4})?$/.test(String(raw.price).trim())) throw new HttpError(400, "미국 주문 가격은 소수점 4자리까지만 입력할 수 있습니다.");
  } else {
    if (!/^\d{6}$/.test(symbol.replace(/^A/, ""))) throw new HttpError(400, "한국 종목코드 6자리를 입력하세요 (예: 005930).");
    order.symbol = symbol.replace(/^A/, "");
    if (!Number.isInteger(price)) throw new HttpError(400, "한국 주문 가격은 원 단위 정수로 입력하세요.");
  }
  order.amount = Math.round(qty * price * 10000) / 10000;
  const cap = market === "us" ? limits.max_usd : limits.max_krw;
  if (qty > limits.max_qty) throw new HttpError(400, "1건 수량 상한(" + limits.max_qty + "주)을 넘습니다.");
  if (order.amount > cap) throw new HttpError(400, "1건 금액 상한(" + cap.toLocaleString("en-US") + " " + order.currency + ")을 넘습니다.");
  return order;
}

const fingerprint = order => [order.market, order.side, order.symbol, order.exchange ?? "", order.qty, order.price].join("|");

function meritzOrderBody(order) {
  if (order.market === "us") {
    return { path: "/trading/v1/overseas/orders/" + order.side, scheme: "overseas", body: {
      ovrs_stck_symb_iscd: order.symbol, ovrs_exch_vndr_idno: order.exchange, oder_cls_code: "01", oder_cond_cls_code: "0",
      odqt: String(order.qty), ovrs_stck_oder_prc: String(order.price), ...(order.warn_ack ? { warn_cnfr_yn: "Y" } : {}) } };
  }
  return { path: "/trading/v1/orders/" + order.side, scheme: "domestic", body: {
    iscd: "A" + order.symbol, oder_unpr: String(order.price), odqt: String(order.qty), oder_cls_code: "01", oder_cond_cls_code: "0",
    orgl_oder_no: "0", whol_rctf_cncl_yn: "N", warn_cnfr_yn: order.warn_ack ? "Y" : "N", exch_kind_code: "01" } };
}

// Order judgement: the warning code comes before rsp_cd. A non-"0" warn_cls_code was not accepted even with 0001.
function judgeOrder(body, scheme) {
  for (const row of [...rowsOf(body), body]) {
    if (!row || typeof row !== "object" || !("warn_cls_code" in row)) continue;
    const code = String(row.warn_cls_code ?? "").trim();
    if (code && code !== "0") {
      return { status: "warning", code, message: text(row.warn_msg, 300) || "메리츠 경고",
        resend: meritzResendOk[scheme].has(code) };
    }
  }
  const code = String(body?.rsp_cd ?? "");
  const orderNo = text(rowsOf(body)[0]?.oder_no ?? body?.oder_no, 20);
  if (meritzOkCodes.has(code) && orderNo && orderNo !== "0") return { status: "accepted", code, order_no: orderNo, message: meritzMessage(body) };
  if (meritzOkCodes.has(code)) return { status: "unknown", code, message: "접수 응답에 주문번호가 없습니다. 오늘 주문 목록에서 확인하세요." };
  return { status: "rejected", code, message: (code ? "[" + code + "] " : "") + (meritzMessage(body) || "메리츠가 주문을 거절했습니다.") };
}

const orderColumns = "id, created_at, expires_at, market, side, symbol, exchange, qty, price, amount, currency, warn_ack, mode, status, "
  + "result_code, result_message, order_no, sent_at";
const publicOrder = row => row && ({ ...row, warn_ack: row.warn_ack === 1, exchange_name: meritzExchanges[row.exchange] ?? null });

async function brokerOrders(env, config) {
  const { results } = await env.DB.prepare("SELECT " + orderColumns + " FROM broker_orders ORDER BY created_at DESC LIMIT 30").all();
  return results.map(publicOrder);
}

async function previewOrder(request, env, config) {
  if (!config.configured) throw new HttpError(503, "메리츠 앱키 설정이 필요합니다.");
  const order = orderInput(await parseJson(request, 4096), config.limits);
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO broker_orders(id, fingerprint, created_at, expires_at, market, side, symbol, exchange, qty, price, amount, "
    + "currency, warn_ack, mode, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preview')")
    .bind(id, fingerprint(order), now, now + previewTtlMs, order.market, order.side, order.symbol, order.exchange, order.qty, order.price,
      order.amount, order.currency, order.warn_ack ? 1 : 0, config.live ? "live" : "dry_run").run();
  return json({ ...brokerStatus(config), order: publicOrder(await env.DB.prepare("SELECT " + orderColumns + " FROM broker_orders WHERE id = ?").bind(id).first()) });
}

async function finishOrder(env, id, result) {
  await env.DB.prepare("UPDATE broker_orders SET status = ?, result_code = ?, result_message = ?, order_no = ? WHERE id = ?")
    .bind(result.status, result.code ?? null, result.message ?? null, result.order_no ?? null, id).run();
}

async function sendOrder(request, env, config) {
  if (!config.configured) throw new HttpError(503, "메리츠 앱키 설정이 필요합니다.");
  const input = await parseJson(request, 1024);
  if (typeof input?.id !== "string" || input.confirm !== true) throw new HttpError(400, "주문 확인이 필요합니다.");
  const row = await env.DB.prepare("SELECT " + orderColumns + ", fingerprint FROM broker_orders WHERE id = ?").bind(input.id).first();
  if (!row) throw new HttpError(404, "주문 미리보기를 찾을 수 없습니다.");
  const now = Date.now();
  const mode = config.live ? "live" : "dry_run";
  if (row.mode !== mode) throw new HttpError(409, "주문 모드가 바뀌었습니다. 미리보기를 다시 만드세요.");
  // Same order recently sent, or sent with an unknown outcome: refuse until the owner checks today's orders.
  const repeat = await env.DB.prepare("SELECT status FROM broker_orders WHERE fingerprint = ? AND id <> ? AND mode = 'live' AND "
    + "((status IN ('sending', 'accepted') AND sent_at > ?) OR (status = 'unknown' AND sent_at > ?)) LIMIT 1")
    .bind(row.fingerprint, row.id, now - repeatBlockMs, now - unknownBlockMs).first();
  if (repeat && mode === "live") {
    throw new HttpError(409, repeat.status === "unknown"
      ? "같은 주문의 접수 여부를 아직 모릅니다. 오늘 주문 목록을 먼저 확인하세요 (30분 동안 같은 주문을 막습니다)."
      : "같은 주문을 방금 보냈습니다. 중복을 막기 위해 2분 동안 같은 주문을 받지 않습니다.");
  }
  if (mode === "live") {
    const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM broker_orders WHERE mode = 'live' AND sent_at > ?")
      .bind(now - 24 * 3600 * 1000).first();
    if ((today?.n ?? 0) >= config.limits.max_daily) throw new HttpError(429, "24시간 주문 건수 상한(" + config.limits.max_daily + "건)에 도달했습니다.");
  }
  // Single use: only one request can move this preview out of 'preview' before it expires.
  // For live orders the same statement also re-checks repeats, so two confirmations racing each other cannot both pass.
  const claimed = await env.DB.prepare("UPDATE broker_orders SET status = 'sending', sent_at = ? WHERE id = ? AND status = 'preview' AND expires_at > ? "
    + "AND (mode <> 'live' OR NOT EXISTS (SELECT 1 FROM broker_orders o WHERE o.fingerprint = ? AND o.id <> ? AND o.mode = 'live' AND "
    + "((o.status IN ('sending', 'accepted') AND o.sent_at > ?) OR (o.status = 'unknown' AND o.sent_at > ?))))")
    .bind(now, row.id, now, row.fingerprint, row.id, now - repeatBlockMs, now - unknownBlockMs).run();
  if (!claimed?.meta?.changes) {
    throw new HttpError(409, row.status !== "preview" ? "이미 처리한 미리보기입니다."
      : row.expires_at <= now ? "미리보기 유효 시간(3분)이 지났습니다. 다시 만드세요." : "같은 주문이 방금 처리되었습니다. 오늘 주문 목록을 확인하세요.");
  }
  if (mode !== "live") {
    const result = { status: "dry_run", message: "연습 모드라 메리츠로 보내지 않았습니다." };
    await finishOrder(env, row.id, result);
    return json({ ...brokerStatus(config), order: publicOrder(await env.DB.prepare("SELECT " + orderColumns + " FROM broker_orders WHERE id = ?").bind(row.id).first()) });
  }
  const order = { ...row, warn_ack: row.warn_ack === 1 };
  const call = meritzOrderBody(order);
  let result;
  try {
    result = judgeOrder(await meritzCall(env, config, "POST", call.path, { body: call.body }), call.scheme);
  } catch (error) {
    if (!(error instanceof BrokerError)) throw error;
    // Without a response the order number is unknown: it may or may not have been accepted.
    result = error.kind === "auth"
      ? { status: "rejected", code: "AUTH", message: error.message }
      : { status: "unknown", code: error.kind.toUpperCase(), message: error.message + " 접수됐는지 알 수 없습니다. 오늘 주문 목록을 확인하세요." };
  }
  await finishOrder(env, row.id, result);
  return json({ ...brokerStatus(config), resend: result.resend === true,
    order: publicOrder(await env.DB.prepare("SELECT " + orderColumns + " FROM broker_orders WHERE id = ?").bind(row.id).first()) });
}

async function broker(request, env, url) {
  const config = brokerConfig(env);
  const route = url.pathname.slice("/api/broker".length);
  if (request.method === "POST") {
    // State changes only from this Site's own page: JSON body and, when the browser sends it, the same origin.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) throw new HttpError(403, "다른 사이트에서 온 요청은 받지 않습니다.");
    if (!(request.headers.get("content-type") || "").startsWith("application/json")) throw new HttpError(415, "JSON 요청만 받습니다.");
    if (route === "/orders/preview") return previewOrder(request, env, config);
    if (route === "/orders/send") return sendOrder(request, env, config);
    throw new HttpError(405, "허용되지 않은 작업입니다.");
  }
  if (request.method !== "GET") throw new HttpError(405, "허용되지 않은 작업입니다.");
  if (route === "/status") return json(brokerStatus(config));
  if (route === "/account") {
    if (!config.configured) return json({ ...brokerStatus(config), sections: {} });
    return json({ ...brokerStatus(config), fetched_at: new Date().toISOString(), sections: await runSections(env, config, brokerSections) });
  }
  if (route === "/orders") {
    const sections = config.configured ? await runSections(env, config, orderSections) : {};
    return json({ ...brokerStatus(config), fetched_at: new Date().toISOString(), sections, log: await brokerOrders(env, config) });
  }
  throw new HttpError(404, "페이지를 찾을 수 없습니다.");
}
