// `메리츠 계좌`: the owner's real Meritz balances and limit orders (owner-portfolio-site/README.md "Meritz account").
// The page never holds a key. An order is a server-side preview first; only the separate confirm button sends it, once.
(() => {
  const api = window.ownerPortfolio;
  let app = null;
  const state = { status: "idle", account: null, orders: null, error: "", form: null, preview: null, result: null, busy: false, message: "" };
  const exchanges = [["0537", "나스닥"], ["0321", "뉴욕(NYSE)"], ["0066", "아멕스"]];
  const statusNames = { preview: "미리보기", sending: "전송 중(확인 필요)", accepted: "접수됨", rejected: "거절", warning: "경고(미접수)",
    unknown: "접수 여부 모름", dry_run: "연습(전송 안 함)" };
  const finite = value => typeof value === "number" && Number.isFinite(value);
  const amount = (value, code) => finite(value)
    ? new Intl.NumberFormat("ko", { maximumFractionDigits: code === "KRW" ? 0 : 4, minimumFractionDigits: code === "KRW" ? 0 : 2 }).format(value) + (code ? " " + code : "")
    : "—";
  const pct = value => finite(value) ? value.toFixed(2) + "%" : "—";
  const emptyForm = () => ({ market: "us", side: "buy", symbol: "", exchange: "0537", qty: "", price: "" });

  async function call(path, body) {
    const response = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      cache: "no-store", redirect: "error" } : { cache: "no-store", redirect: "error" });
    const data = (response.headers.get("content-type") || "").includes("json") ? await response.json() : null;
    if (!response.ok) throw Object.assign(new Error(data?.error || "요청을 처리하지 못했습니다."), { status: response.status });
    return data;
  }
  async function load() {
    state.status = "loading";
    state.error = "";
    rerender();
    try {
      const [account, orders] = await Promise.all([call("/api/broker/account"), call("/api/broker/orders")]);
      Object.assign(state, { account, orders, status: "ready" });
    } catch (error) {
      Object.assign(state, { status: "error", error: error.message });
    }
    rerender();
  }
  async function reloadOrders() {
    try { state.orders = await call("/api/broker/orders"); } catch (error) { state.message = error.message; }
  }
  function rerender() { if (app && app.active() === "broker") app.render(); }

  async function makePreview(warnAck = false) {
    state.busy = true;
    state.message = "";
    state.result = null;
    rerender();
    try {
      const form = state.form;
      const data = await call("/api/broker/orders/preview", { market: form.market, side: form.side, symbol: form.symbol, exchange: form.exchange,
        qty: Number(form.qty), price: form.price === "" ? null : form.price, warn_ack: warnAck });
      state.preview = data.order;
    } catch (error) {
      state.message = error.message;
    }
    state.busy = false;
    rerender();
  }
  async function confirmPreview() {
    if (!state.preview || state.busy) return;
    state.busy = true;
    rerender();
    try {
      const data = await call("/api/broker/orders/send", { id: state.preview.id, confirm: true });
      state.result = { ...data.order, resend: data.resend };
    } catch (error) {
      state.message = error.message;
    }
    state.preview = null;
    state.busy = false;
    await reloadOrders();
    rerender();
  }

  function describe(order) {
    const where = order.market === "us" ? "미국 " + (order.exchange_name || "") : "한국";
    return where + " · " + order.symbol + " · " + (order.side === "buy" ? "매수" : "매도") + " " + order.qty + "주 × 지정가 "
      + amount(order.price, order.currency) + " = " + amount(order.amount, order.currency);
  }
  function table(label, columns, rows) {
    const wrap = app.div("pf-table-wrap");
    const node = app.el("table", null, { class: "pf-table", "aria-label": label });
    const head = app.el("tr");
    for (const [, caption] of columns) head.append(app.el("th", caption));
    const thead = app.el("thead");
    thead.append(head);
    const body = app.el("tbody");
    for (const row of rows) {
      const tr = app.el("tr");
      for (const [key] of columns) {
        const value = typeof key === "function" ? key(row) : row[key];
        const td = app.el("td");
        if (value instanceof Node) td.append(value); else td.textContent = value ?? "";
        tr.append(td);
      }
      body.append(tr);
    }
    node.append(thead, body);
    wrap.append(node);
    return wrap;
  }
  function section(title, data, build) {
    const card = app.el("section", null, { class: "card pf-card" });
    card.append(app.el("h2", title));
    if (!data) card.append(app.el("p", "불러오지 않았습니다.", { class: "muted" }));
    else if (!data.ok) card.append(app.notice("가져오지 못했습니다: " + data.error));
    else if (!data.rows.length) card.append(app.el("p", "없음", { class: "muted" }));
    else card.append(build(data.rows));
    return card;
  }
  function sellButton(row, market) {
    return app.button("매도 준비", () => {
      state.form = { market, side: "sell", symbol: row.symbol, exchange: row.exchange && exchanges.some(([code]) => code === row.exchange) ? row.exchange : "0537",
        qty: String(Math.floor(row.sellable ?? row.qty ?? 0) || ""), price: finite(row.price) ? String(row.price) : "" };
      state.preview = null;
      state.result = null;
      rerender();
      document.getElementById("broker-order")?.scrollIntoView();
    }, { "aria-label": row.symbol + " 매도 준비" });
  }

  function orderCard(status) {
    const card = app.el("section", null, { class: "card pf-card", id: "broker-order" });
    card.append(app.el("h2", "주문 (지정가만)"));
    const form = state.form;
    const row = app.div("pf-form-row");
    const input = (label, key, attrs = {}) => {
      const wrapper = app.el("label", label);
      const node = app.el("input", null, { "aria-label": label, value: form[key], ...attrs });
      node.addEventListener("input", () => { form[key] = node.value; state.preview = null; });
      wrapper.append(node);
      return wrapper;
    };
    row.append(app.select("시장", form.market, [["us", "미국"], ["kr", "한국"]], value => { form.market = value; state.preview = null; rerender(); }));
    row.append(app.select("매수/매도", form.side, [["buy", "매수"], ["sell", "매도"]], value => { form.side = value; state.preview = null; rerender(); }));
    row.append(input(form.market === "us" ? "심볼" : "종목코드", "symbol", { autocomplete: "off", placeholder: form.market === "us" ? "AAPL" : "005930" }));
    if (form.market === "us") row.append(app.select("거래소", form.exchange, exchanges, value => { form.exchange = value; state.preview = null; }));
    row.append(input("수량(주)", "qty", { inputmode: "numeric" }));
    row.append(input("지정가", "price", { inputmode: "decimal" }));
    const previewButton = app.button("미리보기", () => makePreview(false));
    previewButton.disabled = state.busy;
    row.append(previewButton);
    card.append(row);
    card.append(app.el("p", "1건 상한: " + amount(status.limits.max_usd, "USD") + " · " + amount(status.limits.max_krw, "KRW") + " · "
      + status.limits.max_qty + "주 · 24시간 " + status.limits.max_daily + "건. 시장가·정정·취소는 이 화면에서 하지 않습니다.", { class: "muted" }));
    if (state.message) card.append(app.notice(state.message));
    if (state.preview) {
      const box = app.div("pf-banner broker-preview");
      box.append(app.el("strong", "확인: " + describe(state.preview)));
      box.append(app.el("p", state.preview.mode === "live"
        ? "아래 버튼을 누르면 메리츠 실계좌로 이 주문이 한 번 전송됩니다. 3분 안에 누르지 않으면 미리보기가 만료됩니다."
        : "연습 모드입니다. 버튼을 눌러도 메리츠로 보내지 않고 기록만 남깁니다."));
      const actions = app.div("pf-form-row");
      const send = app.button(state.preview.mode === "live" ? "이 주문 실제 전송" : "연습 전송(보내지 않음)", confirmPreview,
        { class: state.preview.mode === "live" ? "broker-live" : "" });
      if (state.busy) send.disabled = true;
      actions.append(send, app.button("취소", () => { state.preview = null; rerender(); }));
      box.append(actions);
      card.append(box);
    }
    if (state.result) {
      const result = state.result;
      const line = (statusNames[result.status] || result.status) + " · " + describe(result)
        + (result.order_no ? " · 주문번호 " + result.order_no : "") + (result.result_message ? " · " + result.result_message : "");
      card.append(result.status === "accepted" || result.status === "dry_run" ? app.el("p", line, { class: "pf-status" }) : app.notice(line));
      if (result.status === "warning" && result.resend) {
        card.append(app.button("경고 내용을 확인했고 다시 미리보기", () => makePreview(true)));
      }
    }
    return card;
  }

  function view() {
    app = app || api.app();
    if (!state.form) state.form = emptyForm();
    if (state.status === "idle") load();
    const page = app.div("pf-page");
    const head = app.div("pf-head");
    head.append(app.el("h1", "메리츠 계좌"));
    const status = state.account || state.orders;
    if (status) {
      head.append(app.el("span", status.mode === "live" ? "실전 주문 모드" : "연습 모드 · 주문이 나가지 않음",
        { class: status.mode === "live" ? "pf-badge pf-badge-warn" : "pf-badge" }));
    }
    head.append(app.button("새로고침", load));
    page.append(head);
    if (state.status === "loading" && !status) { page.append(app.el("p", "메리츠 계좌를 불러오는 중입니다.")); return page; }
    if (state.status === "error") { page.append(app.notice("불러오지 못했습니다: " + state.error)); return page; }
    if (!status) return page;
    if (!status.configured) {
      page.append(app.notice("메리츠 앱키가 아직 없습니다. Sites의 이 사이트 설정에 메리츠 앱키와 시크릿 두 값을 저장하면 잔고가 보입니다."));
      return page;
    }
    page.append(app.el("p", "메리츠 실계좌 기준 · 조회 " + new Date(state.account.fetched_at).toLocaleString("ko"), { class: "muted" }));
    const sections = state.account.sections || {};
    page.append(section("달러 등 외화 현금", sections.overseas_cash, rows => table("외화 현금", [
      ["currency", "통화"], [row => amount(row.cash, row.currency), "외화 예수금"], [row => amount(row.cash_estimated, row.currency), "추정 예수금"],
      [row => amount(row.stock_value, row.currency), "해외주식 평가"], [row => amount(row.value_krw, "KRW"), "원화 환산"]], rows)));
    page.append(section("해외 주문 가능 금액", sections.overseas_orderable, rows => table("해외 주문 가능 금액", [
      ["currency", "통화"], [row => amount(row.orderable, row.currency), "주문 가능"], [row => amount(row.orderable_krw, "KRW"), "원화 기준"]], rows)));
    page.append(section("해외 보유 종목", sections.overseas_holdings, rows => table("해외 보유 종목", [
      [row => app.el("b", row.symbol), "종목"], ["name", "이름"], [row => app.number(row.qty), "수량"], [row => amount(row.avg_price, row.currency), "평단"],
      [row => amount(row.price, row.currency), "현재가"], [row => amount(row.value, row.currency), "평가액"], [row => amount(row.pnl, row.currency), "평가손익"],
      [row => pct(row.pnl_pct), "수익률"], [row => sellButton(row, "us"), ""]], rows)));
    page.append(section("원화 예수금", sections.domestic_cash, rows => table("원화 예수금", [
      [row => amount(row.cash, "KRW"), "예수금"], [row => amount(row.cash_d2, "KRW"), "D+2 예수금"], [row => amount(row.orderable, "KRW"), "주문 가능 현금"]], rows)));
    page.append(section("국내 보유 종목", sections.domestic_holdings, rows => table("국내 보유 종목", [
      [row => app.el("b", row.symbol), "종목"], ["name", "이름"], [row => app.number(row.qty), "수량"], [row => amount(row.avg_price, "KRW"), "평단"],
      [row => amount(row.price, "KRW"), "현재가"], [row => amount(row.value, "KRW"), "평가액"], [row => amount(row.pnl, "KRW"), "평가손익"],
      [row => pct(row.pnl_pct), "수익률"], [row => sellButton({ ...row, sellable: row.qty }, "kr"), ""]], rows)));
    page.append(orderCard(status));
    const orderSections = state.orders?.sections || {};
    const orderColumns = currency => [["order_no", "주문번호"], [row => app.el("b", row.symbol), "종목"], [row => row.side === "buy" ? "매수" : "매도", "구분"],
      [row => app.number(row.qty), "수량"], [row => amount(row.price, currency), "지정가"], [row => app.number(row.filled), "체결"],
      [row => app.number(row.unfilled), "미체결"], ["time", "시각"], ["refused", "거부 사유"]];
    page.append(section("오늘 해외 주문 (메리츠)", orderSections.overseas_today, rows => table("오늘 해외 주문", orderColumns("USD"), rows)));
    page.append(section("오늘 국내 주문 (메리츠)", orderSections.domestic_today, rows => table("오늘 국내 주문", orderColumns("KRW"), rows)));
    const log = (state.orders?.log || []).filter(row => row.status !== "preview");
    const logCard = app.el("section", null, { class: "card pf-card" });
    logCard.append(app.el("h2", "이 화면에서 보낸 기록"));
    logCard.append(log.length ? table("이 화면에서 보낸 기록", [[row => new Date(row.sent_at || row.created_at).toLocaleString("ko"), "시각"],
      [row => row.mode === "live" ? "실전" : "연습", "모드"], [row => describe(row), "주문"], [row => statusNames[row.status] || row.status, "결과"],
      ["order_no", "주문번호"], ["result_message", "메시지"]], log) : app.el("p", "없음", { class: "muted" }));
    page.append(logCard);
    return page;
  }

  api.views.broker = view;
  const connect = api.connect;
  let shared = null;
  api.connect = shell => { shared = shell; connect(shell); };
  api.app = () => shared;
})();
