// 주문 화면: the order form and its effect on the ledger, then the Meritz plan slice by slice. Sends only when the owner presses 실제 주문 제출 on a server-checked preview; nothing here runs on a timer.
(() => {
  let app = null;
  const store = { loaded: false, loading: false, data: null, today: null, preview: null, change: null, busy: "", error: "", message: "", compare: null };
  const limits = { maxOrderUsd: "", maxOrderQty: "", dailyCount: "", dailyUsd: "" };
  const sideNames = { buy: "매수", sell: "매도", modify: "정정", cancel: "취소" };
  const stateNames = { pending: "전송 중", accepted: "접수됨", unknown: "결과 확인 필요", rejected: "거절/해제", blocked: "전송 안 함",
    confirmation_required: "경고 확인 필요(미접수)", not_found: "내역에 없음(확인함)" };
  const marketNames = { "0321": "NYSE", "0537": "NASDAQ", "0066": "AMEX" };
  const money = value => typeof value === "number" && Number.isFinite(value)
    ? "$" + value.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 4 }) : "—";
  const clock = value => value ? new Date(value).toLocaleTimeString("ko", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";

  const shortClock = value => new Date(value).toLocaleTimeString("ko", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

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

  const createPlan = (target, form, m) => run("plan", async () => {
    if (!form.market) throw new Error("거래소를 고르세요.");
    store.preview = null;
    store.data = await request("/api/orders/plan", { side: form.side, market: form.market, symbol: target.symbol, limit: form.limit.trim().replace(/,/g, ""),
      qty: m.result.qty, count: m.count, intervalMinutes: m.gap });
  });
  const preview = body => run("prepare", async () => {
    store.preview = null;
    store.preview = { ...await request("/api/orders/prepare", body), index: body.index };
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
    S.ui.open.limits = false;
  });
  function table(captions, rows, label) {
    const wrap = app.div("scroll"), node = app.el("table", null, { class: "t", "aria-label": label });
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

  // ---- The order form: one draft per target, kept as typed text until it is saved or turned into a plan.
  const markets = { NAS: "NASDAQ", NASD: "NASDAQ", NASDAQ: "NASDAQ", NYS: "NYSE", NYSE: "NYSE", AMS: "AMEX", AMEX: "AMEX" };
  const weights = ["2", "5", "8", "10"];
  const forms = new Map();
  const textOf = value => typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  const marketOf = target => markets[target.row?.exchange] ?? marketNames[target.position?.market] ?? "";
  function formOf(state, target) {
    if (!forms.has(target.key)) {
      const saved = state.order_plans[target.key];
      const gap = saved && saved.count > 1 ? saved.duration / saved.count : 5;
      forms.set(target.key, saved ? { side: saved.side, limit: textOf(saved.limit), stop: textOf(saved.stop), by: saved.qty !== null ? "qty" : "pct", pct: textOf(saved.pct), qty: textOf(saved.qty),
        count: String(saved.count), gap: String(Number(gap.toFixed(2))), lot: String(saved.lot), start: saved.start, slices: S.clone(saved.slices), market: marketOf(target) }
        : { side: "buy", limit: textOf(target.close), stop: textOf(target.row?.level?.stop), by: "pct", pct: "", qty: "", count: "1", gap: "5", lot: String(target.position?.lot ?? 1),
          start: "09:30", slices: [], market: marketOf(target) });
    }
    return forms.get(target.key);
  }
  // What the typed text amounts to right now. A weight is a share of the ledger's total value and rounds down to whole lots;
  // it follows the limit price, a typed quantity stays.
  function measure(state, value, target, form) {
    const fx = S.core.fxRate(target.currency || "USD", S.core.ratesOf(state), Date.now());
    const nav = value.complete && value.total_usd > 0 ? value.total_usd : null, limit = S.typed(form.limit), lot = S.typed(form.lot) ?? 1;
    const result = S.core.orderQuantity({ mode: form.by, pct: S.typed(form.pct), qty: S.typed(form.qty), nav_usd: nav, fx_rate: fx.rate, limit, lot });
    const count = Math.trunc(S.typed(form.count) ?? 1), gap = S.typed(form.gap) ?? 0;
    return { fx, nav, limit, lot, result, count, gap, stop: form.side === "buy" ? S.typed(form.stop) : null };
  }

  function targetPicker(value) {
    const card = S.box("picker"), seen = new Set();
    card.append(S.el("h1", "", "주문할 종목을 고르세요"));
    const group = (title, rows) => {
      if (!rows.length) return;
      const list = app.div("pick-list");
      for (const row of rows) {
        const button = app.button(null, () => S.openOrders(row.id), { "aria-label": row.symbol + " 주문" });
        button.append(S.el("b", "", row.symbol), S.el("small", "", row.name || ""));
        list.append(button);
      }
      card.append(S.el("h2", "", title), list);
    };
    const held = value.rows.map(row => ({ id: row.quote.row?.id ?? row.key, symbol: row.symbol, name: row.name }));
    held.forEach(row => seen.add(row.id));
    group("보유 종목", held);
    group("GSR 관심종목", S.watchRows().filter(row => !seen.has(row.id)));
    const direct = app.el("form", null, { class: "direct" }), ticker = app.el("input", null, { "aria-label": "미국 티커 직접 입력", autocomplete: "off", maxlength: "12", placeholder: "예: ANET" });
    direct.append(S.labelled("목록에 없는 미국 종목", ticker), app.el("button", "열기", { type: "submit", class: "btn" }));
    direct.addEventListener("submit", event => {
      event.preventDefault();
      const symbol = ticker.value.trim().toUpperCase();
      if (/^[A-Z][A-Z0-9.]{0,11}$/.test(symbol)) S.openOrders("ticker:" + symbol);
    });
    card.append(direct);
    return card;
  }

  function orderForm(state, value, target) {
    const form = formOf(state, target), m = measure(state, value, target, form), code = target.currency || "USD", ok = !m.result.error;
    const unit = code === "USD" ? "$" : code, row = value.rows.find(item => item.key === (target.position?.key ?? target.key));
    const section = S.el("section", "order-form", null, { "aria-label": "주문 입력" });
    const title = S.el("h1", "", target.symbol);
    if (target.name) title.append(S.el("small", "", " " + target.name));
    const facts = [target.close === null ? "저장된 가격 없음" : (target.row ? "저장 종가 " : target.position?.broker ? "메리츠 조회가 " : "직접 입력한 가격 ") + S.stopText(target.close, code) + (target.closeDate ? " (" + S.dayLabel(target.closeDate) + (target.stale ? ", 오래됨" : "") + ")" : ""),
      target.row?.level?.pivot ? "확정 피벗 " + S.stopText(target.row.level.pivot, code) : null].filter(Boolean);
    section.append(S.box("order-title", S.box("", title, S.el("p", "hint", facts.join(", "))), app.button("종목 바꾸기", () => app.openView("orders", { chosen: null }), { class: "link" })),
      S.segment("매매 구분", form.side, [["buy", "매수"], ["sell", "매도"]], side => { form.side = side; form.slices = []; app.render(); }));
    const line = (label, control, after, hint, extra) => S.box("line", S.el("span", "line-label", label), S.box("fld-row", control, S.el("span", "", after)), hint ? S.el("small", "", hint) : null, extra ?? null);
    const set = key => next => { form[key] = next; form.slices = []; };
    section.append(line("지정가", S.live("o-limit", form.limit, set("limit"), { "aria-label": "지정가" }), unit));
    if (form.side === "buy") section.append(line("손절가", S.live("o-stop", form.stop, set("stop"), { "aria-label": "손절가" }), unit,
      target.row?.level?.stop && S.typed(form.stop) === target.row.level.stop ? "GSR 구조적 손절가를 채웠습니다" : S.typed(form.stop) === null ? "비우면 이 주문의 위험은 계산하지 않습니다" : ""));
    const shownPct = form.by === "pct" ? form.pct : ok && m.result.pct !== null ? String(Number(m.result.pct.toFixed(2))) : "";
    const wanted = form.by === "pct" ? S.typed(form.pct) : null;
    const pctHint = value.behind ? "최신 메리츠 잔고를 확인하지 못해 비중은 계산하지 않습니다. 수량으로 적으세요 (마지막 반영 " + S.stamp(value.behind) + ", 총 평가액 " + S.usd(value.total_usd) + ")"
      : m.nav === null ? "총 평가액을 확인할 수 없어 수량으로 적으세요" : wanted !== null && ok && Math.abs(wanted - m.result.pct) >= 0.005
      ? m.lot + "주 단위로 맞춰 " + app.number(m.result.qty) + "주, 실제 " + m.result.pct.toFixed(2) + "%" : wanted !== null && !ok && m.limit !== null ? m.lot + "주 가격보다 작은 비중입니다" : "총 평가액 " + S.usd(m.nav) + " 기준";
    const quick = S.el("div", "quick", null, { role: "group", "aria-label": form.side === "buy" ? "자주 쓰는 비중" : "보유 물량에서 고르기" });
    if (form.side === "buy") for (const weight of weights) quick.append(app.button(weight + "%", () => { form.by = "pct"; form.pct = weight; form.slices = []; app.render(); }, { "aria-pressed": String(form.by === "pct" && form.pct === weight) }));
    else if (row) for (const [part, label] of [[0.25, "25%"], [0.5, "50%"], [1, "전량"]]) {
      const qty = Math.floor(row.qty * part / m.lot + 1e-9) * m.lot;
      quick.append(app.button(label, () => { form.by = "qty"; form.qty = String(qty); form.slices = []; app.render(); }, { "aria-pressed": String(form.by === "qty" && S.typed(form.qty) === qty) }));
    }
    section.append(line("계좌 비중", S.live("o-pct", shownPct, next => { form.by = "pct"; form.pct = next; form.slices = []; }, { "aria-label": "계좌 비중(%)" }), "%", pctHint, form.side === "buy" ? quick : null),
      line("수량", S.live("o-qty", form.by === "qty" ? form.qty : ok ? String(m.result.qty) : "", next => { form.by = "qty"; form.qty = next; form.slices = []; }, { "aria-label": "수량(주)" }), "주",
        form.side === "sell" ? row ? "보유 " + app.number(row.qty) + "주" : "보유 물량이 없습니다" : "", form.side === "sell" && row ? quick : null));
    if (code !== "USD") section.append(line("거래단위", S.live("o-lot", form.lot, set("lot"), { "aria-label": "거래단위" }), "주"));
    const split = () => S.box("grid2", S.labelled("분할 횟수", S.live("o-count", form.count, set("count"), { "aria-label": "분할 횟수" }), "회"),
      S.labelled("간격(분)", S.live("o-gap", form.gap, set("gap"), { "aria-label": "간격(분)" }), "분"));
    section.append(app.narrow() ? S.fold("split", S.el("span", "", "분할"), S.el("b", "", m.count > 1 ? m.count + "회, " + m.gap + "분 간격" : "한 번에"), split) : split());
    if (code === "USD") section.append(S.box("line", S.el("span", "line-label", "거래소"), app.select("거래소", form.market, [["", "고르세요"], ["NASDAQ", "NASDAQ"], ["NYSE", "NYSE"], ["AMEX", "AMEX"]], next => { form.market = next; app.render(); }, false)));
    if (!ok && (S.typed(form.pct) !== null || S.typed(form.qty) !== null)) section.append(S.el("p", "warn-text", m.result.error));
    if (ok) section.append(effect(value, target, form, m));
    const actions = app.div("actions");
    if (code === "USD" && ok && differs(target, form, m)) actions.append(actionButton(store.data?.plan ? "이대로 주문 계획 다시 만들기" : "이대로 주문 계획 만들기", () => createPlan(target, form, m), "btn dark"));
    const saved = state.order_plans[target.key];
    if (ok) actions.append(app.button(S.store.saving ? "저장 중" : "메모로 저장", () => saveForm(target, form, m), { class: "btn" }));
    if (saved) actions.append(app.button("메모 삭제", () => S.save(next => { delete next.order_plans[target.key]; }, "저장한 메모를 삭제했습니다.").then(done => { if (done) { forms.delete(target.key); app.render(); } }), { class: "btn" }));
    if (actions.childElementCount) section.append(actions);
    section.append(S.el("p", "hint", (code === "USD" ? "계획을 만들어도 주문은 나가지 않습니다. 회차마다 확인한 뒤 직접 보냅니다." : "메리츠 주문은 미국 종목만 보낼 수 있어, 이 종목은 계산과 메모만 됩니다.")
      + (saved ? " 메모 저장 " + S.stamp(saved.saved_at) + "." : "")));
    if (ok) section.append(S.fold("manual", S.el("span", "", "분할 기록 직접 남기기"), null, () => manualSchedule(target, form, m)));
    return section;
  }

  const planDraft = (target, form, m) => ({ symbol: target.symbol, side: form.side, mode: form.by, pct: S.typed(form.pct), qty: m.result.qty, limit: m.limit, lot: m.lot, count: m.count,
    start: form.start, duration: m.count > 1 ? m.gap * m.count : 0, stop: m.stop, slices: form.slices });
  function saveForm(target, form, m) {
    const plan = { ...planDraft(target, form, m), saved_at: S.nowStamp(), applied: { nav_usd: m.nav, fx: m.fx.rate, limit: m.limit, at: S.nowStamp() } };
    S.save(next => { next.order_plans[target.key] = plan; }, target.symbol + " 주문 메모를 저장했습니다.").then(done => { if (done) { forms.delete(target.key); app.render(); } });
  }
  function manualSchedule(target, form, m) {
    const draft = planDraft(target, form, m), node = app.div("");
    const start = app.el("input", null, { type: "time", "aria-label": "시작 시각" });
    start.value = form.start;
    start.addEventListener("change", () => { form.start = start.value || "09:30"; app.render(); });
    node.append(S.labelled("시작 시각", start));
    const schedule = S.core.splitSchedule({ qty: draft.qty, count: draft.count, lot: draft.lot, start: draft.start, duration: draft.duration });
    if (schedule.error) node.append(app.notice(schedule.error));
    else { node.append(S.scheduleTable(draft, schedule, target)); form.slices = draft.slices; }
    return node;
  }

  function effect(value, target, form, m) {
    const key = target.position?.key ?? target.key, code = target.currency || "USD";
    const after = S.core.projection(value, { key, side: form.side, qty: m.result.qty, limit: m.limit, currency: code, stop: m.stop, fx_rate: m.fx.rate });
    const arrow = (from, to, tone) => { const node = S.el("span", "", from + " → "); node.append(S.el("b", tone ?? "", to)); return node; };
    const row = (label, node) => S.box("kv", S.el("span", "", label), node);
    const pct = usd => typeof usd === "number" && value.complete && value.total_usd > 0 ? (usd / value.total_usd * 100).toFixed(2) + "%" : "미산정";
    const cash = value.cash.find(item => item.currency === code)?.amount ?? 0, moved = form.side === "buy" ? cash - m.result.amount : cash + m.result.amount;
    const money = amount => code === "USD" ? S.usd(amount) : S.stopText(amount, code) + " " + code;
    const risk = row("모든 손절 시 손실", arrow(pct(after.risk_before), pct(after.risk_after), "risk"));
    const rest = () => [row(target.symbol + " 비중", arrow(S.plain(after.weight_before), S.plain(after.weight_after))), risk, row((S.core.brokerOn(S.store.state) ? "" : "기록상 ") + (code === "USD" ? "" : code + " ") + "현금", arrow(money(cash), money(moved)))];
    const head = [S.el("b", "", "주문 금액"), S.el("b", "", money(m.result.amount) + (code !== "USD" && m.result.amount_usd !== null ? " (" + S.usd(m.result.amount_usd) + ")" : ""))];
    const node = app.narrow() ? S.box("effect", S.fold("effect", head[0], head[1], () => S.box("", ...rest().filter(item => item !== risk))), risk) : S.box("effect", S.box("kv big", ...head), ...rest());
    if (after.risk_after === null && after.note) node.append(S.el("p", "warn-text", after.note));
    if (form.side === "buy" && moved < 0) node.append(S.el("p", "down strong", (S.core.brokerOn(S.store.state) ? "" : "기록상 ") + "현금보다 큰 주문입니다. 수량을 줄이세요."));
    return node;
  }

  // ---- The plan kept on the server, slice by slice.
  function differs(target, form, m) {
    const plan = store.data?.plan;
    if (!plan) return true;
    const gap = plan.slices.length > 1 ? (Date.parse(plan.slices[1].at) - Date.parse(plan.slices[0].at)) / 60000 : null;
    const finished = plan.slices.every(slice => sliceState(plan, slice).done);
    return finished || plan.symbol !== target.symbol || plan.side !== form.side || Number(plan.limit) !== m.limit || plan.qty !== m.result.qty || plan.slices.length !== m.count
      || (gap !== null && gap !== m.gap) || (form.market !== "" && plan.market !== form.market);
  }
  function sliceState(plan, slice) {
    const now = Date.now() + skew, next = plan.slices[slice.index];
    const attempt = store.data.attempts.find(item => item.key === plan.id + ":" + slice.index);
    const from = slice.at ? Date.parse(slice.at) : 0, to = slice.at ? (next ? Date.parse(next.at) : plan.sessionClose) : Infinity;
    const done = Boolean(attempt && attempt.state !== "blocked");
    const fill = attempt?.orderId ? store.today?.orders?.find(item => item.orderNo === attempt.orderId) : null;
    return { attempt, done, missed: !done && now >= to, waiting: !done && now < from, from, fill };
  }
  const stuckStates = ["unknown", "confirmation_required", "pending"];
  const stuck = () => store.data?.attempts.find(item => stuckStates.includes(item.state)) ?? null;
  const describe = intent => (intent.symbol || "원주문 " + intent.orderNo) + " " + intent.qty + "주 " + sideNames[intent.action];

  function planSection() {
    const plan = store.data.plan, narrow = app.narrow();
    const section = S.el("section", "progress", null, { "aria-label": "분할 주문 진행" });
    if (!plan) {
      section.append(S.el("h2", "", "아직 주문 계획이 없습니다"), S.el("p", "hint", "종목과 수량을 정하고 '이대로 주문 계획 만들기'를 누르면 여기서 회차별로 확인하고 보냅니다."));
      if (store.preview) section.append(confirmBox());
      if (stuck()) section.append(unknownBox());
      return section;
    }
    const states = plan.slices.map(slice => ({ slice, ...sliceState(plan, slice) }));
    const filled = states.reduce((sum, item) => sum + (item.fill?.filled ?? 0), 0);
    const current = states.find(item => !item.done && !item.missed);
    const head = plan.slices.length > 1 ? plan.symbol + " " + plan.qty + "주를 " + plan.slices.length + "번에 나눠 " + sideNames[plan.side] : plan.symbol + " " + plan.qty + "주 " + sideNames[plan.side];
    section.append(S.box("section-head", S.el("h2", "", head), S.el("span", "hint", "체결 " + filled + " / " + plan.qty + "주")),
      S.el("p", "hint", plan.market + ", 지정가 " + money(Number(plan.limit)) + ", 모두 " + money(plan.qty * Number(plan.limit))));
    const blocked = stuck();
    const line = item => {
      const { slice, attempt, done, missed, waiting, fill } = item, now = item === current;
      const full = fill && fill.remaining === 0 && fill.filled > 0;
      const text = done ? full ? "체결 완료" : fill?.filled ? "일부 체결 " + fill.filled + " / " + slice.qty + "주" : stateNames[attempt.state]
        : missed ? "지나감, 건너뜀" : blocked ? "잠김, 앞 주문 확인 뒤 가능" : now && store.preview ? "보내기 전 확인 중" : waiting ? "예정" : now ? "지금 보낼 차례" : "예정";
      const tone = full ? "up" : done && stuckStates.includes(attempt.state) || (blocked && !done && !missed) ? "warn-text" : now && !waiting ? "blue" : done ? "" : "soft";
      const node = S.el("li", now ? "on" : ""), track = app.div("track thin"), part = app.div("");
      part.style.width = (fill ? Math.min(100, fill.filled / slice.qty * 100) : 0) + "%";
      track.append(part);
      node.append(S.el("b", "", slice.index + "회차"), S.el("span", "soft", slice.at ? shortClock(slice.at) : "지금"), S.el("span", "", slice.qty + "주"), S.el("span", tone, text), track);
      return node;
    };
    const list = app.el("ol", null, { class: "rounds", "aria-label": "회차" });
    if (narrow && states.length > 1 && !S.ui.open.rounds) list.append(line(current ?? states.at(-1))); else list.append(...states.map(line));
    section.append(list);
    if (narrow && states.length > 1) section.append(app.button(S.ui.open.rounds ? "이번 회차만 보기" : "모든 회차 보기", () => { S.ui.open.rounds = !S.ui.open.rounds; app.render(); }, { class: "link", "aria-expanded": String(S.ui.open.rounds === true) }));
    if (blocked) section.append(unknownBox());
    else if (store.preview) section.append(confirmBox());
    else if (current) {
      const send = actionButton(current.slice.index + "회차 " + current.slice.qty + "주 확인하기", () => preview({ planId: plan.id, index: current.slice.index }), "btn primary big");
      if (current.waiting) send.disabled = true;
      section.append(send);
      if (current.waiting) section.append(S.box("actions", S.el("span", "", shortClock(current.slice.at) + "부터 보낼 수 있습니다."), actionButton("시각 새로고침", () => run("state", loadState), "btn")));
      if (states.length > 1) section.append(S.el("p", "hint", "시각이 되어도 자동으로 보내지 않습니다. 놓친 회차는 건너뛰고, 못 채운 수량은 다음 회차에 더하지 않습니다."));
    } else section.append(S.el("p", "hint", "이 계획에서 더 보낼 회차가 없습니다."));
    return section;
  }

  // Orders of this New York day sent from this Site, as the daily cap counts them.
  function sentToday() {
    const dayOf = at => new Date(at).toLocaleDateString("sv", { timeZone: "America/New_York" }), day = dayOf(Date.now() + skew);
    const list = store.data.attempts.filter(item => item.intent.action !== "cancel" && ["accepted", ...stuckStates].includes(item.state) && dayOf(item.at) === day);
    return list.length + "건, " + money(list.reduce((sum, item) => sum + item.intent.qty * Number(item.intent.limit), 0));
  }
  function confirmBox() {
    const p = store.preview, o = p.preview, info = p.info || {}, node = S.el("div", "confirm", null, { role: "group", "aria-label": "주문 확인" });
    if (o) {
      const target = info.order, symbol = o.symbol || target?.symbol || "원주문 " + o.orderNo, cancel = o.action === "cancel", index = store.data.plan?.slices.find(slice => p.index === slice.index)?.index;
      const what = symbol + " " + o.qty + "주";
      node.append(S.el("p", "hint", (index && store.data.plan.slices.length > 1 ? index + "회차 " : "") + sideNames[o.action] + (o.orderNo ? ", 원주문 " + o.orderNo : "")),
        S.el("strong", "", what + (cancel ? " 취소" : ", " + money(o.qty * Number(o.limit)))));
      const fact = (label, text) => node.append(S.pair(label, text));
      if (!cancel) fact("지정가", money(Number(o.limit)));
      fact("거래소", o.market || marketNames[target?.market] || "—");
      if (info.price) fact("현재가", money(info.price) + (info.quoteAt ? " (" + info.quoteAgeSeconds + "초 전)" : ""));
      if (info.marketState) fact("장 상태", info.marketState === "004" ? "정규장" : info.marketState);
      if (typeof info.orderable === "number") fact("주문가능 금액", money(info.orderable));
      if (typeof info.sellable === "number") fact("매도가능 수량", info.sellable + "주");
      if (!cancel) fact("이 Site에서 오늘 보낸 주문", sentToday());
      if (info.openSame) node.append(S.el("p", "warn-text strong", "같은 종목, 같은 방향의 미체결 주문이 " + info.openSame + "건 있습니다."));
      if (p.state === "prepared") {
        node.append(S.el("p", "strong", "누르면 메리츠 실계좌로 " + (cancel ? "취소 요청이" : "주문이") + " 나갑니다. 확인은 " + clock(p.expires) + "까지 유효합니다."));
        node.append(S.box("actions", actionButton(what + " " + sideNames[o.action] + (cancel || o.action === "modify" ? " 보내기" : " 주문 보내기"), submit, "btn primary big"), actionButton("돌아가기", closePreview, "btn big")));
      }
    }
    for (const reason of p.reasons || []) node.append(app.notice(reason));
    if (p.state === "locked") node.append(app.notice("실주문 잠금 상태입니다. 확인만 했고 보낼 수 없습니다."));
    if (p.state !== "prepared") node.append(S.box("actions", actionButton("돌아가기", closePreview, "btn")));
    return node;
  }
  const closePreview = () => { store.preview = null; app.render(); };

  function unknownBox() {
    const item = stuck(), node = S.el("div", "unknown", null, { role: "alert" });
    node.append(S.el("strong", "", describe(item.intent) + " 주문이 접수됐는지 아직 모릅니다"),
      S.el("p", "", (item.state === "confirmation_required" ? "메리츠가 경고 확인을 요구했습니다. " : "메리츠에서 답을 받지 못했습니다. ") + "이미 접수됐을 수 있으니 같은 주문을 다시 보내지 마세요. 확인될 때까지 새 주문을 막아 두었습니다."),
      actionButton("증권사 내역과 대조", () => reconcile(item.id), "btn dark big"));
    const c = store.compare;
    if (c?.outcome === "none") node.append(S.el("p", "", c.earlier ? "지난 거래일에 보낸 주문이라 당일 내역으로는 확인할 수 없습니다. 메리츠 앱의 주문 내역에서 없는지 확인한 뒤 누르세요."
      : "당일 주문 내역에서 일치하는 주문을 찾지 못했습니다. 메리츠 앱에서도 없는지 확인한 뒤 누르세요."),
    actionButton(c.earlier ? "지난 주문 내역에도 없음, 확인함" : "내역에 없음, 메리츠 앱에서도 확인함", () => reconcile(c.id, { notFound: true, checkedHistory: c.earlier }), "btn"));
    else if (c) {
      node.append(S.el("p", "", "비슷한 주문이 있습니다. 메리츠 앱과 비교해 이 제출에 해당하는 주문을 고르세요. 해당하는 주문이 없으면 잠금을 풀 수 없으니 메리츠 앱에서 확인하세요."));
      for (const row of c.candidates) node.append(actionButton("주문번호 " + row.orderNo + ", " + row.symbol + " " + row.qty + "주, " + row.date + " " + row.time, () => reconcile(c.id, { orderNo: row.orderNo, date: row.date }), "btn"));
    }
    return node;
  }

  function changeBox() {
    const c = store.change;
    if (!c) return null;
    const input = (label, key) => S.live("c-" + key, c[key], next => { c[key] = next; }, { "aria-label": label });
    const node = S.el("div", "change", null, { role: "group", "aria-label": sideNames[c.action] + " 입력" });
    node.append(S.el("b", "", c.order.symbol + " 주문 " + c.order.orderNo + " " + sideNames[c.action]), S.box("grid2", S.labelled(sideNames[c.action] + " 수량", input(sideNames[c.action] + " 수량", "qty"), "주"),
      c.action === "modify" ? S.labelled("새 지정가", input("새 지정가", "limit"), "$") : null), S.box("actions", actionButton(sideNames[c.action] + " 확인하기", () => preview({ key: crypto.randomUUID(),
      change: { action: c.action, date: c.order.date, orderNo: c.order.orderNo, qty: Number(c.qty), limit: String(c.limit).trim() } }), "btn primary"), actionButton("닫기", () => { store.change = null; app.render(); }, "btn")));
    return node;
  }
  function todaySection() {
    const today = store.today, narrow = app.narrow(), orders = today?.orders ?? [];
    const refresh = actionButton(store.busy === "today" ? "조회 중" : "체결 조회", () => run("today", loadToday), "link");
    const actionsFor = item => {
      const node = app.div("row-actions");
      if (item.changeable > 0 && item.kind !== "2" && item.limitOrder) for (const action of ["modify", "cancel"]) node.append(actionButton(sideNames[action], () => {
        store.preview = null;
        store.change = { action, order: item, qty: String(item.changeable), limit: String(item.price ?? "") };
        app.render();
      }, action === "cancel" ? "btn red" : "btn"));
      return node;
    };
    const kindOf = item => item.kind === "1" ? "정정 " : item.kind === "2" ? "취소 " : "";
    const refused = item => item.rejected || (["1", "2"].includes(item.status) ? "거부" : "");
    const body = () => {
      const node = S.box("today", today ? null : S.el("p", "hint", "체결 조회를 누르면 메리츠의 당일 주문을 가져옵니다."), today && !orders.length ? S.el("p", "", "당일 주문이 없습니다.") : null);
      if (orders.length && narrow) for (const item of orders) node.append(S.box("today-row", S.box("", S.el("b", "", item.symbol + " " + (kindOf(item) || "") + (sideNames[item.side] || "") + " " + item.qty + "주"),
        S.el("small", "", money(item.price) + ", " + (refused(item) || "체결 " + item.filled + " / 미체결 " + item.remaining)), S.el("small", "", "주문번호 " + item.orderNo)), actionsFor(item)));
      else if (orders.length) node.append(table(["주문번호", "주문", "지정가", "체결 / 미체결", "정정·취소"], orders.map(item => [item.orderNo, item.symbol + " " + kindOf(item) + (sideNames[item.side] || "") + " " + item.qty + "주",
        money(item.price), refused(item) || item.filled + " / " + item.remaining + "주", actionsFor(item)]), "당일 주문"));
      const limit = store.data.limits;
      node.append(...[changeBox(), today ? S.el("p", "hint", clock(today.fetched_at) + " 조회") : null,
        S.el("p", "hint", limit ? "하루 상한 " + limit.dailyCount + "건, " + money(limit.dailyUsd) + " 가운데 " + sentToday() + " 사용" : "주문 상한을 아직 저장하지 않았습니다")].filter(Boolean));
      if (narrow) node.append(refresh);
      return node;
    };
    const section = S.el("section", "", null, { "aria-label": "당일 주문" });
    const open = orders.reduce((sum, item) => sum + (item.kind === "2" ? 0 : item.remaining || 0), 0);
    if (narrow) section.append(S.fold("today", S.el("h2", "", "당일 주문"), S.el("b", open ? "risk" : "", today ? orders.length + "건" + (open ? ", 미체결 " + open + "주" : "") : "조회 전"), body));
    else section.append(S.box("section-head", S.el("h2", "", "당일 주문"), refresh), body());
    return section;
  }

  function attemptsFold() {
    const list = store.data.attempts.slice(0, 10);
    if (!list.length) return null;
    return S.fold("attempts", S.el("h2", "", "이 Site에서 보낸 기록"), S.el("span", "", "최근 " + list.length + "건"), () => table(["시각", "주문", "결과", "주문번호"], list.map(item =>
      [S.stamp(item.at), describe(item.intent), stateNames[item.state] + (item.message ? ", " + item.message : ""), item.orderId || "—"]), "제출 기록"));
  }
  function limitsFold() {
    const saved = store.data.limits;
    if (!saved && S.ui.open.limits === undefined) S.ui.open.limits = true;
    const body = () => {
      const node = app.div("limits"), grid = app.div("grid4");
      if (!saved) node.append(app.notice("상한을 저장하기 전에는 주문을 보낼 수 없습니다. 취소는 가능합니다. 중계 서버에도 별도 상한(기본 5,000 USD, 1,000주)이 있습니다."));
      for (const [key, label, unit] of [["maxOrderUsd", "1건 금액", "$"], ["maxOrderQty", "1건 수량", "주"], ["dailyCount", "하루 건수", "건"], ["dailyUsd", "하루 금액", "$"]])
        grid.append(S.labelled(label, S.live("l-" + key, limits[key], next => { limits[key] = next; }, { "aria-label": label }), unit));
      node.append(grid, S.box("actions", actionButton("상한 저장", saveLimits, "btn")));
      return node;
    };
    return S.fold("limits", S.el("h2", "", "주문 상한"), S.el("span", "", saved ? "1건 " + money(saved.maxOrderUsd) + ", 하루 " + money(saved.dailyUsd) : "저장 안 됨"), body);
  }

  function view() {
    const blocked = S.gate("주문");
    if (blocked) return blocked;
    const node = S.box("page orders"), state = S.store.state, value = S.orderValuation(state), target = S.orderTarget(state);
    if (!store.loaded && !store.busy && !store.error) queueMicrotask(() => run("state", loadState));
    const messages = [S.noticeLine(), S.store.watch?.status === "ok" ? null : S.watchStatus(), store.error && store.error !== stateNames.unknown ? app.notice(store.error) : null,
      store.message ? S.el("p", "pf-status", store.message, { role: "status" }) : null,
      store.busy && store.busy !== "state" ? S.el("p", "pf-status", store.busy === "submit" ? "주문을 전송하는 중입니다." : "처리 중입니다.", { role: "status" }) : null].filter(Boolean);
    if (store.loaded) {
      if (!store.data.configured) messages.push(app.notice("메리츠 중계 서버 설정이 아직 없습니다. 계산과 계획만 됩니다."));
      else if (!store.data.armed) messages.push(S.el("p", "pf-status", "실주문은 잠겨 있습니다. 주문 확인과 체결 조회만 됩니다."));
      if (!store.data.marketOpen) messages.push(S.el("p", "hint", "지금은 미국 정규장 시간이 아닙니다."));
    }
    const right = S.box("order-side");
    if (store.loaded) right.append(...[planSection(), todaySection(), attemptsFold(), limitsFold()].filter(Boolean));
    else right.append(S.el("p", "muted", store.error ? "주문 상태를 불러오지 못했습니다." : "주문 상태를 불러오는 중입니다."), ...(store.error ? [actionButton("다시 불러오기", () => run("state", loadState), "btn")] : []));
    // On a phone the question in front of the owner comes alone: a preview to confirm or an order to check.
    const focus = app.narrow() && store.loaded && (store.preview || stuck());
    node.append(...messages, S.box("order-grid", focus ? null : target ? orderForm(state, value, target) : targetPicker(value), right));
    // The reply redraws the screen; a value typed meanwhile would be lost.
    if (store.busy && store.busy !== "state") for (const field of node.querySelectorAll("input, select")) field.disabled = true;
    return node;
  }

  const base = window.ownerPortfolio, S = base.shared;
  base.views.orders = view;
  const connect = base.connect;
  base.connect = api => { app = api; connect(api); };
})();
