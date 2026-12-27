// Owner-only `내 포트폴리오` and `주문 관리` on the separate private Site (owner-portfolio-site/README.md).
// The Site admits only the owner and the Worker checks the owner on every request. Data lives only in this Site's D1
// row and in this page's memory: nothing is written to browser storage or logs. Plans are never sent to a broker.
(() => {
  const core = portfolioCore;
  // A page restored from the back-forward cache is reloaded so it always asks the Worker who is signed in.
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

  let app = null;
  const store = { status: "idle", locked: null, check: null, message: "", version: 0, state: null, updated: null, error: "", saving: false };
  const ui = { selected: null, expanded: null, planOpen: false, tier: 0, plans: {}, records: null, recordCount: 10, risk: "pct", unit: "pct", open: {},
    entry: "holdings", importKind: "holdings", csv: "", preview: null, importError: "", notice: "", recorded: false };
  const txNames = { buy: "매수", sell: "매도", dividend: "배당", interest: "이자", fx: "환전", fee: "수수료" };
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
        ui.plans = {}; ui.records = null;
        loadFeed();
        Object.assign(store, { status: "ready", locked: false, version: body.version, state: body.state, updated: body.updated_at, error: "" });
        syncBroker();
      } catch (error) {
        Object.assign(store, { status: "error", error: error.message });
      } finally {
        rerender();
      }
    })();
  }

  // Highs and ATR(20) of the starred assets. They arrive after the page: the plan shows saved prices until then.
  async function loadFeed() {
    store.feed = null;
    try { store.feed = await request("/api/stop-inputs"); }
    catch (error) { store.feed = { status: "error", error: error.message, items: [] }; }
    rerender();
  }

  function rerender() {
    if (app) app.render();
  }

  // A click while the automatic balance update is being stored waits for it instead of being dropped, and the other way round.
  async function save(mutate, message = "저장했습니다.", sync = false) {
    if (sync) { while (store.saving) await store.pending; } else if (store.saving === "sync") await store.pending;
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
    store.saving = sync ? "sync" : true;
    if (!sync) { ui.noticeText = null; rerender(); }
    store.pending = (async () => {
      try {
        const body = await request("/api/portfolio", { method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: store.version, state: next }) });
        Object.assign(store, { version: body.version, state: body.state, updated: body.updated_at });
        if (message) ui.notice = message;
        return true;
      } catch (error) {
        if (error.status === 409) store.status = "stale";
        ui.notice = error.message;
        return false;
      } finally {
        store.saving = false;
        rerender();
      }
    })();
    return store.pending;
  }

  // ---- GSR watchlist (read-only, fetched by this Site's server from GSR): starred assets, saved delayed close and
  // confirmed pivot/stop. GSR stays the only source; nothing here can change it. No live quotes.
  function watchRows() {
    return (store.watch?.items || []).map(item => ({ id: item.asset_id, symbol: item.symbol, name: item.name, currency: core.watchCurrency(item),
      close: item.close, last_daily_date: item.last_daily_date, data_stale: item.data_stale === true, hold: item.hold ?? null,
      hold_checked: item.hold_checked === true, level: item.level,
      stage: item.stage_label, exchange: item.exchange }));
  }
  // Which watchlist row a holding is. Whether anything may be calculated from it is decided in linkOf.
  const catalogRow = item => core.matchWatch(item, watchRows()).row;
  // A reason stops the automatic high and ATR. A saved asset ID keeps its row (and its labelled price); a match by
  // ticker is not made at all from a held row or from a list that could not be read again.
  function linkOf(position) {
    const found = core.matchWatch(position, watchRows());
    if (!found.row) return found;
    const reason = watchFailed() ? "unread" : core.watchHeld(found.row) ? "held" : null;
    return reason && found.row.id !== position.asset_id ? { row: null, reason } : { row: found.row, reason };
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
  function quoteOf(position, plan, row) {
    if (plan?.price_override) {
      const age = (Date.now() - Date.parse(plan.price_override.as_of)) / 86400000;
      return { price: plan.price_override.price, date: plan.price_override.as_of.slice(0, 16).replace("T", " "), source: "수동 입력",
        stale: !Number.isFinite(age) || age > core.STALE_DAYS };
    }
    if (position.broker && finite(position.last)) {
      const at = store.state.broker?.at, age = (Date.now() - Date.parse(at)) / 86400000;
      return { price: position.last, date: stamp(at), source: "메리츠", stale: !(age < 1), row };
    }
    if (!row || !finite(row.close)) return { price: null, source: "가격 없음", stale: false };
    return { price: row.close, date: row.last_daily_date || "날짜 없음", source: "GSR 저장 종가", stale: core.watchHeld(row) || watchFailed(), row };
  }
  function quotes(state, plans) {
    const feeds = new Map((store.feed?.items || []).map(item => [item.asset_id, item]));
    const result = new Map();
    for (const position of core.positions(state).list) {
      const { row, reason } = linkOf(position);
      result.set(position.key, { ...quoteOf(position, plans[position.key], row), row, link: reason, feed: row && !reason ? feeds.get(row.id) ?? null : null });
    }
    return result;
  }
  function valuation(state = store.state, plans = state.position_plans) {
    const value = core.valuate(state, quotes(state, plans), Date.now(), plans);
    for (const row of value.rows) row.name ||= catalogRow(row)?.name ?? "";
    return value;
  }

  // For new orders: the saved balance is still shown, but no weight is calculated from it while the latest read of it
  // failed or was not taken over. A typed quantity is not affected.
  function orderValuation(state = store.state) {
    const value = valuation(state), b = store.broker;
    if (!core.brokerOn(state) || !b) return value;
    const behind = Boolean(b.error) || b.state === "unconfigured"
      || Boolean(b.snapshot && (core.brokerHeld(state, b.snapshot).length || core.brokerVanished(state, b.snapshot).length));
    return behind ? { ...value, complete: false, behind: state.broker.at } : value;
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

  // ---- 메리츠 잔고: read on every open (owner decision 2026-12-23) and used as holdings and cash. Read-only: no order.
  const zones = { USD: "America/New_York", JPY: "Asia/Tokyo", HKD: "Asia/Hong_Kong", CNY: "Asia/Shanghai", EUR: "Europe/Berlin", GBP: "Europe/London" };
  const marketDate = code => new Date().toLocaleDateString("sv", { timeZone: zones[code] ?? "Asia/Seoul" });
  async function syncBroker() {
    const b = store.broker ??= {};
    if (b.loading) return;
    await refreshBroker();
    if (b.error || b.state !== "ok" || !store.state?.settings.broker_sync) return;
    await applyRead();
  }
  // zero: currencies the owner has checked to be empty in the Meritz app.
  async function applyRead(zero) {
    const b = store.broker;
    if (core.brokerHeld(store.state, b.snapshot, zero).length) return rerender();
    const before = new Set(core.performanceRows(store.state).map(row => row.key));
    const saved = await save(next => {
      Object.assign(next, core.applyBroker(next, b.snapshot, marketDate, zero));
      const value = valuation(next);
      const valuations = core.recordValuation(next, value, today(), new Date(b.snapshot.fetched_at).toLocaleDateString("sv"));
      if (valuations) next.valuations = valuations;
    }, "", true);
    // An open record editor gets the new day too; without it, finishing the edit would remove that day.
    if (saved && ui.records) {
      for (const row of core.performanceRows(store.state)) if (!before.has(row.key) && !ui.records.some(item => item.key === row.key)) ui.records.push(recordDraft(row));
      rerender();
    }
  }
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
    const btn = app.button(b.loading ? "조회 중" : "메리츠 잔고 불러오기", syncBroker);
    btn.disabled = !!b.loading;
    head.append(app.el("h2", "메리츠 해외주식 · 읽기 전용"), btn);
    node.append(head, app.el("p", store.state.settings.broker_sync ? "이 잔고가 포트폴리오의 보유 종목과 현금이 됩니다. 조회만 하며 주문은 보내지 않습니다."
      : "메리츠 원본 조회입니다. 포트폴리오는 직접 적은 기록으로 계산합니다."));
    node.append(app.el("p", "국내주식은 조회하지 않아 총 평가액에 없습니다. 원화는 예수금만 포함합니다.", {class:"muted"}));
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
      const label = "메리츠 해외계좌 평가액(USD)" + (total.partial ? " · 부분 합계" : "") + (total.unverified ? " · 미검증" : "");
      const strip = app.div("pf-kpis");
      strip.append(kpi(label, money(total.total), total.partial ? ["일부 제외, 아래 목록 참고"] : [], total.partial ? "pf-warn" : ""),
        kpi("추정 예수금 소계(USD 환산)", money(total.cash)), kpi("보유 주식 소계(USD 환산)", money(total.holdings)));
      node.append(strip);
      if (total.partial) {
        const parts = [];
        if (total.unknown_cash?.length) parts.push("추정 예수금을 확인하지 못한 통화: " + total.unknown_cash.join(", "));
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
    node.append(app.el("p", "합계에는 추정 예수금(결제 전 매매 반영)을 씁니다. 참고(합계 미포함): 달러 현재 예수금 " + money(usdCash?.cash) + " · 달러 주문가능액(일반 기준) " + money(power?.amount)));
    const powers = new Map(snap.buying_power.map(x => [x.currency, x.amount]));
    const accounts = new Map(snap.currencies.map(x => [x.currency,x]));
    const currencies = Array.from(new Set([...accounts.keys(),...powers.keys()])).map(currency=>({
      currency, cash:accounts.get(currency)?.cash, cash_usd:accounts.get(currency)?.cash_usd, estimated:accounts.get(currency)?.estimated, buying:powers.get(currency),
    }));
    if (currencies.length) node.append(table([["currency","통화"],[r=>money(r.estimated,r.currency),"추정 예수금(합계 반영)"],[r=>money(r.cash_usd,"USD",r.estimated === null ? "확인 안 됨" : "환율 없음"),"추정 예수금(USD)"],
      [r=>money(r.cash,r.currency),"현재 예수금(참고)"],[r=>money(r.buying,r.currency),"일반 주문가능액(참고)"]],currencies,{label:"메리츠 외화별 잔액"}));
    const rows = snap.holdings.slice().sort((a,b)=>(b.value_usd ?? -Infinity)-(a.value_usd ?? -Infinity) || a.code.localeCompare(b.code));
    if (rows.length) node.append(table([["code","종목"],["kind","잔고 구분"],[r=>new Intl.NumberFormat("ko",{maximumFractionDigits:10}).format(r.qty),"보유 수량"],
      [r=>price(r.average,r.currency),"평균 매입가"],[r=>price(r.last,r.currency),"메리츠 기준가"],
      [r=>money(r.value,r.currency),"현지통화 평가액"],[r=>money(r.value_usd,"USD",r.value === null ? "평가액 없음" : "환율 없음"),"USD 평가액"]],rows,{label:"메리츠 해외 보유종목"}));
    else node.append(app.el("p","메리츠에서 조회된 보유 종목이 없습니다."));
    return node;
  }

  // ---- 포트폴리오 (design confirmed by the owner 2026-12-23)
  const SVG = "http://www.w3.org/2000/svg";
  const tierTitles = { atr: "ATR 스탑", pct: "고점 대비 %", initial: "매수가 대비 %", price: "직접 입력" };
  const tierFields = { atr: ["ATR 배수", "배"], pct: ["하락률", "%"], initial: ["하락률", "%"], price: ["가격", ""] };
  const tierDefaults = { atr: "3", pct: "12", initial: "8", price: "" };
  const nearLimit = 5;

  function el(tag, className, text, props) {
    return app.el(tag, text, className ? { class: className, ...props } : props);
  }
  function box(className, ...children) {
    const node = app.div(className);
    node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
    return node;
  }
  function pair(label, value, className = "") {
    return box("kv " + className, el("span", "", label), el("b", "", value));
  }
  function segment(label, current, options, onPick) {
    const node = app.div("seg");
    node.setAttribute("role", "group");
    node.setAttribute("aria-label", label);
    for (const [key, caption] of options) node.append(app.button(caption, () => onPick(key), { "aria-pressed": String(key === current) }));
    return node;
  }
  // Text boxes keep what is typed; every key redraws the numbers and the shell puts the cursor back (data-k).
  function live(key, value, onInput, attrs = {}) {
    const node = app.el("input", null, { type: "text", inputmode: "decimal", autocomplete: "off", "data-k": key, ...attrs });
    node.value = value ?? "";
    node.addEventListener(attrs.type === "date" ? "change" : "input", () => { onInput(node.value); app.render(); });
    return node;
  }
  function labelled(label, control, unit = "", hint = "") {
    const wrap = el("label", "fld", label);
    wrap.append(box("fld-row", control, unit ? el("span", "", unit) : null));
    if (hint) wrap.append(el("small", "", hint));
    return wrap;
  }
  function chevron(open) {
    const svg = document.createElementNS(SVG, "svg"), path = document.createElementNS(SVG, "path");
    svg.setAttribute("viewBox", "0 0 16 16"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", "chev" + (open ? " open" : ""));
    path.setAttribute("d", "M3 6l5 5 5-5");
    svg.append(path);
    return svg;
  }
  // A section that folds; on phones the key number stays visible in the folded line.
  function fold(key, left, right, body, className = "") {
    const open = ui.open[key] === true;
    const head = app.button(null, () => { ui.open[key] = !open; app.render(); }, { class: "fold-head", "aria-expanded": String(open), "data-k": "fold-" + key });
    const lead = el("span", "fold-left"), tail = el("span", "fold-right");
    lead.append(...[left].flat()); tail.append(...[right].flat().filter(item => item !== null && item !== undefined));
    head.append(lead, tail, chevron(open));
    return box("fold " + className, head, open ? body() : null);
  }

  const sign = value => value < 0 ? "−" : "+";
  function usd(value, unknown = "미산정") {
    if (!finite(value)) return unknown;
    const places = Math.abs(value) >= 1000 || Number.isInteger(value) ? 0 : 2;
    return (value < 0 ? "−$" : "$") + Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
  }
  const signedUsd = value => (value < 0 ? "" : "+") + usd(value);
  const percent = (value, places = 1) => finite(value) ? sign(value) + Math.abs(value).toFixed(places) + "%" : "—";
  const plain = (value, places = 1) => finite(value) ? Number(value.toFixed(places)) + "%" : "—";
  function stopText(value, code) {
    if (!finite(value)) return "—";
    const places = value >= 1000 ? 0 : digits(code);
    return value.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
  }
  const editText = (value, code) => finite(value) ? String(Number(value.toFixed(digits(code) || 2))) : "";
  const dayLabel = date => date ? Number(date.slice(5, 7)) + "월 " + Number(date.slice(8, 10)) + "일" : "";
  const positive = value => finite(value) && value > 0;
  const typed = value => { const parsed = toNumber(typeof value === "string" ? value.trim() : value); return positive(parsed) ? parsed : null; };

  // ---- Stop plan drafts: what is typed, per holding, until it is saved.
  function draftFrom(plan) {
    const tiers = (plan?.tiers || []).filter(tier => tier.price !== null || tier.qty || tier.share).map(tier => {
      const value = tier.mode === "atr" ? tier.atr_mult ?? plan.atr_mult ?? 3 : tier.mode === "pct" ? tier.pct ?? plan.trail_pct ?? 10
        : tier.mode === "initial" ? tier.pct ?? plan.initial_pct : tier.price;
      return { mode: tier.mode, value: value === null || value === undefined ? "" : String(value), by: tier.qty_mode,
        amount: String((tier.qty_mode === "share" ? tier.share : tier.qty) ?? ""), saved: tier.price };
    });
    return { high: plan?.high ? String(plan.high.price) : null, high_date: plan?.high?.date ?? null, atr: finite(plan?.atr_override) ? String(plan.atr_override) : null,
      price: plan?.price_override ? String(plan.price_override.price) : "", price_at: plan?.price_override?.as_of ?? null, tiers };
  }
  function planFrom(draft, saved) {
    const price = typed(draft.price), high = typed(draft.high), kept = saved?.price_override;
    return { ...saved, high: high === null ? null : { price: high, date: saved?.high?.price === high ? saved.high.date : null }, atr_override: typed(draft.atr),
      atr_mult: saved?.atr_mult ?? 3, trail_pct: saved?.trail_pct ?? 10, initial_pct: saved?.initial_pct ?? null, method: saved?.method ?? "atr",
      price_override: price === null ? null : { price, as_of: kept?.price === price ? kept.as_of : draft.price_at ??= nowStamp() },
      tiers: draft.tiers.map(tier => {
        const value = typed(tier.value), amount = toNumber(tier.amount);
        return { mode: tier.mode, price: tier.mode === "price" ? value : tier.saved ?? null, atr_mult: tier.mode === "atr" ? value : null,
          pct: tier.mode === "pct" || tier.mode === "initial" ? value : null, qty_mode: tier.by, qty: tier.by === "qty" && amount >= 0 ? amount : null,
          share: tier.by === "share" && amount >= 0 ? amount : null };
      }) };
  }
  const comparable = draft => JSON.stringify({ ...draft, high: draft.high || null, atr: draft.atr || null, price_at: null, high_date: null });
  const draftOf = key => ui.plans[key] ??= draftFrom(store.state.position_plans[key]);
  const dirty = key => ui.plans[key] !== undefined && comparable(ui.plans[key]) !== comparable(draftFrom(store.state.position_plans[key]));
  function currentPlans(state) {
    const plans = { ...state.position_plans };
    for (const key of Object.keys(ui.plans)) if (dirty(key)) plans[key] = planFrom(ui.plans[key], state.position_plans[key]);
    return plans;
  }

  function savePlan(row) {
    const plan = planFrom(draftOf(row.key), store.state.position_plans[row.key]);
    // An empty box would otherwise be saved as "no value" and silently turn into the default.
    if (plan.tiers.some(tier => tier.mode !== "price" && (tier.mode === "atr" ? tier.atr_mult : tier.pct) === null)) {
      ui.notice = "비어 있는 배수나 하락률을 채운 뒤 저장하세요."; app.render(); return;
    }
    const check = core.stopRisk(row, row.price, plan, core.stopContext(row, plan, row.quote.feed));
    if (check.errors.length) { ui.notice = check.errors.join(" ") + " 저장하지 않았습니다."; app.render(); return; }
    // The price worked out now is kept with the tier: it is used when GSR cannot be read next time.
    plan.tiers.forEach((tier, index) => { const stop = check.tiers[index].stop; tier.price = stop === null ? null : Number(stop.toFixed(4)); });
    save(next => { next.position_plans[row.key] = plan; }, row.symbol + " 손절 계획을 저장했습니다.").then(ok => {
      if (ok) { delete ui.plans[row.key]; app.render(); }
    });
  }

  const syncButton = (className, label = "메리츠 잔고 불러오기") => {
    const button = app.button(store.broker?.loading ? "불러오는 중" : label, syncBroker, { class: className });
    button.disabled = Boolean(store.broker?.loading);
    return button;
  };
  // Where the holdings come from and how fresh they are; a failed read keeps the last good balance and says so.
  function brokerLine(state) {
    const b = store.broker ?? {}, on = core.brokerOn(state);
    if (!state.settings.broker_sync) return null;
    const last = on ? " " + stamp(state.broker.at) + " 잔고로 계산합니다." : "";
    const live = b.snapshot && !b.error && !b.loading;
    const held = live ? core.brokerHeld(state, b.snapshot) : [];
    const gone = live ? core.brokerVanished(state, b.snapshot) : [];
    const confirmZero = gone.length ? box("sync", app.notice(gone.join(", ") + " 잔고가 메리츠 응답에서 사라졌습니다. 메리츠 앱에서 0인 것을 확인했을 때만 누르세요."),
      app.button(gone.join(", ") + " 0 확인", () => applyRead(gone), { class: "btn" })) : null;
    if (held.length) {
      const line = box("sync", app.notice("새 잔고를 반영하지 않았습니다: " + held.join(" · ") + "." + last), syncButton("btn", "다시 시도"));
      return confirmZero ? box("broker-notes", line, confirmZero) : line;
    }
    if (b.error) return box("sync", app.notice("메리츠 잔고를 가져오지 못했습니다: " + b.error + last), syncButton("btn", "다시 시도"));
    if (b.state === "unconfigured") return on || !core.positions(state).list.length ? app.notice("메리츠 연결 설정이 등록되지 않았습니다." + last) : null;
    if (!on) return null;
    const notes = [state.broker.basis === "estimated" ? null : "저장해 둔 이 잔고는 현재 예수금 기준이라 결제 전 매매만큼 다를 수 있습니다. 잔고를 새로 가져오면 추정 예수금으로 바뀝니다.",
      state.broker.cross_margin ? "다른 통화를 증거금으로 쓰는 주문이 있어 통화별 추정 예수금이 겹칠 수 있습니다. 메리츠 앱의 총액과 확인하세요." : null,
      state.broker.mismatched.length ? state.broker.mismatched.join(", ") + " 추정 예수금이 메리츠의 두 조회에서 서로 다릅니다. 메리츠 앱과 확인하세요." : null].filter(Boolean);
    const line = box("sync", el("span", "hint", b.loading ? "메리츠 잔고를 새로 가져오는 중입니다. 지금은 " + stamp(state.broker.at) + " 기준입니다." : "메리츠 잔고 " + stamp(state.broker.at) + " 기준"),
      b.loading ? null : syncButton("link small", "다시 맞추기"));
    return notes.length || confirmZero ? box("broker-notes", ...notes.map(note => app.notice(note)), ...[confirmZero].filter(Boolean), line) : line;
  }
  function portfolioView() {
    const blocked = gate("내 포트폴리오");
    if (blocked) return blocked;
    const state = store.state;
    autoRecord(state, valuation(state));
    const value = valuation(state, currentPlans(state));
    const record = core.performance(core.withToday(state, value, today()));
    const node = box("page");
    const problems = [store.watch?.status === "ok" ? null : watchStatus(), store.feed?.status === "error"
      ? app.notice("GSR에서 고점과 ATR을 가져오지 못했습니다: " + store.feed.error + ". 저장해 둔 스탑 가격으로 계산합니다.") : null,
      value.errors.length ? app.notice("거래 기록 확인 필요: " + value.errors.join(" · ")) : null].filter(Boolean);
    node.append(...[noticeLine(), brokerLine(state), ...problems].filter(Boolean));
    if (value.rows.length || value.total_usd !== 0) node.append(summarySection(value, record));
    if (!value.rows.length) {
      const b = store.broker ?? {}, off = !state.settings.broker_sync || b.state === "unconfigured";
      node.append(box("empty", el("h2", "", "보유 종목"), el("p", "", core.brokerOn(state) ? "메리츠에 보유 종목이 없습니다."
        : b.loading ? "메리츠에서 보유 종목을 가져오고 있습니다." : off ? "아직 보유 종목이 없습니다. 기록 화면에서 초기 보유나 거래를 넣으면 여기에 나옵니다." : "메리츠 잔고를 가져오면 보유 종목이 여기에 나옵니다."),
      b.loading ? null : box("actions", off || b.error ? null : syncButton("btn primary"), core.brokerOn(state) ? null : app.button("기록 화면 열기", () => app.openView("records"), { class: "btn" })),
        value.cash.length || value.total_usd !== 0 ? totalLine(value) : null));
      if (value.total_usd !== 0) node.append(performanceSection(state, record), brokerCompare(value));
      return node;
    }
    const chosen = value.rows.find(row => row.key === ui.selected) ?? value.rows[0];
    if (app.narrow()) node.append(holdingList(value), performanceSection(state, record), brokerCompare(value));
    else {
      const grid = box("pg", holdingTable(value, chosen), box("plan", stopPanel(chosen, value)), box("rest", performanceSection(state, record), brokerCompare(value)));
      node.append(grid);
    }
    const dates = value.rows.map(row => row.quote.row?.last_daily_date).filter(Boolean).sort();
    node.append(el("p", "foot", (core.brokerOn(state) ? "가격은 메리츠에서 조회한 때의 값이며 실시간이 아닙니다." : "가격은 " + (dates.length ? "GSR 저장 종가(" + dayLabel(dates.at(-1)) + ")" : "직접 입력한 값") + " 기준이며 실시간이 아닙니다.")
      + (store.watch?.status === "ok" ? " GSR 관심종목 " + store.watch.items.length + "개 · 갱신 " + stamp(store.watch.fetched_at) + "." : "")));
    return node;
  }

  const lossText = (row, value, loss) => !finite(loss) || !row.fx.ok ? "미산정" : ui.risk === "pct" && value.total_usd > 0
    ? "−" + (loss / row.fx.rate / value.total_usd * 100).toFixed(2) + "%" : usd(-loss / row.fx.rate);
  // Shares with no counted stop: unassigned, without a price, or already below the stop (listed apart).
  const uncovered = row => row.risk.errors.length ? row.qty : row.risk.unassessed_qty;
  const nearest = row => row.price === null ? null : row.risk.tiers.filter(tier => tier.status === "ok").reduce((best, tier) => best === null || tier.stop > best ? tier.stop : best, null);
  const gap = (stop, price) => (stop / price - 1) * 100;

  function summarySection(value, record) {
    const narrow = app.narrow();
    const low = core.lowPosition(record, value.risk_pct);
    const figure = (label, main, sub, className = "") => box("fig " + className, el("span", "", label), el("strong", "", main), sub ? el("small", "", sub) : null);
    const planned = value.rows.some(row => uncovered(row) < row.qty);
    const section = el("section", "summary", null, { "aria-label": "계좌 요약" });
    section.append(el("h1", "sr", "내 포트폴리오"), box("figs",
      figure("총 평가액", usd(value.total_usd), "", "total"),
      ...!planned ? [value.rows.length ? figure("모든 손절이 걸리면", "손절 계획 없음", "", "none") : null] : [figure("모든 손절이 걸리면", "−" + (value.risk_pct ?? 0).toFixed(2) + "%", narrow ? usd(-value.risk_usd) : "(" + usd(-value.risk_usd) + ")", "risk"),
      figure("그때 남는 평가액", usd(value.after_risk_usd)),
      low ? figure("그때 " + dayLabel(low.date) + " 저점 대비", percent(low.after_pct), "지금은 " + percent(low.now_pct), low.after_pct < 0 ? "down" : "")
        : figure("그때 저점 대비", "기록 부족", "평가액 기록이 이틀 이상 필요합니다", "none")]));
    if (value.rows.length && !(narrow && value.rows.length > 6)) section.append(weightBar(value));
    const alerts = box("alerts");
    if (value.unverified.length) alerts.append(el("span", "pill warn", "총 평가액과 비중은 미검증입니다(" + value.unverified.join(" · ") + "). 성과 기록과 주문 비중 계산은 멈춥니다"));
    const missing = value.rows.filter(row => uncovered(row) > 0).map(row => row.symbol + " " + app.number(uncovered(row)) + "주");
    if (value.missing) alerts.append(el("span", "pill warn", "가격, 환율이나 예수금이 없는 " + value.missing + "건은 총 평가액에서 빠져 있습니다"));
    if (missing.length) alerts.append(el("span", "pill warn", "손절 없는 물량: " + missing.join(", ") + ". 위 손실에는 빠져 있습니다"));
    else if (value.rows.length) alerts.append(el("span", "good", "보유 물량 전체에 손절이 있습니다"));
    const hit = value.rows.filter(row => row.risk.breached_qty > 0).map(row => row.symbol);
    if (hit.length) alerts.append(el("span", "down", "이미 스탑 아래: " + hit.join(", ")));
    const undated = value.rows.filter(row => row.broker && !row.entry_date).map(row => row.symbol);
    if (undated.length) alerts.append(el("span", "", "매수일을 적으면 고점이 자동으로 채워집니다: " + undated.join(", ")));
    if (value.stale) alerts.append(el("span", "warn-text", "오래된 가격이나 환율이 섞여 있습니다"));
    const close = value.rows.map(row => ({ row, stop: nearest(row) })).filter(item => item.stop !== null)
      .map(item => ({ symbol: item.row.symbol, gap: gap(item.stop, item.row.price) })).filter(item => item.gap > -nearLimit).sort((a, b) => b.gap - a.gap);
    if (value.rows.length) alerts.append(el("span", "", "손절에 가까운 종목: " + (close.slice(0, 3).map(item => item.symbol + "\u00a0" + percent(item.gap))
      .concat(close.length > 3 ? [nearLimit + "% 이내 " + (close.length - 3) + "종목 더"] : []).join(", ") || "없음")));
    section.append(alerts);
    return section;
  }

  function weightBar(value) {
    const parts = value.rows.filter(row => row.weight > 0).map(row => [row.symbol, row.weight, row.name || row.symbol]);
    const cash = value.total_usd > 0 ? value.cash_usd / value.total_usd * 100 : 0;
    const bar = el("div", "bar" + (parts.length > 6 ? " many" : ""), null, { role: "img",
      "aria-label": "계좌 구성: " + parts.map(([, weight, name]) => name + " " + plain(weight)).concat("현금 " + plain(cash)).join(", ") });
    const from = [0x1b, 0x2f, 0x52], to = [0xc3, 0xd4, 0xf0];
    parts.forEach(([symbol, weight], index) => {
      const mix = parts.length > 1 ? index / (parts.length - 1) : 0;
      const part = el("div", mix < 0.5 ? "" : "light", symbol);
      part.style.flexGrow = String(weight);
      part.style.background = "rgb(" + from.map((start, at) => Math.round(start + (to[at] - start) * mix)).join(",") + ")";
      bar.append(part);
    });
    if (cash > 0) { const part = el("div", "cash", "현금"); part.style.flexGrow = String(cash); bar.append(part); }
    return bar;
  }

  const riskSwitch = () => box("switch", el("span", "", "손실 표시"), segment("손실 표시 단위", ui.risk, [["pct", "%"], ["usd", "금액"]], key => { ui.risk = key; app.render(); }));
  const twoLines = (top, bottom, className = "") => box("two " + className, el("b", "", top), el("small", "", bottom));
  const toneOf = value => !finite(value) ? "" : value < 0 ? "down" : "up";
  const shareText = (qty, all) => plain(qty / all * 100);
  function pick(key) {
    ui.selected = key; ui.tier = 0;
    app.render();
  }
  function tierCell(row, value, tier) {
    if (!tier || !tier.qty) return "";
    if (tier.stop === null) return twoLines("가격 없음", shareText(tier.qty, row.qty), "warn-text");
    return twoLines(tier.status === "breached" ? "스탑 아래" : lossText(row, value, tier.loss), stopText(tier.stop, row.currency) + ", "
      + (tier.qty === row.qty ? "전량" : Math.round(tier.qty / row.qty * 100) + "%"), tier.status === "breached" ? "down" : "");
  }
  const leftText = row => row.risk.errors.length ? "보유량 초과" : uncovered(row) > 0 ? shareText(uncovered(row), row.qty) + " 미설정" : "";
  const totalLoss = (row, value) => row.risk.errors.length ? "배정 오류" : row.risk.loss > 0 ? lossText(row, value, row.risk.loss) : "손절 없음";

  // Stocks as a share of the whole account (cash included); never 0 in place of a figure that cannot be stated.
  const equityTotal = value => twoLines(usd(value.equity_usd), value.complete && finite(value.equity_pct) ? plain(value.equity_pct) : "미확인");
  const totalLine = value => box("holding-total", el("b", "", "합계"), equityTotal(value));

  function holdingTable(value, chosen) {
    const section = el("section", "hold", null, { "aria-label": "보유 종목" });
    const tableNode = el("table", "t", null, { "aria-label": "보유 종목" });
    const head = app.el("tr"), thead = app.el("thead"), tbody = app.el("tbody"), foot = app.el("tr"), tfoot = app.el("tfoot");
    for (const caption of ["종목", "평가액, 비중", "손익($)", "1차 손실", "2차 손실", "3차 손실", "4차 손실", "모두 걸리면"]) head.append(el("th", "", caption, { scope: "col" }));
    thead.append(head);
    for (const row of value.rows) {
      const tr = el("tr", row.key === chosen.key ? "on" : "");
      const name = app.button(null, event => { event.stopPropagation(); pick(row.key); }, { class: "name", "aria-pressed": String(row.key === chosen.key), "data-k": "row-" + row.key });
      const sub = el("small", "");
      sub.append(el("span", "cut", row.name || row.currency), el("span", "", app.number(row.qty) + "주"));
      name.append(el("b", "", row.symbol), sub);
      const th = app.el("th", null, { scope: "row" });
      th.append(name);
      const cells = [twoLines(row.value_usd === null ? (row.price === null ? "가격 없음" : "환율 없음") : usd(row.value_usd), plain(row.weight)),
        finite(row.gain_usd) ? twoLines(signedUsd(row.gain_usd).replace("$", ""), percent(row.gain_pct), toneOf(row.gain_usd)) : "—",
        ...[0, 1, 2, 3].map(index => tierCell(row, value, row.risk.tiers[index])), twoLines(totalLoss(row, value), leftText(row), "risk")];
      tr.append(th, ...cells.map(cell => { const td = app.el("td"); td.append(cell); return td; }));
      tr.addEventListener("click", () => pick(row.key));
      tbody.append(tr);
    }
    const gains = value.rows.reduce((sum, row) => sum + (row.gain_usd ?? 0), 0);
    const equity = app.el("td");
    equity.append(equityTotal(value));
    foot.append(el("th", "", "합계", { scope: "row" }), equity, el("td", toneOf(gains), signedUsd(gains).replace("$", "")),
      el("td", "", "", { colspan: "4" }), el("td", "risk", value.rows.every(row => uncovered(row) >= row.qty) ? "—" : ui.risk === "pct" ? "−" + (value.risk_pct ?? 0).toFixed(2) + "%" : usd(-value.risk_usd)));
    tfoot.append(foot);
    tableNode.append(thead, tbody, tfoot);
    section.append(box("section-head", el("h2", "", "보유 종목"), riskSwitch()), box("scroll", tableNode),
      el("p", "hint", "차수 칸의 위는 현재가에서 스탑까지의 손실, 아래는 스탑 가격과 보유 물량 중 비율입니다. 손실 %는 총 평가액 대비입니다. 줄을 누르면 그 종목의 손절 계획이 열립니다."));
    return section;
  }

  function holdingList(value) {
    const section = el("section", "hold", null, { "aria-label": "보유 종목" });
    section.append(box("section-head", el("h2", "", "보유 종목"), riskSwitch()));
    for (const row of value.rows) {
      const open = ui.expanded === row.key;
      const left = el("span", "fold-left"), right = el("span", "fold-right");
      left.append(el("b", "", row.symbol), el("small", "", " " + app.number(row.qty) + "주, 비중 " + plain(row.weight)),
        el("small", "line " + toneOf(row.gain_usd), finite(row.gain_usd) ? signedUsd(row.gain_usd).replace("$", "") + " (" + percent(row.gain_pct) + ")" : "손익 미산정"));
      right.append(el("b", "", row.value_usd === null ? "가격 없음" : usd(row.value_usd)),
        el("small", "line risk", row.risk.loss > 0 ? "손절 시 " + totalLoss(row, value) : totalLoss(row, value)));
      const head = app.button(null, () => { ui.expanded = open ? null : row.key; ui.planOpen = false; ui.selected = row.key; ui.tier = 0; app.render(); },
        { class: "fold-head", "aria-expanded": String(open), "data-k": "row-" + row.key });
      head.append(left, right, chevron(open));
      const item = box("fold holding" + (open ? " on" : ""), head);
      if (open) {
        const body = app.div("holding-body"), close = nearest(row);
        body.append(pair("가장 가까운 손절까지", close === null ? "없음" : percent(gap(close, row.price)), close !== null && gap(close, row.price) > -nearLimit ? "risk" : ""));
        row.risk.tiers.forEach((tier, index) => {
          if (tier.qty) body.append(pair(index + 1 + "차 " + stopText(tier.stop, row.currency) + ", " + app.number(tier.qty) + "주 (" + shareText(tier.qty, row.qty) + ")",
            tier.status === "breached" ? "스탑 아래" : tier.stop === null ? "가격 없음" : lossText(row, value, tier.loss), tier.status === "breached" ? "down" : ""));
        });
        if (leftText(row)) body.append(el("b", "warn-text", row.risk.errors.length ? row.risk.errors.join(" ")
          : app.number(uncovered(row)) + "주 (" + shareText(uncovered(row), row.qty) + ") 미설정"));
        body.append(app.button(ui.planOpen ? "손절 계획 접기" : "손절 계획 고치기", () => { ui.planOpen = !ui.planOpen; app.render(); }, { class: "btn line-blue", "aria-expanded": String(ui.planOpen) }));
        item.append(body);
        if (ui.planOpen) item.append(stopPanel(row, value));
      }
      section.append(item);
    }
    section.append(totalLine(value));
    return section;
  }

  // Meritz does not say when a holding was bought. Saved shortly after the last change, not on each key: a redraw in the
  // middle would move the cursor back to the first part of the date.
  function entryDate(row) {
    const field = app.el("input", null, { type: "date", "aria-label": "매수일", "data-k": "entry", min: "1990-01-01", max: today() });
    field.value = row.entry_date ?? "";
    let timer = null;
    const commit = () => {
      clearTimeout(timer);
      const date = field.value;
      if (date === (row.entry_date ?? "") || (date && (date < "1990-01-01" || date > today()))) return;
      if (!date && field.validity.badInput) return;
      save(next => { next.broker_entries[row.key] = { entry_date: date || null, auto: false, gone: null }; }, row.symbol + " 매수일을 저장했습니다.");
    };
    field.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(commit, 1200); });
    field.addEventListener("blur", commit);
    return labelled("매수일", field, "", row.entry_auto ? "처음 확인한 날입니다. 다르면 고치세요" : row.entry_date ? "" : "적으면 매수 이후 고점이 자동으로 채워집니다");
  }

  // Why the high or ATR did not fill itself. Nothing is ever filled with a guessed date or price.
  function linkNote(row) {
    const kept = " 직접 적은 값과 저장해 둔 스탑은 그대로 씁니다.";
    if (row.quote.link === "unread") return "GSR 관심 목록을 새로 읽지 못해 고점과 ATR을 자동 계산하지 않습니다." + kept;
    if (row.quote.link === "held") return "GSR 시세가 오래되었거나 상장·거래 확인이 보류 중이라 고점과 ATR을 자동 계산하지 않습니다." + kept;
    if (row.quote.row) return "GSR에 이 종목의 저장된 일봉이 없어 고점과 ATR을 자동으로 채우지 않습니다.";
    if (row.quote.link === "ambiguous") return "GSR 관심 목록에 맞는 후보가 둘 이상이라 자동 연결하지 않았습니다.";
    if (row.quote.link === "mismatch") return "GSR 관심 목록의 같은 티커와 통화나 거래소가 맞는지 확인되지 않아 자동 연결하지 않았습니다.";
    if (watchFailed()) return "GSR 관심 목록을 가져오지 못해 이 종목을 확인할 수 없습니다.";
    return "GSR 관심 목록에 없는 종목입니다. GSR에서 별표하면 " + (row.broker ? "" : "현재가, ") + "고점, ATR이 자동으로 채워집니다.";
  }
  function highMissing(row) {
    const feed = row.quote.feed;
    if (!row.entry_date) return "매수일을 적으면 고점을 계산합니다";
    if (!feed) return "자동 값 없음, 직접 적으세요";
    if (row.entry_date < feed.from) return "저장 이력이 " + feed.from + "부터라 계산하지 않습니다. 직접 적으세요";
    if (row.entry_date > feed.date) return "저장 일봉이 " + feed.date + "까지라 매수일 이후 고점이 아직 없습니다";
    return "자동 값 없음, 직접 적으세요";
  }

  // ---- Stop plan of one holding: tiers 1 to 4, each with its own method, value and quantity. Plans, not broker orders.
  function stopPanel(row, value) {
    const draft = draftOf(row.key), context = row.context, code = row.currency, risk = row.risk;
    const panel = el("section", "stop", null, { "aria-label": "손절 계획" });
    const title = app.div("");
    title.append(el("h2", "", row.symbol + " 손절 계획"), el("p", "", (row.name ? row.name + " " : "") + app.number(row.qty) + "주, 평균 " + stopText(row.avg_price, code) + (code === "USD" ? "" : " " + code)));
    panel.append(box("stop-head", title, app.button("주문하기", () => openOrders(row.quote.row ? row.quote.row.id : row.key), { class: "link" })));

    const covered = risk.tiers.filter(tier => tier.status === "ok").reduce((sum, tier) => sum + tier.qty, 0);
    const track = app.div("track"), done = app.div("");
    done.style.width = Math.min(100, covered / row.qty * 100) + "%";
    track.append(done);
    panel.append(box("cover", box("kv strong", el("b", "", "손절이 걸린 물량 " + plain(covered / row.qty * 100, 0)), el("span", "", app.number(covered) + " / " + app.number(row.qty) + "주")), track));
    if (row.price !== null) panel.append(scale(row, risk));

    if (row.broker) panel.append(entryDate(row));
    const hint = (auto, own, missing) => own !== null && own.trim() !== "" ? "직접 입력, 지우면 자동" : auto ? auto : missing;
    panel.append(box("grid2",
      labelled("매수 이후 고점", live("high", draft.high ?? editText(context.auto_high?.price, code), next => { draft.high = next; },
        { "aria-label": "매수 이후 고점", placeholder: editText(context.auto_high?.price, code) }), "", hint(context.auto_high ? "자동, " + dayLabel(context.feed_date) + "까지" : "", draft.high, highMissing(row))),
      labelled("ATR(20일)", live("atr", draft.atr ?? editText(context.auto_atr, code), next => { draft.atr = next; },
        { "aria-label": "ATR(20일)", placeholder: editText(context.auto_atr, code) }), "", hint(context.auto_atr !== null ? "자동, 고칠 수 있음" : "", draft.atr,
          row.quote.feed ? "저장 일봉이 20일 미만이라 자동 값이 없습니다" : "자동 값 없음, 직접 적으세요"))));
    if (!row.quote.feed && (store.feed?.status === "ok" || row.quote.link)) panel.append(el("p", "hint", linkNote(row)));
    // An older GSR release sends no hold mark: only the price date was checked, and the plan says so.
    else if (row.quote.feed && !row.quote.row.hold_checked) panel.append(el("p", "hint", "GSR이 아직 상장 이전·거래 보류 정보를 보내지 않아 시세 지연 여부만 확인했습니다."));
    if (row.price === null || row.quote.source === "수동 입력" || ui.open.price) {
      panel.append(labelled("현재가 직접 입력", live("price", draft.price, next => { draft.price = next; draft.price_at = null; }, { "aria-label": "현재가 직접 입력" }), "",
        row.broker ? "비우면 메리츠 조회가를 씁니다" : "비우면 GSR 저장 종가를 씁니다"));
    } else panel.append(app.button("현재가 직접 입력", () => { ui.open.price = true; app.render(); }, { class: "link small" }));

    const list = app.div("tiers");
    const used = () => draft.tiers.reduce((sum, tier, index) => sum + (risk.tiers[index]?.qty || 0), 0);
    draft.tiers.forEach((tier, index) => list.append(index === ui.tier ? openTier(row, value, draft, index) : closedTier(row, value, index)));
    panel.append(list);

    const left = row.qty - used();
    if (left > 1e-9) panel.append(el("p", "warn-text strong", app.number(left) + "주가 아직 남아 있습니다."));
    if (left < -1e-9) panel.append(el("p", "down strong", "보유량보다 " + app.number(-left) + "주 많습니다. 수량을 줄이세요.", { role: "alert" }));
    if (draft.tiers.length < 4 && left > 1e-9) {
      const options = app.div("grid2 adds");
      for (const mode of ["atr", "pct", "initial", "price"]) {
        const base = typed(tierDefaults[mode]);
        const candidate = mode === "price" ? null : core.stopCandidate({ mode, atr_mult: mode === "atr" ? base : null, pct: base }, context);
        const button = app.button(null, () => {
          draft.tiers.push({ mode, value: tierDefaults[mode], by: "qty", amount: String(left), saved: null });
          ui.tier = draft.tiers.length - 1;
          app.render();
        }, { class: "add" });
        button.append(el("small", "", { atr: "ATR ×" + tierDefaults.atr, pct: "고점 대비 −" + tierDefaults.pct + "%", initial: "매수가 대비 −" + tierDefaults.initial + "%", price: "직접 입력" }[mode]),
          el("b", "", mode === "price" ? "가격 적기" : candidate === null ? "값 입력 필요" : stopText(candidate, code)));
        options.append(button);
      }
      panel.append(box("add-block", el("b", "", draft.tiers.length + 1 + "차 추가"), options));
    } else if (draft.tiers.length < 4 && Math.abs(left) <= 1e-9) {
      panel.append(el("p", "hint", "보유 물량을 모두 배정했습니다. " + (draft.tiers.length + 1) + "차를 더하려면 다른 차수의 물량을 줄이세요."));
    }
    if (draft.tiers.length > 1) panel.append(app.button("수량 똑같이 나누기", () => {
      const lots = Math.floor(row.qty / row.lot), count = draft.tiers.length;
      draft.tiers.forEach((tier, index) => { tier.by = "qty"; tier.amount = String((Math.floor(lots / count) + (index < lots % count ? 1 : 0)) * row.lot); });
      app.render();
    }, { class: "btn" }));

    const total = risk.loss > 0 && row.fx.ok ? risk.loss / row.fx.rate : null;
    panel.append(pair("손절 시 예상 손실", total === null ? "손절 없음" : "−" + (total / value.total_usd * 100).toFixed(2) + "% (" + usd(-total) + ")", "sum risk"));
    if (dirty(row.key)) {
      const saveButton = app.button(store.saving ? "저장 중" : "손절 계획 저장", () => savePlan(row), { class: "btn primary" });
      saveButton.disabled = store.saving;
      panel.append(box("actions sticky", saveButton, app.button("되돌리기", () => { delete ui.plans[row.key]; ui.tier = 0; app.render(); }, { class: "btn" })));
    }
    panel.append(el("p", "hint", "직접 관리하는 계획입니다. 증권사에 접수된 손절 주문이 아닙니다."));
    return panel;
  }

  // Where the stops, the average cost and the price sit on one line.
  function scale(row, risk) {
    const stops = risk.tiers.filter(tier => tier.status === "ok").map(tier => tier.stop);
    const low = Math.min(row.avg_price, row.price, ...stops), high = Math.max(row.avg_price, row.price);
    const at = value => 6 + 88 * (value - low) / (high - low || 1);
    const node = el("div", "scale", null, { role: "img", "aria-label": "손절가, 평균 매수가, 현재가의 위치" });
    const put = (className, left, text) => { const part = el("div", className, text); part.style.left = left + "%"; node.append(part); return part; };
    node.append(app.div("axis"));
    if (stops.length) put("span", at(Math.min(...stops))).style.width = at(row.price) - at(Math.min(...stops)) + "%";
    for (const stop of stops) put("mark", at(stop));
    put("avg", at(row.avg_price)); put("avg-text", at(row.avg_price), "평균");
    put("now", at(row.price)); put("now-text", Math.min(84, Math.max(16, at(row.price))), "현재 " + stopText(row.price, row.currency));
    return node;
  }

  function closedTier(row, value, index) {
    const tier = row.risk.tiers[index];
    const button = app.button(null, () => { ui.tier = index; app.render(); }, { class: "tier-shut", "aria-expanded": "false", "aria-label": index + 1 + "차 고치기" });
    const middle = el("span", "fold-left");
    middle.append(el("b", "", stopText(tier.stop, row.currency)), el("small", "", tier.qty ? " " + app.number(tier.qty) + "주 (" + shareText(tier.qty, row.qty) + ")" : ""));
    button.append(el("b", "", index + 1 + "차"), middle, el("b", tier.status === "breached" ? "down" : "risk",
      tier.status === "breached" ? "스탑 아래" : !tier.qty ? "수량 없음" : lossText(row, value, tier.loss)), chevron(false));
    return button;
  }

  function openTier(row, value, draft, index) {
    const tier = draft.tiers[index], result = row.risk.tiers[index], code = row.currency, label = index + 1 + "차";
    const node = el("div", "tier", null, { role: "group", "aria-label": label + " 손절" });
    const method = app.select(label + " 스탑 방식", tier.mode, Object.entries(tierTitles), mode => {
      tier.value = mode === "price" ? editText(result.stop, code) : tierDefaults[mode];
      tier.mode = mode; tier.saved = null;
      app.render();
    }, false);
    node.append(box("tier-head", el("b", "", label), method, app.button("삭제", () => { draft.tiers.splice(index, 1); ui.tier = Math.max(0, index - 1); app.render(); },
      { class: "quiet", "aria-label": label + " 삭제" })));
    const [field, unit] = tierFields[tier.mode];
    const shown = app.div("tier-price");
    shown.append(el("b", "", result.stop === null ? "값 입력 필요" : stopText(result.stop, code)), el("small", result.status === "breached" ? "down" : "",
      result.stop === null || row.price === null ? "" : result.status === "breached" ? "현재가가 이미 스탑 아래" : percent(gap(result.stop, row.price)) + (result.from_saved ? ", 저장해 둔 값" : "")));
    node.append(box("grid2 end", labelled(field, live("tier-value", tier.value, next => { tier.value = next; }, { "aria-label": label + " " + field }), unit || (code === "USD" ? "$" : code)), shown));

    const actual = result.qty / row.qty * 100;
    const setShare = next => { tier.by = "share"; tier.amount = next; };
    const others = row.risk.tiers.reduce((sum, item, at) => sum + (at === index ? 0 : item.qty), 0);
    node.append(box("grid2",
      labelled("보유 물량 대비", live("tier-share", tier.by === "share" ? tier.amount : tier.amount === "" ? "" : String(Number(actual.toFixed(1))), setShare, { "aria-label": label + " 보유 물량 대비 %" }), "%"),
      labelled("수량", live("tier-qty", tier.by === "qty" ? tier.amount : result.qty ? String(result.qty) : "", next => { tier.by = "qty"; tier.amount = next; }, { "aria-label": label + " 수량" }), "주")));
    const wanted = tier.by === "share" ? typed(tier.amount) : null;
    if (wanted !== null && Math.abs(wanted - actual) >= 0.05) node.append(el("p", "hint", result.qty
      ? row.lot + "주 단위로 맞춰 " + app.number(result.qty) + "주, 실제 " + shareText(result.qty, row.qty) : row.lot + "주보다 작은 비중입니다"));
    const quick = el("div", "quick", null, { role: "group", "aria-label": label + " 물량 빠르게 고르기" });
    for (const amount of ["25", "33", "50"]) quick.append(app.button(amount + "%", () => { setShare(amount); app.render(); },
      { "aria-pressed": String(tier.by === "share" ? tier.amount === amount : Math.abs(actual - Number(amount)) < 1e-9) }));
    quick.append(app.button("남은 전부", () => { tier.by = "qty"; tier.amount = String(Math.max(0, row.qty - others)); app.render(); }));
    node.append(quick, pair("걸리면 손실", result.stop === null || result.status === "breached" ? "—" : !result.qty ? "수량을 정하세요" : lossText(row, value, result.loss), "risk"));
    return node;
  }

  // ---- 성과: the flow-adjusted record in % and USD, editable by the owner.
  function performanceSection(state, record) {
    const narrow = app.narrow();
    const unit = segment("성과 표시 단위", ui.unit, [["pct", "%"], ["usd", "금액"]], key => { ui.unit = key; app.render(); });
    const edit = ui.records ? app.button(store.saving ? "저장 중" : "수정 마치기", saveRecords, { class: "btn dark" })
      : app.button("직접 수정", () => { ui.records = core.performanceRows(state).map(recordDraft); ui.recordCount = 10; app.render(); }, { class: "btn" });
    const body = () => box("perf", narrow ? box("perf-tools", unit, edit) : null, record.enough ? performanceFigures(record) : el("p", "", "평가액 기록이 이틀 이상 있어야 성과를 계산할 수 있습니다. 모든 가격과 환율이 있으면 하루 한 번 자동으로 기록됩니다."),
      record.estimated ? el("p", "hint", "입출금 직전 평가액이 없는 구간은 근사값입니다.") : null,
      record.missing.length ? el("p", "warn-text", "USD 환산값이 없는 기록이 있어 성과가 정확하지 않습니다: " + record.missing.join(", ")) : null, ui.records ? recordEditor(state) : null);
    if (narrow) {
      const last = record.enough ? [el("b", toneOf(record.last.index - 100), percent(record.last.index - 100) + " " + signedUsd(record.last.usd))] : ["기록 부족"];
      const node = el("section", "", null, { "aria-label": "성과" });
      node.append(fold("perf", el("h2", "", "성과"), last, body));
      return node;
    }
    const section = el("section", "", null, { "aria-label": "성과" });
    section.append(box("section-head", el("h2", "", "성과"), box("perf-tools", unit, edit)), body());
    return section;
  }

  function performanceFigures(record) {
    const first = record.points[0], last = record.last, gain = last.index - 100, down = last.usd - record.peak_usd;
    const figure = (label, ...parts) => { const strong = el("strong"); strong.append(...parts); return box("fig", el("span", "", label), strong); };
    const figures = box("figs small", figure(dayLabel(first.date) + "부터", el("span", toneOf(gain), percent(gain)), " ", el("span", toneOf(last.usd), signedUsd(last.usd))),
      figure("고점 대비", record.drawdown_pct > -0.05 ? "고점" : percent(record.drawdown_pct) + (down < -0.5 ? " (" + usd(down) + ")" : "")),
      figure(record.net_flow_usd < 0 ? "중간 출금" : "중간 입금", usd(Math.abs(record.net_flow_usd))));
    const pick = point => ui.unit === "usd" ? point.usd : point.index - 100;
    const values = record.points.map(pick), low = Math.min(0, ...values), high = Math.max(0, ...values);
    const start = Date.parse(first.date), span = Date.parse(last.date) - start || 1;
    const y = value => 100 - 90 * (value - low) / (high - low || 1);
    const svg = document.createElementNS(SVG, "svg"), zero = document.createElementNS(SVG, "line"), line = document.createElementNS(SVG, "polyline");
    svg.setAttribute("viewBox", "0 0 520 110"); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("role", "img"); svg.setAttribute("class", "chart");
    svg.setAttribute("aria-label", first.date + "부터 " + last.date + "까지의 성과, 기록 " + record.points.length + "개");
    for (const [key, item] of Object.entries({ x1: 0, x2: 520, y1: y(0), y2: y(0) })) zero.setAttribute(key, String(item));
    line.setAttribute("points", record.points.map((point, index) => ((Date.parse(point.date) - start) / span * 520).toFixed(1) + "," + y(values[index]).toFixed(1)).join(" "));
    svg.append(zero, line);
    return box("perf-main", figures, box("chart-box", el("small", "", ui.unit === "usd" ? signedUsd(high) : percent(high)), svg,
      box("kv", el("small", "", dayLabel(first.date)), el("small", "", dayLabel(last.date)))));
  }

  const recordDraft = row => ({ key: row.key, date: row.date, value: row.value === null ? "" : String(row.value), flow: String(Number(row.flow.toFixed(2))),
    auto: row.auto, source: row.source, locked: row.flow_locked, start: row });
  function recordEditor(state) {
    const node = app.div("editor");
    const rows = ui.records;
    node.append(box("rec rec-head", el("span", "", "날짜"), el("span", "", "평가액($)"), el("span", "", "입출금($)"), el("span", "", "기록"), el("span", "", "")));
    const hidden = Math.max(0, rows.length - ui.recordCount);
    if (hidden) node.append(app.button("이전 기록 " + hidden + "개 더 보기", () => { ui.recordCount += 30; app.render(); }, { class: "btn" }));
    rows.slice(hidden).forEach((row, at) => {
      const index = hidden + at, name = row.date || "새 기록";
      const own = row.auto === null || toNumber(row.value) !== row.auto;
      const tag = row.key === null ? "직접 추가" : row.value === "" ? "입출금만" : row.auto !== null && own ? "수정함" : row.auto !== null ? "자동" : "직접";
      const flow = live("rec-flow-" + index, row.flow, next => { row.flow = next; }, { "aria-label": name + " 입출금($)" });
      if (row.locked) { flow.disabled = true; flow.title = "여러 건이거나 외화라 기록 화면에서 고칩니다"; }
      node.append(box("rec", live("rec-date-" + index, row.date, next => { row.date = next; }, { type: "date", "aria-label": name + " 날짜" }),
        live("rec-value-" + index, row.value, next => { row.value = next; }, { "aria-label": name + " 평가액($)" }), flow,
        el("span", tag === "수정함" || tag === "직접 추가" ? "blue" : "", tag),
        app.button("삭제", () => { rows.splice(index, 1); app.render(); }, { class: "quiet", "aria-label": name + " 기록 삭제" })));
    });
    const changed = rows.some(row => row.auto !== null && toNumber(row.value) !== row.auto);
    node.append(box("actions", app.button("기록 추가", () => { rows.push({ key: null, date: "", value: "", flow: "0", auto: null, source: null, locked: false }); ui.recordCount += 1; app.render(); }, { class: "btn line-blue" }),
      changed ? app.button("자동 기록으로 되돌리기", () => { for (const row of rows) if (row.auto !== null) row.value = String(row.auto); app.render(); }, { class: "btn" }) : null,
      app.button("취소", () => { ui.records = null; app.render(); }, { class: "btn" })),
    el("p", "hint", "입금은 그대로, 출금은 앞에 −를 붙여 적습니다. 입출금은 수익에서 뺍니다. " + (core.brokerOn(state) ? "" : "기록상 현금에는 더하거나 뺍니다. ") + "'수정 마치기'를 눌러야 저장됩니다."));
    return node;
  }
  function saveRecords() {
    const signed = value => toNumber(String(value).trim().replace("−", "-"));
    const rows = ui.records.map(row => ({ key: row.key, date: row.date, value: signed(row.value),
      flow: row.start && signed(row.flow) === Number(row.start.flow.toFixed(2)) ? row.start.flow : signed(row.flow) }));
    if (rows.some(row => Number.isNaN(row.value) || Number.isNaN(row.flow))) { ui.notice = "숫자가 아닌 칸이 있습니다."; app.render(); return; }
    if (rows.some(row => row.value !== null && row.value <= 0)) { ui.notice = "평가액은 0보다 커야 합니다."; app.render(); return; }
    save(next => Object.assign(next, core.applyPerformanceRows(next, rows, newId)), "성과 기록을 저장했습니다.").then(ok => { if (ok) { ui.records = null; app.render(); } });
  }

  // ---- 메리츠 잔고와 비교: the broker's own total next to this ledger; nothing is merged.
  function brokerCompare(value) {
    if (core.brokerOn(store.state)) return brokerBalance(value);
    const b = store.broker ??= {};
    const total = b.snapshot?.usd?.total, diff = finite(total) ? total - value.total_usd : null;
    const difference = diff === null ? "조회 전" : Math.abs(diff) < 0.5 ? "차이 없음" : usd(Math.abs(diff)) + (diff > 0 ? " 많음" : " 적음");
    const button = app.button(b.loading ? "조회 중" : "메리츠 잔고 불러오기", syncBroker, { class: "btn" });
    button.disabled = Boolean(b.loading);
    const body = () => box("broker", b.state === "unconfigured" ? app.notice("메리츠 연결 설정이 아직 등록되지 않았습니다.") : null,
      b.error ? app.notice(b.error + (b.snapshot ? " 이전 조회값을 표시합니다." : "")) : null,
      finite(total) ? pair("메리츠 해외계좌" + (b.snapshot.usd.partial ? " (부분 합계)" : ""), usd(total)) : null, finite(total) ? pair("메리츠가 이 장부보다", difference) : null,
      el("p", "hint", (b.snapshot ? stamp(b.snapshot.fetched_at) + " 조회. " : "") + "위 총액과 위험은 직접 기록한 장부로 계산합니다."),
      box("actions", button, b.snapshot ? app.button("종목별로 보기", () => app.openView("records"), { class: "btn" }) : null));
    const node = el("section", "", null, { "aria-label": "메리츠 잔고와 비교" });
    if (app.narrow()) node.append(fold("broker", el("h2", "", "메리츠 잔고와 비교"), el("b", "", difference), body));
    else node.append(el("h2", "", "메리츠 잔고와 비교"), body());
    return node;
  }

  // With Meritz as the reference: what the total is made of.
  function brokerBalance(value) {
    const amount = (number, code) => code === "USD" ? usd(number) : money(number, code);
    const broker = store.state.broker, estimated = broker.basis === "estimated";
    // Current cash is shown only where unsettled trades make it differ, and is not part of the total.
    const due = estimated ? broker.cash.filter(item => finite(item.current) && Math.abs(item.amount - item.current) >= 1) : [];
    const body = () => box("broker", pair("보유 주식", usd(value.equity_usd)),
      ...value.cash.map(item => pair(item.currency + (estimated ? " 추정 예수금" : " 현금"), amount(item.amount, item.currency))),
      ...due.map(item => pair(item.currency + " 현재 예수금 (결제 전, 합계 미포함)", amount(item.current, item.currency))),
      due.length ? el("p", "hint", "아직 결제되지 않은 매매는 추정 예수금에 반영해 계산합니다.") : null, el("p", "hint", "국내주식은 조회하지 않아 총 평가액에 없습니다. 원화는 예수금만 포함합니다."),
      box("actions", syncButton("btn", "다시 맞추기"), app.button("잔고 자세히 보기", () => app.openView("records"), { class: "btn" })));
    const node = el("section", "", null, { "aria-label": "메리츠 잔고" });
    if (app.narrow()) node.append(fold("broker", el("h2", "", "메리츠 잔고"), el("b", "", "현금 " + usd(value.cash_usd)), body));
    else node.append(el("h2", "", "메리츠 잔고"), body());
    return node;
  }

  function autoRecord(state, value) {
    // With Meritz as the reference the day is recorded together with a good read, never from an old or a missing one.
    if (core.brokerOn(state) || (state.settings.broker_sync && store.broker?.state !== "unconfigured")) return;
    if (ui.recorded || store.saving) return;
    ui.recorded = true;
    const basis = value.rows.map(row => row.quote.date).filter(Boolean).sort().at(-1) || null;
    const next = core.recordValuation(state, value, today(), basis && /^\d{4}-\d{2}-\d{2}$/.test(basis) ? basis : null);
    if (next) setTimeout(() => save(draft => { draft.valuations = next; }, "오늘 평가액을 기록했습니다."), 0);
  }

  // ---- 기록: what the daily screens are calculated from.
  function recordsView() {
    const blocked = gate("기록");
    if (blocked) return blocked;
    const state = store.state, value = valuation(state);
    const node = box("page", el("h1", "", "기록"), noticeLine(), brokerLine(state), watchStatus(), value.errors.length ? app.notice("거래 기록 확인 필요: " + value.errors.join(" · ")) : null,
      cashStrip(value), entrySection(state), brokerPanel(), referenceCard(state, value));
    return node;
  }
  function referenceCard(state, value) {
    const card = box("pf-card", el("h2", "", "계산 설정"), app.check("메리츠 잔고를 자동으로 반영", state.settings.broker_sync, checked => save(next => { next.settings.broker_sync = checked; },
      checked ? "메리츠 잔고로 계산합니다." : "직접 적은 기록으로 계산합니다.").then(ok => { if (ok && checked) syncBroker(); })), app.check("이자를 수익에 포함", state.settings.include_interest, checked => save(next => { next.settings.include_interest = checked; },
      checked ? "이자를 수익에 포함합니다." : "이자를 수익에서 뺍니다.")), el("p", "muted", "배당은 항상 수익에 포함하고, 외부 입출금은 항상 뺍니다. 잔고 수정은 입출금도 수익도 아닌 보정입니다."));
    card.append(manualExtremes(state, value));
    return card;
  }

  function cashStrip(value) {
    const node = app.div("pf-cash");
    node.append(app.el("b", core.brokerOn(store.state) ? (store.state.broker.basis === "estimated" ? "메리츠 통화별 추정 예수금" : "메리츠 통화별 현금") : "기록상 통화별 현금"), app.el("small", "증권사 주문가능액이 아닙니다"));
    if (!value.cash.length) node.append(app.el("span", "기록 없음", { class: "muted" }));
    for (const item of value.cash) {
      const fx = item.fx.ok ? (item.currency === "USD" ? "" : " ≈ " + money(item.value_usd) + (item.fx.stale ? " (환율 오래됨)" : ""))
        : " · USD 환산 불가(환율 없음)";
      node.append(app.el("span", money(item.amount, item.currency) + fx, { class: item.fx.ok && !item.fx.stale ? "" : "pf-warn-text" }));
    }
    return node;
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

  // ---- Data entry: initial holdings, cash, trades, external moves, corrections, valuations, exchange rates, CSV.
  const entryTabs = [["holdings", "초기 보유"], ["cash", "현금"], ["transactions", "거래"], ["flows", "외부 입출금"],
    ["adjustments", "잔고 수정"], ["valuations", "평가액 기록"], ["fx", "환율"], ["csv", "CSV"]];
  // Entries that Meritz replaces; hidden, not deleted, while it is the reference.
  const ledgerOnly = ["holdings", "cash", "adjustments", "fx"];
  const currencyOptions = core.CURRENCIES.map(code => [code, code]);

  function entrySection(state) {
    const card = app.div("card pf-card");
    card.append(app.el("h2", "입력·기록"));
    const tabs = app.div("pf-tabs");
    tabs.setAttribute("role", "tablist");
    const linked = core.brokerOn(state), shown = linked ? entryTabs.filter(([key]) => !ledgerOnly.includes(key)).sort(([a], [b]) => (b === "flows") - (a === "flows")) : entryTabs;
    if (!shown.some(([key]) => key === ui.entry)) ui.entry = shown[0][0];
    if (linked) card.append(app.el("p", "보유 종목, 현금, 환율은 메리츠에서 가져오므로 적지 않아도 됩니다. 입금하거나 출금했을 때만 기록하세요. 그래야 수익으로 잘못 계산되지 않습니다.", { class: "muted" }));
    for (const [key, label] of shown) {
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
        const { row } = linkOf({ symbol: values.symbol.toUpperCase(), currency: values.currency });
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
        const row = values.symbol ? linkOf({ symbol: values.symbol.toUpperCase(), currency: values.currency }).row : null;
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

  // ---- What the order screen (orders-ui.js) needs from the ledger.
  function openOrders(id) {
    ui.notice = "";
    app.openView("orders", { chosen: id });
  }

  // A target is a watchlist asset, a holding, or a US ticker typed by the owner ("ticker:XYZ").
  function orderTarget(state) {
    const id = app.views.orders.chosen;
    if (!id) return null;
    const open = core.positions(state).list, held = open.find(item => item.key === id);
    const row = watchRows().find(item => item.id === id) ?? (held ? catalogRow(held) : null);
    const position = held ?? open.find(item => row && catalogRow(item)?.id === row.id);
    if (row) return { key: row.id, row, symbol: row.symbol, name: row.name, currency: currencyOf(row), position,
      close: finite(row.close) ? row.close : null, closeDate: row.last_daily_date, stale: core.watchHeld(row) };
    if (position) return { key: position.key, row: null, symbol: position.symbol, name: position.name, currency: position.currency, position,
      close: state.position_plans[position.key]?.price_override?.price ?? position.last ?? null, closeDate: null, stale: false };
    const ticker = /^ticker:([A-Z][A-Z0-9.]{0,11})$/.exec(id)?.[1];
    return ticker ? { key: id, row: null, symbol: ticker, name: "", currency: "USD", position: null, close: null, closeDate: null, stale: false } : null;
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
      if (!catalogRow(position)) {
        rows.push({ id: position.key, symbol: position.symbol, name: position.name, currency: position.currency });
      }
    }
    return rows;
  }

  window.ownerPortfolio = {
    views: { portfolio: portfolioView, records: recordsView },
    shared: { core, store, ui, gate, valuation, orderValuation, save, noticeLine, watchStatus, watchRows, orderTarget, openOrders, scheduleTable, toNumber, typed, nowStamp, clone,
      el, box, pair, segment, live, labelled, fold, usd, plain, stopText, editText, dayLabel, stamp, app: () => app },
    searchRows,
    choose: row => openOrders(row.id),
    connect(api) { app = api; },
  };
})();
