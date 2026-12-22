// Owner-only `내 포트폴리오` and `주문 관리` on the separate private Site (owner-portfolio-site/README.md).
// The Site admits only the owner and the Worker checks the owner on every request. Data lives only in this Site's D1
// row and in this page's memory: nothing is written to browser storage or logs. Plans are never sent to a broker.
(() => {
  const core = portfolioCore;
  // A page restored from the back-forward cache is reloaded so it always asks the Worker who is signed in.
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

  let app = null;
  const store = { status: "idle", locked: null, check: null, message: "", version: 0, state: null, updated: null, error: "", saving: false };
  const ui = { selected: null, entry: "holdings", importKind: "holdings", csv: "", preview: null, importError: "", draft: null,
    draftKey: null, notice: "", recorded: false };
  const historyMemo = new Map();
  const txNames = { buy: "매수", sell: "매도", dividend: "배당", interest: "이자", fx: "환전", fee: "수수료" };
  const tierModeNames = { price: "가격 직접", atr: "ATR 방식", pct: "트레일링 %", initial: "초기 손절" };
  const sliceNames = { filled: "체결", unfilled: "미체결", unsent: "미발주" };

  const finite = value => typeof value === "number" && Number.isFinite(value);
  const today = () => new Date().toLocaleDateString("sv");
  const nowStamp = () => new Date().toISOString();
  const digits = code => ["KRW", "JPY"].includes(code) ? 0 : 2;
  function money(value, code = "USD", unknown = "미산정") {
    if (!finite(value)) return unknown;
    return new Intl.NumberFormat("ko", { minimumFractionDigits: digits(code), maximumFractionDigits: digits(code) }).format(value) + " " + code;
  }
  function price(value, code) {
    if (!finite(value)) return "—";
    return new Intl.NumberFormat("ko", { maximumFractionDigits: value >= 1000 ? 2 : 4 }).format(value) + (code ? " " + code : "");
  }
  const share = value => finite(value) ? value.toFixed(2) + "%" : "—";
  const toNumber = value => value === "" || value === null || value === undefined ? null : Number(String(value).replace(/,/g, ""));
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const clone = value => JSON.parse(JSON.stringify(value));

  // ---- Data loading and saving (owner-only routes; every request is checked again by the Worker).
  async function request(path, options = {}) {
    const response = await fetch(path, { ...options, cache: "no-store", redirect: "error" });
    const type = response.headers.get("content-type") || "";
    const body = type.includes("json") ? await response.json() : null;
    if (!response.ok) throw Object.assign(new Error(body?.error || body?.message || "요청을 처리하지 못했습니다."), { status: response.status, body });
    return body;
  }

  function load(force = false) {
    if (store.status === "loading" || (store.status === "ready" && !force)) return;
    store.status = "loading";
    (async () => {
      try {
        const [body, watch] = await Promise.all([request("/api/portfolio"), request("/api/watchlist").catch(error => ({
          status: "error", error: error.message, items: [], last_success_at: null }))]);
        store.watch = watch;
        Object.assign(store, { status: "ready", locked: false, version: body.version, state: body.state, updated: body.updated_at, error: "" });
      } catch (error) {
        Object.assign(store, { status: "error", error: error.message });
      } finally {
        rerender();
      }
    })();
  }

  function rerender() {
    if (app) app.render();
  }

  async function save(mutate, message = "저장했습니다.") {
    if (store.saving || !store.state) return false;
    let next;
    try {
      next = clone(store.state);
      mutate(next);
      next = core.cleanState(next);
    } catch (error) {
      ui.notice = error.message;
      rerender();
      return false;
    }
    store.saving = true;
    ui.noticeText = null;
    rerender();
    try {
      const body = await request("/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: store.version, state: next }) });
      Object.assign(store, { version: body.version, state: body.state, updated: body.updated_at });
      ui.notice = message;
      return true;
    } catch (error) {
      ui.notice = error.message;
      if (error.status === 409) store.status = "stale";
      return false;
    } finally {
      store.saving = false;
      rerender();
    }
  }

  // ---- GSR watchlist (read-only, fetched by this Site's server from GSR): starred assets, saved delayed close and
  // confirmed pivot/stop. GSR stays the only source; nothing here can change it. No live quotes.
  function watchRows() {
    return (store.watch?.items || []).map(item => ({ id: item.asset_id, symbol: item.symbol, name: item.name, currency: item.currency || "",
      close: item.close, last_daily_date: item.last_daily_date, data_stale: item.data_stale === true, level: item.level, stage: item.stage_label }));
  }
  function catalogRow(item) {
    const rows = watchRows();
    if (item.asset_id) {
      const found = rows.find(row => row.id === item.asset_id);
      if (found) return found;
    }
    return rows.find(row => row.symbol === item.symbol && row.currency === item.currency) || null;
  }
  function currencyOf(row) {
    return row?.currency || "";
  }
  const watchFailed = () => store.watch?.status !== "ok";
  // Shared by the GSR watchlist line and the Meritz panel.
  const stamp = value => value ? new Date(value).toLocaleString("ko", { dateStyle: "short", timeStyle: "short" }) : "없음";
  function watchStatus() {
    const watch = store.watch;
    if (!watch) return null;
    if (watch.status === "ok") {
      return app.el("p", "GSR 관심종목 " + watch.items.length + "개 · 갱신 " + stamp(watch.fetched_at) + " · 읽기 전용", { class: "pf-status" });
    }
    return app.notice("GSR 관심종목을 가져오지 못했습니다: " + (watch.error || "원인 미상") + " · 마지막 갱신 " + stamp(watch.last_success_at)
      + (watch.items.length ? " (이전 목록 표시 중, 가격은 오래된 값으로 취급)" : ""));
  }
  function quoteOf(position, plan) {
    if (plan?.price_override) {
      const age = (Date.now() - Date.parse(plan.price_override.as_of)) / 86400000;
      return { price: plan.price_override.price, date: plan.price_override.as_of.slice(0, 16).replace("T", " "), source: "수동 입력",
        stale: !Number.isFinite(age) || age > core.STALE_DAYS };
    }
    const row = catalogRow(position);
    if (!row || !finite(row.close)) return { price: null, source: "가격 없음", stale: false };
    return { price: row.close, date: row.last_daily_date || "날짜 없음", source: "GSR 저장 종가", stale: row.data_stale === true || watchFailed(), row };
  }
  function quotes(state) {
    const result = new Map();
    for (const position of core.positions(state).list) result.set(position.key, quoteOf(position, state.position_plans[position.key]));
    return result;
  }
  function valuation(state = store.state) {
    return core.valuate(state, quotes(state), Date.now());
  }
  // This Site has no price history: the highest high since entry and ATR(20) are entered by hand.
  function bars() {
    return [];
  }

  // ---- Small builders.
  function field(label, input, hint) {
    const wrapper = app.el("label", null, { class: "pf-field" });
    wrapper.append(app.el("span", label), input);
    if (hint) wrapper.append(app.el("small", hint));
    return wrapper;
  }
  function input(value, attrs = {}) {
    const node = app.el("input", null, { type: "text", ...attrs });
    node.value = value ?? "";
    return node;
  }
  function numberInput(value, attrs = {}) {
    return input(finite(value) ? String(value) : "", { inputmode: "decimal", ...attrs });
  }
  function choice(label, current, options, onChange) {
    return app.select(label, current, options, onChange);
  }
  function kpi(label, value, flags = [], tone = "") {
    const node = app.div("pf-kpi" + (tone ? " " + tone : ""));
    node.append(app.el("span", label), app.el("strong", value));
    for (const flag of flags.filter(Boolean)) node.append(app.el("small", flag, { class: "pf-flag" }));
    return node;
  }
  function table(columns, rows, { onRow, selected, label } = {}) {
    const wrap = app.div("pf-table-wrap");
    const tableNode = app.el("table", null, { class: "pf-table", "aria-label": label || "" });
    const head = app.el("tr");
    for (const [, caption] of columns) head.append(app.el("th", caption));
    const thead = app.el("thead");
    thead.append(head);
    const tbody = app.el("tbody");
    for (const row of rows) {
      const tr = app.el("tr");
      if (selected && selected(row)) tr.setAttribute("aria-selected", "true");
      for (const [key] of columns) {
        const value = typeof key === "function" ? key(row) : row[key];
        const td = app.el("td");
        if (value instanceof Node) td.append(value); else td.textContent = value ?? "";
        tr.append(td);
      }
      if (onRow) { tr.tabIndex = 0; tr.addEventListener("click", () => onRow(row));
        tr.addEventListener("keydown", event => { if (event.key === "Enter") onRow(row); }); }
      tbody.append(tr);
    }
    tableNode.append(thead, tbody);
    wrap.append(tableNode);
    return wrap;
  }
  function gate(viewTitle) {
    const node = app.div("section analysis-page pf-page");
    node.append(app.el("h1", viewTitle, { class: "workspace-heading" }));
    if (store.status === "idle" || store.status === "loading") {
      load();
      node.append(app.el("p", "본인 데이터를 불러오는 중입니다.", { class: "muted" }));
      return node;
    }
    if (store.status === "locked") {
      node.append(app.notice(store.message), app.el("p", "공유 GSR 기능에는 영향이 없습니다. 운영 Site에서 본인 확인 점검이 통과해야 열립니다.", { class: "muted" }));
      return node;
    }
    if (store.status === "error") {
      node.append(app.notice(store.error), app.button("다시 불러오기", () => { store.status = "idle"; load(); }));
      return node;
    }
    if (store.status === "stale") {
      node.append(app.notice("다른 화면에서 먼저 저장해 이 화면의 자료가 오래되었습니다."), app.button("새로 불러오기", () => { store.status = "idle"; load(); }));
      return node;
    }
    return null;
  }
  // The latest status message stays for a few seconds across re-renders.
  function noticeLine() {
    if (ui.notice !== ui.noticeText) { ui.noticeText = ui.notice; ui.noticeAt = Date.now(); }
    if (!ui.notice || Date.now() - ui.noticeAt > 8000) return null;
    return app.el("p", ui.notice, { class: "pf-status", role: "status" });
  }

  // ---- 증권사 원본 스냅샷: 손절/주문계획에 쓰는 수동 장부와 합산하지 않는다.
  async function refreshBroker() {
    const b = store.broker ??= {};
    if (b.loading) return;
    b.loading = true; b.error = "";
    rerender();
    try {
      const reply = await request("/api/meritz");
      if (reply?.status === "ok") b.snapshot = reply;
      b.state = reply?.status;
    } catch (e) {
      if (e.status === 401 || e.status === 404) b.snapshot = null;
      b.error = e.message;
    } finally {
      b.loading = false;
      rerender();
    }
  }

  function brokerPanel() {
    const b = store.broker ??= {};
    const node = app.div("pf-card");
    const head = app.div("pf-card-head");
    const btn = app.button(b.loading ? "조회 중" : "메리츠 잔고 불러오기", refreshBroker);
    btn.disabled = !!b.loading;
    head.append(app.el("h2", "메리츠 해외주식 · 읽기 전용"), btn);
    node.append(head, app.el("p", "메리츠 원본 조회입니다. 아래 수동 장부·손절 위험·주문 계획에는 자동 반영하지 않습니다."));
    if (b.loading) node.append(app.el("p", "잔고를 불러오는 중입니다.", {role:"status"}));
    if (b.state === "unconfigured") node.append(app.notice("메리츠 연결 설정이 아직 등록되지 않았습니다."));
    if (b.error) node.append(app.notice(b.error + (b.snapshot ? " 이전 조회값을 표시합니다." : "")));
    if (!b.snapshot) return node;
    const snap = b.snapshot;
    const usdCash = snap.currencies.find(x => x.currency === "USD");
    const power = snap.buying_power.find(x => x.currency === "USD");
    node.append(app.el("p", (b.error ? "이전 조회 " : "조회 ") + stamp(snap.fetched_at), {class:"pf-status"}));
    const total = snap.usd;
    if (total) {
      const label = "메리츠 해외계좌 평가액(USD)" + (total.partial ? " · 부분 합계" : "");
      const strip = app.div("pf-kpis");
      strip.append(kpi(label, money(total.total), total.partial ? ["일부 제외, 아래 목록 참고"] : [], total.partial ? "pf-warn" : ""),
        kpi("예수금 소계(USD 환산)", money(total.cash)), kpi("보유 주식 소계(USD 환산)", money(total.holdings)));
      node.append(strip);
      if (total.partial) {
        const parts = [];
        if (total.excluded_currencies.length) parts.push("환율 없는 통화: " + total.excluded_currencies.join(", "));
        if (total.excluded_holdings.length) parts.push("제외 종목: " + total.excluded_holdings.map(x => x.code + "(" + x.reason + ")").join(", "));
        node.append(app.notice("부분 합계입니다. 0으로 넣지 않고 합계에서 뺐습니다. " + parts.join(" · ")));
      }
    }
    const fx = snap.fx;
    if (fx) {
      const kind = fx.kind === "daily" ? "일별 고시환율, 실시간 아님" : "";
      const rates = fx.rates.map(x => "1 USD = " + price(x.rate, x.currency) + " (" + (x.stale ? "이전 환율, " : "") + "기준일 " + x.date + ")");
      node.append(app.el("p", "환율 출처: " + fx.source + " (" + fx.via + " 경유, " + kind + ")"
        + (rates.length ? " · " + rates.join(" · ") : " · USD만 있어 환산 불필요") + (fx.fetched_at ? " · 환율 조회 " + stamp(fx.fetched_at) : ""), {class:"pf-status"}));
      if (fx.error) node.append(app.notice("환율 조회 실패: " + fx.error + (fx.rates.some(x => x.stale) ? " 마지막으로 성공한 자동 환율(이전 환율)을 사용합니다." : "")));
    }
    node.append(app.el("p", "참고(합계 미포함): 달러 현금 " + money(usdCash?.cash) + " · 달러 주문가능액(일반 기준) " + money(power?.amount)));
    const powers = new Map(snap.buying_power.map(x => [x.currency, x.amount]));
    const accounts = new Map(snap.currencies.map(x => [x.currency,x]));
    const currencies = Array.from(new Set([...accounts.keys(),...powers.keys()])).map(currency=>({
      currency, cash:accounts.get(currency)?.cash, cash_usd:accounts.get(currency)?.cash_usd, estimated:accounts.get(currency)?.estimated, buying:powers.get(currency),
    }));
    if (currencies.length) node.append(table([["currency","통화"],[r=>money(r.cash,r.currency),"현재 예수금"],[r=>money(r.cash_usd,"USD","환율 없음"),"현재 예수금(USD)"],
      [r=>money(r.estimated,r.currency),"추정 예수금(참고)"],[r=>money(r.buying,r.currency),"일반 주문가능액(참고)"]],currencies,{label:"메리츠 외화별 잔액"}));
    const rows = snap.holdings.slice().sort((a,b)=>(b.value_usd ?? -Infinity)-(a.value_usd ?? -Infinity) || a.code.localeCompare(b.code));
    if (rows.length) node.append(table([["code","종목"],["kind","잔고 구분"],[r=>new Intl.NumberFormat("ko",{maximumFractionDigits:10}).format(r.qty),"보유 수량"],
      [r=>price(r.average,r.currency),"평균 매입가"],[r=>price(r.last,r.currency),"메리츠 기준가"],
      [r=>money(r.value,r.currency),"현지통화 평가액"],[r=>money(r.value_usd,"USD",r.value === null ? "평가액 없음" : "환율 없음"),"USD 평가액"]],rows,{label:"메리츠 해외 보유종목"}));
    else node.append(app.el("p","메리츠에서 조회된 보유 종목이 없습니다."));
    return node;
  }

  // ---- 내 포트폴리오
  function portfolioView() {
    const blocked = gate("내 포트폴리오");
    if (blocked) return blocked;
    const state = store.state;
    const value = valuation(state);
    autoRecord(state, value);
    const node = app.div("section analysis-page pf-page");
    const head = app.div("pf-head");
    head.append(app.el("h1", "내 포트폴리오", { class: "workspace-heading" }),
      app.el("span", "본인 전용 · 위험 계산은 수동 장부 기준", { class: "pf-badge" }));
    node.append(head);
    const status = noticeLine();
    if (status) node.append(status);
    const watchLine = watchStatus();
    if (watchLine) node.append(watchLine);
    node.append(brokerPanel());
    node.append(summary(value), cashStrip(value), performanceCard(state, value));
    if (value.errors.length) node.append(app.notice("거래 기록 확인 필요: " + value.errors.join(" · ")));
    node.append(holdingsSplit(state, value), entrySection(state));
    return node;
  }

  function summary(value) {
    const strip = app.div("pf-kpis");
    const missing = value.missing ? "가격·환율 누락 " + value.missing + "건 제외" : "";
    const stale = value.stale ? "오래된 가격·환율 포함" : "";
    const unassessed = value.unassessed_positions ? "미산정 " + value.unassessed_positions + "종목" : "";
    const breached = value.breached_positions ? "스탑 이탈·미청산 " + value.breached_positions + "종목" : "";
    strip.append(
      kpi("총 평가액(USD)", money(value.total_usd), [missing, stale], value.complete && !value.stale ? "" : "pf-warn"),
      kpi("주식 비중", share(value.equity_pct), [missing]),
      kpi("스탑 위험(USD·계좌 대비)", money(value.risk_usd) + " · " + share(value.risk_pct), [unassessed, breached],
        unassessed || breached ? "pf-warn" : ""),
      kpi("위험 차감 후 평가액(USD)", money(value.after_risk_usd), [unassessed ? "미산정 물량 위험 미포함" : "", missing]),
    );
    return strip;
  }

  function cashStrip(value) {
    const node = app.div("pf-cash");
    node.append(app.el("b", "기록상 통화별 현금"), app.el("small", "증권사 주문가능액이 아닙니다"));
    if (!value.cash.length) node.append(app.el("span", "기록 없음", { class: "muted" }));
    for (const item of value.cash) {
      const fx = item.fx.ok ? (item.currency === "USD" ? "" : " ≈ " + money(item.value_usd) + (item.fx.stale ? " (환율 오래됨)" : ""))
        : " · USD 환산 불가(환율 없음)";
      node.append(app.el("span", money(item.amount, item.currency) + fx, { class: item.fx.ok && !item.fx.stale ? "" : "pf-warn-text" }));
    }
    return node;
  }

  function sparkline(points) {
    const width = 320, height = 64;
    const values = points.map(point => point.index);
    const low = Math.min(...values), high = Math.max(...values);
    const x = index => points.length === 1 ? width / 2 : index / (points.length - 1) * width;
    const y = valueAt => high === low ? height / 2 : height - (valueAt - low) / (high - low) * (height - 8) - 4;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 " + width + " " + height);
    svg.setAttribute("class", "pf-spark");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "기록된 성과지수 " + points.length + "개 지점");
    const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    line.setAttribute("points", points.map((point, index) => x(index).toFixed(1) + "," + y(point.index).toFixed(1)).join(" "));
    svg.append(line);
    return svg;
  }

  function performanceCard(state, value) {
    const card = app.div("card pf-card");
    const head = app.div("pf-card-head");
    head.append(app.el("h2", "성과 (입출금 조정 지수)"),
      app.check("이자 포함 총수익", state.settings.include_interest, checked => save(next => { next.settings.include_interest = checked; },
        checked ? "이자 포함 총수익 지수로 바꿨습니다." : "현금 이자 제외 지수로 바꿨습니다.")));
    card.append(head);
    const result = core.performance(state);
    if (!result.enough) {
      card.append(app.el("p", "기록된 평가액이 " + result.points.length + "개라 지수를 계산할 수 없습니다. 기록을 시작한 날부터 하루 한 번 "
        + "평가액이 자동 기록됩니다(모든 가격·환율이 있을 때만). 과거 수익률 이력은 만들지 않습니다.", { class: "muted" }));
    } else {
      const stats = app.div("pf-stats");
      stats.append(
        kpi("고점 대비 낙폭", share(result.drawdown_pct), ["고점 " + result.peak.date]),
        kpi("고점 이후 저점 대비 회복률", share(result.recovery_pct), ["저점 " + result.trough.date]),
        kpi("지수", result.last.index.toFixed(2), [result.points[0].date + " = 100"]),
      );
      card.append(stats, sparkline(result.points));
      if (result.estimated) card.append(app.el("p", "추정 포함: 자금 이동 직전 평가액이 없는 구간은 이동을 그 구간 끝에 반영해 근사했습니다.", { class: "pf-warn-text" }));
      if (result.missing.length) card.append(app.el("p", "USD 환산값이 없는 이자·수정 기록이 있어 지수가 부정확합니다: " + result.missing.join(", "), { class: "pf-warn-text" }));
    }
    card.append(app.el("p", "배당은 두 지수 모두 수익에 포함, 외부 입출금은 제외, 계좌 내 환전은 외부 흐름이 아닙니다. 잔고 수정은 입출금도 수익도 아닌 보정으로 처리합니다.", { class: "muted" }));
    card.append(manualExtremes(state, value));
    return card;
  }

  function manualExtremes(state, value) {
    const box = app.div("pf-manual");
    box.append(app.el("h3", "수동 참고값 (입출금 미조정)"));
    const reference = core.manualReference(state.manual_extremes, value.total_usd);
    const inputs = {};
    const row = app.div("pf-form-row");
    for (const [key, label] of [["peak", "과거 고점"], ["trough", "과거 저점"]]) {
      const point = state.manual_extremes[key];
      inputs[key] = { value: numberInput(point?.value, { "aria-label": label + " 평가액(USD)" }), date: input(point?.date, { type: "date", "aria-label": label + " 날짜" }) };
      row.append(field(label + " 평가액(USD)", inputs[key].value), field(label + " 날짜", inputs[key].date));
    }
    row.append(app.button("수동 고저점 저장", () => save(next => {
      for (const key of ["peak", "trough"]) {
        const amount = toNumber(inputs[key].value.value);
        next.manual_extremes[key] = amount === null ? null : { value: amount, date: inputs[key].date.value };
      }
    }, "수동 고저점을 저장했습니다.")));
    box.append(row);
    const parts = [];
    if (finite(reference.drawdown_pct)) parts.push("현재 평가액 기준 고점 대비 " + share(reference.drawdown_pct));
    if (finite(reference.recovery_pct)) parts.push("저점 대비 " + share(reference.recovery_pct));
    if (parts.length) box.append(app.el("p", "참고: " + parts.join(" · ") + " (입출금 영향 포함)", { class: "muted" }));
    return box;
  }

  function autoRecord(state, value) {
    if (ui.recorded || store.saving) return;
    ui.recorded = true;
    const basis = value.rows.map(row => row.quote.date).filter(Boolean).sort().at(-1) || null;
    const next = core.recordValuation(state, value, today(), basis && /^\d{4}-\d{2}-\d{2}$/.test(basis) ? basis : null);
    if (next) setTimeout(() => save(draft => { draft.valuations = next; }, "오늘 평가액을 기록했습니다."), 0);
  }

  function holdingsSplit(state, value) {
    const split = app.div("pf-split");
    const list = app.div("card pf-card");
    list.append(app.el("h2", "보유 종목"), app.el("p", "USD 환산 평가액 큰 순. 가격은 GSR 관심종목의 저장 종가(지연) 또는 수동 입력값입니다.", { class: "muted" }));
    if (!value.rows.length) list.append(app.el("p", "보유 종목이 없습니다. 아래에서 초기 보유나 거래를 입력하세요.", { class: "muted" }));
    else {
      list.append(table([
        [row => {
          const cell = app.div("pf-name");
          cell.append(app.el("b", row.symbol), app.el("small", row.name || row.currency));
          return cell;
        }, "종목"],
        [row => row.value_usd === null ? (row.price === null ? "가격 없음" : "환율 없음") : money(row.value_usd) + (row.quote.stale || row.fx.stale ? " ⚠" : ""), "평가액"],
        [row => share(row.weight), "비중"],
        [row => riskCell(row), "스탑 위험"],
      ], value.rows, { label: "보유 종목", selected: row => row.key === ui.selected,
        onRow: row => { ui.selected = row.key; app.render(); } }));
    }
    split.append(list);
    const chosen = value.rows.find(row => row.key === ui.selected);
    if (chosen) split.append(detailPanel(state, chosen, value));
    return split;
  }

  function riskCell(row) {
    const parts = [];
    if (row.risk.errors.length) return "배정 오류";
    parts.push(row.risk_usd === null ? "미산정" : money(row.risk_usd));
    if (row.risk.unassessed_qty > 0 && row.risk_usd !== null) parts.push("미산정 " + app.number(row.risk.unassessed_qty) + "주");
    if (row.risk.breached_qty > 0) parts.push("이탈·미청산 " + app.number(row.risk.breached_qty) + "주");
    return parts.join(" · ");
  }

  // ---- Holding detail: entry, high since entry, ATR(20) and the four stop tiers (plans, not broker orders).
  function detailPanel(state, row, value) {
    const plan = clone(state.position_plans[row.key] || {});
    plan.tiers ||= [];
    while (plan.tiers.length < 4) plan.tiers.push({ mode: "price", price: null, qty_mode: "qty", qty: null, share: null, atr_mult: null, pct: null });
    plan.atr_mult ??= 3; plan.trail_pct ??= 10; plan.method ||= "atr";
    const panel = app.div("card pf-card pf-detail");
    const head = app.div("pf-card-head");
    head.append(app.el("h2", row.symbol + " 상세"),
      app.button("주문 계획 →", () => openOrders(row.quote.row ? row.quote.row.id : row.key)),
      app.button("닫기", () => { ui.selected = null; app.render(); }, { "aria-label": "상세 닫기" }));
    panel.append(head);
    const daily = bars(row.quote.row);
    const autoHigh = daily ? core.highSinceEntry(daily, row.entry_date) : null;
    const high = plan.high || autoHigh;
    const atr = finite(plan.atr_override) ? { atr: plan.atr_override, date: "수동" } : null;
    const initial = finite(plan.initial_pct) ? core.initialStop(row.avg_price, { pct: plan.initial_pct }) : null;
    const facts = app.div("pf-facts");
    const fact = (label, text) => { const item = app.div("pf-fact"); item.append(app.el("span", label), app.el("b", text)); facts.append(item); };
    fact("보유량", app.number(row.qty) + "주");
    fact("평균 진입가", price(row.avg_price, row.currency));
    fact("진입일", row.entry_date || "—");
    fact("현재가", price(row.price, row.currency) + " · " + row.quote.source + (row.quote.date ? " " + row.quote.date : "") + (row.quote.stale ? " (오래됨)" : ""));
    fact("진입 이후 장중 최고가", high ? price(high.price, row.currency) + " · 수동 " + (high.date || "") : "미입력 · 수동 입력");
    fact("ATR (20)", atr ? price(atr.atr, row.currency) + " · 수동" : "미입력 · 수동 입력");
    panel.append(facts, app.el("p", "이 Site에는 시세 이력이 없어 최고가와 ATR(20)을 직접 넣습니다. 최고가는 진입일 당일(체결 전일 수 있음)을 빼고, ATR은 직전 완료 일봉 기준 종목 통화 값으로 넣으세요.", { class: "muted" }));

    const inputs = {
      price: numberInput(plan.price_override?.price, { "aria-label": "현재가 수동 입력" }),
      high: numberInput(plan.high?.price, { "aria-label": "최고가 수동 입력" }),
      highDate: input(plan.high?.date, { type: "date", "aria-label": "최고가 날짜" }),
      atr: numberInput(plan.atr_override, { "aria-label": "ATR 수동 입력" }),
      mult: numberInput(plan.atr_mult, { "aria-label": "ATR 배수" }),
      trail: numberInput(plan.trail_pct, { "aria-label": "트레일링 %" }),
      initialPct: numberInput(initial?.pct ? Number(initial.pct.toFixed(4)) : null, { "aria-label": "초기 손절 %" }),
      initialPrice: numberInput(initial?.price ? Number(initial.price.toFixed(4)) : null, { "aria-label": "초기 손절 가격" }),
    };
    // Initial stop % and price stay consistent: editing one recalculates the other from the average entry price.
    const linkStatus = app.el("small", "", { class: "pf-warn-text" });
    inputs.initialPct.addEventListener("input", () => {
      const result = core.initialStop(row.avg_price, { pct: toNumber(inputs.initialPct.value) });
      linkStatus.textContent = result.error || "";
      inputs.initialPrice.value = result.error ? "" : String(Number(result.price.toFixed(4)));
    });
    inputs.initialPrice.addEventListener("input", () => {
      const result = core.initialStop(row.avg_price, { price: toNumber(inputs.initialPrice.value) });
      linkStatus.textContent = result.error || "";
      inputs.initialPct.value = result.error ? "" : String(Number(result.pct.toFixed(4)));
    });
    const method = choice("스탑 후보 방식", plan.method, [["atr", "ATR 방식"], ["pct", "트레일링 %"]], next => { plan.method = next; });
    const settings = app.div("pf-form-row");
    settings.append(field("현재가 수동", inputs.price, "비우면 GSR 저장 종가"), field("최고가 수동", inputs.high), field("최고가 날짜", inputs.highDate),
      field("ATR(20) 수동", inputs.atr, row.currency), field("ATR 배수", inputs.mult), field("트레일링 %", inputs.trail), method,
      field("초기 손절 %", inputs.initialPct), field("초기 손절 가격", inputs.initialPrice, row.currency));
    panel.append(settings, linkStatus);
    const context = { high, atr: atr?.atr, atr_mult: plan.atr_mult, trail_pct: plan.trail_pct, initial };
    const atrCandidate = core.stopCandidate({ mode: "atr" }, context);
    const pctCandidate = core.stopCandidate({ mode: "pct" }, context);
    panel.append(app.el("p", "ATR 스탑 후보 " + price(atrCandidate, row.currency) + " (최고가 − ATR × " + plan.atr_mult + ") · 트레일링 후보 "
      + price(pctCandidate, row.currency) + " (최고가 × (1 − " + plan.trail_pct + "%)) · 선택 방식: " + (plan.method === "atr" ? "ATR" : "트레일링 %"), { class: "pf-candidates" }));

    // Tiers.
    const risk = core.stopRisk(row, row.price, plan);
    const tiersNode = app.div("pf-tiers");
    tiersNode.append(app.el("h3", "1~4차 스탑 (계획 · 증권사 접수 주문 아님)"));
    const tierInputs = plan.tiers.map((tier, index) => {
      const line = app.div("pf-tier");
      const candidate = core.stopCandidate(tier, context);
      const priceBox = numberInput(tier.price, { "aria-label": (index + 1) + "차 스탑 가격" });
      const qtyBox = numberInput(tier.qty_mode === "share" ? tier.share : tier.qty, { "aria-label": (index + 1) + "차 수량" });
      const modeBox = choice((index + 1) + "차 방식", tier.mode, Object.entries(tierModeNames), next => { tier.mode = next; });
      const qtyMode = choice((index + 1) + "차 단위", tier.qty_mode, [["qty", "수량(주)"], ["share", "보유 대비 %"]], next => { tier.qty_mode = next; });
      const apply = app.button("후보 적용", () => {
        // Applying a candidate never lowers the saved stop.
        priceBox.value = String(Number(core.applyCandidate(toNumber(priceBox.value), candidate).toFixed(4)));
      }, { "aria-label": (index + 1) + "차 후보 적용" });
      if (!finite(candidate)) apply.disabled = true;
      const result = risk.tiers[index];
      const statusText = { ok: "예상 손실 " + money(result.loss, row.currency), unset: "미산정(스탑 없음)", breached: "스탑 이탈·미청산",
        no_price: "미산정(가격 없음)", empty: "수량 없음" }[result.status];
      line.append(app.el("b", (index + 1) + "차"), modeBox, field("스탑 가격", priceBox, tier.mode === "price" ? "" : "후보 " + price(candidate, row.currency)), apply,
        qtyMode, field("배정", qtyBox, result.qty ? "= " + app.number(result.qty) + "주" : ""), app.el("span", statusText, { class: "pf-tier-status " + result.status }));
      tiersNode.append(line);
      return { tier, priceBox, qtyBox };
    });
    const total = app.div("pf-tier-total");
    total.append(app.el("b", "합계 예상 손실 " + (risk.loss === null ? "미산정" : money(risk.loss, row.currency))
      + (row.fx.ok && risk.loss !== null ? " ≈ " + money(risk.loss / row.fx.rate) : "")),
    app.el("span", "배정 " + app.number(risk.assigned) + " / " + app.number(row.qty) + "주"
      + (risk.unassessed_qty ? " · 미산정 " + app.number(risk.unassessed_qty) + "주" : "")
      + (risk.breached_qty ? " · 이탈·미청산 " + app.number(risk.breached_qty) + "주(위험 0으로 더하지 않음)" : "")));
    if (risk.errors.length) total.append(app.el("span", risk.errors.join(" "), { class: "pf-warn-text" }));
    tiersNode.append(total);
    panel.append(tiersNode);

    panel.append(app.button(store.saving ? "저장 중" : "스탑 계획 저장", () => {
      const nextPlan = {
        high: toNumber(inputs.high.value) ? { price: toNumber(inputs.high.value), date: inputs.highDate.value || null } : null,
        atr_override: toNumber(inputs.atr.value), atr_mult: toNumber(inputs.mult.value) ?? 3, trail_pct: toNumber(inputs.trail.value) ?? 10,
        method: plan.method, initial_pct: toNumber(inputs.initialPct.value),
        price_override: toNumber(inputs.price.value) ? { price: toNumber(inputs.price.value),
          as_of: plan.price_override && plan.price_override.price === toNumber(inputs.price.value) ? plan.price_override.as_of : nowStamp() } : null,
        tiers: tierInputs.map(({ tier, priceBox, qtyBox }) => ({ ...tier, price: toNumber(priceBox.value),
          qty: tier.qty_mode === "qty" ? toNumber(qtyBox.value) : null, share: tier.qty_mode === "share" ? toNumber(qtyBox.value) : null })),
      };
      const check = core.stopRisk(row, row.price, nextPlan);
      if (check.errors.length) { ui.notice = check.errors.join(" ") + " 저장하지 않았습니다."; app.render(); return; }
      if (nextPlan.initial_pct !== null && core.initialStop(row.avg_price, { pct: nextPlan.initial_pct }).error) {
        ui.notice = "초기 손절 값을 확인하세요."; app.render(); return;
      }
      save(next => { next.position_plans[row.key] = nextPlan; }, row.symbol + " 스탑 계획을 저장했습니다.");
    }, { class: "pf-primary" }));
    return panel;
  }

  // ---- Data entry: initial holdings, cash, trades, external moves, corrections, valuations, exchange rates, CSV.
  const entryTabs = [["holdings", "초기 보유"], ["cash", "현금"], ["transactions", "거래"], ["flows", "외부 입출금"],
    ["adjustments", "잔고 수정"], ["valuations", "평가액 기록"], ["fx", "환율"], ["csv", "CSV"]];
  const currencyOptions = core.CURRENCIES.map(code => [code, code]);

  function entrySection(state) {
    const card = app.div("card pf-card");
    card.append(app.el("h2", "입력·기록"));
    const tabs = app.div("pf-tabs");
    tabs.setAttribute("role", "tablist");
    for (const [key, label] of entryTabs) {
      const tab = app.button(label, () => { ui.entry = key; app.render(); }, { role: "tab", "aria-selected": String(ui.entry === key) });
      tabs.append(tab);
    }
    card.append(tabs);
    const body = { holdings: holdingEntry, cash: cashEntry, transactions: transactionEntry, flows: flowEntry,
      adjustments: adjustmentEntry, valuations: valuationEntry, fx: fxEntry, csv: csvEntry }[ui.entry](state);
    card.append(body);
    return card;
  }

  // Generic form: spec = [name, label, kind, options]; kind is text, number, date or select.
  function form(spec, submitLabel, onSubmit, initial = {}) {
    const node = app.el("form", null, { class: "pf-form-row" });
    const controls = {};
    for (const [name, label, kind, options] of spec) {
      if (kind === "select") {
        const wrapper = app.select(label, initial[name] ?? options[0][0], options, () => {});
        controls[name] = wrapper.querySelector("select");
        node.append(wrapper);
      } else {
        controls[name] = kind === "number" ? numberInput(initial[name], { "aria-label": label }) : input(initial[name], { type: kind, "aria-label": label });
        node.append(field(label, controls[name]));
      }
    }
    const submit = app.el("button", submitLabel, { type: "submit", class: "pf-primary" });
    node.append(submit);
    node.addEventListener("submit", event => {
      event.preventDefault();
      const values = Object.fromEntries(spec.map(([name, , kind]) => [name, kind === "number" ? toNumber(controls[name].value) : controls[name].value.trim()]));
      onSubmit(values);
    });
    return node;
  }
  function removable(items, columns, remove, label) {
    if (!items.length) return app.el("p", "기록 없음", { class: "muted" });
    return table([...columns, [item => app.button("삭제", () => remove(item), { "aria-label": label + " 삭제" }), ""]], items, { label });
  }

  function holdingEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "기록 시작 시점의 보유 종목입니다. 이후 매수·매도는 거래 탭에 기록하면 보유량과 평균가가 계산됩니다.", { class: "muted" }),
      form([["symbol", "심볼", "text"], ["name", "이름", "text"], ["currency", "통화", "select", currencyOptions], ["qty", "보유량", "number"],
        ["avg_price", "평균 진입가", "number"], ["entry_date", "진입일", "date"], ["lot", "거래단위", "number"]], "초기 보유 추가", values => {
        const row = watchRows().find(item => item.symbol === values.symbol.toUpperCase() && currencyOf(item) === values.currency);
        save(next => {
          next.holdings.push({ ...values, id: newId(), symbol: values.symbol.toUpperCase(), lot: values.lot ?? 1, asset_id: row?.id || null });
          next.settings.start_date ||= today();
        }, values.symbol.toUpperCase() + " 초기 보유를 추가했습니다.");
      }),
      removable(state.holdings, [["symbol", "심볼"], ["currency", "통화"], [item => app.number(item.qty), "수량"],
        [item => price(item.avg_price, item.currency), "평균가"], ["entry_date", "진입일"], [item => item.asset_id ? "GSR 연결" : "수동", "가격"]],
      item => save(next => { next.holdings = next.holdings.filter(entry => entry.id !== item.id); }, "삭제했습니다."), "초기 보유"));
    return node;
  }
  function cashEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "기록 시작 시점의 통화별 현금입니다. 이후 거래·입출금·이자가 더해집니다. 증권사 주문가능액이 아닙니다.", { class: "muted" }),
      form([["currency", "통화", "select", currencyOptions], ["amount", "금액", "number"]], "현금 저장", values => save(next => {
        next.cash = [...next.cash.filter(item => item.currency !== values.currency), values];
        next.settings.start_date ||= today();
      }, values.currency + " 현금을 저장했습니다.")),
      removable(state.cash, [["currency", "통화"], [item => money(item.amount, item.currency), "시작 현금"]],
        item => save(next => { next.cash = next.cash.filter(entry => entry.currency !== item.currency); }, "삭제했습니다."), "현금"));
    return node;
  }
  function transactionEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "매수·매도는 심볼·수량·가격, 배당·이자·수수료는 금액, 환전은 금액과 환전 후 통화·금액을 넣으세요. 비USD 이자·배당은 USD 환산값을 넣으면 성과지수에 정확히 반영됩니다.", { class: "muted" }),
      form([["date", "거래일", "date"], ["type", "종류", "select", Object.entries(txNames)], ["symbol", "심볼", "text"],
        ["currency", "통화", "select", currencyOptions], ["qty", "수량", "number"], ["price", "가격", "number"], ["fee", "수수료", "number"],
        ["amount", "금액", "number"], ["amount_usd", "USD 환산", "number"], ["to_currency", "환전 후 통화", "select", currencyOptions],
        ["to_amount", "환전 후 금액", "number"], ["note", "메모", "text"]], "거래 추가", values => {
        const row = values.symbol ? watchRows().find(item => item.symbol === values.symbol.toUpperCase() && currencyOf(item) === values.currency) : null;
        save(next => { next.transactions.push({ ...values, id: newId(), asset_id: row?.id || null, symbol: values.symbol.toUpperCase() }); }, "거래를 추가했습니다.");
      }),
      removable(state.transactions.slice().sort((a, b) => b.date.localeCompare(a.date)), [["date", "날짜"], [item => txNames[item.type], "종류"],
        [item => item.symbol || "", "심볼"], [item => item.qty ? app.number(item.qty) + " × " + price(item.price, item.currency) : money(item.amount, item.currency)
          + (item.type === "fx" ? " → " + money(item.to_amount, item.to_currency) : ""), "내용"]],
      item => save(next => { next.transactions = next.transactions.filter(entry => entry.id !== item.id); }, "삭제했습니다."), "거래"));
    return node;
  }
  function flowEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "계좌 밖에서 들어오거나 나간 돈만 기록합니다. 성과지수에서 수익으로 보지 않습니다. 비USD는 이동 시점 USD 환산값이 필요합니다.", { class: "muted" }),
      form([["date", "날짜", "date"], ["kind", "종류", "select", [["deposit", "입금"], ["withdrawal", "출금"]]], ["currency", "통화", "select", currencyOptions],
        ["amount", "금액", "number"], ["amount_usd", "USD 환산", "number"], ["note", "메모", "text"]], "입출금 추가",
      values => save(next => { next.flows.push({ ...values, id: newId() }); }, "외부 입출금을 추가했습니다.")),
      removable(state.flows.slice().sort((a, b) => b.date.localeCompare(a.date)), [["date", "날짜"], [item => item.kind === "deposit" ? "입금" : "출금", "종류"],
        [item => money(item.amount, item.currency), "금액"], [item => money(item.amount_usd), "USD"]],
      item => save(next => { next.flows = next.flows.filter(entry => entry.id !== item.id); }, "삭제했습니다."), "입출금"));
    return node;
  }
  function adjustmentEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "기록상 현금을 실제와 맞추는 보정입니다. 외부 입출금이 아니며 수익으로도 보지 않습니다. 음수는 감소입니다.", { class: "muted" }),
      form([["date", "날짜", "date"], ["currency", "통화", "select", currencyOptions], ["amount", "수정 금액(±)", "number"],
        ["amount_usd", "USD 환산", "number"], ["note", "사유", "text"]], "잔고 수정 추가",
      values => save(next => { next.adjustments.push({ ...values, id: newId() }); }, "잔고 수정을 추가했습니다.")),
      removable(state.adjustments, [["date", "날짜"], [item => money(item.amount, item.currency), "금액"], ["note", "사유"]],
        item => save(next => { next.adjustments = next.adjustments.filter(entry => entry.id !== item.id); }, "삭제했습니다."), "잔고 수정"));
    return node;
  }
  function valuationEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "하루의 마감 평가액(그날 입출금 반영 후, USD)입니다. 자동 기록은 모든 가격·환율이 있을 때 하루 한 번 저장되고, 수동 기록은 자동값이 덮어쓰지 않습니다.", { class: "muted" }),
      form([["date", "날짜", "date"], ["value_usd", "평가액(USD)", "number"]], "평가액 기록",
        values => save(next => { next.valuations = [...next.valuations.filter(item => item.date !== values.date), { ...values, source: "manual" }]; }, "평가액을 기록했습니다.")),
      removable(state.valuations.slice().reverse(), [["date", "날짜"], [item => money(item.value_usd), "평가액"], [item => item.source === "auto" ? "자동" : "수동", "구분"],
        [item => item.price_basis || "", "가격 기준일"]],
      item => save(next => { next.valuations = next.valuations.filter(entry => entry.date !== item.date); }, "삭제했습니다."), "평가액"));
    return node;
  }
  function fxEntry(state) {
    const node = app.div("pf-entry");
    node.append(app.el("p", "환율은 직접 입력합니다. 1 USD당 해당 통화 금액과 확인 시각이 함께 저장되며, " + core.STALE_DAYS + "일이 지나면 오래된 값으로 표시됩니다.", { class: "muted" }),
      form([["currency", "통화", "select", currencyOptions.filter(([code]) => code !== "USD")], ["rate", "1 USD당 금액", "number"]], "환율 저장",
        values => save(next => { next.settings.fx[values.currency] = { rate: values.rate, as_of: nowStamp() }; }, values.currency + " 환율을 저장했습니다.")),
      removable(Object.entries(state.settings.fx).map(([code, entry]) => ({ code, ...entry })), [["code", "통화"], [item => price(item.rate), "1 USD당"],
        [item => item.as_of.slice(0, 16).replace("T", " ") + (core.fxRate(item.code, state.settings.fx, Date.now()).stale ? " (오래됨)" : ""), "기준 시각"]],
      item => save(next => { delete next.settings.fx[item.code]; }, "삭제했습니다."), "환율"));
    return node;
  }
  function csvEntry() {
    const node = app.div("pf-entry");
    const kinds = [["holdings", "초기 보유"], ["transactions", "거래"], ["flows", "외부 입출금"], ["cash", "현금"]];
    const kind = app.select("종류", ui.importKind, kinds, value => { ui.importKind = value; ui.preview = null; app.render(); });
    const text = app.el("textarea", null, { rows: "6", "aria-label": "CSV 내용", class: "pf-csv" });
    text.value = ui.csv;
    text.addEventListener("input", () => { ui.csv = text.value; });
    const file = app.el("input", null, { type: "file", accept: ".csv,text/csv", "aria-label": "CSV 파일" });
    file.addEventListener("change", async () => { if (file.files[0]) { ui.csv = await file.files[0].text(); ui.preview = null; app.render(); } });
    node.append(app.el("p", "열 이름: " + core.CSV_COLUMNS[ui.importKind].join(", ") + ". 반영 전 미리보기에서 중복·오류 행을 확인합니다.", { class: "muted" }));
    const row = app.div("pf-form-row");
    row.append(kind, file, app.button("미리보기", () => runImport(false)));
    node.append(row, text);
    if (ui.importError) node.append(app.notice(ui.importError));
    if (ui.preview) {
      const counts = ui.preview.counts;
      node.append(app.el("p", "정상 " + counts.ok + "행 · 중복 " + counts.duplicate + "행 · 오류 " + counts.error + "행", { class: "pf-status" }));
      node.append(table([["line", "행"], [item => ({ ok: "정상", duplicate: "중복(건너뜀)", error: "오류" })[item.status], "상태"],
        [item => item.errors.join(" "), "오류"], [item => Object.values(item.raw).join(", "), "내용"]], ui.preview.rows, { label: "CSV 미리보기" }));
      const commit = app.button("정상 " + counts.ok + "행 반영", () => runImport(true), { class: "pf-primary" });
      commit.disabled = counts.ok === 0 || ui.preview.committed === true;
      node.append(commit);
    }
    const exports = app.div("pf-form-row");
    exports.append(app.el("b", "내보내기"));
    for (const [key, label] of kinds) exports.append(app.el("a", label + " CSV", { href: "/api/portfolio/export?kind=" + key, download: "gsr-" + key + ".csv", class: "pf-link" }));
    node.append(exports);
    return node;
  }
  async function runImport(commit) {
    ui.importError = "";
    try {
      const body = await request("/api/portfolio/import", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: ui.importKind, csv: ui.csv, version: store.version, commit }) });
      ui.preview = body;
      if (body.committed) {
        Object.assign(store, { version: body.version, state: body.state, updated: body.updated_at });
        ui.notice = "CSV " + body.counts.ok + "행을 반영했습니다.";
        ui.csv = "";
      }
    } catch (error) {
      ui.importError = error.message;
      if (error.status === 409) store.status = "stale";
    }
    rerender();
  }

  // ---- 주문 관리: plan and preview only.
  function openOrders(id) {
    ui.notice = "";
    ui.draft = null;
    ui.draftKey = null;
    app.openView("orders", { chosen: id });
  }

  function orderTarget(state) {
    const id = app.views.orders.chosen;
    if (!id) return null;
    const row = watchRows().find(item => item.id === id);
    const position = core.positions(state).list.find(item => item.key === id || (row && catalogRow(item)?.id === row.id));
    if (row) return { key: row.id, row, symbol: row.symbol, name: row.name, currency: currencyOf(row), position,
      close: finite(row.close) ? row.close : null, closeDate: row.last_daily_date, stale: row.data_stale === true };
    if (position) return { key: position.key, row: null, symbol: position.symbol, name: position.name, currency: position.currency, position,
      close: state.position_plans[position.key]?.price_override?.price ?? null, closeDate: "수동", stale: false };
    return null;
  }

  function defaultDraft(target, saved) {
    if (saved) return clone(saved);
    return { symbol: target.symbol, side: "buy", mode: "pct", pct: null, qty: null, limit: target.close, lot: target.row?.lot || target.position?.lot || 1,
      count: 1, start: "09:30", duration: 0, stop: target.row?.level?.stop ?? null, applied: null, slices: [] };
  }

  function ordersView() {
    const blocked = gate("주문 관리");
    if (blocked) return blocked;
    const state = store.state;
    const node = app.div("section analysis-page pf-page");
    const head = app.div("pf-head");
    head.append(app.el("h1", "주문 관리", { class: "workspace-heading" }), app.el("span", "실주문 미연결", { class: "pf-badge pf-badge-warn" }));
    node.append(head, app.el("p", "계획·미리보기 전용입니다. 증권사로 주문을 보내거나 예약·정정·취소하지 않습니다. 분할 일정은 표시용이며 서버가 자동으로 주문하지 않습니다.", { class: "pf-banner" }));
    const status = noticeLine();
    if (status) node.append(status);
    const value = valuation(state);
    const target = orderTarget(state);
    const watchLine = watchStatus();
    if (watchLine) node.append(watchLine);
    node.append(orderPicker(state, value, target));
    if (!target) {
      node.append(app.el("p", "상단 검색, 보유 종목 또는 GSR 관심종목에서 종목을 고르세요.", { class: "muted" }), watchCard());
      return node;
    }
    if (ui.draftKey !== target.key) {
      ui.draft = defaultDraft(target, state.order_plans[target.key]);
      ui.draftKey = target.key;
    }
    const split = app.div("pf-order-split");
    node.append(app.el("p", "가격은 " + (target.row ? "GSR 저장 종가(기준일 " + (target.closeDate || "없음") + ")" : "수동 입력값") + "이며 실시간 호가가 아닙니다. 차트는 GSR에서 보세요.", { class: "muted" }));
    if (target.row?.level) {
      const level = target.row.level;
      node.append(app.el("p", "GSR 확정 피벗 " + price(level.pivot, target.currency) + (level.stop ? " · 구조적 손절 " + price(level.stop, target.currency) : "")
        + " · 확정 " + String(level.confirmed_at || "").slice(0, 16), { class: "pf-candidates" }));
    }
    split.append(orderForm(state, value, target));
    node.append(split, watchCard());
    return node;
  }

  function watchCard() {
    const card = app.div("card pf-card");
    card.append(app.el("h2", "GSR 관심종목 (읽기 전용)"));
    const rows = watchRows();
    if (!rows.length) { card.append(app.el("p", "가져온 관심종목이 없습니다.", { class: "muted" })); return card; }
    card.append(table([["symbol", "종목"], [row => price(row.close, row.currency) + (row.last_daily_date ? " · " + row.last_daily_date : ""), "저장 종가"],
      [row => row.level ? price(row.level.pivot, row.currency) : "미확정", "확정 피벗"], [row => row.level?.stop ? price(row.level.stop, row.currency) : "—", "구조적 손절"],
      [row => app.button("주문 계획", () => openOrders(row.id), { "aria-label": row.symbol + " 주문 계획" }), ""]], rows, { label: "GSR 관심종목" }));
    return card;
  }

  function orderPicker(state, value, target) {
    const bar = app.div("pf-picker");
    bar.append(app.el("b", target ? target.symbol + " · " + (target.name || "") : "종목 미선택"));
    const seen = new Set();
    for (const row of value.rows.slice(0, 12)) {
      const id = row.quote.row ? row.quote.row.id : row.key;
      seen.add(id);
      bar.append(app.button(row.symbol, () => openOrders(id), { "aria-pressed": String(target?.key === id) }));
    }
    for (const row of watchRows().filter(item => !seen.has(item.id)).slice(0, 12)) {
      bar.append(app.button(row.symbol, () => openOrders(row.id), { "aria-pressed": String(target?.key === row.id), class: "pf-watch" }));
    }
    return bar;
  }

  function orderForm(state, value, target) {
    const draft = ui.draft;
    const card = app.div("card pf-card pf-order");
    const fxInfo = core.fxRate(target.currency || "USD", state.settings.fx, Date.now());
    const nav = value.complete ? value.total_usd : null;
    const saved = state.order_plans[target.key];
    card.append(app.el("h2", target.symbol + " 주문 계획"));
    if (!target.currency) card.append(app.notice("이 종목의 거래 통화를 확인할 수 없습니다."));
    const inputs = {
      pct: numberInput(draft.pct, { "aria-label": "포트폴리오 대비 주문 비중(%)" }), qty: numberInput(draft.qty, { "aria-label": "수량(주)" }),
      limit: numberInput(draft.limit, { "aria-label": "지정가" }), lot: numberInput(draft.lot, { "aria-label": "거래단위" }),
      count: numberInput(draft.count, { "aria-label": "분할 횟수" }), start: input(draft.start, { type: "time", "aria-label": "시작 시각" }),
      duration: numberInput(draft.duration, { "aria-label": "분할 시간(분)" }), stop: numberInput(draft.stop, { "aria-label": "신규 물량 스탑" }),
    };
    const recompute = changed => {
      draft.limit = toNumber(inputs.limit.value); draft.lot = toNumber(inputs.lot.value) || 1;
      draft.count = toNumber(inputs.count.value) || 1; draft.start = inputs.start.value || "09:30";
      draft.duration = toNumber(inputs.duration.value) ?? 0; draft.stop = toNumber(inputs.stop.value);
      if (changed === "qty") { draft.mode = "qty"; draft.qty = toNumber(inputs.qty.value); }
      else if (changed === "pct") { draft.mode = "pct"; draft.pct = toNumber(inputs.pct.value); }
      if (draft.mode === "pct" && ["pct", "limit", "lot"].includes(changed)) {
        const result = core.orderQuantity({ mode: "pct", pct: draft.pct, nav_usd: nav, fx_rate: fxInfo.rate, limit: draft.limit, lot: draft.lot });
        draft.qty = result.error ? null : result.qty;
        draft.applied = result.error ? null : { nav_usd: nav, fx: fxInfo.rate, limit: draft.limit, at: nowStamp() };
      } else if (changed === "qty" || changed === "limit") {
        draft.applied = { nav_usd: nav, fx: fxInfo.rate, limit: draft.limit, at: nowStamp() };
      }
      draft.slices = [];
      app.render();
    };
    for (const [name, box] of Object.entries(inputs)) box.addEventListener("change", () => recompute(name));
    const side = app.select("구분", draft.side, [["buy", "매수"], ["sell", "매도"]], next => { draft.side = next; draft.slices = []; app.render(); });
    const row1 = app.div("pf-form-row");
    row1.append(side, field("포트폴리오 대비 주문 비중(%)", inputs.pct, "이번 주문 금액 ÷ USD 순자산"), field("수량(주)", inputs.qty, "직접 고치면 수량 유지"),
      field("지정가", inputs.limit, (target.currency || "") + (finite(target.close) ? " · 종가 " + price(target.close) : "")),
      field("거래단위", inputs.lot, "주"), field("신규 물량 스탑", inputs.stop, "선택"));
    const row2 = app.div("pf-form-row");
    row2.append(field("분할 횟수", inputs.count), field("시작 시각", inputs.start), field("분할 시간(분)", inputs.duration, "시작~종료"));
    card.append(row1, row2);

    // A quantity already set (typed, computed from the share on an edit, or saved) is kept; only an edit recalculates it.
    const result = draft.mode === "qty" || finite(draft.qty)
      ? core.orderQuantity({ mode: "qty", qty: draft.qty, nav_usd: nav, fx_rate: fxInfo.rate, limit: draft.limit, lot: draft.lot })
      : core.orderQuantity({ mode: "pct", pct: draft.pct, nav_usd: nav, fx_rate: fxInfo.rate, limit: draft.limit, lot: draft.lot });
    const facts = app.div("pf-facts");
    const fact = (label, text) => { const item = app.div("pf-fact"); item.append(app.el("span", label), app.el("b", text)); facts.append(item); };
    fact("적용 USD 순자산", nav === null ? "확인 불가(가격·환율 누락)" : money(nav));
    fact("적용 환율", fxInfo.ok ? (target.currency === "USD" ? "USD" : price(fxInfo.rate) + " " + target.currency + "/USD" + (fxInfo.stale ? " (오래됨)" : "")) : "환율 없음");
    fact("적용 지정가", price(draft.limit, target.currency));
    fact("주문 수량", result.error ? "—" : app.number(result.qty) + "주");
    fact("주문 금액", result.error ? "—" : money(result.amount, target.currency) + (finite(result.amount_usd) && target.currency !== "USD" ? " ≈ " + money(result.amount_usd) : ""));
    fact("포트폴리오 대비", result.error ? "—" : share(result.pct));
    card.append(facts);
    if (result.error) card.append(app.notice(result.error));
    if (saved?.applied && finite(saved.applied.nav_usd) && draft.qty === saved.qty && nav !== null && Math.abs(saved.applied.nav_usd - nav) > 0.005) {
      card.append(app.el("p", "저장 당시 순자산 " + money(saved.applied.nav_usd) + " 기준 수량을 유지합니다(현재 " + money(nav) + "). 다시 계산하려면 비중을 다시 입력하세요.", { class: "muted" }));
    }
    const cash = value.cash.find(item => item.currency === target.currency);
    card.append(app.el("p", "증권사 주문가능액은 확인할 수 없습니다. 기록상 " + (target.currency || "") + " 현금: " + (cash ? money(cash.amount, cash.currency) : "기록 없음")
      + (cash && !result.error && draft.side === "buy" && result.amount > cash.amount ? " · 주문 금액이 기록상 현금보다 큽니다." : ""), { class: "muted" }));

    if (!result.error) {
      const schedule = core.splitSchedule({ qty: result.qty, count: draft.count, lot: draft.lot, start: draft.start, duration: draft.duration });
      if (schedule.error) card.append(app.notice(schedule.error));
      else card.append(scheduleTable(draft, schedule, target));
      const projected = core.projection(value, { key: target.position?.key ?? target.key, side: draft.side, qty: result.qty, limit: draft.limit,
        currency: target.currency, stop: draft.stop, fx_rate: fxInfo.rate });
      const proj = app.div("pf-kpis pf-projection");
      proj.append(kpi("비중", share(projected.weight_before) + " → " + share(projected.weight_after), ["전량 체결 가정"]),
        kpi("계좌 스탑 위험(USD)", money(projected.risk_before) + " → " + money(projected.risk_after), [projected.note,
          projected.risk_complete_before ? "" : "기존 보유에 미산정·이탈 물량 있음"]));
      card.append(proj);
    }
    const saveButton = app.button(store.saving ? "저장 중" : "계획 저장", () => {
      if (result.error) { ui.notice = result.error; app.render(); return; }
      const plan = { ...draft, qty: result.qty, saved_at: nowStamp(),
        applied: draft.applied || { nav_usd: nav, fx: fxInfo.rate, limit: draft.limit, at: nowStamp() } };
      save(next => { next.order_plans[target.key] = plan; }, target.symbol + " 주문 계획을 저장했습니다.").then(ok => {
        if (ok) { ui.draft = clone(store.state.order_plans[target.key]); app.render(); }
      });
    }, { class: "pf-primary" });
    const reset = app.button("계획 삭제", () => save(next => { delete next.order_plans[target.key]; }, "주문 계획을 삭제했습니다.").then(ok => {
      if (ok) { ui.draft = null; ui.draftKey = null; app.render(); }
    }));
    reset.disabled = !saved;
    const actions = app.div("pf-form-row");
    actions.append(saveButton, reset, app.el("small", saved ? "저장됨 " + saved.saved_at.slice(0, 16).replace("T", " ") : "저장 안 됨", { class: "muted" }));
    card.append(actions);
    return card;
  }

  function scheduleTable(draft, schedule, target) {
    const box = app.div("pf-schedule");
    box.append(app.el("h3", "분할 미리보기 · " + draft.count + "회, " + schedule.interval_min.toFixed(schedule.interval_min % 1 ? 2 : 0) + "분 간격, "
      + draft.start + "~" + schedule.end + ", 합계 " + app.number(schedule.total) + "주"));
    draft.slices = schedule.slices.map((slice, index) => draft.slices[index] || { status: "unsent", fill_qty: null, fill_price: null, note: "" });
    box.append(table([
      ["index", "회차"], ["time", "시각"], [slice => app.number(slice.qty) + "주", "수량"], [() => price(draft.limit, target.currency), "지정가"],
      [slice => {
        const record = draft.slices[slice.index - 1];
        const status = app.select(slice.index + "회차 수동 기록", record.status, Object.entries(sliceNames), next => { record.status = next; }, false);
        return status;
      }, "수동 기록"],
      [slice => {
        const record = draft.slices[slice.index - 1];
        const qty = numberInput(record.fill_qty, { "aria-label": slice.index + "회차 체결 수량", class: "pf-small" });
        qty.addEventListener("change", () => { record.fill_qty = toNumber(qty.value); });
        return qty;
      }, "체결 수량(수동)"],
    ], schedule.slices, { label: "분할 일정" }));
    box.append(app.el("p", "체결·미체결·미발주는 직접 남기는 기록이며 증권사 체결 내역이 아닙니다.", { class: "muted" }));
    return box;
  }

  // Search rows for the header box: watchlist entries and holdings without a watchlist entry.
  function searchRows() {
    if (store.status !== "ready") return [];
    const rows = watchRows();
    for (const position of core.positions(store.state).list) {
      if (!rows.some(row => row.symbol === position.symbol && row.currency === position.currency)) {
        rows.push({ id: position.key, symbol: position.symbol, name: position.name, currency: position.currency });
      }
    }
    return rows;
  }

  window.ownerPortfolio = {
    views: { portfolio: portfolioView, orders: ordersView },
    searchRows,
    choose: row => openOrders(row.id),
    connect(api) { app = api; },
  };
})();
