// 메리츠 주문 화면. Sends only when the owner presses 실제 주문 제출 on a server-checked preview; nothing here runs on a timer.
(() => {
  let app = null;
  const form = { side: "buy", market: "NASDAQ", symbol: "", limit: "", qty: "", weight: "", count: "1", interval: "5" };
  const store = { loaded: false, loading: false, data: null, today: null, preview: null, change: null, equity: null, busy: "", error: "", message: "", compare: null };
  const limits = { maxOrderUsd: "", maxOrderQty: "", dailyCount: "", dailyUsd: "" };
  const sideNames = { buy: "매수", sell: "매도", modify: "정정", cancel: "취소" };
  const stateNames = { pending: "전송 중", accepted: "접수됨", unknown: "결과 불명 · 확인 필요", rejected: "거절/해제", blocked: "전송 안 함",
    confirmation_required: "경고 확인 필요(미접수)", not_found: "내역에 없음(확인함)" };
  const marketNames = { "0321": "NYSE", "0537": "NASDAQ", "0066": "AMEX" };
  const money = value => typeof value === "number" && Number.isFinite(value)
    ? new Intl.NumberFormat("ko", { maximumFractionDigits: 4 }).format(value) + " USD" : "—";
  const clock = value => value ? new Date(value).toLocaleTimeString("ko", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";

  // Slice times follow the server's clock, not this PC's.
  let skew = 0;
  function keep(data) { if (data?.now) skew = Date.parse(data.now) - Date.now(); return data; }
  async function request(path, body) {
    const response = await fetch(path, { cache: "no-store", redirect: "error", ...(body ? { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
    const data = (response.headers.get("content-type") || "").includes("json") ? await response.json() : null;
    if (!response.ok) throw new Error(data?.error || "요청을 처리하지 못했습니다.");
    return keep(data);
  }
  // One request at a time; the pressed button stays disabled until its own request ends.
  async function run(name, work) {
    if (store.busy) return;
    store.busy = name; store.error = ""; store.message = "";
    app.render();
    try { await work(); }
    catch (error) { store.error = error.message; }
    finally { store.busy = ""; app.render(); }
  }
  const loadState = async () => {
    store.data = await request("/api/orders"); store.loaded = true;
    for (const key of Object.keys(limits)) if (!limits[key] && store.data.limits) limits[key] = String(store.data.limits[key]);
  };
  const loadToday = async () => { store.today = await request("/api/orders/today"); };

  const createPlan = () => run("plan", async () => {
    let qty = Number(form.qty);
    if (!form.qty && form.weight) {
      const snap = await request("/api/meritz");
      if (snap.status !== "ok" || !snap.usd || snap.usd.partial) throw new Error("비중 계산에는 전체 USD 평가액이 필요합니다. 잔고를 확인하거나 수량을 직접 넣으세요.");
      qty = Math.floor(snap.usd.total * Number(form.weight) / 100 / Number(form.limit));
      store.equity = { total: snap.usd.total, at: snap.fetched_at, qty };
    } else store.equity = null;
    store.preview = null;
    store.data = await request("/api/orders/plan", { side: form.side, market: form.market, symbol: form.symbol.trim().toUpperCase(), limit: form.limit.trim(),
      qty, count: Number(form.count), intervalMinutes: Number(form.interval) });
  });
  const preview = body => run("prepare", async () => {
    store.preview = null;
    store.preview = await request("/api/orders/prepare", body);
  });
  const submit = () => run("submit", async () => {
    const id = store.preview.id;
    store.preview = null;
    try {
      const data = await request("/api/orders/submit", { id, confirm: true });
      store.data = data;
      store.change = null;
      const state = data.result.state;
      if (state === "accepted") store.message = "주문이 접수됐습니다. 주문번호 " + data.result.orderId;
      else if (state === "already_used_or_expired") store.error = "확인 시간이 지났거나 이미 처리한 확인입니다. 결과 미확인 주문이 있으면 먼저 확인하세요.";
      else store.error = (stateNames[state] || state) + (data.result.message ? " · " + data.result.message : "");
    } catch (error) {
      await loadState().catch(() => {});
      throw new Error("제출 결과를 받지 못했습니다. 다시 누르지 말고 당일 주문 내역을 확인하세요. (" + error.message + ")");
    }
    await loadToday().catch(() => {});
  });
  const reconcile = (id, extra) => run("reconcile", async () => {
    const data = await request("/api/orders/reconcile", { id, ...extra });
    store.data = data;
    store.compare = data.outcome === "choose" || data.outcome === "none" ? data : null;
    if (!store.compare) store.message = "대조 결과: " + (stateNames[data.outcome] || data.outcome);
  });
  const saveLimits = () => run("limits", async () => {
    store.preview = null;
    store.data = await request("/api/orders/limits", Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, Number(v)])));
    store.message = "주문 상한을 저장했습니다.";
  });
  function limitsCard() {
    const card = app.div("pf-card");
    card.append(app.el("h2", "주문 상한"));
    if (!store.data.limits) card.append(app.notice("상한을 저장하기 전에는 주문을 보낼 수 없습니다. 취소는 가능합니다. 중계 서버에도 별도 상한(기본 5,000 USD·1,000주)이 있습니다."));
    const row = app.div("pf-form-row");
    for (const [key, label] of [["maxOrderUsd", "1건 금액(USD)"], ["maxOrderQty", "1건 수량(주)"], ["dailyCount", "하루 건수"], ["dailyUsd", "하루 금액(USD)"]]) {
      const wrap = app.el("label", label, { class: "pf-field" }), input = app.el("input", null, { "aria-label": label, inputmode: "decimal", autocomplete: "off" });
      input.value = limits[key];
      input.addEventListener("input", () => { limits[key] = input.value; });
      wrap.append(input);
      row.append(wrap);
    }
    row.append(actionButton("상한 저장", saveLimits));
    card.append(row);
    return card;
  }

  function field(label, key, attrs) {
    const wrap = app.el("label", label, { class: "pf-field" });
    const input = app.el("input", null, { "aria-label": label, autocomplete: "off", ...attrs });
    input.value = form[key];
    input.addEventListener("input", () => { form[key] = input.value; });
    wrap.append(input);
    return wrap;
  }
  function table(captions, rows, label) {
    const wrap = app.div("pf-table-wrap"), node = app.el("table", null, { class: "pf-table", "aria-label": label });
    const head = app.el("tr"), body = app.el("tbody"), thead = app.el("thead");
    for (const caption of captions) head.append(app.el("th", caption));
    thead.append(head);
    for (const row of rows) {
      const tr = app.el("tr");
      for (const value of row) { const td = app.el("td"); if (value instanceof Node) td.append(value); else td.textContent = value; tr.append(td); }
      body.append(tr);
    }
    node.append(thead, body);
    wrap.append(node);
    return wrap;
  }
  const actionButton = (label, handler, className) => {
    const button = app.button(label, handler, className ? { class: className } : {});
    button.disabled = Boolean(store.busy);
    return button;
  };

  function planForm() {
    const card = app.div("pf-card");
    card.append(app.el("h2", "지정가 주문 만들기"), app.el("p", "미국 정규장 지정가만 보냅니다. 분할 횟수 1은 단건입니다."));
    const row = app.div("pf-form-row");
    row.append(app.select("매매 구분", form.side, [["buy", "매수"], ["sell", "매도"]], value => { form.side = value; }),
      app.select("거래소", form.market, [["NASDAQ", "NASDAQ"], ["NYSE", "NYSE"], ["AMEX", "AMEX"]], value => { form.market = value; }),
      field("티커", "symbol", { maxlength: "12" }), field("지정가(USD)", "limit", { inputmode: "decimal" }),
      field("총 수량(주)", "qty", { inputmode: "numeric" }), field("또는 비중 %", "weight", { inputmode: "decimal" }),
      field("분할 횟수", "count", { inputmode: "numeric" }), field("간격(분)", "interval", { inputmode: "numeric" }),
      actionButton("계획 만들기", createPlan, "pf-primary"));
    card.append(row);
    if (store.equity) card.append(app.el("p", "비중 계산: 메리츠 평가액 " + money(store.equity.total) + " (조회 " + clock(store.equity.at) + ") → " + store.equity.qty + "주", { class: "pf-status" }));
    return card;
  }
  function planCard() {
    const plan = store.data.plan;
    if (!plan) return null;
    const card = app.div("pf-card");
    const total = plan.qty * Number(plan.limit);
    card.append(app.el("h2", "현재 계획 · " + plan.symbol + " " + sideNames[plan.side]),
      app.el("p", plan.market + " · 지정가 " + plan.limit + " USD · 총 " + plan.qty + "주 · 예상 금액 " + money(total) + (plan.slices.length > 1 ? " · " + plan.slices.length + "회 등분" : " · 단건")));
    const now = Date.now() + skew;
    const rows = plan.slices.map((slice, i) => {
      const attempt = store.data.attempts.find(x => x.key === plan.id + ":" + slice.index);
      const next = plan.slices[i + 1];
      const from = slice.at ? Date.parse(slice.at) : 0, to = slice.at ? (next ? Date.parse(next.at) : plan.sessionClose) : Infinity;
      const done = attempt && attempt.state !== "blocked";
      const fill = attempt?.orderId ? store.today?.orders?.find(x => x.orderNo === attempt.orderId) : null;
      const status = done ? stateNames[attempt.state] + (fill ? " · 체결 " + fill.filled + " / 미체결 " + fill.remaining : "")
        : now >= to ? "지나감 · 건너뜀" : now < from ? "대기" : "제출 가능";
      const action = done || now >= to ? "" : actionButton(slice.index + "회차 확인", () => preview({ planId: plan.id, index: slice.index }));
      if (action && now < from) action.disabled = true;
      return [String(slice.index), slice.at ? clock(slice.at) : "지금", slice.qty + "주", status, action];
    });
    card.append(table(["회차", "시각", "수량", "상태", ""], rows, "분할 주문 계획"));
    if (plan.slices.length > 1) card.append(app.el("p", "시각이 되어도 자동으로 보내지 않습니다. 지난 회차는 건너뛰고, 미체결 수량을 다음 회차에 더하지 않습니다.", { class: "muted" }),
      actionButton("시각 새로고침", () => run("state", loadState)));
    return card;
  }
  function previewCard() {
    const p = store.preview;
    if (!p) return null;
    const card = app.div("pf-card");
    card.setAttribute("aria-label", "주문 확인");
    card.append(app.el("h2", "주문 확인"));
    const o = p.preview, info = p.info || {};
    if (o) {
      const target = info.order;
      card.append(app.el("p", sideNames[o.action] + " · " + (o.symbol || target?.symbol || "") + " · " + (o.market || marketNames[target?.market] || "")
        + " · " + o.qty + "주" + (o.action === "cancel" ? "" : " · 지정가 " + o.limit + " USD · 예상 " + money(o.qty * Number(o.limit)))
        + (o.orderNo ? " · 원주문 " + o.orderNo : "")));
      const facts = [];
      if (info.marketState) facts.push("장 상태 " + (info.marketState === "004" ? "정규장(004)" : info.marketState));
      if (info.price) facts.push("현재가 " + money(info.price));
      if (info.quoteAt) facts.push("시세 시각 " + clock(info.quoteAt) + " (" + info.quoteAgeSeconds + "초 전)");
      if (typeof info.orderable === "number") facts.push("주문가능 " + money(info.orderable));
      if (typeof info.sellable === "number") facts.push("매도가능 " + info.sellable + "주");
      if (info.openSame) facts.push("같은 종목·방향 미체결 " + info.openSame + "건 있음");
      if (facts.length) card.append(app.el("p", facts.join(" · "), { class: "pf-status" }));
    }
    for (const reason of p.reasons || []) card.append(app.notice(reason));
    if (p.state === "locked") card.append(app.notice("실주문 잠금 상태입니다. 확인만 했고 보낼 수 없습니다."));
    const actions = app.div("pf-form-row");
    if (p.state === "prepared") {
      card.append(app.el("p", clock(p.expires) + "까지 유효합니다. 아래 버튼을 누르면 실계좌에 실제 주문이 나갑니다."));
      actions.append(actionButton("실제 주문 제출", submit, "pf-primary"));
    }
    actions.append(actionButton("닫기", () => { store.preview = null; app.render(); }));
    card.append(actions);
    return card;
  }
  function changeCard() {
    const c = store.change;
    if (!c) return null;
    const card = app.div("pf-card");
    card.append(app.el("h2", c.order.symbol + " 주문 " + c.order.orderNo + " " + sideNames[c.action]));
    const row = app.div("pf-form-row");
    const input = (label, key) => {
      const wrap = app.el("label", label, { class: "pf-field" }), node = app.el("input", null, { "aria-label": label });
      node.value = c[key];
      node.addEventListener("input", () => { c[key] = node.value; });
      wrap.append(node);
      return wrap;
    };
    row.append(input(sideNames[c.action] + " 수량", "qty"));
    if (c.action === "modify") row.append(input("새 지정가(USD)", "limit"));
    row.append(actionButton(sideNames[c.action] + " 확인", () => preview({ key: crypto.randomUUID(),
      change: { action: c.action, date: c.order.date, orderNo: c.order.orderNo, qty: Number(c.qty), limit: String(c.limit).trim() } })));
    card.append(row);
    return card;
  }
  function todayCard() {
    const card = app.div("pf-card"), head = app.div("pf-card-head");
    head.append(app.el("h2", "당일 주문·체결"), actionButton(store.busy === "today" ? "조회 중" : "체결 조회", () => run("today", loadToday)));
    card.append(head);
    const today = store.today;
    if (!today) return card;
    card.append(app.el("p", "조회 " + clock(today.fetched_at), { class: "pf-status" }));
    if (!today.orders.length) { card.append(app.el("p", "당일 주문이 없습니다.")); return card; }
    const rows = today.orders.map(x => {
      const actions = app.div("pf-form-row");
      if (x.changeable > 0 && x.kind !== "2" && x.limitOrder) for (const action of ["modify", "cancel"]) actions.append(actionButton(sideNames[action], () => {
        store.preview = null;
        store.change = { action, order: x, qty: String(x.changeable), limit: String(x.price ?? "") };
        app.render();
      }));
      return [x.orderNo, x.symbol, sideNames[x.side] || "—", x.qty + "주", money(x.price), x.filled + " / " + x.remaining,
        x.kind === "1" ? "정정" : x.kind === "2" ? "취소" : x.rejected || (["1", "2"].includes(x.status) ? "거부" : "원주문"), actions];
    });
    card.append(table(["주문번호", "종목", "구분", "수량", "지정가", "체결 / 미체결", "상태", ""], rows, "당일 주문"));
    return card;
  }
  function attemptsCard() {
    const list = store.data.attempts.slice(0, 10);
    if (!list.length) return null;
    const card = app.div("pf-card");
    card.append(app.el("h2", "이 사이트의 제출 기록"));
    const rows = list.map(x => {
      const stuck = ["unknown", "confirmation_required", "pending"].includes(x.state);
      return [clock(x.at), sideNames[x.intent.action] + " " + (x.intent.symbol || "원주문 " + x.intent.orderNo), x.intent.qty + "주",
        stateNames[x.state] + (x.message ? " · " + x.message : ""), x.orderId || "—",
        stuck ? actionButton("증권사 내역과 대조", () => reconcile(x.id)) : ""];
    });
    card.append(table(["시각", "주문", "수량", "결과", "주문번호", ""], rows, "제출 기록"));
    if (list.some(x => ["unknown", "confirmation_required", "pending"].includes(x.state)))
      card.append(app.notice("결과가 확인되지 않은 주문이 있어 새 주문을 막았습니다. '증권사 내역과 대조'로 실제 상태를 확인하세요."));
    const c = store.compare;
    if (c) {
      if (c.outcome === "none") card.append(app.notice(c.earlier
        ? "지난 거래일에 보낸 주문이라 당일 내역으로는 확인할 수 없습니다. 메리츠 앱의 주문 내역에서 없는지 확인한 뒤 누르세요."
        : "당일 주문 내역에서 일치하는 주문을 찾지 못했습니다. 메리츠 앱에서도 없는지 확인한 뒤 누르세요."),
        actionButton(c.earlier ? "지난 주문 내역에도 없음 · 확인함" : "내역에 없음 · 메리츠 앱에서도 확인함", () => reconcile(c.id, { notFound: true, checkedHistory: c.earlier })));
      else {
        card.append(app.notice("비슷한 주문이 있습니다. 메리츠 앱과 비교해 이 제출에 해당하는 주문을 고르세요. 해당하는 주문이 없으면 잠금을 풀 수 없으니 메리츠 앱에서 확인하세요."));
        for (const row of c.candidates) card.append(actionButton("주문번호 " + row.orderNo + " · " + row.symbol + " " + row.qty + "주 · " + row.date + " " + row.time,
          () => reconcile(c.id, { orderNo: row.orderNo, date: row.date })));
      }
    }
    return card;
  }
  function view() {
    const node = app.div("section analysis-page pf-page");
    const head = app.div("pf-head");
    head.append(app.el("h1", "메리츠 주문", { class: "workspace-heading" }), app.el("span", "미국주식 지정가 · 직접 제출만", { class: "pf-badge" }));
    node.append(head);
    if (!store.loaded) {
      if (!store.busy && !store.error) queueMicrotask(() => run("state", loadState));
      if (store.error) node.append(app.notice(store.error), actionButton("다시 불러오기", () => run("state", loadState)));
      else node.append(app.el("p", "불러오는 중입니다.", { class: "muted" }));
      return node;
    }
    if (!store.data.configured) node.append(app.notice("메리츠 중계 서버 설정이 아직 없습니다."));
    else if (!store.data.armed) node.append(app.notice("실주문 잠금: 주문 확인과 체결 조회만 됩니다."));
    if (!store.data.marketOpen) node.append(app.el("p", "지금은 미국 정규장 시간이 아닙니다.", { class: "pf-status" }));
    if (store.error) node.append(app.notice(store.error));
    if (store.message) node.append(app.el("p", store.message, { class: "pf-status", role: "status" }));
    if (store.busy) node.append(app.el("p", store.busy === "submit" ? "주문을 전송하는 중입니다." : "처리 중입니다.", { role: "status" }));
    node.append(planForm(), ...[planCard(), previewCard(), changeCard(), todayCard(), attemptsCard(), limitsCard()].filter(Boolean));
    // The reply redraws the screen; a value typed meanwhile would be lost.
    if (store.busy) for (const field of node.querySelectorAll("input, select")) field.disabled = true;
    return node;
  }

  const base = window.ownerPortfolio;
  base.views.meritz = view;
  const connect = base.connect;
  base.connect = api => { app = api; connect(api); };
})();
