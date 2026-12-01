"use strict";

const main = document.getElementById("main");
const nav = document.getElementById("navigation");
const title = Object.fromEntries([...nav.querySelectorAll("button")].map(button => [button.dataset.view, button.textContent]));
const scopes = { operating: "운영", "us-research": "미국 KIS 연구", "japan-research": "일본 ETF 연구", "china-research": "중국·홍콩 ETF 연구" };
const hkLarge = "홍콩 상장 대형주";
const stage2 = ["Stage 2 후보", "Stage 2A 관찰 후보"];
const tablePage = 40;
const cache = new Map();
let catalog, favorites = new Set(), favoritesError = "", generation = 0;
const views = Object.fromEntries([...Object.keys(title), "search"].map(key => [key, {
  market: "", sector: "", scope: "", stage: "", query: "", fresh: false, favorite: false,
  order: "ret26_pct", display: "list", period: "weekly", scale: "", page: 0, chosen: null,
}]));
const initial = new URLSearchParams(location.search);
let active = Object.hasOwn(views, initial.get("view")) ? initial.get("view") : "overview";
if (initial.get("id")) views[active].chosen = initial.get("id");
const comparison = [initial.get("first"), initial.get("second")];

function el(tag, text, props) {
  const node = document.createElement(tag);
  if (text !== null && text !== undefined) node.textContent = text;
  for (const [key, value] of Object.entries(props ?? {})) {
    if (key === "class") node.className = value;
    else node.setAttribute(key, value);
  }
  return node;
}

function div(name) { return el("div", null, { class: name }); }
function date(value) { return value ? String(value).slice(0, 10) : "—"; }
function numeric(value) { return typeof value === "number" && Number.isFinite(value); }
function pct(value) { return numeric(value) ? (value > 0 ? "+" : "") + value.toFixed(2) + "%" : "—"; }
function number(value) { return numeric(value) ? new Intl.NumberFormat("ko", { maximumFractionDigits: 3 }).format(value) : "—"; }
function tone(value) { return value > 0 ? "positive" : value < 0 ? "negative" : ""; }

async function get(path, options) {
  const result = await fetch(path, options);
  if (result.redirected) throw new Error("로그인 상태를 다시 확인하세요.");
  const body = await result.json();
  if (!result.ok) throw Object.assign(new Error(body.error || "자료를 읽지 못했습니다."), { status: result.status });
  return body;
}

async function registerSiteTools() {
  const registry = document.modelContext;
  if (typeof registry?.registerTool !== "function") return;
  const readable = new Set(["market_data_status", "search_market_assets", "market_price_history"]);
  const lifecycle = new AbortController();
  window.addEventListener("pagehide", event => {
    if (!event.persisted) lifecycle.abort();
  }, { once: true });
  async function rpc(method, params) {
    const response = await get("/api/site-tools", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  }
  const { tools } = await rpc("tools/list");
  for (const tool of tools) {
    if (!readable.has(tool.name) || tool.annotations?.readOnlyHint !== true) continue;
    await registry.registerTool({
      ...tool,
      execute: arguments_ => rpc("tools/call", { name: tool.name, arguments: arguments_ ?? {} }),
    }, { signal: lifecycle.signal });
  }
}

function locationState(replace = false) {
  const url = new URL(location.href);
  url.search = "";
  url.searchParams.set("view", active);
  if (views[active].chosen) url.searchParams.set("id", views[active].chosen);
  if (active === "compare") {
    if (comparison[0]) url.searchParams.set("first", comparison[0]);
    if (comparison[1]) url.searchParams.set("second", comparison[1]);
  }
  history[replace ? "replaceState" : "pushState"]({}, "", url);
}

function openView(view, changes = {}) {
  active = view;
  Object.assign(views[view], changes);
  locationState();
  render();
  window.scrollTo(0, 0);
}

function select(label, current, options, onChange) {
  const wrapper = el("label", label);
  const input = el("select");
  for (const [value, caption] of options) {
    const option = el("option", caption, { value });
    option.selected = value === current;
    input.append(option);
  }
  input.addEventListener("change", () => onChange(input.value));
  wrapper.append(input);
  return wrapper;
}

function button(label, handler, attrs) {
  const control = el("button", label, { type: "button", ...attrs });
  control.addEventListener("click", handler);
  return control;
}

function check(label, checked, onChange) {
  const wrapper = el("label", label);
  const input = el("input", null, { type: "checkbox" });
  input.checked = checked;
  input.addEventListener("change", () => onChange(input.checked));
  wrapper.append(input);
  return wrapper;
}

function heading(name, details) {
  const node = div("section");
  node.append(el("h1", name));
  if (details) node.append(el("p", details, { class: "muted" }));
  return node;
}

function metric(label, value) {
  const node = div("card metric");
  node.append(el("span", label), el("strong", value));
  return node;
}

function notice(message) { return el("p", message, { class: "notice" }); }
function assetName(row) { return row.display_name || row.name || row.symbol; }
function showScope(row) { return scopes[row.scope] || row.scope; }
function category(row) {
  return row.asset_type_norm === "stock" ? "stocks" :
    row.asset_type_norm?.includes("sector") ? "sectors" : "markets";
}

function favoriteButton(row) {
  const control = button(favorites.has(row.id) ? "★" : "☆", async () => {
    control.disabled = true;
    const method = favorites.has(row.id) ? "DELETE" : "PUT";
    try {
      await get("/api/favorites", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: row.id }) });
      if (method === "PUT") favorites.add(row.id);
      else favorites.delete(row.id);
      favoritesError = "";
    } catch (error) {
      favoritesError = error.message;
    }
    render();
  }, { "aria-label": assetName(row) + " 관심종목", "aria-pressed": String(favorites.has(row.id)) });
  return control;
}

function selectAsset(row) {
  views[active].chosen = row.id;
  locationState();
  render();
}

function latest(row) {
  return date(row.last_daily_date) + " · " + showScope(row);
}

function makeTable(rows, chosen, click = selectAsset) {
  const container = div("table-wrap");
  const table = el("table");
  const head = el("tr");
  const showRelative = active === "sectors" && rows.some(row =>
    row.scope === "china-research" || row.scope === "japan-research");
  const columns = ["관심", "자산 · 심볼", "26주 수익률", "1년 수익률"];
  if (showRelative) columns.push("시장 대비 26주");
  columns.push("Stage", "최근 종가일");
  for (const name of columns) {
    head.append(el("th", name, { scope: "col" }));
  }
  const thead = el("thead");
  thead.append(head);
  const body = el("tbody");
  for (const row of rows) {
    const tr = el("tr", null, { "aria-selected": String(chosen === row.id) });
    const bookmark = el("td");
    bookmark.append(favoriteButton(row));
    const name = el("td");
    name.append(button(assetName(row) + " · " + row.symbol, () => click(row)));
    if (row.scope !== "operating") name.append(el("div", showScope(row), { class: "muted" }));
    tr.append(bookmark, name, el("td", pct(row.ret26_pct), { class: tone(row.ret26_pct) }),
      el("td", pct(row.ret1y_pct), { class: tone(row.ret1y_pct) }));
    if (showRelative) {
      const relative = relativeStrength(row);
      tr.append(el("td", pct(relative), { class: tone(relative) }));
    }
    tr.append(el("td", (row.stage_label || "판정 보류") + (row.stage2_new_entry ? " · 신규" : "")),
      el("td", date(row.last_daily_date)));
    body.append(tr);
  }
  table.append(thead, body);
  container.append(table);
  return container;
}

function sorted(rows, column = "ret26_pct") {
  return [...rows].sort((a, b) => {
    if (column === "symbol") return a.symbol.localeCompare(b.symbol);
    return (numeric(b[column]) ? b[column] : -Infinity) - (numeric(a[column]) ? a[column] : -Infinity)
      || a.symbol.localeCompare(b.symbol);
  });
}

function tiles(rows, click, heat = false) {
  const node = div(heat ? "tiles heat-grid" : "tiles");
  for (const row of rows) {
    const heatClass = row.ret26_pct > 0 ? "heat-up" : row.ret26_pct < 0 ? "heat-down" : "heat-flat";
    const control = button(assetName(row), () => click(row), heat ? { class: heatClass } : {});
    control.append(el("strong", pct(row.ret26_pct), { class: tone(row.ret26_pct) }),
      el("small", row.symbol + " · " + (row.stage_label || "판정 보류")));
    node.append(control);
  }
  return node;
}

function goTo(row) {
  openView(category(row), { chosen: row.id, market: "", sector: "", query: "", page: 0 });
}

function overview() {
  const node = div("section");
  node.append(heading("주간 브리핑", "완료 주봉 " + date(catalog.latest_week) + " · 저장 가격 " + date(catalog.latest_daily)));
  const summary = div("metrics section");
  summary.append(metric("운영 분석 자산", number(catalog.coverage.operating_assets)),
    metric("운영 주식 Stage 2", number(catalog.weekly_stage.current)),
    metric("전주 대비", number(catalog.weekly_stage.delta)),
    metric("미국 연구 차트", number(catalog.coverage.us_research_histories)));
  node.append(summary);
  const markets = catalog.rows.filter(row => row.market_menu_group === "글로벌 시장");
  node.append(el("h2", "글로벌 시장"), tiles(markets, goTo));
  const rankings = div("section details");
  rankings.append(el("h2", "업종 26주 수익률 상위"),
    makeTable(sorted(catalog.rows.filter(row => row.scope === "operating" && category(row) === "sectors")).slice(0, 8), null, goTo));
  node.append(rankings);
  const candidates = sorted(catalog.rows.filter(row => row.scope === "operating" && row.stage_label === stage2[0])).slice(0, 8);
  node.append(el("h2", "운영 Stage 2"), makeTable(candidates, null, goTo),
    button("Stage 2 후보 전체", () => openView("stage2", { scope: "operating" })));
  return node;
}

function runtimeStatus() {
  const node = div("section");
  node.append(heading("데이터 상태", "수집 기준일과 스냅샷 게시 시각은 서로 다를 수 있습니다."));
  const metrics = div("metrics section");
  const labels = { operating_assets: "운영 분석 자산", operating_stage_ready: "운영 Stage 판정 가능",
    us_operating_stocks: "미국 운영 주식", us_research_rows: "미국 연구 목록",
    us_research_histories: "미국 연구 차트", us_research_stage_comparable: "미국 연구 Stage 비교",
    japan_research_histories: "일본 연구 차트", china_hk_research_histories: "중국·홍콩 연구 차트",
    china_hk_research_stage_ready: "중국·홍콩 연구 Stage 가능" };
  for (const [key, caption] of Object.entries(labels)) metrics.append(metric(caption, number(catalog.coverage[key])));
  node.append(metrics, el("p", "스냅샷 " + catalog.as_of + " · GitHub " + catalog.source_commit),
    el("p", catalog.sources.nasdaq ? "Nasdaq 승인 분류 파일 · " + catalog.sources.nasdaq : "Nasdaq 승인 분류 자료 연결 대기"),
    el("p", catalog.sources.china_retained ? "중국·홍콩 저장 이력 유지 · 최신 갱신 미확인"
      : catalog.sources.china_hong_kong ? "중국·홍콩 비공개 스냅샷 연결됨" : "중국·홍콩 현지 가격 연결 대기"));
  for (const note of catalog.sources.china_notes) node.append(el("p", note, { class: "muted" }));
  for (const [key, status] of Object.entries(catalog.status)) {
    const details = el("details", null, { class: "card details" });
    const labels = { daily_prices: "운영 가격", candidate_daily_prices: "연구 후보 가격",
      crypto_daily_prices: "BTC · ETH", japan_candidate_prices: "일본", china_candidate_prices: "본토 연구 파일 · 기존 저장",
      sector_benchmark_candidate_prices: "업종 벤치마크", candidate_collection: "후보 발굴",
      yahoo_master_cap_batch: "시가총액 보완", large_cap_review_intake: "대형주 검토" };
    details.append(el("summary", (labels[key] || key) + " · 오류 " + number(status.error_count)),
      el("p", "갱신 " + (status.updated_at_kst || status.updated_at_utc || status.generated_at_utc || "확인 대기")),
      el("p", "요청 " + number(status.requested_symbols) + " · 성공 " + number(status.successful_symbols) + " · 보존 " +
        number(status.symbols_preserved_from_previous_snapshot?.length)));
    node.append(details);
  }
  return node;
}

function sourceRows() {
  if (active === "stage2") return catalog.rows.filter(row =>
    (row.scope === "operating" && row.asset_type_norm === "stock" || row.stage2_research_comparable)
    && stage2.includes(row.stage_label));
  if (active === "favorites") return catalog.rows.filter(row => favorites.has(row.id));
  if (active === "search") return catalog.rows;
  if (active === "markets") return catalog.rows.filter(row => row.asset_type_norm !== "benchmark" &&
    (row.market_menu_group || row.asset_type_norm === "crypto_asset" || row.asset_type_norm === "commodity"));
  return catalog.rows.filter(row => category(row) === active);
}

function options(rows, field) {
  return [...new Set(rows.map(row => row[field]).filter(Boolean))].sort().map(value => [value, value]);
}


function inMarket(row, market) {
  return row.market === market || (active === "sectors" && market === hkLarge &&
    row.scope === "china-research" && row.exchange === "HKS");
}

function relativeStrength(row) {
  const wide = active === "sectors" && views.sectors.market === hkLarge &&
    row.scope === "china-research" && row.exchange === "HKS";
  return wide ? row.hk_wide_rs_26w_pct : row.market_rs_26w_pct;
}

function listPage() {
  const state = views[active];
  const rows = sourceRows();
  const query = state.query.trim().toLocaleLowerCase();
  const isMarket = active === "markets";
  const matches = sorted(rows.filter(row => (!state.market || inMarket(row, state.market))
    && (!state.sector || (isMarket ? marketGroup(row) : row.sector) === state.sector)
    && (!state.scope || row.scope === state.scope) && (!state.stage || row.stage_label === state.stage)
    && (!state.fresh || row.stage2_new_entry) && (!state.favorite || favorites.has(row.id))
    && (!query || [row.symbol, row.name, row.display_name, row.sector, row.sub_industry, row.industry, row.native_industry]
      .some(value => typeof value === "string" && value.toLocaleLowerCase().includes(query)))), state.order);
  const node = div("section");
  node.append(heading(title[active] || "전체 자산 검색", number(matches.length) + "개 · 저장 가격 " + date(catalog.latest_daily)));
  const filter = div("filters");
  const update = (key, value) => {
    state[key] = value;
    state.page = 0;
    render();
  };
  const textSearch = el("input", null, { type: "search", value: state.query, placeholder: "이 목록에서 검색", "aria-label": "이 목록에서 검색" });
  textSearch.addEventListener("change", () => update("query", textSearch.value));
  const market = options(rows, "market");
  const allowedGroups = isMarket ? [...new Set(rows.map(marketGroup))].map(value => [value, value]) :
    options(state.market ? rows.filter(row => inMarket(row, state.market)) : rows, "sector");
  filter.append(textSearch, select("국가 / 시장", state.market, [["", "전체"], ...market], value => {
    state.sector = "";
    update("market", value);
  }), select(isMarket ? "자산 구분" : "업종", state.sector, [["", "전체"], ...allowedGroups], value => update("sector", value)),
  select("분석 범위", state.scope, [["", "전체"], ...options(rows, "scope").map(([key]) => [key, scopes[key]])], value => update("scope", value)),
  select("Stage", state.stage, [["", "전체"], ...options(rows, "stage_label")], value => update("stage", value)),
  select("정렬", state.order, [["ret26_pct", "26주 수익률"], ["ret1y_pct", "1년 수익률"], ["symbol", "심볼"]], value => update("order", value)));
  if (active === "stage2") filter.append(check("신규 진입", state.fresh, value => update("fresh", value)));
  if (active !== "favorites") filter.append(check("관심종목만", state.favorite, value => update("favorite", value)));
  node.append(filter);
  const modes = div("controls");
  for (const [mode, caption] of [["list", "고정 차트 목록"], ["grid", "3×3"], ...(isMarket ? [["heat", "히트맵"]] : [])]) {
    modes.append(button(caption, () => update("display", mode), { "aria-pressed": String(mode === state.display) }));
  }
  node.append(modes);
  if (!matches.length) {
    node.append(notice("조건에 해당하는 자산이 없습니다."));
    return node;
  }
  const size = state.display === "grid" ? 9 : tablePage;
  const end = Math.ceil(matches.length / size);
  state.page = Math.max(0, Math.min(state.page, end - 1));
  const visible = matches.slice(state.page * size, (state.page + 1) * size);
  const chosen = matches.find(row => row.id === state.chosen) || visible[0];
  if (state.display === "heat") {
    node.append(tiles(visible, selectAsset, true), chartCard(chosen, state));
  } else if (state.display === "grid") {
    const grid = div("grid");
    for (const row of visible) grid.append(chartCard(row, state, true));
    node.append(grid);
  } else {
    const split = div("split");
    split.append(makeTable(visible, chosen.id), chartCard(chosen, state));
    node.append(split);
  }
  if (end > 1) {
    const pages = div("pager");
    const move = delta => { state.page += delta; state.chosen = null; render(); };
    const previous = button("이전", () => move(-1));
    const next = button("다음", () => move(1));
    previous.disabled = state.page === 0;
    next.disabled = state.page === end - 1;
    pages.append(previous, el("span", (state.page + 1) + " / " + end), next);
    node.append(pages);
  }
  return node;
}

function marketGroup(row) {
  return row.market_menu_group || (row.asset_type_norm === "crypto_asset" ? "가상자산" : "원자재");
}

function controls(state) {
  const node = div("controls");
  node.append(select("차트 주기", state.period, [["weekly", "주봉"], ["daily", "일봉"]], value => {
    state.period = value;
    state.scale = "";
    render();
  }), select("가격 축", currentScale(state), [["log", "로그"], ["linear", "선형"]], value => {
    state.scale = value;
    render();
  }));
  return node;
}

function currentScale(state) { return state.scale || (state.period === "weekly" ? "log" : "linear"); }

function getHistory(row) {
  if (!cache.has(row.id)) {
    const snapshotId = row.scope === "china-research" && catalog.sources.china_retained
      ? catalog.sources.china_retained.id : catalog.snapshot_id;
    const query = new URLSearchParams({ id: row.id, snapshot: snapshotId });
    cache.set(row.id, get("/api/history?" + query).catch(error => {
      cache.delete(row.id);
      throw error;
    }));
  }
  return cache.get(row.id);
}

function chartCard(row, state, compact = false, shared = null) {
  const node = div("card chart" + (compact ? " grid-card" : ""));
  const head = div("chart-title");
  head.append(el("h2", assetName(row) + " · " + row.symbol), favoriteButton(row));
  if (row.native_industry) head.append(el("small", row.native_industry));
  node.append(head, el("p", latest(row) + " · " + (row.stage_label || "판정 보류"), { class: "muted" }));
  const metrics = [row.ret26_pct, row.ret1y_pct, row.close, row.ma30, row.slope4_pct];
  node.append(el("p", "26주 " + pct(metrics[0]) + " · 1년 " + pct(metrics[1]) + " · 종가 " + number(metrics[2]) +
    " · 30주선 " + number(metrics[3]) + " · 기울기 " + pct(metrics[4]), { class: "muted" }));
  if (row.scope === "china-research" && category(row) === "sectors") {
    const benchmark = active === "sectors" && views.sectors.market === hkLarge && row.exchange === "HKS"
      ? "02800" : row.market_benchmark;
    node.append(el("p", "시장 대비 26주 (" + benchmark + ") · " + pct(relativeStrength(row)), { class: "muted" }));
  }
  if (!compact && !shared) node.append(controls(state));
  const actions = div("controls");
  if (category(row) === "markets" && row.asset_type_norm === "market_etf") {
    actions.append(button("관련 업종", () => openView("sectors", { market: row.market, sector: "", chosen: null, page: 0 })));
  }
  if (category(row) === "sectors") {
    actions.append(button("관련 종목", () => openView("stocks", { market: row.market, sector: row.sector ?? "", chosen: null, page: 0 })));
  }
  if (!shared) actions.append(button("비교에 추가", () => {
    comparison[comparison[0] && comparison[0] !== row.id ? 1 : 0] = row.id;
    openView("compare");
  }));
  if (actions.children.length) node.append(actions);
  if (!row.price_available) {
    node.append(notice("저장된 차트 이력이 없습니다."));
    return node;
  }
  const canvas = el("canvas", null, { role: "img", "aria-label": row.symbol + " 가격과 거래량", tabindex: "0" });
  const readout = el("p", "차트를 불러오는 중입니다.", { class: "readout" });
  node.append(canvas, readout);
  const requestGeneration = generation;
  (shared || getHistory(row).then(series => ({ [row.id]: series[state.period] }))).then(result => {
    if (requestGeneration !== generation || !canvas.isConnected) return;
    const bars = result[row.id];
    if (!bars?.length) {
      canvas.remove();
      readout.textContent = "선택한 주기의 차트 이력이 없습니다.";
      return;
    }
    plot(canvas, readout, bars, currentScale(state), result.range);
  }).catch(error => {
    if (requestGeneration === generation) readout.textContent = error.message;
  });
  return node;
}

function plot(canvas, output, rows, scale, fixedRange) {
  let cursor = null;
  let offset = 0;
  let resize = null;
  const context = canvas.getContext("2d");
  const day = row => Date.parse(row[0]);
  function renderPlot() {
    if (!canvas.isConnected) {
      resize?.disconnect();
      return;
    }
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (width < 80 || height < 80) return;
    const ratio = devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    context.scale(ratio, ratio);
    const left = 52, right = width - 12, top = 8, bottom = height * .74;
    const start = Math.max(0, rows.length - 150 - offset);
    const data = rows.slice(start, rows.length - offset);
    const values = data.flatMap(bar => [bar[2], bar[3], bar[6]]).filter(value => numeric(value) && value > 0);
    if (!values.length) return;
    const transform = scale === "log" ? Math.log : value => value;
    const min = transform(Math.min(...values)), max = transform(Math.max(...values));
    const y = value => bottom - (transform(value) - min) / (max - min || 1) * (bottom - top);
    const range = fixedRange || [day(data[0]), day(data.at(-1))];
    const span = range[1] - range[0] || 86400000;
    const x = bar => left + 3 + (day(bar) - range[0]) / span * (right - left - 6);
    const maxVolume = Math.max(...data.map(bar => bar[5] ?? 0), 1);
    const candle = Math.max(1, Math.min(9, (right - left) / data.length * .65));
    context.font = "11px system-ui";
    for (let i = 0; i <= 4; i++) {
      const value = min + (max - min) * i / 4;
      const label = number(scale === "log" ? Math.exp(value) : value);
      const lineY = bottom - (bottom - top) * i / 4;
      context.strokeStyle = "#e0e8f2";
      context.beginPath();
      context.moveTo(left, lineY);
      context.lineTo(right, lineY);
      context.stroke();
      context.fillStyle = "#485b76";
      context.fillText(label, 2, lineY + 4, left - 5);
    }
    for (const bar of data) {
      const at = x(bar), open = y(bar[1]), close = y(bar[4]);
      context.strokeStyle = context.fillStyle = bar[4] >= bar[1] ? "#a13b3e" : "#285f9c";
      context.beginPath();
      context.moveTo(at, y(bar[2]));
      context.lineTo(at, y(bar[3]));
      context.stroke();
      context.fillRect(at - candle / 2, Math.min(open, close), candle, Math.max(1, Math.abs(close - open)));
      const volume = (bar[5] || 0) / maxVolume * (height - bottom - 24);
      context.globalAlpha = .4;
      context.fillRect(at - candle / 2, height - 19 - volume, candle, volume);
      context.globalAlpha = 1;
    }
    context.strokeStyle = "#9b6516";
    context.lineWidth = 1.5;
    context.beginPath();
    let began = false;
    for (const bar of data) {
      if (!numeric(bar[6]) || bar[6] <= 0) continue;
      context[began ? "lineTo" : "moveTo"](x(bar), y(bar[6]));
      began = true;
    }
    context.stroke();
    context.fillStyle = "#485b76";
    context.fillText(new Date(range[0]).toISOString().slice(0, 10), left, height - 4);
    context.textAlign = "right";
    context.fillText(new Date(range[1]).toISOString().slice(0, 10), right, height - 4);
    context.textAlign = "left";
    let bar = data.at(-1);
    if (cursor !== null) {
      bar = data.reduce((candidate, item) => Math.abs(x(item) - cursor) < Math.abs(x(candidate) - cursor) ? item : candidate);
      context.strokeStyle = "#65748b";
      context.setLineDash([3, 3]);
      context.beginPath();
      context.moveTo(x(bar), top);
      context.lineTo(x(bar), height - 18);
      context.stroke();
      context.setLineDash([]);
    }
    output.textContent = bar[0] + " · 시 " + number(bar[1]) + " · 고 " + number(bar[2]) + " · 저 " + number(bar[3]) +
      " · 종 " + number(bar[4]) + " · 거래량 " + number(bar[5]) + " · 30주선 " + number(bar[6]);
  }
  canvas.addEventListener("pointermove", event => {
    cursor = event.clientX - canvas.getBoundingClientRect().left;
    renderPlot();
  });
  canvas.addEventListener("pointerleave", () => { cursor = null; renderPlot(); });
  canvas.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    if (!fixedRange && rows.length > 150) offset = Math.max(0, Math.min(rows.length - 150, offset + (event.key === "ArrowLeft" ? 10 : -10)));
    renderPlot();
  });
  resize = new ResizeObserver(renderPlot);
  resize.observe(canvas);
  renderPlot();
}

function comparisonPage() {
  const node = div("section");
  const state = views.compare;
  const available = sorted(catalog.rows.filter(row => row.price_available), "symbol");
  node.append(heading("차트 비교", "두 자산의 가격·거래량을 같은 날짜 축에서 비교합니다."));
  if (!available.length) return node;
  comparison[0] ??= available.find(row => row.symbol === "SPY")?.id || available[0].id;
  comparison[1] ??= available.find(row => row.symbol === "QQQ")?.id || available.at(-1).id;
  const menu = div("controls");
  const choices = available.map(row => [row.id, row.symbol + " · " + assetName(row) + " · " + showScope(row)]);
  comparison.forEach((id, index) => menu.append(select(index === 0 ? "첫 번째 자산" : "두 번째 자산", id, choices, value => {
    comparison[index] = value;
    locationState();
    render();
  })));
  node.append(menu, controls(state));
  const rows = comparison.map(id => available.find(row => row.id === id)).filter(Boolean);
  const shared = Promise.all(rows.map(row => getHistory(row))).then(histories => {
    const result = Object.fromEntries(rows.map((row, index) => [row.id, histories[index][state.period].slice(-150)]));
    const dates = Object.values(result).flatMap(bars => bars.length ? [Date.parse(bars[0][0]), Date.parse(bars.at(-1)[0])] : []);
    if (dates.length) result.range = [Math.min(...dates), Math.max(...dates)];
    return result;
  });
  const charts = div("compare");
  for (const row of rows) charts.append(chartCard(row, state, false, shared));
  node.append(charts);
  return node;
}

function render() {
  generation++;
  for (const button of nav.querySelectorAll("button")) {
    if (button.dataset.view === active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (!catalog) return;
  const result = active === "overview" ? overview() : active === "status" ? runtimeStatus() :
    active === "compare" ? comparisonPage() : listPage();
  main.replaceChildren(result);
  if (favoritesError) main.prepend(notice("관심종목 " + favoritesError));
}

nav.addEventListener("click", event => {
  const view = event.target.closest("button")?.dataset.view;
  if (view) openView(view);
});
document.getElementById("global-search").addEventListener("submit", event => {
  event.preventDefault();
  openView("search", { query: document.getElementById("search").value, chosen: null, page: 0 });
});
window.addEventListener("popstate", () => {
  const url = new URL(location.href);
  active = Object.hasOwn(views, url.searchParams.get("view")) ? url.searchParams.get("view") : "overview";
  views[active].chosen = url.searchParams.get("id");
  if (active === "compare") {
    comparison[0] = url.searchParams.get("first");
    comparison[1] = url.searchParams.get("second");
  }
  render();
});

async function readSnapshotPackage(file) {
  const invalid = () => new Error("스냅샷 파일 형식을 확인하세요.");
  const header = await file.slice(0, 12).arrayBuffer();
  if (header.byteLength !== 12 || new TextDecoder().decode(header.slice(0, 8)) !== "RADARv1\n") {
    throw invalid();
  }
  const length = new DataView(header).getUint32(8);
  if (length < 2 || length > 65536 || length + 12 > file.size) throw invalid();
  const manifestText = await file.slice(12, 12 + length).text();
  const manifest = JSON.parse(manifestText);
  if (manifest?.version !== 1 || !/^[0-9]{10}-[a-f0-9]{40}$/.test(manifest.id)
      || !Array.isArray(manifest.files) || manifest.files.length < 2 || manifest.files.length > 257) {
    throw invalid();
  }
  const names = new Set();
  let offset = 12 + length;
  const parts = manifest.files.map(entry => {
    if (!entry || !/^(catalog|bars-[a-f0-9]{2})\.json\.gz$/.test(entry.name)
        || !/^[a-f0-9]{64}$/.test(entry.sha256) || names.has(entry.name)
        || !Number.isInteger(entry.size) || entry.size < 1 || entry.size > 4 * 1024 * 1024) {
      throw invalid();
    }
    names.add(entry.name);
    const part = { ...entry, offset };
    offset += entry.size;
    return part;
  });
  if (offset !== file.size || !names.has("catalog.json.gz")) throw invalid();
  return { manifest, manifestText, parts };
}

async function uploadInitialSnapshot(file, progress) {
  const { manifest, manifestText, parts } = await readSnapshotPackage(file);
  const prefix = "/api/ingest/" + manifest.id + "/";
  const headers = { "X-Radar-Initial-Upload": "1" };
  let next = 0, complete = 0, error = null;
  async function uploadParts() {
    while (!error && next < parts.length) {
      const part = parts[next++];
      try {
        const saved = await get(prefix + part.name, {
          method: "PUT", redirect: "error",
          headers: { ...headers, "X-Radar-SHA256": part.sha256 },
          body: file.slice(part.offset, part.offset + part.size),
        });
        if (saved.stored !== true) throw new Error("파일 저장을 확인할 수 없습니다.");
        progress(++complete, parts.length);
      } catch (failure) {
        error ??= failure;
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, uploadParts));
  if (error) throw error;
  const published = await get(prefix + "publish", {
    method: "POST", redirect: "error", headers: { ...headers, "Content-Type": "application/json" },
    body: manifestText,
  });
  if (published.published !== true || published.id !== manifest.id) {
    throw new Error("게시된 스냅샷을 확인할 수 없습니다.");
  }
}

function initialSnapshotForm() {
  const section = el("section", null, { class: "card section" });
  const file = el("input", null, { type: "file", accept: ".radar", "aria-label": "시장 스냅샷 파일" });
  const status = el("p", null, { class: "muted", role: "status" });
  const submit = button("스냅샷 게시", async () => {
    const selected = file.files[0];
    if (!selected) return;
    file.disabled = submit.disabled = true;
    status.textContent = "스냅샷 파일을 확인하는 중입니다.";
    try {
      await uploadInitialSnapshot(selected, (current, total) => {
        status.textContent = "파일 게시 중 " + current + " / " + total;
      });
      await load();
    } catch (error) {
      status.textContent = "게시 실패 · " + error.message;
    } finally {
      file.disabled = submit.disabled = false;
    }
  });
  submit.disabled = true;
  file.addEventListener("change", () => { submit.disabled = file.files.length === 0; });
  const controls = div("controls");
  controls.append(file, submit);
  section.append(el("h2", "시장 스냅샷 가져오기"), controls, status);
  return section;
}

async function load() {
  const [snapshot, saved] = await Promise.allSettled([get("/api/catalog"), get("/api/favorites")]);
  if (snapshot.status === "rejected") {
    const retry = button("다시 확인", load);
    const diagnostic = el("p", null, { class: "muted" });
    main.replaceChildren(heading("Global Stage Radar"), notice(snapshot.reason.message), diagnostic, retry);
    if (snapshot.reason.status === 503) main.append(initialSnapshotForm());
    get("/api/runtime").then(result => {
      const status = available => available ? "정상" : "확인 실패";
      diagnostic.textContent = "Sites 실행 " + status(result.worker) + " · 외부 API " + status(result.external_http) +
        " · D1 " + status(result.d1) + " · R2 " + status(result.r2);
    }).catch(() => { diagnostic.textContent = "Sites 실행 상태를 확인할 수 없습니다."; });
    return;
  }
  if (snapshot.value.snapshot_id !== catalog?.snapshot_id) cache.clear();
  catalog = snapshot.value;
  document.getElementById("as-of").textContent = "가격 기준 " + date(catalog.latest_daily);
  if (saved.status === "fulfilled") favorites = new Set(saved.value);
  else favoritesError = saved.reason.message;
  render();
}
load();
registerSiteTools().catch(error => console.warn("Radar site tools unavailable:", error.message));
