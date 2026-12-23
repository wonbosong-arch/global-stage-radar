// Order routes (PR #438 contracts, owner request 2026-12-22). Locked by default: a write happens only when the Worker has
// ORDER_MODE="live" and the caller presents ORDER_TOKEN, a secret separate from the read token. One POST from the owner's
// Site is at most one Meritz write; nothing here retries, schedules or repeats it. Reads and checks use the read token.
const orderMarkets = Object.freeze({ NYSE: { code: "0321", quote: "NY" }, NASDAQ: { code: "0537", quote: "OQ" }, AMEX: { code: "0066", quote: "AX" } });
const orderPriceBand = 0.1;
// Newest one-minute trade must be this recent: older means delayed data or no trading, and nothing is sent.
const orderQuoteMaxAgeSeconds = 180;
const orderMaxQty = env => { const n = Number(env.ORDER_MAX_QTY); return Number.isSafeInteger(n) && n > 0 ? n : 1000; };
const orderNow = env => typeof env.RELAY_CLOCK === "function" ? env.RELAY_CLOCK() : Date.now();
function orderInSession(at) {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", weekday: "short",
    hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(at)).map(x => [x.type, x.value]));
  const minutes = Number(part.hour) * 60 + Number(part.minute);
  return !["Sat", "Sun"].includes(part.weekday) && minutes >= 570 && minutes < 960;
}
// Regular-session code, New York hours, and inside the broker's own open and close (Korea HHMM), which covers an early
// close the broker reports. A missing or unreadable value refuses.
async function orderMarketReasons(session, env, info) {
  const hours = await orderGet(session, "/reference/v1/overseas/market-hours", { ovrs_stck_mrkt_tr_cls_code: "01" }, ["0000", "5766"]);
  info.marketState = String(hours.data?.ovrs_mkop_cls_code ?? "");
  // Raw broker values (Korea HHMM), returned so they can be compared with the real session.
  info.marketBegins = String(hours.data?.mrkt_begn_time ?? "");
  info.marketEnds = String(hours.data?.mrkt_fin_time ?? "");
  const reasons = [], now = orderNow(env);
  if (info.marketState !== "004") reasons.push("메리츠 장 상태가 정규장(004)이 아닙니다 (상태 " + (info.marketState || "없음") + ").");
  if (!orderInSession(now)) reasons.push("뉴욕 정규장 시간(09:30~16:00)이 아닙니다.");
  const minute = value => {
    const t = /^([01]\d|2[0-3])([0-5]\d)$/.exec(String(value ?? ""));
    return t && value !== "0000" ? Number(t[1]) * 60 + Number(t[2]) : null;
  };
  const begin = minute(hours.data?.mrkt_begn_time), end = minute(hours.data?.mrkt_fin_time);
  const korea = Math.floor((now + 9 * 3600000) / 60000) % 1440;
  if (begin === null || end === null) reasons.push("메리츠 장 시작·마감 시각을 확인하지 못했습니다.");
  else if ((korea - begin + 1440) % 1440 >= (end - begin + 1440) % 1440) reasons.push("메리츠 기준 장 시간이 아닙니다 (조기 폐장 포함).");
  return reasons;
}
async function orderQuoteReasons(session, env, intent, market, symbol, info) {
  const quote = await orderQuote(session, env, market, symbol);
  if (!quote) return ["현재가와 시세 시각을 확인하지 못했습니다. 티커와 거래소를 확인하세요."];
  Object.assign(info, { price: quote.price, quoteAt: new Date(quote.at).toISOString(), quoteAgeSeconds: quote.age });
  if (quote.age > orderQuoteMaxAgeSeconds || quote.age < -90) return ["시세가 " + quote.age + "초 전 것입니다. 지연 시세이거나 거래가 없어 보내지 않습니다."];
  return Math.abs(Number(intent.limit) / quote.price - 1) > orderPriceBand ? ["지정가가 현재가 " + quote.price + " USD에서 10% 넘게 벗어났습니다."] : [];
}
// The quote endpoint has no timestamp; the one-minute trade list carries a Korea date and time with each price.
async function orderQuote(session, env, market, symbol) {
  const body = await orderGet(session, "/market/v1/overseas/trades/minutes",
    { mrkt_div_code: "OV", mrkt_cls_code: orderMarkets[market].quote, iscd: symbol, dely_rltm_cls_code: "0" }, ["0000"]);
  let latest = null;
  for (const row of Array.isArray(body.data) ? body.data : []) {
    const d = /^(\d{4})(\d{2})(\d{2})$/.exec(String(row.korea_date ?? "")), t = /^(\d{2})(\d{2})(\d{2})$/.exec(String(row.korea_hour ?? ""));
    const price = meritzNumber(row.prpr);
    if (!d || !t || !(price > 0)) continue;
    const at = Date.parse(d[1] + "-" + d[2] + "-" + d[3] + "T" + t[1] + ":" + t[2] + ":" + t[3] + "+09:00");
    if (Number.isFinite(at) && (!latest || at > latest.at)) latest = { at, price };
  }
  return latest && { ...latest, age: Math.round((orderNow(env) - latest.at) / 1000) };
}
const orderMaxUsd = env => { const n = Number(env.ORDER_MAX_USD); return n > 0 && Number.isFinite(n) ? n : 5000; };
const orderToken = env => {
  const value = typeof env.ORDER_TOKEN === "string" ? env.ORDER_TOKEN.trim() : "";
  return value.length >= 32 && value !== relayToken(env) ? value : null;
};
const orderLive = env => env.ORDER_MODE === "live" && Boolean(orderToken(env));

async function orderGet(session, path, query, finished) {
  const { body, status } = await meritzFetch(path + (query ? "?" + new URLSearchParams(query) : ""), { method: "GET",
    headers: { authorization: "Bearer " + session.token, mac_address: session.mac } });
  if (body.rsp_cd === "EGW00123" || body.rsp_cd === "EGW00121") throw new MeritzReadError("expired");
  if (status === 429 || body.rsp_cd === "EGW00200") throw new MeritzReadError("limit");
  if (!finished.includes(body.rsp_cd)) throw new MeritzReadError("denied");
  return body;
}
async function orderPages(session, path, query) {
  const rows = [], seen = new Set();
  let next = query;
  for (let i = 0; i < 20; i++) {
    const body = await orderGet(session, path, next, ["0000", "5766", "5820", "5762"]);
    const data = body.data ?? (body.rsp_cd === "5820" ? [] : null);
    if (!Array.isArray(data)) throw new MeritzReadError("format");
    rows.push(...data);
    if (String(body.tr_cont ?? "0") !== "1") return rows;
    const key = body.tr_cont_key;
    if (typeof key !== "string" || !key.trim() || seen.has(key) || !data.length) throw new MeritzReadError("format");
    seen.add(key);
    next = { ...query, tr_cont: "1", tr_cont_key: key };
  }
  throw new MeritzReadError("format");
}
const orderWhole = value => { const n = meritzNumber(value); return Number.isSafeInteger(n) ? n : null; };
async function orderToday(session) {
  const rows = await orderPages(session, "/trading/v1/overseas/orders/today", { cntg_cls_code: "0", seln_byov_clcd: "0" });
  return rows.map(r => ({
    date: String(r.oder_date ?? ""), orderNo: String(r.oder_no ?? ""), originalNo: String(r.orgl_oder_no ?? ""),
    symbol: String(r.ovrs_stck_symb_iscd || r.iscd || "").trim(), market: String(r.ovrs_exch_vndr_idno ?? ""),
    side: r.seln_byov_clcd === "2" ? "buy" : r.seln_byov_clcd === "1" ? "sell" : "", limitOrder: String(r.aspr_type_code) === "2",
    qty: orderWhole(r.odqt), price: meritzNumber(r.ovrs_stck_oder_prc), filled: orderWhole(r.cntg_qty), remaining: orderWhole(r.ncnt_qty),
    changeable: orderWhole(r.oder_able_qty), kind: String(r.oder_rctf_cncl_cls_code ?? ""), status: String(r.ovrs_stck_oder_stat_cls_code ?? ""),
    time: String(r.oder_exec_ymdh ?? ""), rejected: typeof r.ovrs_stck_rfus_reas === "string" ? r.ovrs_stck_rfus_reas.slice(0, 120) : "",
  }));
}
// The relay accepts only these fields and builds the broker body itself (PR #438 adapter).
function orderIntent(input) {
  const action = input?.action;
  if (action === "buy" || action === "sell") {
    const intent = { side: action, market: input.market, symbol: input.symbol, qty: input.qty, limit: input.limit };
    return { action, market: input.market, symbol: input.symbol, qty: input.qty, limit: input.limit, request: prepareMeritzOrder(intent) };
  }
  if (action !== "modify" && action !== "cancel") throw new RangeError("invalid action");
  const { date, orderNo, qty, limit } = input;
  // `remaining` is replaced by the broker's own changeable quantity in orderCheck.
  return { action, date, orderNo: String(orderNo), qty, limit, request: prepareMeritzChange({ action, date, orderNo, qty, remaining: qty, limit }) };
}
// Server-side checks immediately before a write (and for the preview). Every failure is a reason; none is guessed.
async function orderCheck(session, env, intent) {
  const reasons = [], info = {};
  // Cancelling only reduces exposure, so the new-order caps do not apply to it.
  if (intent.action !== "cancel" && intent.qty > orderMaxQty(env)) reasons.push("중계 서버 1건 수량 상한 " + orderMaxQty(env) + "주를 넘습니다.");
  if (intent.action !== "cancel" && Number(intent.limit) * intent.qty > orderMaxUsd(env)) reasons.push("중계 서버 1건 금액 상한 " + orderMaxUsd(env) + " USD를 넘습니다.");
  reasons.push(...await orderMarketReasons(session, env, info));
  let { action, market, symbol } = intent;
  const today = await orderToday(session);
  if (action === "modify" || action === "cancel") {
    const found = today.filter(row => row.orderNo === intent.orderNo && row.date === intent.date);
    const row = found.length === 1 ? found[0] : null;
    if (!row || row.kind === "2" || !(row.changeable > 0)) reasons.push("정정·취소할 수 있는 주문을 당일 내역에서 찾지 못했습니다.");
    else if (!row.limitOrder) reasons.push("지정가 주문만 여기서 정정·취소합니다.");
    else if (intent.qty > row.changeable) reasons.push("정정·취소 가능 수량 " + row.changeable + "주를 넘습니다.");
    if (!row) return { reasons, info };
    info.order = row;
    symbol = row.symbol;
    market = Object.keys(orderMarkets).find(name => orderMarkets[name].code === row.market);
    if (!market) { reasons.push("미국 주식 주문만 정정·취소합니다."); return { reasons, info }; }
    if (action === "cancel") return { reasons, info, market, symbol };
  }
  reasons.push(...await orderQuoteReasons(session, env, intent, market, symbol, info));
  if (action === "buy") {
    const buying = await orderGet(session, "/trading/v1/overseas/orders/estimate", { intg_marg_iqry_yn: "N" }, ["5766", "5820"]);
    const usd = Array.isArray(buying.data) ? buying.data.find(x => x.crcd === "USD") : null;
    info.orderable = meritzNumber(usd?.oder_crnc_oder_able_camt);
    if (info.orderable === null || Number(intent.limit) * intent.qty > info.orderable) reasons.push("달러 주문가능금액이 부족하거나 확인되지 않습니다.");
  }
  if (action === "sell") {
    const holdings = await orderPages(session, "/accounts/v1/me/overseas/holdings", null);
    info.sellable = holdings.filter(x => x.ovrs_stck_symb_iscd === symbol && x.ovrs_exch_vndr_idno === orderMarkets[market].code && x.rmnd_clcd !== "3")
      .reduce((sum, x) => sum + (meritzNumber(x.seln_able_dqty) ?? 0), 0);
    if (intent.qty > info.sellable) reasons.push("매도 가능 수량 " + info.sellable + "주를 넘습니다.");
  }
  if (action !== "modify") info.openSame = today.filter(row => row.symbol === symbol && row.side === action && row.remaining > 0 && row.kind !== "2").length;
  return { reasons, info, market, symbol };
}
// Reads may reconnect once when the token has ended; this happens before any write.
async function withOrderSession(env, work) {
  let session = await loadSession(env) ?? await autoConnect(env);
  if (!session) throw new MeritzReadError("expired");
  try { return await work(session); }
  catch (error) {
    if (!(error instanceof MeritzReadError) || error.kind !== "expired") throw error;
    await endSession(env);
    session = await autoConnect(env);
    if (!session) throw error;
    return work(session);
  }
}
async function orderRoute(request, env, url, readToken) {
  const header = request.headers.get("authorization") || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const submit = url.pathname === "/v1/orders/submit";
  const expected = submit ? orderToken(env) : readToken;
  if (submit && !orderLive(env)) return reply({ sent: false, reason: "실주문 잠금 상태입니다 (중계 서버 ORDER_MODE)." });
  if (!presented || !expected || !await sameSecret(presented, expected)) return reply({ error: "인증이 필요합니다." }, 401);
  if (url.pathname === "/v1/orders/today") {
    if (request.method !== "GET") return reply({ error: "읽기 전용입니다." }, 405);
    try { return reply({ status: "ok", live: orderLive(env), fetched_at: new Date().toISOString(), orders: await withOrderSession(env, orderToday) }); }
    catch (error) {
      const kind = error instanceof MeritzReadError ? error.kind : "format";
      return reply({ status: "error", kind, error: meritzPkgMessages[kind] }, 502);
    }
  }
  if (request.method !== "POST" || (!submit && url.pathname !== "/v1/orders/check")) return reply({ error: "없는 경로입니다." }, 404);
  let intent, checked, session;
  try {
    const text = await request.text();
    if (text.length > 2048) throw new RangeError("too large");
    intent = orderIntent(JSON.parse(text));
  } catch { return reply({ sent: false, reason: "주문 값이 올바르지 않습니다." }, 400); }
  try {
    checked = await withOrderSession(env, async current => { session = current; return orderCheck(current, env, intent); });
  } catch (error) {
    const kind = error instanceof MeritzReadError ? error.kind : "format";
    return reply({ sent: false, reason: "주문 전 확인 실패: " + meritzPkgMessages[kind] });
  }
  if (!submit) return reply({ status: "ok", live: orderLive(env), reasons: checked.reasons, info: checked.info });
  if (checked.reasons.length) return reply({ sent: false, reason: checked.reasons.join(" ") });
  // Account reads take time: look at the session and price once more right before the write.
  try {
    const late = await orderMarketReasons(session, env, {});
    if (intent.action !== "cancel") late.push(...await orderQuoteReasons(session, env, intent, checked.market, checked.symbol, {}));
    if (late.length) return reply({ sent: false, reason: late.join(" ") });
  } catch (error) {
    return reply({ sent: false, reason: "전송 직전 확인 실패: " + meritzPkgMessages[error instanceof MeritzReadError ? error.kind : "format"] });
  }
  // The single write. From here on a failure means "unknown": never resent.
  try {
    const { body } = await meritzFetch(intent.request.path, { method: "POST", body: JSON.stringify(intent.request.body),
      headers: { authorization: "Bearer " + session.token, mac_address: session.mac, "Content-Type": "application/json; charset=utf-8" } });
    return reply({ sent: true, reply: body });
  } catch {
    return reply({ sent: true, reply: null });
  }
}
