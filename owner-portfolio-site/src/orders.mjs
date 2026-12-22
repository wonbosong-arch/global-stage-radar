// 메리츠 미국주식 주문 (owner request 2026-12-22, PR #438 modules). The owner's own click is the only thing that sends:
// preview (server checks, 45 s one-time id) -> submit. No timer, job or retry calls submit. Plans and every attempt are
// kept in D1, so a double click, a second tab or a restart cannot send the same slice twice. Sending needs both this
// Site's MERITZ_ORDER_TOKEN and the relay's ORDER_MODE="live"; either one missing keeps orders locked.
const orderDailyCount = 20, orderDailyUsd = 20000;
const orderRelayTimeoutMs = 30000;
const orderUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const orderClock = env => typeof env.MERITZ_CLOCK === "function" ? env.MERITZ_CLOCK() : Date.now();
const orderSecret = env => {
  const value = typeof env.MERITZ_ORDER_TOKEN === "string" ? env.MERITZ_ORDER_TOKEN.trim() : "";
  return value.length >= 32 && value !== String(env.MERITZ_RELAY_TOKEN ?? "").trim() ? value : null;
};
// Regular US session in New York time. Holidays and early closes are refused by the relay's market-state check.
function orderSession(at) {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(at)).map(x => [x.type, x.value]));
  const seconds = Number(part.hour) * 3600 + Number(part.minute) * 60 + Number(part.second);
  const start = at - at % 1000 - seconds * 1000;
  return { date: part.year + part.month + part.day, open: !["Sat", "Sun"].includes(part.weekday) && seconds >= 34200 && seconds < 57600,
    from: start + 34200000, to: start + 57600000 };
}
async function orderRelay(env, path, payload, token) {
  const res = await (env.MERITZ_RELAY_FETCH ?? fetch)(meritzRelayBase(env) + path, {
    method: payload ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(orderRelayTimeoutMs),
    headers: { Authorization: "Bearer " + token, "User-Agent": "gsr-owner-portfolio/1", ...(payload ? { "Content-Type": "application/json" } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  let body = null;
  if (res.type !== "opaqueredirect" && !(res.status >= 300 && res.status < 400)) { try { body = await res.json(); } catch { body = null; } }
  else await res.body?.cancel().catch(() => {});
  return { status: res.status, body };
}
const orderFields = intent => ({ action: intent.action, market: intent.market, symbol: intent.symbol, qty: intent.qty, limit: intent.limit,
  date: intent.date, orderNo: intent.orderNo });
// What is stored for one attempt; the relay validates it again and builds the broker body itself.
function orderBuild(intent) {
  if (intent.action === "buy" || intent.action === "sell")
    prepareMeritzOrder({ side: intent.action, market: intent.market, symbol: intent.symbol, qty: intent.qty, limit: intent.limit });
  else prepareMeritzChange({ action: intent.action, date: intent.date, orderNo: intent.orderNo, qty: intent.qty, remaining: intent.qty, limit: intent.limit });
  return intent;
}
// Daily cap over everything that was or may have been sent today (New York date), including this attempt.
async function orderOverDailyCap(env) {
  const today = orderSession(orderClock(env)).date;
  const { results } = await env.DB.prepare("SELECT request_json, attempted_at FROM meritz_order_intents WHERE attempted_at IS NOT NULL "
    + "AND state IN ('pending','accepted','unknown','confirmation_required')").all();
  let count = 0, usd = 0;
  for (const row of results) {
    const intent = JSON.parse(row.request_json);
    if ((intent.action !== "buy" && intent.action !== "sell") || orderSession(row.attempted_at).date !== today) continue;
    count += 1; usd += intent.qty * Number(intent.limit);
  }
  return count > orderDailyCount || usd > orderDailyUsd;
}
function orderService(env, request) {
  return createOrderSubmitService({ db: env.DB, enabled: Boolean(orderSecret(env)), now: () => orderClock(env), build: orderBuild,
    verifyOwnerClick: async ({ event }) => event === request,
    preflight: async () => true,
    receive: async intent => {
      const at = orderClock(env);
      if (intent.notBefore && (at < intent.notBefore || at >= intent.notAfter)) return { blocked: true, reason: "이 회차의 제출 시간이 지났습니다." };
      if (await orderOverDailyCap(env)) return { blocked: true, reason: "하루 상한(" + orderDailyCount + "건, " + orderDailyUsd + " USD)을 넘습니다." };
      const { status, body } = await orderRelay(env, "/v1/orders/submit", orderFields(intent), orderSecret(env));
      if (status === 401) return { blocked: true, reason: "중계 서버가 주문 토큰을 거부했습니다." };
      if (body?.sent === false) return { blocked: true, reason: body.reason };
      if (body?.sent !== true) throw new Error("unrecognized relay reply");
      return body.reply ?? null;
    } });
}
async function orderPlan(env) {
  const row = await env.DB.prepare("SELECT body FROM meritz_order_plans ORDER BY created DESC, rowid DESC LIMIT 1").first();
  return row ? JSON.parse(row.body) : null;
}
async function orderAttempts(env) {
  const { results } = await env.DB.prepare("SELECT id, execution_key, expires, attempted_at, request_json, state, broker_order_id, message "
    + "FROM meritz_order_intents WHERE state <> 'prepared' ORDER BY attempted_at DESC LIMIT 50").all();
  return results.map(row => ({ id: row.id, key: row.execution_key, at: row.attempted_at, state: row.state,
    orderId: row.broker_order_id, message: row.message, intent: orderFields(JSON.parse(row.request_json)) }));
}
async function orderState(env) {
  const at = orderClock(env);
  return { status: "ok", configured: meritzConfiguration(env), armed: Boolean(orderSecret(env)), now: new Date(at).toISOString(),
    marketOpen: orderSession(at).open, limits: { dailyCount: orderDailyCount, dailyUsd: orderDailyUsd },
    plan: await orderPlan(env), attempts: await orderAttempts(env) };
}
function orderNewPlan(input, at) {
  const { side, market, symbol, limit, qty, count, intervalMinutes } = input;
  if (!Number.isSafeInteger(count) || count < 1 || count > 20) throw new HttpError(400, "분할 횟수는 1~20입니다.");
  try { prepareMeritzOrder({ side, market, symbol, qty, limit }); }
  catch { throw new HttpError(400, "매매 구분·거래소·티커·지정가(소수 4자리)·수량(정수)을 확인하세요."); }
  let slices = [{ index: 1, qty, at: null }];
  if (count > 1) {
    const session = orderSession(at);
    if (!session.open) throw new HttpError(409, "등분 주문 계획은 미국 정규장 중에만 만들 수 있습니다.");
    try {
      slices = equalSlicePlan({ qty, count, startAt: new Date(at).toISOString(), intervalSeconds: intervalMinutes * 60,
        sessionOpen: new Date(session.from).toISOString(), sessionClose: new Date(session.to).toISOString() })
        .map(x => ({ index: x.index, qty: x.qty, at: x.at }));
    } catch { throw new HttpError(400, "수량·횟수·간격을 확인하세요. 마지막 회차가 정규장 마감 전이어야 합니다."); }
  }
  return { id: crypto.randomUUID(), side, market, symbol, limit, qty, slices, sessionClose: count > 1 ? orderSession(at).to : null };
}
// The intent always comes from the stored plan (or a named change), never from free-form submit data.
async function orderIntentFor(env, input) {
  if (input.change) {
    const { action, date, orderNo, qty, limit } = input.change;
    if (!orderUuid.test(String(input.key)) || (action !== "modify" && action !== "cancel")) throw new HttpError(400, "정정·취소 요청이 올바르지 않습니다.");
    return { key: input.key + ":0", intent: { action, date, orderNo: String(orderNo), qty, limit } };
  }
  const plan = await orderPlan(env);
  const slice = plan?.id === input.planId ? plan.slices.find(x => x.index === input.index) : null;
  if (!slice) throw new HttpError(409, "계획이 바뀌었습니다. 새로고침하세요.");
  const intent = { action: plan.side, market: plan.market, symbol: plan.symbol, qty: slice.qty, limit: plan.limit };
  if (slice.at) {
    const at = orderClock(env), next = plan.slices.find(x => x.index === slice.index + 1);
    intent.notBefore = Date.parse(slice.at);
    intent.notAfter = next ? Date.parse(next.at) : plan.sessionClose;
    if (at < intent.notBefore) throw new HttpError(409, "아직 이 회차의 시간이 아닙니다.");
    if (at >= intent.notAfter) throw new HttpError(409, "지나간 회차는 건너뜁니다. 몰아서 내지 않습니다.");
  }
  return { key: plan.id + ":" + slice.index, intent };
}
async function orderPost(request, env, action) {
  // State-changing requests only from this Site's own page.
  const origin = new URL(request.url).origin, site = request.headers.get("Sec-Fetch-Site");
  if (request.headers.get("Origin") !== origin || (site && site !== "same-origin")
    || !(request.headers.get("Content-Type") || "").startsWith("application/json")) throw new HttpError(403, "사이트 안에서만 요청할 수 있습니다.");
  let input;
  try {
    const text = await request.text();
    if (text.length > 2048) throw new Error("too large");
    input = JSON.parse(text);
    if (!input || typeof input !== "object") throw new Error("not an object");
  } catch { throw new HttpError(400, "요청 형식이 올바르지 않습니다."); }
  if (action === "plan") {
    const plan = orderNewPlan(input, orderClock(env));
    await env.DB.prepare("INSERT INTO meritz_order_plans(id, created, body) VALUES (?, ?, ?)").bind(plan.id, orderClock(env), JSON.stringify(plan)).run();
    return json(await orderState(env));
  }
  if (action === "resolve") {
    // The owner checked the Meritz order list; this only unblocks further orders and never sends anything.
    const done = await env.DB.prepare("UPDATE meritz_order_intents SET state='rejected', message='소유자 확인 후 잠금 해제' WHERE id=? AND owner='owner' "
      + "AND (state IN ('unknown','confirmation_required') OR (state='pending' AND attempted_at<?))").bind(String(input.id), orderClock(env) - 60000).run();
    if (done.meta?.changes !== 1) throw new HttpError(409, "해제할 수 있는 상태가 아닙니다. 전송 중이면 1분 뒤 다시 시도하세요.");
    return json(await orderState(env));
  }
  if (!meritzConfiguration(env)) throw new HttpError(503, "메리츠 중계 서버 설정이 필요합니다.");
  if (action === "prepare") {
    const { key, intent } = await orderIntentFor(env, input);
    const taken = await env.DB.prepare("SELECT state FROM meritz_order_intents WHERE owner='owner' AND execution_key=?").bind(key).first();
    if (taken && !["prepared", "blocked"].includes(taken.state)) return json({ state: "existing", reasons: ["이미 제출한 회차입니다."] });
    let checked;
    try { checked = await orderRelay(env, "/v1/orders/check", orderFields(intent), env.MERITZ_RELAY_TOKEN.trim()); }
    catch { throw new HttpError(502, "메리츠 중계 서버에 연결하지 못해 확인하지 않았습니다."); }
    if (checked.body?.status !== "ok") return json({ state: "blocked", reasons: [checked.body?.reason ?? "중계 서버의 주문 확인에 실패했습니다."] });
    const info = checked.body.info, preview = orderFields(intent);
    if (checked.body.reasons.length) return json({ state: "blocked", reasons: checked.body.reasons, info, preview });
    if (!orderSecret(env) || !checked.body.live) return json({ state: "locked", info, preview });
    const prepared = await orderService(env, request).prepare({ owner: "owner", executionKey: key, intent });
    if (prepared.state !== "prepared") return json({ state: prepared.state, reasons: ["확인을 새로 만들 수 없습니다. 잠시 뒤 다시 시도하세요."] });
    return json({ state: "prepared", id: prepared.id, expires: prepared.expires, info, preview });
  }
  if (action === "submit") {
    if (input.confirm !== true) throw new HttpError(400, "확인이 필요합니다.");
    const result = await orderService(env, request).submit({ owner: "owner", id: input.id, event: request });
    return json({ result, ...(await orderState(env)) });
  }
  throw new HttpError(404, "없는 경로입니다.");
}
async function ordersHandler(request, env, path) {
  if (request.method === "GET" && path === "") return json(await orderState(env));
  if (request.method === "GET" && path === "today") {
    if (!meritzConfiguration(env)) return json({ status: "error", error: "메리츠 중계 서버 설정이 필요합니다." }, 503);
    let reply;
    try { reply = await orderRelay(env, "/v1/orders/today", null, env.MERITZ_RELAY_TOKEN.trim()); }
    catch { return json({ status: "error", error: "메리츠 중계 서버에 연결하지 못했습니다." }, 502); }
    if (reply.body?.status !== "ok" || !Array.isArray(reply.body.orders))
      return json({ status: "error", error: reply.body?.error ?? "당일 주문 조회에 실패했습니다." }, 502);
    return json(reply.body);
  }
  if (request.method === "POST") return orderPost(request, env, path);
  throw new HttpError(405, "허용되지 않은 작업입니다.");
}
