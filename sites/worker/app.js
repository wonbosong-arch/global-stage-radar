"use strict";

const main = document.getElementById("main");
const nav = document.getElementById("navigation");
const title = Object.fromEntries([...nav.querySelectorAll("button")].map(button => [button.dataset.view, button.textContent]));
const scopes = { operating: "운영", "us-research": "미국 KIS 연구", "japan-research": "일본 KIS 연구", "china-research": "중국·홍콩 ETF 연구",
  "china-stock-research": "중국·홍콩 KIS 연구", pension: "연금 ETF" };
const hkLarge = "홍콩 상장 대형주";
const stages2 = ["Stage 2A", "Stage 2", "Stage 2-", "Stage 2B", "Stage 2B-"];
const legacyStages2 = ["Stage 2 후보", "Stage 2A 관찰 후보"];
// Stage 1+ waits below a valid prior high; the breakout watch covers it but it is never Stage 2.
const watchStages = ["Stage 1/3", "Stage 1+"];
const advancing = stage => stages2.includes(stage) || legacyStages2.includes(stage);
const normalizedStage = stage => stage === legacyStages2[0] ? "Stage 2" :
  stage === legacyStages2[1] ? "Stage 2A" : stage;
const us = "United States";
const mappedUs = "mapped-us";
const marketNames = { [us]: "미국", "South Korea": "한국", Japan: "일본" };
const marketCaption = (market, view) => view === "markets" && market === hkLarge ? "홍콩" : marketNames[market] || market;
const sectorMarkets = { Global: "글로벌", China: "중국", India: "인도", [hkLarge]: "홍콩", "홍콩 상장 중국기업": "홍콩" };
const cryptoNames = { BTC: "비트코인", ETH: "이더리움" };
const sectorNames = {
  Materials: "소재", "Communication Services": "커뮤니케이션 서비스", Energy: "에너지",
  Financials: "금융", Industrials: "산업재", "Information Technology": "정보기술",
  "Consumer Staples": "필수소비재", "Real Estate": "부동산", Utilities: "유틸리티",
  "Health Care": "헬스케어", Healthcare: "헬스케어", "Consumer Discretionary": "경기소비재",
  "Properties and Construction": "부동산·건설", Telecommunications: "통신", Conglomerates: "복합기업",
  Semiconductors: "반도체", Automobiles: "자동차", Banks: "은행", "Capital Markets": "증권",
  Construction: "건설", Insurance: "보험", Batteries: "배터리", Biotechnology: "바이오",
  Consumer: "소비재", Internet: "인터넷", Technology: "기술", "Food Products": "식품",
  "Trading Companies": "상사", Retail: "소매", "Financials ex Banks": "금융(은행 제외)",
  "Construction & Materials": "건설·자재", "Materials & Chemicals": "소재·화학",
  Pharmaceuticals: "제약", "Automobiles & Transportation Equipment": "자동차·운송장비",
  "Steel & Nonferrous Metals": "철강·비철금속", Machinery: "기계",
  "Electric Appliances & Precision Instruments": "전기기기·정밀기기",
  "IT & Services": "IT·서비스", "Transportation & Logistics": "운송·물류",
  "Healthcare - pharmaceuticals": "제약", "Information Technology - semiconductors": "반도체",
  "Information Technology - computers": "컴퓨터", "Financials - brokerage": "증권",
  "Communication Services - media": "미디어", "Materials - nonferrous metals": "비철금속",
  "Industrials - new energy vehicles": "신에너지차", "Environmental Protection": "환경보호",
  Defense: "방산", "Food & Beverage - Alcoholic Drinks": "주류", Agriculture: "농업",
  "Telecommunications - 5G": "5G 통신", "Energy - Coal": "석탄", "Healthcare - Innovative Drugs": "혁신신약",
  "Artificial Intelligence": "인공지능", Steel: "철강", "Materials - Rare Earths": "희토류",
  "Energy - New Energy": "신에너지", "Industrials - Construction Engineering": "건설 엔지니어링",
  "Communication Services - Communications Equipment": "통신장비", "Healthcare - Biomedicine": "바이오의약",
  "Consumer Staples - Food & Beverage": "식음료", "Consumer Discretionary - Consumer 50": "소비 50",
  "Energy - Photovoltaics": "태양광",
  // US theme and industry ETFs (data/us_theme_industry_etf_review.csv).
  "Cybersecurity": "사이버보안", "Cloud Computing": "클라우드", "Robotics & Automation": "로봇·자동화",
  "Data Centers": "데이터센터", "Power Grid": "전력망", "Infrastructure": "인프라",
  "Nuclear Energy": "원자력", "Uranium": "우라늄", "Copper Miners": "구리 광산",
  "Lithium & Batteries": "리튬·배터리", "Space": "우주산업", "Quantum Computing": "양자컴퓨팅", "Fintech": "핀테크",
  "Software": "소프트웨어", "Medical Devices": "의료기기", "Aerospace & Defense": "항공우주·방산",
  "Regional Banks": "지역은행", "Homebuilders": "주택건설", "Oil & Gas E&P": "석유·가스 생산",
  "Transportation": "운송", "Solar": "태양광", "EV & Autonomous Driving": "전기차·자율주행",
  "Gold Miners": "금광", "Silver Miners": "은광", "Metals & Mining": "금속·광산", "Oil Services": "유전 서비스",
  "Energy Infrastructure": "에너지 인프라", "Health Care Services": "헬스케어 서비스", "Airlines": "항공사",
};

const sectorIndexLabels = {
  "operating/NYS:SMH": "MVIS",
  "operating/NYS:SOXX": "NYSE",
  "operating/TSE:213A": "닛케이",
  "operating/TSE:2644": "FactSet",
  "operating/TSE:1615": "동증 33업종",
  "operating/TSE:1631": "TOPIX-17",
};

function sectorCaption(row, view = active, qualify = true) {
  let sector = sectorNames[row.sector] || row.sector;
  if (!sector) return "";
  const mainland = row.market === "중국 본토" || (row.market === "China" && ["SHS", "SZS"].includes(row.exchange));
  const market = mainland ? (view === "sectors" ? "중국" : "중국 본토")
    : sectorMarkets[row.market] || marketCaption(row.market);
  if (market === "홍콩" && sector.startsWith("홍콩 상장 ")) sector = sector.slice("홍콩 상장 ".length);
  const indexLabel = view === "sectors" && qualify && sectorIndexLabels[row.id];
  if (indexLabel) sector += "(" + indexLabel + ")";
  if (!market || sector === market) return sector;
  const prefix = market + " · ";
  return sector.startsWith(prefix) ? sector : prefix + sector;
}
const listModes = { list: "목록", grid: "3×3" };
// Both funds track CSI Banks (399986). The representative review favors 512800.
const chinaBankAlternative = "china-research/SHS:512700";
const candidateGroups = [["", "전체"], ["markets", "국가 및 원자재"], ["sectors", "업종"], ["stocks", "종목"]];
const candidateModes = [["all", "전체"], ["confirmed", "돌파 확인"], ["watch", "돌파 대기"], ["study", "스터디 후보"]];
// Minervini Trend Template (docs/mtt.md): independent of Stage, individual stocks only, screener menu only.
const mttLevels = [["", "MTT 미적용"], ["relaxed", "MTT 완화 충족"], ["formal", "MTT 정식 충족"]];
const rsHighHint = "완료 주봉 기준 최근 13주 RS Line 최고 (RS Rating과 별개)";
const mttBadges = { formal: "MTT 정식", relaxed: "MTT 완화", none: "MTT 미충족", pending: "MTT 보류" };
const mttPending = { stale_price: "최신 종가 없음", price_error: "가격 데이터 오류", price_history: "가격 이력 부족",
  rs_history: "RS Rating 산출 이력 부족", rs_unconfirmed: "RS Rating 미확정", missing: "판정 자료 없음",
  outdated: "최신 일봉 판정 대기" };
const currentTable = () => main.querySelector(".split .table-wrap");
const cache = new Map();
let catalog, favorites = new Set(), favoritesError = "", generation = 0;
// Watchlist levels (favorites menu only, docs/watchlist-levels.md): automatic candidates computed in this browser
// from completed daily bars, the account's confirmed values from D1, and which detail rows are open.
const autoLevels = new Map(), levelMemo = new Map(), levelOpen = new Set();
let savedLevels = new Map(), levelsError = "";
const views = Object.fromEntries([...Object.keys(title), "search"].map(key => [key, {
  market: "", sector: "", scope: "", stage: "", query: "", fresh: false, favorite: false, listPage: 0,
  limit: "", order: "ret26_pct", ascending: false, display: "list", period: "weekly", scale: "", page: 0,
  chosen: null, scroll: [0, 0], route: null, assetGroup: "", chartScales: {}, candidateMode: "confirmed",
  mtt: "", rsHigh13: null,
}]));
views.stocks.market = us;
// Stage 2 candidates open on study candidates, new entries and 13-week RS high only; users can change all three.
views.stage2.candidateMode = "study";
views.stage2.fresh = true;
try {
  const saved = JSON.parse(localStorage.getItem("radar-sites-view-preferences") || "{}");
  for (const [key, state] of Object.entries(views)) {
    const value = saved?.[key];
    if (value?.period === "daily") state.period = "daily";
    if (["log", "linear"].includes(value?.scale)) state.scale = value.scale;
    if (value?.chartScales && typeof value.chartScales === "object") {
      state.chartScales = Object.fromEntries(Object.entries(value.chartScales)
        .filter(([, scale]) => ["log", "linear"].includes(scale)));
    }
    if (["list", "grid"].includes(value?.display)) state.display = value.display;
    if (key === "stage2" && candidateModes.some(([mode]) => mode === value?.candidateMode)) {
      setCandidateMode(state, value.candidateMode);
    }
  }
} catch {
  // Private browsing can disable local storage.
}
// RS Line overlay (stock close / market benchmark close, docs/rs-rating.md): off by default; the choice is kept in this browser.
let rsOverlay = false;
try {
  rsOverlay = localStorage.getItem("radar-sites-rs-overlay") === "on";
} catch {
  // Private browsing can disable local storage.
}
// Price moving averages (simple, full saved history) the owner can pick per period; the choice is shared by every chart
// and kept in this browser. Defaults match the former fixed lines: 50 days and 30 weeks.
const maOptions = {
  daily: [[10, "#2563eb"], [20, "#9333ea"], [50, "#16a34a"], [100, "#f97316"], [150, "#92400e"], [200, "#dc2626"]],
  weekly: [[10, "#2563eb"], [20, "#9333ea"], [30, "#16a34a"], [40, "#f97316"]],
};
const maDefaults = { daily: [50], weekly: [30] };
const maSelection = { daily: [...maDefaults.daily], weekly: [...maDefaults.weekly] };
try {
  const saved = JSON.parse(localStorage.getItem("radar-sites-ma-selection") || "null");
  for (const period of Object.keys(maOptions)) {
    if (Array.isArray(saved?.[period])) {
      maSelection[period] = maOptions[period].map(([size]) => size).filter(size => saved[period].includes(size));
    }
  }
} catch {
  // Private browsing or damaged storage keeps the defaults.
}
const maRedraws = new Set();
// Market benchmark of each listing market: S&P 500 (SPY), TOPIX (1306), CSI 300 (510300), Hang Seng (02800).
const rsBenchmarks = { NAS: "SPY", NYS: "SPY", AMS: "SPY", TSE: "1306", SHS: "510300", SZS: "510300", HKS: "02800" };
// Sector ETFs are compared with the market they actually invest in, not the listing country: US-listed funds by
// investment market (Global -> ACWI, United States -> SPY, China -> MCHI, India -> INDA), other listings by
// exchange (mainland China, Hong Kong, Japan, Korea). The benchmark must trade in the ETF's own currency.
const rsSectorUsMarkets = { Global: "ACWI", "United States": "SPY", China: "MCHI", India: "INDA" };
const rsSectorExchanges = { TSE: "1306", KRX: "069500", SHS: "510300", SZS: "510300", HKS: "02800" };
const rsInsufficient = "RS Line 1년 이력 부족";
const rsListingKinds = { ipo: "IPO", spin_off: "분할 상장", new_adr: "신규 ADR" };
const initial = new URLSearchParams(location.search);
let active = Object.hasOwn(views, initial.get("view")) ? initial.get("view") : "overview";
function readLocation(params) {
  const state = views[active];
  const mode = params.get("candidateMode");
  if (active === "stage2" && candidateModes.some(([key]) => key === mode)) setCandidateMode(state, mode);
  state.chosen = params.get("id");
  if (active === "stage2") {
    state.market = params.get("market") || "";
    state.sector = params.get("sector") || "";
    const group = params.get("assetGroup");
    state.assetGroup = candidateGroups.some(([key]) => key === group) ? group : "";
    const mtt = params.get("mtt");
    state.mtt = mttLevels.some(([key]) => key && key === mtt) ? mtt : "";
    state.rsHigh13 = { 1: true, 0: false }[params.get("rsHigh13")] ?? null;
    return;
  }
  if (params.has("market")) state.market = params.get("market");
  else if (state.chosen) state.market = "";
  state.route = active === "stocks" ? params.get("benchmark") : null;
  state.sector = params.get("sector") || "";
  // `linked=1`: the sector filter came from a sector chart's "종목 보기" link, not from the user's own choice.
  state.sectorRoute = active === "stocks" && params.get("linked") === "1" && Boolean(state.sector);
}
readLocation(initial);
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
  const readable = new Set(["market_data_status", "search_market_assets", "market_price_history", "study_candidate_tracking"]);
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
  if (["markets", "sectors", "stocks", "stage2", "pension"].includes(active)) url.searchParams.set("market", views[active].market);
  if (active === "stage2" && views.stage2.assetGroup) url.searchParams.set("assetGroup", views.stage2.assetGroup);
  if (active === "stage2") url.searchParams.set("candidateMode", views.stage2.candidateMode);
  if (active === "stage2" && views.stage2.mtt) url.searchParams.set("mtt", views.stage2.mtt);
  if (active === "stage2" && views.stage2.rsHigh13 !== null) url.searchParams.set("rsHigh13", views.stage2.rsHigh13 ? "1" : "0");
  if (views[active].route) url.searchParams.set("benchmark", views[active].route);
  if (views[active].sector) url.searchParams.set("sector", views[active].sector);
  if (active === "stocks" && views.stocks.sectorRoute && views.stocks.sector) url.searchParams.set("linked", "1");
  if (active === "compare") {
    if (comparison[0]) url.searchParams.set("first", comparison[0]);
    if (comparison[1]) url.searchParams.set("second", comparison[1]);
  }
  history[replace ? "replaceState" : "pushState"]({}, "", url);
}

function rememberTable() {
  const table = currentTable();
  if (table) views[active].scroll = [table.scrollLeft, table.scrollTop];
}

function openView(view, changes = {}) {
  rememberTable();
  active = view;
  Object.assign(views[view], changes);
  locationState();
  render();
  window.scrollTo(0, 0);
}

function select(label, current, options, onChange, showLabel = true) {
  const wrapper = el("label", showLabel ? label : null);
  const input = el("select", null, { "aria-label": label });
  for (const [value, caption] of options) {
    const option = el("option", caption, { value });
    option.selected = value === current;
    input.append(option);
  }
  // A chosen filter stands out; the "all" and "not applied" choices do not.
  input.classList.toggle("is-set", input.selectedIndex > 0 && !/전체|미적용/.test(input.selectedOptions[0].textContent));
  input.addEventListener("change", () => onChange(input.value));
  wrapper.append(input);
  return wrapper;
}

function button(label, handler, attrs) {
  const control = el("button", label instanceof Node ? null : label, { type: "button", ...attrs });
  if (label instanceof Node) control.append(label);
  control.addEventListener("click", handler);
  return control;
}

// The tail of a button label that phones leave out.
function wideLabel(text, tail) {
  const label = document.createDocumentFragment();
  label.append(text, el("span", tail, { class: "wide-only" }));
  return label;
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
function isHongKongIndex(row) {
  return row.scope === "china-research" && row.exchange === "HKS" && row.symbol === "02800"
    && row.asset_type_norm === "benchmark";
}

function isMarketMenuAsset(row) {
  if (isHongKongIndex(row)) return true;
  if (row.asset_type_norm === "market_etf") {
    return Boolean(row.market_menu_group) && !["MCHI", "02828", "EWH"].includes(row.symbol);
  }
  return ["commodity_etf", "commodity", "crypto_asset"].includes(row.asset_type_norm);
}

function displayTicker(row) {
  return active === "markets" && isHongKongIndex(row) ? "2800" : row.symbol;
}

function assetName(row) {
  return isHongKongIndex(row) ? "홍콩" : row.display_name || row.name || row.symbol;
}
function showScope(row) { return scopes[row.scope] || row.scope; }
function category(row) {
  if (row.scope === "pension") return "pension";
  return row.asset_type_norm === "stock" ? "stocks" :
    row.asset_type_norm?.includes("sector") ? "sectors" : "markets";
}

function listAssetName(row) {
  return (category(row) === "sectors" && sectorCaption(row)) || assetName(row);
}

function tableAssetName(row) {
  if (category(row) === "stocks") return row.symbol;
  if (row.asset_type_norm === "crypto_asset") return cryptoNames[row.symbol] || assetName(row);
  return listAssetName(row);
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
    rememberTable();
    render();
  }, { class: "favorite-star", "aria-label": assetName(row) + " 관심종목", "aria-pressed": String(favorites.has(row.id)) });
  return control;
}

// On phones the list scrolls with the page under a pinned chart, so choosing a row must not move the page.
const phoneLayout = matchMedia("(max-width: 640px)");

function selectAsset(row, { focus = false } = {}) {
  rememberTable();
  views[active].chosen = row.id;
  locationState();
  render();
  if (focus) currentTable()?.querySelector('[aria-selected="true"] .asset-name')?.focus({ preventScroll: phoneLayout.matches });
}

// The badge colour of a Stage label: advancing, pullback, turning up, base/top, bounce, declining or undecided.
function stageTone(label) {
  const stage = /Stage (\S+)/.exec(label ?? "")?.[1] ?? "";
  return /^2[AB]?$/.test(stage) ? "up" : /^2[AB]?-$/.test(stage) ? "pull" : stage === "1+" ? "turn"
    : /^4[AB]?-$/.test(stage) ? "bounce" : /^4[AB]?$/.test(stage) ? "down" : /^[13]/.test(stage) ? "flat" : "none";
}

// Tables show the short name ("2A") and keep "Stage" for screen readers.
function stageTag(label, title = label) {
  const text = /^Stage (\S+)/.exec(label);
  const tag = el("span", text ? null : label, { class: "stage-tag", "data-stage": stageTone(label), title });
  if (text) tag.append(el("span", "Stage ", { class: "visually-hidden" }), label.slice("Stage ".length));
  return tag;
}

const tableFields = {
  favorite: ["☆", row => favorites.has(row.id)],
  name: ["이름", tableAssetName],
  ticker: ["티커", row => row.symbol],
  sector: ["업종", listAssetName],
  entry: ["신규", row => row.stage2_new_entry && !row.data_stale ? 1 : 0],
  // Confirmed RS Rating of the latest daily bar (carried by the MTT result); otherwise "—".
  rs_rating: ["RS Rating", row => numeric(mttResult(row)?.v?.rs) ? mttResult(row).v.rs : null],
  ret26_pct: ["26주 수익률", row => row.ret26_pct],
  breakout_gap_pct: ["남은 상승률", row => views.stage2.candidateMode === "study" ? row.study_breakout_gap_pct : row.breakout_gap_pct],
  stage_label: ["Stage", row => row.stage_label],
  // Shown in the local currency; sorting uses USD values only (no exchange rates are stored for other markets).
  market_cap_usd: ["시가총액", row => numeric(row.market_cap_usd) && row.market_cap_usd > 0 ? row.market_cap_usd : null],
  ret1y_pct: ["1년 수익률", row => row.ret1y_pct],
  marketRS: ["시장 대비 26주", row => relativeStrength(row) ?? row.rs_market_pct],
  sectorRS: ["업종 대비 26주", row => row.sector_rs_26w_pct ?? row.rs_sector_pct],
  slope4_pct: ["30주선 기울기", row => row.slope4_pct],
  ma30_distance_pct: ["30주선 거리", row => row.ma30_distance_pct],
  level_detail: ["상세", () => null],
  atr20_pct: ["ATR (20) %", row => levelView(row)?.atr?.pct ?? null],
  pivot_gap: ["피벗까지", row => {
    const view = levelView(row);
    return view && !view.recheck ? watchLevels.gapOrder(view.values) : null;
  }],
  pivot_risk: ["피벗 진입 위험", row => levelView(row)?.values.risk ?? null],
};

const pivotKindNames = { base: "베이스 상단", handle: "핸들/짧은 수축", user: "사용자 입력" };
const stopKindNames = { base_low: "베이스 저점", pullback_low: "마지막 눌림 저점", handle_low: "핸들 저점", user: "사용자 입력" };

function sameLevel(left, right) {
  return numeric(left) && numeric(right) && Math.abs(left - right) <= Math.abs(right) * 1e-6;
}

// Price relations use the latest completed daily close (never an intraday price). A confirmed value is shown as saved;
// a changed close on its saved reference day (split or restated prices) asks for a recheck instead of comparing.
function levelView(row) {
  if (levelMemo.has(row.id)) return levelMemo.get(row.id);
  const auto = autoLevels.get(row.id);
  if (!auto || auto.pending) return null;
  const saved = savedLevels.get(row.id) ?? null;
  const recheck = saved ? watchLevels.needsRecheck(auto.bars, saved) : false;
  const pivot = saved ? saved.pivot : auto.candidate.pivot?.price ?? null;
  const stop = saved ? saved.stop : auto.candidate.stop?.price ?? null;
  const values = watchLevels.metrics(recheck ? null : auto.close, pivot, stop);
  if (recheck && numeric(pivot) && numeric(stop) && stop < pivot) values.risk = (stop / pivot - 1) * 100;
  const changed = saved && auto.candidate.status === "auto"
    && (!sameLevel(saved.pivot, auto.candidate.pivot.price) || (saved.stop ?? null) === null !== !auto.candidate.stop
      || (auto.candidate.stop && !sameLevel(saved.stop, auto.candidate.stop.price)));
  const view = { ...auto, saved, recheck, pivot, stop, values, newCandidate: Boolean(changed) };
  levelMemo.set(row.id, view);
  return view;
}

// Reads each favorite's saved daily bars once per snapshot (shared with the chart cache) and re-renders the menu.
function ensureLevels(rows) {
  const pending = rows.filter(row => row.price_available && !autoLevels.has(row.id));
  if (!pending.length) return;
  for (const row of pending) autoLevels.set(row.id, { pending: true });
  Promise.allSettled(pending.map(row => getHistory(row).then(series => {
    const last = date(row.last_daily_date);
    const bars = (series.daily ?? []).filter(bar => last === "—" || String(bar[0]).slice(0, 10) <= last);
    const study = row.study_status === "candidate" ? { price: row.study_breakout_price, week: row.study_peak_date } : null;
    const close = bars.at(-1)?.[4];
    autoLevels.set(row.id, { bars, close: numeric(close) ? close : null, date: bars.length ? date(bars.at(-1)[0]) : null,
      atr: watchLevels.atr(bars, 20), candidate: watchLevels.candidate(bars, study) });
  }, () => {
    autoLevels.set(row.id, { bars: [], close: null, date: null, atr: null,
      candidate: { status: "missing", reason: "차트 이력을 불러오지 못했습니다" } });
  }))).then(() => {
    levelMemo.clear();
    if (active !== "favorites") return;
    const focused = document.activeElement?.dataset?.levelToggle;
    rememberTable();
    render();
    if (focused) currentTable()?.querySelector('[data-level-toggle="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  });
}

async function loadSavedLevels() {
  try {
    const rows = await get("/api/favorites/levels");
    savedLevels = new Map(rows.map(item => [item.asset_id, item]));
    levelsError = "";
  } catch (error) {
    levelsError = error.message;
  }
  levelMemo.clear();
}

// Level prices show at most two decimals (six below 1) in the quote currency; calculations keep full precision.
function levelPriceText(row, value) {
  if (!numeric(value)) return "미형성";
  const label = new Intl.NumberFormat("ko", { maximumFractionDigits: Math.abs(value) < 1 ? 6 : 2 }).format(value);
  return row.currency ? label + " " + row.currency : label;
}

function levelDetail(row, panelId) {
  const view = levelView(row);
  const panel = el("div", null, { class: "level-panel", id: panelId, role: "region", "aria-label": assetName(row) + " 피벗·손절 상세" });
  if (!view) {
    panel.append(el("p", row.price_available ? "일봉을 불러오는 중입니다." : "저장된 일봉이 없습니다."));
    return panel;
  }
  const auto = view.candidate;
  const saved = view.saved;
  const facts = el("dl");
  const fact = (term, value, props) => facts.append(el("dt", term), el("dd", value, props));
  fact("상태", saved ? (view.recheck ? "재확인 필요 · 가격 기준이 달라져 확정값과 현재 가격을 비교할 수 없습니다"
    : "사용자 확정 · " + date(saved.confirmed_at)) : auto.status === "auto" ? "자동 후보 · 확인일 " + date(auto.valid_from) : "자동 후보 미형성");
  const pivotKind = saved ? saved.pivot_kind : auto.pivot?.kind;
  const pivotDate = saved ? saved.pivot_date : auto.pivot?.date;
  fact("피벗", numeric(view.pivot) ? [levelPriceText(row, view.pivot), pivotKindNames[pivotKind],
    pivotDate ? "기준 봉 " + pivotDate : "기준 봉 없음"].filter(Boolean).join(" · ") : "미형성");
  const stopKind = saved ? saved.stop_kind : auto.stop?.kind;
  const stopDate = saved ? saved.stop_date : auto.stop?.date;
  fact("구조적 손절", numeric(view.stop) ? [levelPriceText(row, view.stop), stopKindNames[stopKind],
    stopDate ? "기준 봉 " + stopDate : "기준 봉 없음"].filter(Boolean).join(" · ") : "미형성");
  fact("기준가", numeric(view.close) ? levelPriceText(row, view.close) + " · " + view.date + " 종가" : "—");
  fact("현재가 기준 손절 거리", watchLevels.signed(view.values.stopDistance));
  fact("피벗 −8% 참고선", numeric(view.values.reference)
    ? levelPriceText(row, view.values.reference) + " · 피벗 × 0.92, 참고용 (매수가·주문가 아님)" : "—");
  fact("ATR (20) %", numeric(view.atr?.pct) ? view.atr.pct.toFixed(1) + "% · " + view.atr.date : "이력 부족");
  fact(saved ? "자동 후보 근거" : "선정 이유", auto.reason || "—");
  if (saved && view.newCandidate) {
    fact("새 자동 후보", auto.status === "auto" ? "피벗 " + levelPriceText(row, auto.pivot.price) + " · 손절 "
      + levelPriceText(row, auto.stop?.price) + " (확정값은 그대로 유지)" : "미형성 (확정값은 그대로 유지)", { class: "level-new" });
  }
  panel.append(facts);
  const form = el("form", null, { class: "level-form" });
  const rounded = value => numeric(value) ? String(Number(value.toPrecision(10))) : "";
  const input = (label, value) => {
    const field = el("input", null, { type: "number", step: "any", min: "0", inputmode: "decimal", value: rounded(value) });
    const wrapper = el("label", label);
    wrapper.append(field);
    form.append(wrapper);
    return field;
  };
  const pivotInput = input("피벗", view.pivot);
  const stopInput = input("구조적 손절", view.stop);
  const message = el("p", levelsError ? "저장된 확정값을 읽지 못했습니다: " + levelsError : "", { class: "level-message", role: "status" });
  const save = el("button", "확정", { type: "submit" });
  save.disabled = !numeric(view.close);
  form.append(save);
  const refocus = selector => currentTable()?.querySelector("#" + CSS.escape(panelId) + " " + selector)?.focus({ preventScroll: true });
  const commit = async (method, body) => {
    save.disabled = true;
    try {
      await get("/api/favorites/levels", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      await loadSavedLevels();
      rememberTable();
      render();
      refocus(method === "PUT" ? ".level-form button[type=submit]" : ".level-form input");
    } catch (error) {
      message.textContent = error.message;
      save.disabled = false;
    }
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    const pivot = Number(pivotInput.value);
    const stop = stopInput.value.trim() === "" ? null : Number(stopInput.value);
    if (!numeric(pivot) || pivot <= 0) return void (message.textContent = "피벗 가격을 입력하세요.");
    if (stop !== null && (!numeric(stop) || stop <= 0 || stop >= pivot)) {
      return void (message.textContent = "구조적 손절가는 0보다 크고 피벗보다 낮아야 합니다.");
    }
    const autoPivot = auto.status === "auto" && sameLevel(pivot, Number(rounded(auto.pivot.price))) ? auto.pivot : null;
    const autoStop = auto.stop && stop !== null && sameLevel(stop, Number(rounded(auto.stop.price))) ? auto.stop : null;
    const keepPivot = !autoPivot && saved && sameLevel(pivot, Number(rounded(saved.pivot)));
    const keepStop = !autoStop && saved && stop !== null && sameLevel(stop, Number(rounded(saved.stop)));
    commit("PUT", { id: row.id, ref_date: view.date, ref_close: view.close,
      pivot: autoPivot ? autoPivot.price : keepPivot ? saved.pivot : pivot,
      pivot_kind: autoPivot ? autoPivot.kind : keepPivot ? saved.pivot_kind : "user",
      pivot_date: autoPivot ? autoPivot.date : keepPivot ? saved.pivot_date : null,
      stop: stop === null ? null : autoStop ? autoStop.price : keepStop ? saved.stop : stop,
      stop_kind: stop === null ? null : autoStop ? autoStop.kind : keepStop ? saved.stop_kind : "user",
      stop_date: stop === null ? null : autoStop ? autoStop.date : keepStop ? saved.stop_date : null });
  });
  if (saved) form.append(button("자동 후보로 되돌리기", () => commit("DELETE", { id: row.id }), { type: "button" }));
  panel.append(form, message);
  return panel;
}

function tableColumns(view, rows) {
  const layout = {
    markets: ["name", "entry", "stage_label", "ret26_pct", "ret1y_pct"],
    sectors: ["sector", "entry", "stage_label", "ret26_pct", "ret1y_pct"],
    stocks: ["ticker", "stage_label", "ret26_pct", "market_cap_usd", "ret1y_pct", "entry"],
    pension: ["name", "stage_label", "ret26_pct"],
    favorites: ["level_detail", "name", "stage_label", "ret26_pct", "atr20_pct", "pivot_gap", "pivot_risk"],
    search: ["name", "stage_label", "ret26_pct"],
    // The MTT column follows Stage only while the MTT filter is on.
    stage2: (["watch", "study"].includes(views.stage2.candidateMode)
      ? ["name", "stage_label", "breakout_gap_pct", "ret26_pct",
        ...(views.stage2.candidateMode === "study" ? ["ret1y_pct"] : [])]
      : ["name", "entry", "stage_label", "ret26_pct", "ret1y_pct"])
      .flatMap(key => key === "ret26_pct" ? [key, "rs_rating"] : [key]),
  };
  return ["favorite", ...(layout[view] || ["name", "ret26_pct", "stage_label", "ret1y_pct"]),
    ...["marketRS", "sectorRS", "slope4_pct", "ma30_distance_pct"].filter(key =>
      !["overview", "pension", "favorites", "search"].includes(view) && rows.some(row => numeric(tableFields[key][1](row))))];
}

function showCellTooltip(control, container) {
  if (control.scrollWidth <= control.clientWidth && control.scrollHeight <= control.clientHeight) return;
  clearCellTooltip();
  const tooltip = el("div", control.textContent, { class: "cell-tooltip", role: "tooltip" });
  document.body.append(tooltip);
  const rect = control.getBoundingClientRect();
  const gap = 6;
  const top = Math.min(innerHeight - tooltip.offsetHeight - gap,
    container.getBoundingClientRect().bottom + gap);
  const left = Math.min(innerWidth - tooltip.offsetWidth - gap, Math.max(gap, rect.left));
  tooltip.style.inset = top + "px auto auto " + left + "px";
}

function clearCellTooltip() {
  document.querySelector(".cell-tooltip")?.remove();
}

window.addEventListener("scroll", clearCellTooltip, { passive: true });
window.addEventListener("resize", clearCellTooltip);

function makeTable(rows, chosen, click = selectAsset, state = null) {
  const container = div("table-wrap");
  const table = el("table");
  const head = el("tr");
  const view = state ? active : "overview";
  const columns = tableColumns(view, rows);
  function cell(tag, key, value) {
    return el(tag, value, { class: "col-" + key });
  }
  for (const key of columns) {
    const [label] = tableFields[key];
    const th = cell("th", key);
    th.scope = "col";
    if (key === "level_detail") {
      th.append(el("span", label, { class: "visually-hidden" }));
    } else if (state) {
      if (state.order === key) th.setAttribute("aria-sort", state.ascending ? "ascending" : "descending");
      th.append(button(label, () => {
        rememberTable();
        state.ascending = state.order === key ? !state.ascending : ["name", "ticker", "sector", "stage_label", "pivot_gap"].includes(key);
        state.order = key;
        state.scroll[1] = 0;
        render();
        currentTable()?.querySelector("th[aria-sort] button")?.focus({ preventScroll: true });
      }, { "aria-label": key === "favorite" ? "관심 목록 정렬" : label }));
    } else th.textContent = label;
    head.append(th);
  }
  const thead = el("thead");
  thead.append(head);
  const body = el("tbody");
  rows.forEach((row, index) => {
    const tr = el("tr", null, { "aria-selected": String(chosen === row.id) });
    for (const key of columns) {
      const watchName = key === "name" && view === "stage2" && state.candidateMode === "watch"
        && category(row) === "stocks";
      const value = watchName ? row.name || row.symbol : tableFields[key][1](row);
      const td = cell("td", key);
      if (key === "favorite") {
        td.append(favoriteButton(row));
      } else if (key === "level_detail") {
        const open = levelOpen.has(row.id);
        td.append(button(open ? "▾" : "▸", () => {
          rememberTable();
          if (open) levelOpen.delete(row.id);
          else levelOpen.add(row.id);
          render();
          currentTable()?.querySelector('[data-level-toggle="' + CSS.escape(row.id) + '"]')?.focus({ preventScroll: true });
        }, { class: "level-toggle", "aria-expanded": String(open), "aria-controls": "level-" + index,
          "aria-label": assetName(row) + " 피벗·손절 상세", "data-level-toggle": row.id }));
      } else if (key === "atr20_pct") {
        td.textContent = numeric(value) ? value.toFixed(1) + "%" : "—";
      } else if (key === "pivot_gap") {
        const view = levelView(row);
        td.textContent = !view ? "—" : view.recheck ? "재확인 필요" : watchLevels.gapText(view.values);
      } else if (key === "pivot_risk") {
        const text = watchLevels.signed(value);
        if (watchLevels.riskHigh(value)) {
          const mark = el("span", text, { class: "risk-high", title: "피벗 진입 위험 8% 초과" });
          mark.append(el("span", " (8% 초과)", { class: "visually-hidden" }));
          td.append(mark);
        } else td.textContent = text;
      } else if (["name", "ticker", "sector"].includes(key)) {
        const name = button(value, () => click(row, { focus: true }), { class: "asset-name" });
        if (watchName) name.title = row.symbol;
        name.addEventListener("pointerenter", () => showCellTooltip(name, container));
        name.addEventListener("pointerleave", clearCellTooltip);
        if (state) name.addEventListener("keydown", event => {
          const offset = { ArrowUp: -1, ArrowDown: 1 }[event.key];
          if (!offset || !rows[index + offset]) return;
          event.preventDefault();
          click(rows[index + offset], { focus: true });
        });
        td.append(name);
      } else if (key === "entry") {
        if (value) td.append(el("span", "N", { class: "new-entry", "aria-label": "신규 진입" }));
      } else if (key === "rs_rating") {
        td.textContent = numeric(value) ? String(value) : "—";
      } else if (key === "stage_label") {
        if (view === "stocks") {
          const stage = normalizedStage(value);
          const classified = /^Stage (?:1\/3|1\+|[1-4][AB]?-?)$/.test(stage);
          td.append(stageTag(classified ? stage : "보류", value || "판정 보류"));
          if (!classified) td.title = value || "판정 보류";
        } else {
          td.append(stageTag(value || "판정 보류"));
          if (["markets", "sectors"].includes(view) && value) td.title = value;
        }
      } else if (key === "market_cap_usd") {
        const cap = marketCapParts(row);
        td.textContent = cap.amount ?? "—";
        if (cap.title) td.title = cap.title;
      } else {
        td.textContent = pct(value);
        td.classList.add(tone(value) || "neutral");
      }
      tr.append(td);
    }
    if (state) tr.addEventListener("click", event => {
      if (!event.target.closest("button")) click(row);
    });
    body.append(tr);
    if (columns.includes("level_detail") && levelOpen.has(row.id)) {
      const detail = el("tr", null, { class: "level-detail-row" });
      const td = el("td", null, { colspan: String(columns.length) });
      td.append(levelDetail(row, "level-" + index));
      detail.append(td);
      body.append(detail);
    }
  });
  container.addEventListener("scroll", clearCellTooltip, { passive: true });
  table.append(thead, body);
  container.append(table);
  return container;
}

function sorted(rows, column = "ret26_pct", ascending = column === "symbol") {
  const sortFields = {
    sector: row => [row.sector, row.symbol].filter(Boolean).join(" · "),
  };
  const valueFor = sortFields[column] || tableFields[column]?.[1] || (row => row[column]);
  return [...rows].sort((a, b) => {
    const left = valueFor(a), right = valueFor(b);
    if (left == null || right == null) return Number(left == null) - Number(right == null) || a.symbol.localeCompare(b.symbol);
    // 피벗까지: below or at the pivot always before above it; the direction applies within each group.
    if (Array.isArray(left)) return left[0] - right[0] || (left[1] - right[1]) * (ascending ? 1 : -1) || a.symbol.localeCompare(b.symbol);
    const order = typeof left === "string" ? left.localeCompare(right, "ko", { numeric: true }) : Number(left) - Number(right);
    return order * (ascending ? 1 : -1) || a.symbol.localeCompare(b.symbol);
  });
}

function goTo(row) {
  if (category(row) === "pension") return openView("pension", { chosen: row.id, market: "", sector: "", query: "", stage: "",
    limit: "", fresh: false, favorite: false, page: 0, scroll: [0, 0] });
  const view = category(row);
  openView(view === "markets" && !isMarketMenuAsset(row) ? "search" : view, {
    chosen: row.id, market: view === "stocks" ? row.market : "",
    sector: "", query: row.id === chinaBankAlternative ? row.symbol : "", stage: "", scope: "", route: null, sectorRoute: false, page: 0, scroll: [0, 0] });
}

const dashboardState = { entries: "", exits: "", sector: "", period: "26", country: "",
  sectorSort: { key: "default", ascending: false }, marketSort: { key: "ret26", ascending: false } };
const dashboardRow = new Map();

function dashRow(id) {
  if (dashboardRow.get("catalog") !== catalog) {
    dashboardRow.clear();
    dashboardRow.set("catalog", catalog);
    for (const row of catalog.rows) dashboardRow.set(row.id, row);
  }
  return dashboardRow.get(id);
}

function dashRatio(value) { return numeric(value) ? value.toFixed(1) + "%" : "—"; }

function dashDelta(value, unit = "%p") {
  if (!numeric(value)) return el("span", "전주 비교 불가", { class: "dash-delta" });
  const rounded = Math.round(value * 10) / 10;
  const text = rounded === 0 ? "변화 없음" : (rounded > 0 ? "▲ " : "▼ ") + Math.abs(rounded).toFixed(1) + unit;
  return el("span", "전주 대비 " + text, { class: "dash-delta " + (rounded > 0 ? "positive" : rounded < 0 ? "negative" : "") });
}

function dashMove(change) {
  if (!numeric(change)) return el("span", "비교 불가", { class: "muted" });
  if (change === 0) return el("span", "–", { class: "dash-move" });
  return el("span", (change > 0 ? "▲ " : "▼ ") + Math.abs(change), { class: "dash-move " + (change > 0 ? "positive" : "negative") });
}

function dashPct(value) {
  const node = el("span", pct(value), { class: "dash-num" });
  if (numeric(value)) node.classList.add(tone(value) || "neutral");
  return node;
}

function dashSpark(summary, label) {
  const trend = summary.trend;
  const ends = catalog.dashboard.week_ends;
  const box = div("dash-spark-box");
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 240 44");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "dash-spark");
  svg.setAttribute("role", "img");
  const values = trend.filter(numeric);
  if (values.length < 2 || values.length !== trend.length) {
    svg.setAttribute("aria-label", "12주 이력 부족");
    box.append(el("small", "12주 이력 부족", { class: "muted" }));
    return box;
  }
  const low = Math.min(...values), high = Math.max(...values), span = high - low || 1;
  const points = trend.map((value, index) => [index * 240 / (trend.length - 1), 40 - (value - low) / span * 36]);
  svg.setAttribute("aria-label", label + " 최근 12주 추이 " + dashRatio(trend[0]) + "에서 " + dashRatio(trend.at(-1)));
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", points.map(point => point.map(item => item.toFixed(1)).join(",")).join(" "));
  const marker = document.createElementNS(ns, "line");
  marker.setAttribute("class", "dash-spark-cursor");
  marker.setAttribute("y1", "0"); marker.setAttribute("y2", "44"); marker.style.display = "none";
  svg.append(line, marker);
  const tip = el("span", "", { class: "dash-tip", role: "status" });
  tip.hidden = true;
  const show = event => {
    const rect = svg.getBoundingClientRect();
    const index = Math.max(0, Math.min(trend.length - 1, Math.round((event.clientX - rect.left) / rect.width * (trend.length - 1))));
    const x = points[index][0];
    marker.setAttribute("x1", x); marker.setAttribute("x2", x); marker.style.display = "";
    tip.textContent = date(ends[index]) + " · " + dashRatio(trend[index]);
    tip.hidden = false;
    tip.style.left = Math.min(Math.max(index / (trend.length - 1) * 100, 18), 82) + "%";
  };
  svg.addEventListener("pointermove", show);
  svg.addEventListener("pointerdown", show);
  svg.addEventListener("pointerleave", () => { marker.style.display = "none"; tip.hidden = true; });
  box.append(svg, tip);
  return box;
}

// The completed week and the latest price date share one place at the top right of every menu.
function showDates() {
  const week = catalog.dashboard?.week_end;
  const day = (label, value) => {
    const text = date(value);
    const node = el("span", label + " ");
    node.append(el("span", text.slice(0, 5), { class: "as-of-year" }), text.slice(5));
    return node;
  };
  const box = document.getElementById("as-of");
  box.replaceChildren(...(week ? [day("완료 주봉", week)] : []), day("가격", catalog.latest_daily));
  const held = heldWeekNote();
  const gaps = weekGapNote();
  if (!week && !held && !gaps) return;
  const info = dashInfo(["Stage와 주간 수치는 완료 주봉 기준이며 주중 가격 갱신으로 바뀌지 않습니다.", held, gaps].filter(Boolean).join(" "));
  // Every menu shows the marker, so a list that is not empty never hides a missing market.
  if (held || gaps) {
    const toggle = info.querySelector("button");
    toggle.classList.add("week-gap");
    toggle.textContent = (held ? "보류" : "누락") + " ⓘ";
    toggle.setAttribute("aria-label", (held ? "완료 주봉 판정 보류 시장 있음" : "완료 주봉 일부 종목 누락") + ", 설명 보기");
  }
  box.append(info);
}

const weekCoverage = () => Object.entries(catalog.coverage?.completed_weeks || {});

// Markets whose completed week was not collected are on hold; an empty list there is not "no candidates".
function heldWeekNote(market = "") {
  const held = weekCoverage().filter(([name, item]) => item.held && (!market || name === market));
  return held.length ? "완료 주봉 " + date(held[0][1].week) + " 자료가 확인되지 않아 판정을 보류한 시장: "
    + held.map(([name]) => marketCaption(name)).join(", ") + ". 후보가 없다는 뜻이 아닙니다." : "";
}

// How much of each market's expected roster has the completed week, and why the rest does not.
function weekGapNote() {
  const parts = weekCoverage().filter(([, item]) => ["held", "partial"].includes(item.state)).map(([name, item]) => {
    if (!item.expected) return marketCaption(name) + " 대상 목록 미수집";
    const reasons = [
      item.benchmarks_behind.length ? "시장 벤치마크 누락" : "",
      item.sector_benchmark_stocks ? "업종 벤치마크 누락 " + number(item.sector_benchmark_stocks) : "",
      item.stale ? "최신 종가 누락 " + number(item.stale) : "",
      item.no_history ? "쓸 수 있는 가격 이력 없음 " + number(item.no_history) : "",
      item.short_history ? "이력 부족 " + number(item.short_history) : "",
    ].filter(Boolean);
    return marketCaption(name) + " " + number(item.on_week) + "/" + number(item.expected) + " (" + reasons.join(", ") + ")";
  });
  return parts.length ? "완료 주봉 확인 종목: " + parts.join(" · ") + ". 누락 종목은 이번 주 후보 판정에서 빠집니다." : "";
}

function dashInfo(text) {
  const wrap = el("span", null, { class: "dash-info" });
  const note = el("span", text, { class: "dash-info-text", role: "note" });
  note.hidden = true;
  const toggle = button("ⓘ", () => { note.hidden = !note.hidden; }, { class: "dash-info-button", title: text, "aria-label": "설명 보기" });
  wrap.append(toggle, note);
  return wrap;
}

function dashKpi(label, summary, view, sampleNote) {
  const card = div("card dash-kpi");
  const head = div("dash-kpi-head");
  head.append(button(label, () => openView(view), { class: "dash-link", "aria-label": label + " 분석" }),
    el("strong", dashRatio(summary.ratio)),
    el("span", numeric(summary.ratio) ? summary.stage2 + " / " + summary.current : "판정 가능 자산 없음", { class: "dash-count" }),
    dashDelta(summary.delta));
  const fixed = summary.trend.at(-1);
  const excluded = summary.candidates - summary.current;
  head.append(dashInfo("현재 표본 " + summary.current + "개 중 Stage 2 " + summary.stage2 + "개(" + dashRatio(summary.ratio)
    + "). 전주 대비는 두 주 모두 판정된 " + summary.compared + "개 기준. 12주 그래프는 12주 내내 판정된 고정 표본 "
    + summary.fixed + "개 기준이라 마지막 값(" + dashRatio(fixed) + ")이 현재 비율과 다를 수 있습니다. 제외 " + excluded
    + "개(이력 부족·오래된 데이터)." + (sampleNote ? " " + sampleNote : "")));
  card.append(head, dashSpark(summary, label));
  return card;
}

function dashHead(labels) {
  const head = el("tr");
  for (const label of labels) head.append(el("th", label, { scope: "col" }));
  const thead = el("thead");
  thead.append(head);
  return thead;
}

function dashCard(title, subtitle, action) {
  const card = div("card dash-card");
  const head = div("dash-card-head");
  head.append(el("h2", title));
  if (subtitle) head.append(el("small", subtitle));
  if (action) head.append(action);
  card.append(head);
  return card;
}

function dashName(row) {
  return category(row) === "sectors" ? sectorCaption(row, "sectors") : listAssetName(row);
}

function dashLink(row, text = dashName(row)) {
  return button(text, () => goTo(row), { class: "dash-link" });
}

function dashSortHead(labels, state, defaultKey = "") {
  const head = el("tr");
  for (const [key, label] of labels) {
    const th = el("th", null, { scope: "col" });
    if (key) {
      const active = state.key === key;
      if (active) th.setAttribute("aria-sort", state.ascending ? "ascending" : "descending");
      th.append(button(label, () => {
        state.ascending = state.key === key ? !state.ascending : key === "name";
        state.key = key;
        render();
      }, { class: "dash-sort", "aria-label": label + " 정렬" }));
    } else th.textContent = label;
    head.append(th);
  }
  const thead = el("thead");
  thead.append(head);
  return thead;
}

function dashPeriodControl() {
  const group = div("joined-control dash-period");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "수익률 기간");
  for (const [value, label] of [["1", "1주"], ["4", "4주"], ["26", "26주"]]) {
    group.append(button(label, () => { dashboardState.period = value; render(); }, { "aria-pressed": String(dashboardState.period === value) }));
  }
  return group;
}

function globalSectorCard(data) {
  const period = dashboardState.period;
  const card = dashCard("글로벌 업종 강도", "", dashPeriodControl());
  card.querySelector(".dash-card-head").append(dashInfo("국가별 대표 ETF의 " + period + "주 수익률(현지 통화 기준, 미국만 USD). "
    + "환율 조정 없이 현지 통화 기준 절대수익률을 그대로 비교합니다. Stage 2는 해당 업종의 Stage 2 시장 수 / 분석 가능한 시장 수, 전주 대비는 두 주 모두 "
    + "분석된 같은 시장의 Stage 2 시장 수 증감입니다. 주도 시장은 선택한 기간의 수익률이 가장 높은 시장이며 * 는 일부 시장만 비교했다는 뜻입니다. "
    + "업종 이름을 누르면 시장별 ETF를 볼 수 있습니다."));
  if (!data.rows.length) {
    card.append(el("p", "두 시장 이상에서 비교 가능한 공통 업종이 없습니다.", { class: "muted" }));
    return card;
  }
  const state = dashboardState.sectorSort;
  const retOf = (item, country) => item.entries.find(entry => entry.country === country)?.ret[period];
  const sortValue = (item, key) => key === "name" ? item.name : key === "stage2" ? item.ratio
    : key === "delta" ? item.delta : key === "leader" ? item.strongest?.[period]?.ret : retOf(item, key.slice(2));
  let rows = [...data.rows];
  if (state.key !== "default") {
    rows.sort((a, b) => {
      const left = sortValue(a, state.key), right = sortValue(b, state.key);
      if (left == null || right == null) return Number(left == null) - Number(right == null);
      return (typeof left === "string" ? left.localeCompare(right, "ko") : left - right) * (state.ascending ? 1 : -1);
    });
  }
  const countries = data.countries;
  const wrap = div("dash-table-wrap");
  const table = el("table", null, { class: "dash-table dash-sectors" });
  table.append(dashSortHead([["name", "업종"], ...countries.map(country => ["c:" + country, country]),
    ["stage2", "Stage 2"], ["delta", "전주 대비"], ["leader", "주도 시장"]], state));
  const body = el("tbody");
  for (const item of rows) {
    const open = dashboardState.sector === item.name;
    const tr = el("tr");
    const name = button(item.name, () => { dashboardState.sector = open ? "" : item.name; render(); },
      { class: "dash-link", "aria-label": item.name + " 시장별 상세", "aria-expanded": String(open) });
    const first = el("td");
    first.append(name);
    tr.append(first);
    const highest = Math.max(0, ...item.entries.map(entry => entry.ret[period]).filter(numeric));
    for (const country of countries) {
      const td = el("td");
      const entry = item.entries.find(candidate => candidate.country === country);
      const row = entry && dashRow(entry.id);
      if (row && numeric(entry.ret[period])) {
        const link = button(pct(entry.ret[period]), () => goTo(row), { class: "dash-link dash-num " + (tone(entry.ret[period]) || "neutral"),
          title: assetName(row) + " · " + entry.currency + " 기준" });
        if (highest > 0 && entry.ret[period] === highest) link.classList.add("lead");
        td.append(link);
      } else td.append(el("span", entry ? "—" : "", { class: "muted" }));
      tr.append(td);
    }
    const stage = el("td", item.stage2_markets + " / " + item.markets, { class: "dash-num" + (item.stage2_markets ? "" : " zero") });
    const change = el("td");
    if (numeric(item.delta)) {
      const move = el("span", item.delta === 0 ? "0" : (item.delta > 0 ? "▲ " : "▼ ") + Math.abs(item.delta),
        { class: "dash-move " + (item.delta > 0 ? "positive" : item.delta < 0 ? "negative" : "") });
      change.append(move);
    } else change.append(el("span", "비교 불가", { class: "muted" }));
    const leaderCell = el("td");
    const best = item.strongest?.[period];
    const leader = best && dashRow(best.id);
    if (leader) {
      const text = best.country + (best.basis < best.total ? "*" : "");
      leaderCell.append(dashLink(leader, text), " ", dashPct(best.ret));
      leaderCell.firstChild.title = best.currency + " 기준 " + best.basis + "/" + best.total + "개 시장 비교 · " + period + "주 " + pct(best.ret);
    } else {
      leaderCell.append(el("span", "비교 불가", { class: "muted", title: "수익률이 있는 시장이 2곳 미만입니다." }));
    }
    tr.append(stage, change, leaderCell);
    body.append(tr);
    if (open) {
      const detail = el("tr", null, { class: "dash-detail" });
      const cell = el("td", null, { colspan: String(countries.length + 4) });
      for (const entry of item.entries) {
        const row = dashRow(entry.id);
        if (!row) continue;
        const line = div("dash-detail-line");
        line.append(dashLink(row, entry.country + " · " + (row.display_name || row.name)),
          el("span", entry.stage2 === null ? "판정 불가" : entry.stage2 ? "Stage 2" : "Stage 2 아님"),
          el("span", pct(entry.ret[period]) + " " + entry.currency, { class: "dash-num " + (tone(entry.ret[period]) || "neutral") }));
        cell.append(line);
      }
      detail.append(cell);
      body.append(detail);
    }
  }
  table.append(body);
  wrap.append(table);
  card.append(wrap);
  return card;
}

function marketCard(data) {
  const card = dashCard("주요 시장 환경", "", button("전체 국가·원자재 →", () => openView("markets"), { class: "dash-more" }));
  card.querySelector(".dash-card-head").insertBefore(dashInfo("미국 상장 국가 대표 ETF(USD) 기준, 상위 10개. 순위 변화는 전주 대비 26주 수익률 순위("
    + data.compared + "개 같은 비교 집합)이며 중복 ETF·글로벌 ETF는 제외했습니다."), card.querySelector(".dash-more"));
  const state = dashboardState.marketSort;
  const value = (item, key) => key === "name" ? assetName(dashRow(item.id)) : key === "ret1w" ? item.ret1w : key === "ret4w" ? item.ret4w
    : key === "ret26" ? item.ret26 : key === "stage" ? item.stage : item.change;
  const rows = data.rows.filter(item => dashRow(item.id)).sort((a, b) => {
    const left = value(a, state.key), right = value(b, state.key);
    if (left == null || right == null) return Number(left == null) - Number(right == null);
    return (typeof left === "string" ? left.localeCompare(right, "ko") : left - right) * (state.ascending ? 1 : -1);
  });
  const wrap = div("dash-table-wrap");
  const table = el("table", null, { class: "dash-table dash-markets" });
  table.append(dashSortHead([["name", "시장"], ["ret1w", "1주"], ["ret4w", "4주"], ["ret26", "26주"], ["stage", "Stage"], ["change", "순위 변화"]], state));
  const body = el("tbody");
  for (const item of rows.slice(0, 10)) {
    const row = dashRow(item.id);
    const tr = el("tr");
    for (let index = 0; index < 6; index++) tr.append(el("td"));
    tr.children[0].append(dashLink(row, assetName(row)));
    tr.children[1].append(dashPct(item.ret1w));
    tr.children[2].append(dashPct(item.ret4w));
    tr.children[3].append(dashPct(item.ret26));
    tr.children[4].append(stageTag(item.stage || "판정 보류"));
    tr.children[5].append(dashMove(item.change));
    body.append(tr);
  }
  table.append(body);
  wrap.append(table);
  card.append(wrap);
  return card;
}

function leadershipCard(title, entries, info) {
  const card = dashCard(title, "");
  card.querySelector(".dash-card-head").append(dashInfo(info));
  const shown = entries.filter(item => !dashboardState.country || item.country === dashboardState.country).slice(0, 5);
  if (!shown.length) {
    card.append(el("p", "조건을 충족하는 업종이 없습니다.", { class: "muted" }));
    return card;
  }
  const wrap = div("dash-table-wrap");
  const table = el("table", null, { class: "dash-table dash-leaders" });
  table.append(dashHead(["국가 · 업종", "1주", "26주", "Stage", "백분위"]));
  const body = el("tbody");
  for (const item of shown) {
    const row = dashRow(item.id);
    if (!row) continue;
    const tr = el("tr");
    for (let index = 0; index < 5; index++) tr.append(el("td"));
    tr.children[0].append(dashLink(row));
    tr.children[1].append(dashPct(item.ret1w));
    tr.children[2].append(dashPct(item.ret26));
    tr.children[3].append(stageTag(item.stage || "—"));
    const move = div("dash-rank");
    const points = Math.round(item.change);
    move.append(el("span", (points > 0 ? "▲ " : "▼ ") + Math.abs(points) + "%p", { class: "dash-move " + (points > 0 ? "positive" : "negative") }));
    tr.children[4].append(move);
    tr.children[4].title = "국가 내 26주 수익률 백분위 " + Math.round(item.percentile - item.change) + " → " + Math.round(item.percentile) + " (" + item.pool + "개 업종)";
    body.append(tr);
  }
  table.append(body);
  wrap.append(table);
  card.append(wrap);
  return card;
}

function flowCard(title, kind, dash) {
  const key = kind === "entries" ? "entry_ids" : "exit_ids";
  const card = dashCard(title, "");
  card.querySelector(".dash-card-head").append(dashInfo("직전 완료 주봉 대비입니다. Stage 2 하위 분류 변경과 판정 불가(신규 연결·이력 부족·오래된 데이터)는 진입·이탈로 세지 않습니다."));
  const labels = [["markets", "시장"], ["sectors", "업종"], ["stocks", "종목"]];
  const table = el("table", null, { class: "dash-table dash-flow" });
  const body = el("tbody");
  for (const [group, label] of labels) {
    const summary = dash[group];
    const open = dashboardState[kind] === group;
    const tr = el("tr");
    tr.append(el("td"), el("td", String(summary[kind]), { class: "dash-num" + (summary[kind] ? "" : " zero") }), el("td", "/ 비교 " + summary.compared + "개", { class: "muted" }));
    const toggle = button(label + (summary[key].length ? (open ? " ▾" : " ▸") : ""), () => {
      dashboardState[kind] = open ? "" : group;
      render();
    }, { class: "dash-link" });
    toggle.disabled = !summary[key].length;
    tr.children[0].append(toggle);
    body.append(tr);
    if (open) {
      const detail = el("tr", null, { class: "dash-detail" });
      const cell = el("td", null, { colspan: "3" });
      for (const id of summary[key].slice(0, 12)) {
        const row = dashRow(id);
        if (row) cell.append(dashLink(row, group === "stocks" ? row.symbol + " " + (row.name || "") : dashName(row)));
      }
      if (summary[kind] > 12) cell.append(el("small", "외 " + (summary[kind] - 12) + "개 · 26주 수익률순", { class: "muted" }));
      detail.append(cell);
      body.append(detail);
    }
  }
  table.append(body);
  card.append(table);
  return card;
}

function overview() {
  const node = div("section analysis-page compact-workspace dashboard-workspace");
  node.append(el("h1", "주간 브리핑", { class: "workspace-heading" }));
  const dash = catalog.dashboard;
  if (!dash) {
    node.append(notice("이 스냅샷에는 주간 대시보드 집계가 없습니다. 다음 게시 후 표시됩니다."));
    return node;
  }
  const stockTotal = dash.stock_markets.reduce((sum, [, count]) => sum + count, 0);
  const top = dash.stock_markets[0];
  const biasText = top && stockTotal ? "종목 표본 " + (marketNames[top[0]] || top[0]) + " " + Math.round(top[1] / stockTotal * 100)
    + "% · 전 세계 상장종목 전체를 대표하지 않습니다." : "";
  const kpis = div("dash-kpis");
  kpis.append(dashKpi("Stage 2 시장", dash.markets, "markets", "국가 대표 ETF 기준."),
    dashKpi("Stage 2 업종", dash.sectors, "sectors", "국가별 대표 업종 ETF 기준."),
    dashKpi("Stage 2 종목", dash.stocks, "stocks", biasText));
  const info = "상위 5개. 국가 안 26주 수익률 백분위(100=최강)의 전주 대비 변화로 순위를 매겨 업종 수가 많은 국가에 쏠리지 않게 했습니다. 업종이 "
    + dash.leadership.min_pool + "개 미만인 국가는 제외합니다. ";
  const tools = div("dash-toolbar");
  tools.append(select("국가", dashboardState.country, [["", "전체"], ...dash.leadership.countries.map(name => [name, name])],
    value => { dashboardState.country = value; render(); }));
  const leaders = div("dash-pair");
  leaders.append(leadershipCard("주도력 강화 업종", dash.leadership.strengthening, info + "현재 Stage 2이면서 백분위가 오른 업종입니다."),
    leadershipCard("주도력 약화 업종", dash.leadership.weakening, info + "직전 주 Stage 2였고 백분위가 내린 업종입니다."));
  const flows = div("dash-pair");
  flows.append(flowCard("Stage 2 신규 진입", "entries", dash), flowCard("Stage 2 이탈", "exits", dash));
  node.append(kpis, globalSectorCard(dash.global_sectors), marketCard(dash.market_table), tools, leaders, flows);
  return node;
}

// Regular collection schedules (KST) mirror automation/stage-radar-scheduler.mjs; hours = how old a saved status may be
// before the next regular run is considered overdue (weekend gaps included).
const collectionJobs = {
  daily_prices: ["운영 가격", "US 마감 30분 후", 100],
  candidate_daily_prices: ["연구 후보 가격", "US 마감 30분 후", 100],
  sector_benchmark_candidate_prices: ["업종 벤치마크", "US 마감 30분 후", 100],
  crypto_daily_prices: ["BTC · ETH", "매일 09:15", 36],
  korea_operating_prices: ["한국 운영 가격", "평일 16:30", 84],
  japan_operating_prices: ["일본 운영 가격", "평일 17:30", 84],
  japan_candidate_prices: ["일본 연구 후보", "평일 17:30", 84],
  china_candidate_prices: ["본토 연구 파일 · 기존 저장", "평일 18:30", 84],
  us_listing: ["미국 상장 상태 점검", "US 마감 30분 후", 100],
  candidate_collection: ["후보 발굴", "월요일 07:00", 200],
  market_caps: ["시가총액 (KIS)", "일요일 09:30", 200],
  large_cap_review_intake: ["대형주 검토", "월요일 07:00", 200],
};

function jobState(key, status) {
  const stamp = status.updated_at_utc || status.generated_at_utc || status.finished_at_utc || status.updated_at_kst;
  const updated = stamp ? Date.parse(stamp) : NaN;
  const missing = Array.isArray(status.missing_symbols) ? status.missing_symbols.length : 0;
  const errors = status.error_count ?? 0;
  if (errors > 0 || missing > 0) return ["error", "오류"];
  if (!Number.isFinite(updated)) return ["unknown", "확인 불가"];
  const hours = (Date.parse(catalog.as_of) - updated) / 36e5;
  if (!collectionJobs[key] || !Number.isFinite(hours)) return ["unknown", "확인 불가"];
  return hours > collectionJobs[key][2] ? ["late", "갱신 지연"] : ["ok", "정상"];
}

function kstStamp(status) {
  const stamp = status.updated_at_utc || status.generated_at_utc || status.finished_at_utc || status.updated_at_kst;
  const time = stamp ? Date.parse(stamp) : NaN;
  return Number.isFinite(time) ? new Date(time + 9 * 36e5).toISOString().replace("T", " ").slice(0, 16) + " KST" : "확인 불가";
}

function jobBaseDate(status) {
  return status.latest_date || status.as_of_date_kst || status.expected_session || status.last_intake_date_kst
    || status.discovered_at_kst || null;
}

const coverageMarkets = { Global: "글로벌", China: "중국(미국 상장 ETF)", Commodities: "원자재", Crypto: "가상자산", India: "인도",
  Canada: "캐나다", Europe: "유럽", Taiwan: "대만", "Hong Kong": "홍콩(미국 상장 ETF)", Brazil: "브라질", Australia: "호주",
  Mexico: "멕시코", "United Kingdom": "영국", Germany: "독일", France: "프랑스", Switzerland: "스위스", Singapore: "싱가포르",
  Indonesia: "인도네시아", "South Africa": "남아프리카공화국" };
const noStageLabel = /판정 보류|데이터 부족/;
function coverageTable() {
  const groups = new Map();
  for (const row of catalog.rows) {
    const scope = groups.get(row.scope) ?? new Map();
    const market = coverageMarkets[row.market] || marketCaption(row.market) || "시장 미상";
    const count = scope.get(market) ?? { assets: 0, charts: 0, stage: 0 };
    count.assets += 1;
    count.charts += row.price_available === true ? 1 : 0;
    count.stage += row.stage_label && !noStageLabel.test(row.stage_label) ? 1 : 0;
    scope.set(market, count);
    groups.set(row.scope, scope);
  }
  const order = ["operating", "pension", ...Object.keys(scopes).filter(key => !["operating", "pension"].includes(key))];
  const card = dashCard("데이터 커버리지", "운영 · 연금 ETF · 연구 자산을 따로 집계합니다.");
  const wrap = div("dash-table-wrap");
  const table = el("table", null, { class: "dash-table status-coverage" });
  table.append(dashHead(["시장", "등록 자산", "차트 가능", "Stage 판정"]));
  const body = el("tbody");
  for (const scope of [...order, ...groups.keys()].filter((key, index, all) => all.indexOf(key) === index && groups.has(key))) {
    const markets = groups.get(scope);
    const total = [...markets.values()].reduce((sum, item) => ({ assets: sum.assets + item.assets,
      charts: sum.charts + item.charts, stage: sum.stage + item.stage }), { assets: 0, charts: 0, stage: 0 });
    const head = el("tr", null, { class: "group-row" });
    head.append(el("th", (scopes[scope] || scope) + " 합계", { scope: "row" }),
      ...[total.assets, total.charts, total.stage].map(value => el("th", number(value))));
    body.append(head);
    for (const [market, item] of [...markets].sort((a, b) => b[1].assets - a[1].assets)) {
      const tr = el("tr");
      tr.append(el("td", market), ...[item.assets, item.charts, item.stage].map(value => el("td", number(value), { class: "dash-num" })));
      body.append(tr);
    }
  }
  table.append(body);
  wrap.append(table);
  card.append(wrap);
  return card;
}

function statusKpi(label, value, note) {
  const card = div("card dash-kpi");
  const head = div("dash-kpi-head");
  head.append(el("span", label, { class: "dash-link" }), el("strong", number(value)));
  card.append(head, el("small", note, { class: "dash-note" }));
  return card;
}

// Strategy menu (docs/strategy-bear-rebound.md): a rule state computed from index closes, never a real holding.
const strategyStates = ["쉬는 중", "신호 대기", "다음 날 시가 매수", "보유 중", "다음 날 시가 매도"];

function points(value) { return numeric(value) ? value.toFixed(2) : "—"; }

function strategyFacts(entries) {
  const list = el("dl", null, { class: "strategy-facts" });
  for (const [label, value, note] of entries) {
    const item = el("div");
    item.append(el("dt", label), el("dd", value));
    if (note) item.append(el("small", note));
    list.append(item);
  }
  return list;
}

function strategySpot(name, on, conditions, rule) {
  const spot = div("strategy-spot" + (on ? " is-on" : ""));
  const head = div("strategy-spot-head");
  head.append(el("h3", name), el("span", on ? "켜짐" : "꺼짐", { class: "strategy-flag" }), dashInfo(rule));
  const list = el("ul");
  for (const [met, text] of conditions) {
    const item = el("li", null, { class: met ? "met" : "unmet" });
    item.append(el("span", met ? "충족" : "부족", { class: "strategy-mark" }), el("span", text));
    list.append(item);
  }
  spot.append(head, list);
  return spot;
}

function strategyStateLine(position) {
  const { state, kind, weight_pct: weight, reason } = position;
  if (state === "다음 날 시가 매수") return kind + " 자리가 켜졌습니다. 다음 거래일 시가에 계좌의 " + weight + "%를 삽니다.";
  if (state === "보유 중") return kind + " 자리로 산 상태입니다(비중 " + weight + "%). 보유 중에는 다른 신호를 보지 않습니다.";
  if (state === "다음 날 시가 매도") return "파는 조건(" + reason + ")이 됐습니다. 다음 거래일 시가에 팝니다.";
  if (state === "신호 대기") return "하락장입니다. 사는 자리 중 하나가 켜지기를 기다립니다.";
  return "하락장이 아니어서 사지 않습니다.";
}

function strategyHolding(data) {
  const position = data.position;
  if (!numeric(position.buy_price)) {
    return el("p", position.state === "다음 날 시가 매수"
      ? "산 가격과 손절 가격은 다음 거래일 시가가 나온 뒤에 표시됩니다."
      : "지금은 규칙상 보유한 것이 없습니다.", { class: "muted" });
  }
  let exit;
  const days = data.rules?.exit_days ?? 2;
  if (position.exit_rule === "low20") {
    exit = ["20일 신저가 매도선", points(position.exit_line), "종가가 이 아래면 팝니다 · 지금 종가에서 " + pct(position.exit_gap_pct)];
  } else {
    const progress = position.armed === false ? "20일선 위에서 한 번 마감한 뒤부터 적용"
      : position.below_days ? days + "일 중 " + position.below_days + "일째 아래" : days + "일 연속 아래면 팝니다";
    exit = [(data.rules?.ma_days ?? 20) + "일선 매도선", points(position.exit_line), progress + " · 지금 종가에서 " + pct(position.exit_gap_pct)];
  }
  return strategyFacts([
    ["산 가격", points(position.buy_price), position.buy_date + " 시가"],
    ["지금 종가", points(data.close), "산 가격 대비 " + pct(position.return_pct)],
    ["손절 가격", points(position.stop_price), "매수가 " + position.stop_pct + "% · 지금 종가에서 " + pct(position.stop_gap_pct)],
    exit,
  ]);
}

function strategyRules(data) {
  return data.rules ?? { drop_pct: 20, deep_pct: 40, weight_pct: 25, ma_days: 20, exit_days: 2 };
}

// 「하락장」 (docs/strategy-bear-market.md): the two strategies share one screen but never one number.
function strategyFold(title, ...children) {
  const fold = el("details", null, { class: "strategy-fold" });
  fold.append(el("summary", title), ...children);
  return fold;
}

function strategySpotCards(data) {
  const { market, spots } = data;
  const rules = strategyRules(data);
  const trend = data.trend_name ?? "코스피";
  const inBear = [market.bear, "하락장(고점 대비 -" + rules.drop_pct + "% 이상)"];
  const exitDays = rules.exit_days === 2 ? "이틀" : "사흘";
  const cards = div("strategy-spots");
  cards.append(strategySpot("이격도", spots.gap.on, [inBear,
    [spots.gap.gap_pct <= -10, rules.ma_days + "일선 대비 " + pct(spots.gap.gap_pct) + " (-10% 이하 필요, 약 " + points(spots.gap.level) + " 이하)"],
  ], "종가가 " + rules.ma_days + "일선보다 10% 이상 아래면 삽니다. " + rules.ma_days + "일선 위에서 한 번 마감한 뒤 "
    + exitDays + " 연속 아래면 팔고, 손절은 -8%입니다."));
  if (spots.cross) {
    cards.append(strategySpot("20일선 돌파", spots.cross.on, [inBear,
      [spots.cross.was_below, "전날 종가가 20일선 이하"],
      [spots.cross.above, "오늘 종가가 20일선(" + points(spots.cross.ma20) + ") 위"],
      [spots.cross.volume_pct > 100, "거래량이 직전 50일 평균의 " + (spots.cross.volume_pct ?? "—") + "% (100% 초과 필요)"],
    ], "전날은 20일선 이하, 오늘은 위에서 마감하고 거래량이 50일 평균보다 많으면 삽니다. 이틀 연속 20일선 아래면 팔고, 손절은 -7%입니다."));
  }
  cards.append(strategySpot("신저가 멈춤", spots.low.on, [inBear,
    [spots.low.days_since_low >= 20, "60일 최저 종가 뒤 " + (spots.low.days_since_low ?? "—") + "거래일 (20일 이상 필요)"],
    [spots.low.above_ma150, trend + " 종가가 150일선 " + (spots.low.above_ma150 ? "위" : "아래") + " (위여야 함)"],
  ], "60일 최저 종가가 나온 지 20거래일이 지나고 " + trend + " 종가가 150일선 위면 삽니다. 직전 20일 최저 종가 아래면 팔고, 손절은 -8%입니다."));
  return cards;
}

function reboundHistory(history) {
  const total = history.summary;
  const nodes = [
    el("p", "과거 시세로 규칙을 돌려 본 결과이고 실제 매매가 아닙니다. 계산 기간 " + history.from + " ~ " + history.through
      + " · 정한 비중, 편도 비용 0.15%, 나머지는 현금.", { class: "muted" }),
    strategyFacts([
      ["끝난 매매", total.count + "번", "이익 " + total.wins + "번"],
      ["15% 넘게 번 매매", total.big_wins + "번", "가장 나쁜 매매 " + pct(total.worst_pct)],
      ["계좌 전체", pct(total.account_pct), "가장 긴 연속 손실 " + total.losing_streak + "번"],
      ["계좌 최대 낙폭", pct(total.max_fall_pct), "매매가 끝난 시점끼리 비교"],
    ]),
  ];
  const table = el("table", null, { class: "dash-table strategy-trades" });
  table.append(dashHead(["산 날", "판 날", "자리", "비중", "수익"]));
  const rows = el("tbody");
  for (const trade of [...history.trades].reverse()) {
    const row = el("tr");
    for (const text of [trade.buy, trade.sell, trade.kind, trade.weight_pct + "%", pct(trade.return_pct)]) row.append(el("td", text));
    rows.append(row);
  }
  table.append(rows);
  const wrap = div("dash-table-wrap strategy-history-table");
  wrap.append(table);
  nodes.push(wrap);
  return strategyFold("과거 기록 보기 (" + total.count + "번)", ...nodes);
}

function crashHistory(history) {
  const nodes = [el("p", "과거 시세로 규칙을 돌려 본 결과이고 실제 매매가 아닙니다. 코스피200 지수만 2년 들었을 때의 값입니다"
    + "(실제 규칙은 100일선 위에서 종목으로 바꿉니다). 비용은 뺐습니다.", { class: "muted" })];
  for (const cycle of [...history.cycles].reverse()) {
    const block = div("strategy-cycle");
    block.append(el("h3", cycle.year + "년 · " + cycle.invested_pct + "% 매수 · "
      + (cycle.added_pct === null ? "진행 중" : "계좌에 " + pct(cycle.added_pct).replace("%", "%p"))));
    block.append(el("p", "기준 고점 " + points(cycle.reference) + " · 끝나는 날 " + cycle.end));
    const list = el("ul");
    for (const [drop, day, close] of cycle.steps) list.append(el("li", "-" + drop + "% " + day + " · " + points(close)));
    block.append(list);
    nodes.push(block);
  }
  return strategyFold("과거 기록 보기 (" + history.cycles.length + "번)", ...nodes);
}

function reboundCard(data) {
  const card = dashCard("반등", (data?.target_name ?? "코스피200") + " 값 · 규칙상 상태이며 실제 계좌의 보유가 아닙니다");
  if (!data || data.pending) {
    card.append(el("p", "가격 자료를 아직 모으지 못했습니다.", { class: "muted" }));
  } else {
    const { position, market } = data;
    const states = el("ol", null, { class: "strategy-states" });
    for (const state of strategyStates) states.append(el("li", state, state === position.state ? { "aria-current": "true" } : {}));
    card.append(states, el("p", strategyStateLine(position), { class: "strategy-line" }));
    const facts = [["비중", (position.weight_pct ?? market.weight_pct) ? (position.weight_pct ?? market.weight_pct) + "%" : "없음"]];
    if (position.kind) facts.push(["산 신호", position.kind, position.buy_date
      ? "신호 " + position.signal_date + " · 매수 " + position.buy_date : "신호 " + position.signal_date]);
    card.append(strategyFacts(facts));
    card.append(strategyHolding(data), strategyFold("사는 자리 조건 보기", strategySpotCards(data)));
  }
  if (data?.history) card.append(reboundHistory(data.history));
  return card;
}

function crashCard(data) {
  const card = dashCard("폭락 매수", "코스피로 판단하고 코스피200을 삽니다");
  if (!data || data.pending) {
    card.append(el("p", "가격 자료를 아직 모으지 못했습니다.", { class: "muted" }));
  } else {
    const reached = data.steps.filter(step => step.date);
    const next = data.locked || data.selling_today ? null : data.steps.find(step => !step.date);
    card.append(strategyFacts([
      ["산 비중", reached.reduce((sum, step) => sum + step.weight_pct, 0) + "%", reached.length
        ? reached.map(step => "-" + step.drop_pct + "% " + step.date).join(" · ") : "닿은 단계가 없습니다"],
      ["다음 매수", next ? points(next.price) : "—", next ? "-" + next.drop_pct + "%에서 " + next.weight_pct + "%" : ""],
      ["손절", "없음", "최대 60%까지만 삽니다"],
      ["2년 되는 날", data.end_date ?? "—", data.end_date ? "첫 매수 " + data.first_buy : "첫 매수일부터 셉니다"],
      ["100일선", data.above_ma100 ? "위" : "아래", "코스피 100일선 " + points(data.ma100)],
    ]));
    if (data.locked) card.append(el("p", "지난 폭락 매수가 끝났습니다. 코스피가 1년 최고 종가를 새로 쓴 뒤에 다시 열립니다."));
  }
  const list = el("ul", null, { class: "strategy-rules" });
  for (const text of [
    "-40%에 처음 닿은 날 종가에 계좌의 20%, -50·-60·-70·-80%에 처음 닿은 날마다 10%씩 삽니다. 현금이 모자라면 있는 만큼만 삽니다.",
    "손절은 없습니다. 많아야 계좌의 60%까지만 사는 것으로 위험을 묶습니다.",
    "코스피가 100일선 위에서 주도주를 살 때 현금이 모자라면, 모자란 만큼만 지수를 팝니다. 폭락 매수 몫을 먼저 팔고 그다음 반등 몫을 팝니다. 바꿀 수량은 계산하지 않습니다.",
    "첫 매수일부터 2년 되는 날 이후 첫 거래일 종가에 남은 지수를 모두 팔고, 남은 단계도 사지 않습니다.",
  ]) list.append(el("li", text));
  card.append(strategyFold("규칙 보기", list));
  if (data?.history) card.append(crashHistory(data.history));
  return card;
}

// One line across both strategies: what to buy or sell now, then the next crash level.
function strategyToday(rebound, crash, market) {
  const name = market === "us" ? "SPY" : "코스피200";
  const actions = [];
  const position = rebound?.position;
  if (position?.state === "다음 날 시가 매수") actions.push("살 것: 다음 거래일 시가에 " + name + " " + position.weight_pct + "% (반등)");
  if (position?.state === "다음 날 시가 매도") actions.push("팔 것: 다음 거래일 시가에 반등 몫 전부 (" + position.reason + ")");
  let next = "";
  if (crash && !crash.pending) {
    const fresh = crash.steps.filter(step => step.date === crash.as_of);
    if (crash.selling_today) actions.push("팔 것: 오늘 종가에 폭락 매수 몫 전부 (2년 경과)");
    else if (fresh.length) actions.push("살 것: 오늘 종가에 코스피200 "
      + fresh.reduce((sum, step) => sum + step.weight_pct, 0) + "% (폭락 매수)");
    const step = crash.locked || crash.selling_today ? null : crash.steps.find(item => !item.date);
    if (step) next = "코스피가 " + points(step.price) + "에 닿으면 그날 종가에 " + step.weight_pct + "% 매수.";
  }
  // Never claim "nothing to do" while a part of the answer is unknown.
  const missing = !rebound || rebound.pending || (market === "kr" && (!crash || crash.pending));
  const head = actions.length ? actions.join(" · ") + "." : missing ? "가격 자료를 아직 모으지 못해 판단할 수 없습니다." : "없음.";
  if (market === "us" && !missing && !rebound.market.bear)
    next = "SPY가 " + points(rebound.market.bear_line) + " 이하가 되면 반등 신호를 보기 시작합니다.";
  return [head, next].filter(Boolean).join(" ");
}

// The KOSPI fall from the reference peak, with today's level placed between the steps.
function crashLadder(crash, rebound) {
  const reference = crash.reference_peak;
  const fall = (1 - crash.close / reference) * 100;
  const card = dashCard("낙폭 계단 (코스피)", (crash.state === "진행 중" ? "시작한 날의 고점 " : "최근 1년 최고 종가 ")
    + points(reference) + (crash.state === "진행 중" ? "에 고정" : ""));
  const ready = rebound && !rebound.pending;
  const next = crash.locked || crash.selling_today ? null : crash.steps.find(step => !step.date);
  const rows = [{
    drop: 20, price: reference * .8, what: "반등 신호 보기 시작", on: ready && rebound.market.bear,
    note: ready ? (rebound.market.bear ? "켜짐" : "꺼짐") + " · 코스피200 기준 -" + rebound.market.drawdown_pct.toFixed(1) + "%"
      : "코스피200 기준",
  }, ...crash.steps.map(step => ({
    drop: step.drop_pct, price: step.price, what: step.weight_pct + "% 매수", on: Boolean(step.date),
    next: step === next,
    note: step.date ? "닿음 " + step.date + " · 종가 " + points(step.close)
      : (step === next ? "다음 단계 · " : "") + "지금 종가에서 " + pct(step.gap_pct),
  }))];
  const list = el("ol", null, { class: "strategy-ladder" });
  const now = () => {
    const item = el("li", null, { class: "is-now" });
    item.append(el("strong", "지금"), el("b", points(crash.close)), el("span", "-" + Math.max(fall, 0).toFixed(1) + "%"));
    return item;
  };
  let placed = false;
  for (const row of rows) {
    if (!placed && crash.close > row.price) { list.append(now()); placed = true; }
    const item = el("li", null, { class: row.on ? "is-on" : row.next ? "is-next" : "" });
    item.append(el("strong", "-" + row.drop + "%"), el("b", points(row.price)), el("span", row.what), el("small", row.note));
    list.append(item);
  }
  if (!placed) list.append(now());
  card.append(list, el("p", "기준 고점: 반등은 코스피200의 최근 252거래일 최고 종가를 날마다 새로 잡고, 폭락 매수는 -40%에 처음 닿은 날의 1년 최고 종가(코스피)로 고정합니다"
    + (crash.state === "진행 중" ? "(이번 " + points(crash.reference_peak) + ")." : "."), { class: "muted" }));
  return card;
}

function usDrawdown(data) {
  const rules = strategyRules(data);
  const card = dashCard("낙폭 (SPY)", "최근 252거래일 최고 종가 기준");
  card.append(strategyFacts([
    ["고점 대비", data.market.drawdown_pct ? "-" + data.market.drawdown_pct.toFixed(2) + "%" : "0.00%", "고점 " + points(data.market.peak)],
    ["지금 종가", points(data.close)],
    ["-" + rules.drop_pct + "% 시작선", points(data.market.bear_line), data.market.bear ? "지나서 신호를 봅니다" : "아직 위입니다"],
  ]));
  return card;
}

function strategyBody(market, rebound, crash) {
  const body = div("strategy-body");
  const stale = [rebound, crash].find(item => item?.stale);
  if (stale) body.append(notice("지수 자료가 " + stale.as_of + "에 멈춰 있습니다. 최신 거래일이 반영되지 않았을 수 있습니다."));
  const today = dashCard("오늘 할 일");
  today.classList.add("strategy-today");
  today.append(el("p", strategyToday(rebound, crash, market), { class: "strategy-line" }));
  body.append(today);
  if (market === "kr" && crash && !crash.pending) body.append(crashLadder(crash, rebound));
  if (market === "us" && rebound && !rebound.pending) body.append(usDrawdown(rebound));
  const cards = div("strategy-cards" + (market === "kr" ? "" : " is-single"));
  cards.append(reboundCard(rebound));
  if (market === "kr") cards.append(crashCard(crash));
  body.append(cards);
  return body;
}

const strategyMarkets = [["kr", "한국"], ["us", "미국"]];
// Every screen and the markets it has, so one still waiting for data stays selectable.
const strategyList = { "하락장": ["kr", "us"] };

function strategyMarket(item) { return item.market_key ?? "kr"; }

function strategyChoices(label, choices) {
  const picker = div("strategy-picker");
  picker.setAttribute("role", "group");
  picker.setAttribute("aria-label", label);
  for (const [name, pressed, choose] of choices) picker.append(button(name, choose, { "aria-pressed": String(pressed) }));
  return picker;
}

function strategyPage() {
  const node = div("section analysis-page compact-workspace dashboard-workspace strategy-workspace");
  node.append(el("h1", title.strategy, { class: "workspace-heading" }));
  const strategies = catalog.strategies ?? [];
  // The choice is "<strategy name>:<market>".
  const [savedName, savedMarket] = (views.strategy.chosen ?? "").split(":");
  const name = Object.hasOwn(strategyList, savedName) ? savedName : Object.keys(strategyList)[0];
  const markets = strategyList[name];
  const market = markets.includes(savedMarket) ? savedMarket : markets[0];
  const of = id => strategies.find(item => item.id === id && strategyMarket(item) === market);
  const rebound = of(market === "us" ? "bear-rebound-us" : "bear-rebound");
  const crash = market === "kr" ? of("crash-buy") : undefined;
  const asOf = [rebound, crash].map(item => item?.as_of).filter(Boolean).sort()[0];
  const bar = div("dash-bar");
  bar.append(
    strategyChoices("전략 고르기", Object.keys(strategyList).map(item => [item, item === name,
      () => openView("strategy", { chosen: item + ":" + market })])),
    strategyChoices("시장 고르기", strategyMarkets.filter(([key]) => markets.includes(key)).map(([key, label]) =>
      [label, key === market, () => openView("strategy", { chosen: name + ":" + key })])),
  );
  if (asOf) bar.append(el("span", asOf + " 종가 기준"));
  node.append(bar, strategyBody(market, rebound, crash));
  return node;
}

function runtimeStatus() {
  const node = div("section analysis-page compact-workspace dashboard-workspace status-workspace");
  node.append(el("h1", title.status, { class: "workspace-heading" }));
  const jobs = Object.entries(catalog.status).map(([key, status]) => ({ key, status, state: jobState(key, status) }));
  const count = name => jobs.filter(job => job.state[0] === name).length;
  const bar = div("dash-bar");
  bar.append(el("strong", "스냅샷 게시 " + (catalog.as_of || "—").replace("T", " ").slice(0, 16)),
    dashInfo("수집 기준일(시장 거래일)과 스냅샷 게시 시각은 서로 다릅니다. 상태는 저장소에 기록된 수집 결과와 게시 시각을 비교한 값이며, 기록이 없는 항목은 확인 불가로 표시합니다."));
  const kpis = div("dash-kpis");
  kpis.append(statusKpi("전체 수집 작업", jobs.length, "저장된 수집 기록이 있는 작업"),
    statusKpi("정상 수집", count("ok"), "오류 없이 정기 일정에 맞게 갱신됨"),
    statusKpi("확인 필요", jobs.length - count("ok"), "오류 " + count("error") + " · 갱신 지연 " + count("late") + " · 확인 불가 " + count("unknown")));
  node.append(bar, kpis);

  const card = dashCard("수집 상태", "정기 수집 일정은 한국 시간(KST)입니다.");
  const wrap = div("dash-table-wrap");
  const table = el("table", null, { class: "dash-table status-jobs" });
  table.append(dashHead(["수집 대상", "정기 수집 일정", "최근 수집 기준일", "수집 상태"]));
  const body = el("tbody");
  const rank = { error: 0, late: 1, unknown: 2, ok: 3 };
  for (const job of [...jobs].sort((a, b) => rank[a.state[0]] - rank[b.state[0]])) {
    const [name, schedule] = collectionJobs[job.key] || [job.key, "확인 불가"];
    const tr = el("tr");
    const badge = el("span", job.state[1], { class: "status-badge status-" + job.state[0] });
    if (job.state[0] === "error") badge.title = "오류 " + number(job.status.error_count) + "건";
    tr.append(el("td", name), el("td", schedule), el("td", jobBaseDate(job.status) ? date(jobBaseDate(job.status)) : "확인 불가"), el("td"));
    tr.children[3].append(badge);
    body.append(tr);
  }
  if (!jobs.length) {
    const empty = el("tr");
    empty.append(el("td", "저장된 수집 기록이 없습니다.", { colspan: "4" }));
    body.append(empty);
  }
  table.append(body);
  wrap.append(table);
  card.append(wrap);
  node.append(card, coverageTable());

  const details = el("details", null, { class: "card status-details" });
  details.append(el("summary", "상세 정보 · 수집 작업별 현황, 오류 기록, 데이터 출처"));
  const metrics = div("metrics");
  const labels = { operating_assets: "운영 분석 자산", operating_stage_ready: "운영 Stage 판정 가능",
    us_operating_stocks: "미국 운영 주식", us_research_rows: "미국 연구 목록",
    us_research_histories: "미국 연구 차트", us_research_stage_comparable: "미국 연구 Stage 비교",
    japan_research_histories: "일본 ETF 연구 차트",
    china_hk_research_histories: "중국·홍콩 연구 차트", china_hk_research_stage_ready: "중국·홍콩 연구 Stage 가능" };
  if (Object.hasOwn(catalog.coverage, "japan_stock_research_rows")) Object.assign(labels, {
    japan_stock_research_rows: "일본 종목 연구 목록", japan_stock_research_histories: "일본 종목 연구 차트",
    japan_stock_research_stage_ready: "일본 종목 연구 Stage 가능",
  });
  for (const [key, caption] of Object.entries(labels)) metrics.append(metric(caption, number(catalog.coverage[key])));
  details.append(metrics);
  const table2 = el("table", null, { class: "dash-table status-jobs" });
  table2.append(dashHead(["수집 작업", "갱신 시각", "요청", "성공", "오류", "보존"]));
  const body2 = el("tbody");
  const errorLines = [];
  for (const job of jobs) {
    const { status } = job;
    const tr = el("tr");
    tr.append(el("td", (collectionJobs[job.key] || [job.key])[0]),
      el("td", kstStamp(status)),
      ...[status.requested_symbols, status.successful_symbols ?? status.fresh_data_symbol_count, status.error_count,
        status.symbols_preserved_from_previous_snapshot?.length].map(value => el("td", number(value), { class: "dash-num" })));
    body2.append(tr);
    for (const item of status.error_log || []) errorLines.push((collectionJobs[job.key] || [job.key])[0] + " · " + item.symbol + " · " + item.error);
    if (!status.error_log?.length && status.failed_symbols?.length) {
      errorLines.push((collectionJobs[job.key] || [job.key])[0] + " · 실패 " + status.failed_symbols.join(", "));
    }
    if (status.missing_symbols?.length) errorLines.push((collectionJobs[job.key] || [job.key])[0] + " · 누락 " + status.missing_symbols.join(", "));
  }
  table2.append(body2);
  const jobWrap = div("dash-table-wrap");
  jobWrap.append(table2);
  details.append(el("h2", "수집 작업별 현황"), jobWrap, el("h2", "상세 오류 기록"));
  if (errorLines.length) {
    const list = el("ul", null, { class: "status-errors" });
    for (const line of errorLines) list.append(el("li", line));
    details.append(list);
  } else details.append(el("p", "저장된 오류 기록이 없습니다.", { class: "muted" }));
  details.append(el("h2", "데이터 출처"),
    el("p", "스냅샷 " + catalog.as_of + " · GitHub " + catalog.source_commit),
    el("p", catalog.sources.nasdaq ? "Nasdaq 승인 분류 파일 · " + catalog.sources.nasdaq : "Nasdaq 승인 분류 자료 연결 대기"),
    el("p", catalog.sources.china_retained ? "중국·홍콩 저장 이력 유지 · 최신 갱신 미확인"
      : catalog.sources.china_hong_kong ? "중국·홍콩 비공개 스냅샷 연결됨" : "중국·홍콩 현지 가격 연결 대기"));
  for (const note of catalog.sources.china_notes) details.append(el("p", note, { class: "muted" }));
  node.append(details);
  return node;
}

function sourceRows() {
  // 전체: every Stage-menu asset with a saved chart, without any candidate requirement (MTT can search all stocks).
  if (active === "stage2" && views.stage2.candidateMode === "all") return catalog.rows.filter(row =>
    category(row) !== "pension" && row.price_available === true);
  if (active === "stage2" && views.stage2.candidateMode === "study") return catalog.rows.filter(row =>
    (row.scope === "operating" || row.stage2_research_comparable
      || (row.scope === "japan-research" && row.asset_type_norm === "research_sector_etf")
      || (row.scope === "china-research" && row.stage_ready))
    && !row.data_stale && !row.benchmark_data_stale && row.price_available
    && row.study_status === "candidate" && numeric(row.study_breakout_price) && numeric(row.study_breakout_gap_pct));
  if (active === "stage2") return catalog.rows.filter(row =>
    (row.scope === "operating" || row.stage2_research_comparable)
    && !row.data_stale && (views.stage2.candidateMode === "watch"
      ? watchStages.includes(row.stage_label) && row.price_available && !row.benchmark_data_stale
        && row.breakout_watch_status === "watch" && numeric(row.breakout_price) && numeric(row.breakout_gap_pct)
      : advancing(row.stage_label) && (row.stage2_candidate ?? legacyStages2.includes(row.stage_label))));
  if (active === "pension") return catalog.rows.filter(row => row.scope === "pension");
  // Ended listings leave every current list; a starred one stays readable in the favorites menu.
  if (active === "favorites") return [...catalog.rows, ...(catalog.ended_listings ?? [])].filter(row => favorites.has(row.id));
  if (active === "search") return catalog.rows;
  if (active === "markets") return catalog.rows.filter(isMarketMenuAsset);
  return catalog.rows.filter(row => category(row) === active);
}

function options(rows, field) {
  return [...new Set(rows.map(row => row[field]).filter(Boolean))].sort().map(value => [value, value]);
}

function sectorOptions(rows) {
  const captions = new Map();
  for (const row of rows) {
    if (!row.sector) continue;
    if (!captions.has(row.sector)) captions.set(row.sector, new Set());
    captions.get(row.sector).add(sectorCaption(row, active, false));
  }
  return [...captions.keys()].sort().map(value => [value, [...captions.get(value)].sort().join(" / ")]);
}

function inMarket(row, market, view = active) {
  if (market === mappedUs) return row.market === us && (row.scope === "operating" || row.stage2_research_comparable);
  return row.market === market || (view === "sectors" && market === hkLarge &&
    row.scope === "china-research" && row.exchange === "HKS");
}

function relativeStrength(row) {
  const wide = active === "sectors" && views.sectors.market === hkLarge &&
    row.scope === "china-research" && row.exchange === "HKS";
  return wide ? row.hk_wide_rs_26w_pct : row.market_rs_26w_pct;
}

function mainlandSectorSeries(rows, candidates) {
  const preferred = new Map();
  const listing = row => ["China", "중국 본토"].includes(row.market) && ["SHS", "SZS"].includes(row.exchange)
    ? row.exchange + ":" + row.symbol : null;
  const priority = row => (row.price_available ? (row.data_stale ? 2 : 4) : 0)
    + Number(row.scope === "china-research");
  for (const row of candidates) {
    const key = listing(row);
    if (!key) continue;
    const existing = preferred.get(key);
    if (!existing || priority(row) > priority(existing)) preferred.set(key, row);
  }
  const bank = preferred.get("SHS:512800");
  return rows.filter(row => {
    const key = listing(row);
    if (key === "SHS:512700" && bank?.price_available) return false;
    return !key || preferred.get(key) === row;
  });
}

// Hong Kong sector funds use the HK-listed scopes; HSCI stocks use one Hong Kong market.
const hongKongMarkets = new Set([hkLarge, "홍콩 상장 중국기업", "홍콩"]);
function sameStockMarket(item, row) {
  return item.market === row.market || (hongKongMarkets.has(item.market) && hongKongMarkets.has(row.market));
}

function matchesSectorBenchmark(row, symbol) {
  return [row.sector_benchmark, row.proposed_sector_benchmark, row.suggested_sector_benchmark]
    .includes(symbol) || Boolean(row.theme_etfs?.includes(symbol));
}

// Theme ETF holdings can span several countries (global index ETFs): then list them across all markets.
function linkedStockMarket(row) {
  const linked = catalog.rows.filter(item => category(item) === "stocks" && matchesSectorBenchmark(item, row.symbol));
  const exact = linked.find(item => sameStockMarket(item, row)) ?? linked[0];
  if (!exact) return { exact: null, market: row.market };
  const markets = new Set(linked.map(item => hongKongMarkets.has(item.market) ? "홍콩" : item.market));
  return { exact, market: markets.size === 1 ? exact.market : "" };
}

// A stock's industry is its mapped benchmark, not any theme ETF that happens to hold it.
function linkedSectorChart(stock) {
  const localMainland = ["SHS", "SZS"].includes(stock.exchange);
  for (const [symbol, provisional] of [[stock.sector_benchmark, false],
    [stock.proposed_sector_benchmark, true], [stock.suggested_sector_benchmark, true]]) {
    if (!symbol) continue;
    const matching = catalog.rows.filter(row => category(row) === "sectors" && row.symbol === symbol
      && row.price_available && (localMainland
        ? ["China", "중국 본토"].includes(row.market) && ["SHS", "SZS"].includes(row.exchange)
        : sameStockMarket(row, stock)));
    const available = mainlandSectorSeries(matching, matching);
    const sector = available.find(row => !row.data_stale && sameStockMarket(row, stock))
      ?? available.find(row => !row.data_stale) ?? available[0];
    if (sector) return { sector, provisional };
  }
  return null;
}

function constituentNote(symbol) {
  const entry = catalog.etf_constituents?.[symbol];
  if (!entry) return null;
  return `구성 종목 ${entry.holdings}개 중 ${entry.linked}개 연결 · 편입 비중 ${entry.linked_weight_pct}% · ${entry.as_of} 기준`;
}

function setCandidateMode(state, mode) {
  if (state.candidateMode === mode) return;
  state.candidateMode = mode;
  state.stage = "";
  state.order = "ret26_pct";
  state.ascending = false;
  state.chosen = null;
  state.page = state.listPage = 0;
  state.scroll = [0, 0];
}

// Phones fold the filters behind one button that names what is applied; wider screens hide the button (theme.css).
let filtersOpen = false;
function filterToggle(panel) {
  const applied = [...panel.querySelectorAll("select.is-set")].map(input => input.selectedOptions[0].textContent)
    .concat([...panel.querySelectorAll(".candidate-checks input:checked")].map(input => input.parentElement.textContent));
  const control = button(null, () => { filtersOpen = !filtersOpen; show(); }, { class: "filter-toggle" });
  const show = () => {
    control.textContent = filtersOpen ? "접기" : applied.length ? applied[0] + (applied.length > 1 ? " +" + (applied.length - 1) : "") : "필터";
    control.setAttribute("aria-expanded", String(filtersOpen));
    control.classList.toggle("is-set", !filtersOpen && applied.length > 0);
    panel.classList.toggle("filters-open", filtersOpen);
  };
  show();
  return control;
}

function listViewControls(current, onChange) {
  const group = el("div", null, { class: "list-view-controls", role: "group", "aria-label": "보기 방식" });
  for (const [mode, label] of Object.entries(listModes)) {
    const control = button(null, () => {
      if (mode === current) return;
      onChange(mode);
      main.querySelector('.list-view-controls [aria-pressed="true"]')?.focus({ preventScroll: true });
    }, { "aria-label": label, "aria-pressed": String(mode === current), title: label });
    const icon = el("span", null, { class: "view-icon view-icon-" + mode, "aria-hidden": "true" });
    for (let i = 0; i < (mode === "list" ? 3 : 9); i++) icon.append(el("span"));
    control.append(icon);
    group.append(control);
  }
  return group;
}

function isNewEntry(row, mode) {
  // Study candidates use the base-aware field; older snapshots without it keep the stored flag.
  if (mode === "study" && row.study_entry !== undefined) return row.study_entry === "new" && !row.data_stale;
  const field = mode === "watch" ? "breakout_watch_new_entry"
    : mode === "study" ? "study_new_entry" : "stage2_new_entry";
  return row[field] === true && !row.data_stale;
}

// A study base that was a candidate before, dropped out of the previous completed week and qualified again.
function isReentry(row, mode) {
  return mode === "study" && row.study_entry === "reentry" && !row.data_stale;
}

// MTT result of the row's latest completed daily bar; an older result (the MTT step has not run yet) is pending.
function mttResult(row) {
  if (category(row) !== "stocks") return null;
  const result = row.mtt;
  if (!result) return { s: "pending", r: "missing", f: [], x: [] };
  if (result.d && row.last_daily_date && result.d !== date(row.last_daily_date)) {
    return { s: "pending", r: "outdated", d: result.d, f: [], x: [] };
  }
  return result;
}

function mttMatches(row, level) {
  const status = mttResult(row)?.s;
  return level === "formal" ? status === "formal" : status === "formal" || status === "relaxed";
}

// The owner's choice wins; until one is made the RS condition is on for study candidates only.
function rsHigh13On() {
  return views.stage2.rsHigh13 ?? views.stage2.candidateMode === "study";
}

// 13-week RS Line high of the latest completed weekly bar (computed with the MTT step, docs/mtt.md). Unknown
// (short history, stale or outdated result, no benchmark) and non-stock rows never match.
function rsHigh13Matches(row) {
  const result = mttResult(row);
  return result?.rh?.h === true && (!result.d || !row.last_daily_date || result.d === date(row.last_daily_date));
}

const ratioPct = (value, base) => numeric(value) && numeric(base) && base > 0 ? (value / base * 100).toFixed(2) + "%" : "—";

// MTT verdict beside the Stage label (screener, stocks only). Relaxed results name only the conditions
// that pass on the relaxed threshold alone; values and pending causes are in the hover text.
function mttBadge(row) {
  const result = mttResult(row);
  if (!result) return [];
  const badge = el("strong", mttBadges[result.s] || mttBadges.pending, { class: "mtt-badge mtt-" + (mttBadges[result.s] ? result.s : "pending") });
  badge.title = result.s === "pending" ? "MTT 판정 보류 · " + (mttPending[result.r] || mttPending.missing)
    : { formal: "MTT 정식 기준 충족", relaxed: "MTT 완화 기준 충족", none: "MTT 기준 미충족" }[result.s];
  if (result.s !== "relaxed") return [badge];
  const formal = Array.isArray(result.f) ? result.f : [];
  const values = result.v || {};
  const relaxed = [];
  if (formal[1] === false) relaxed.push(["정배열", "150일선 " + number(values.sma150) + " · 200일선 " + number(values.sma200)
    + " (200일선 대비 " + ratioPct(values.sma150, values.sma200) + ", 완화 기준 97% 이상)"]);
  if (formal[2] === false) relaxed.push(["200일선 상승", "200일선 1개월 변화 " + pct(values.sma200_1m_pct) + " (완화 기준 -1% 이상)"]);
  if (!relaxed.length) return [badge];
  const note = el("small", "완화: " + relaxed.map(([label]) => label).join("·"), { class: "mtt-relaxed-items" });
  note.title = relaxed.map(([, detail]) => detail).join("\n");
  return [badge, note];
}

function listPage() {
  const state = views[active];
  const isStage2 = active === "stage2";
  const isWatch = isStage2 && state.candidateMode === "watch";
  const isStudy = isStage2 && state.candidateMode === "study";
  const isAll = isStage2 && state.candidateMode === "all";
  const setupPrices = isWatch || isStudy;
  const rows = sourceRows().filter(row => !isStage2 || !state.assetGroup || category(row) === state.assetGroup);
  const isMarket = active === "markets";
  const isSector = active === "sectors";
  const isStock = active === "stocks";
  const isPension = active === "pension";
  const isFavorites = active === "favorites";
  const isSearch = active === "search";
  const compactWorkspace = isStage2 || isMarket || isSector || isStock || isPension || isFavorites || isSearch;
  const marketOnly = isStage2 && state.assetGroup === "markets";
  if ((isStage2 || isFavorites) && state.market && !rows.some(row => row.market === state.market)) state.market = "";
  const marketRows = state.market ? rows.filter(row => inMarket(row, state.market)) : rows;
  if (isStage2 && (marketOnly || !marketRows.some(row => row.sector === state.sector))) state.sector = "";
  const query = state.query.trim().toLocaleLowerCase();
  const inScope = row => (!state.market || inMarket(row, state.market))
    && (!state.sector || (isFavorites ? category(row) : row.sector) === state.sector)
    && (!state.route || matchesSectorBenchmark(row, state.route))
    && (!isPension || !state.limit || String(row.pension_limit) === state.limit)
    && (active !== "search" || !state.scope || row.scope === state.scope)
    && (!state.stage || (isStage2 && !isStudy && !isAll ? normalizedStage(row.stage_label) : row.stage_label) === state.stage)
    && (!isStage2 || !state.mtt || mttMatches(row, state.mtt))
    && (!isStage2 || !rsHigh13On() || rsHigh13Matches(row))
    && (!state.fresh || isNewEntry(row, isStage2 ? state.candidateMode : "confirmed"))
    && (isStage2 || !state.favorite || favorites.has(row.id));
  const filtered = rows.filter(row => inScope(row)
    && (!query || [row.symbol, row.name, assetName(row), tableAssetName(row), row.sector, row.sub_industry, row.industry, row.native_industry,
      sectorCaption(row), isSector ? sectorCaption(row, "search") : null]
      .some(value => typeof value === "string" && value.toLocaleLowerCase().includes(query))));
  if (isFavorites) ensureLevels(rows);
  const matches = sorted(isSector ? mainlandSectorSeries(filtered, query || state.favorite ? filtered : marketRows) : filtered,
    state.order, state.ascending);
  const node = div("section analysis-page");
  if (!isSearch) node.append(heading(title[active]));
  const filterBox = compactWorkspace ? div("candidate-filter-panel") : node;
  if (compactWorkspace) {
    node.classList.add("compact-workspace", active + "-workspace");
    node.firstElementChild?.classList.add("workspace-heading");
  }
  const filter = div("filters");
  const update = (key, value, resetPage = true) => {
    rememberTable();
    state[key] = value;
    if (resetPage) {
      state.page = 0;
      state.listPage = 0;
      state.scroll[1] = 0;
    }
    saveViewPreferences();
    render();
    if (key === "market" || key === "sector" || key === "assetGroup") locationState(true);
  };
  if (isMarket) {
    const global = div("global-markets");
    for (const [symbol, name] of [["ACWI", "전세계"], ["URTH", "선진국"], ["IEMG", "신흥국"]]) {
      const row = rows.find(item => item.symbol === symbol && item.market_menu_group === "글로벌 시장");
      const quote = div("global-quote");
      const pick = button(name, () => {
        state.display = "list";
        state.market = "";
        state.sector = "";
        state.query = "";
        state.stage = "";
        state.fresh = false;
        state.favorite = false;
        selectAsset(row);
      }, { "aria-pressed": String(state.chosen === row?.id) });
      pick.disabled = !row;
      const values = div("global-quote-values");
      const stage = el("small");
      stage.append(stageTag(row?.stage_label || "—"));
      values.append(el("strong", symbol), stage,
        el("strong", pct(row?.ret26_pct), { class: tone(row?.ret26_pct),
          title: "26주 수익률" }));
      quote.append(pick, values);
      global.append(quote);
    }
    node.append(global);
  }
  if (compactWorkspace) node.append(filterBox);
  const placeholder = isPension ? "ETF명·종목코드 검색" : isStage2 || isFavorites ? "이름·티커 검색" : isMarket ? "국가·원자재·티커 검색"
    : active === "sectors" ? "업종명·티커 검색" : "종목명·심볼 검색";
  const search = el("form", null, { role: "search" });
  const textSearch = el("input", null, { type: "search", value: state.query, placeholder,
    "aria-label": isStage2 || isFavorites ? placeholder : "이 목록에서 검색" });
  search.addEventListener("submit", event => {
    event.preventDefault();
    if (search.isConnected && state.query !== textSearch.value) update("query", textSearch.value);
  });
  textSearch.addEventListener("search", () => {
    if (textSearch.isConnected && !textSearch.value && state.query) update("query", "");
  });
  search.append(textSearch);
  // Autocomplete previews follow the menu's rows and applied filters; choosing keeps the menu and shows the chart.
  attachSearchPreview(search, textSearch, { id: "list-search-results", rows: () => rows.filter(inScope), choose: row => {
    state.query = textSearch.value;
    saveViewPreferences();
    selectAsset(row);
  } });
  const market = options(rows, "market").map(([key]) => [key,
    active === "stocks" && key === us ? "미국 · 전체 가격 차트"
      : isSector && key === "중국 본토" ? "중국"
        : isSector && key === "China" ? "중국(해외 상장 포함)" : marketCaption(key, active)]);
  if (active === "stocks" && rows.some(row => row.market === us && row.stage2_research_comparable)) {
    market.push([mappedUs, "미국 · 매핑 완료"]);
  }
  if (active === "sectors" && rows.some(row => row.scope === "china-research" && row.exchange === "HKS")
      && !market.some(([key]) => key === hkLarge)) market.push([hkLarge, hkLarge]);
  const allowedGroups = isFavorites ? [["markets", "국가·원자재"], ["sectors", "업종"], ["stocks", "종목"], ["pension", "연금 ETF"]]
    : isMarket || isPension ? options(marketRows, "sector") : sectorOptions(marketRows);
  filter.append(search);
  if (isStage2) {
    filter.append(select("탐색 유형", state.candidateMode, candidateModes, mode => {
      setCandidateMode(state, mode);
      saveViewPreferences();
      render();
      locationState();
      main.querySelector('select[aria-label="탐색 유형"]')?.focus({ preventScroll: true });
    }, false));
    filter.append(select("자산 유형", state.assetGroup, candidateGroups, value => update("assetGroup", value), false));
  }
  filter.append(select("국가 / 시장", state.market, [["", compactWorkspace ? "전체 국가·시장" : "전체"], ...market], value => {
    state.sector = "";
    state.route = null;
    state.sectorRoute = false;
    update("market", value);
  }, !compactWorkspace));
  if (!marketOnly && (isFavorites || isMarket || active === "sectors" || active === "stocks" || isStage2 || isPension)) {
    filter.append(select(isFavorites ? "자산군" : isMarket ? "그룹" : "업종", state.sector,
      [["", isStage2 || isSector || isStock || isPension ? "전체 업종" : isMarket ? "전체 그룹" : isFavorites ? "전체 자산군" : "전체"], ...allowedGroups], value => {
        state.route = null;
        state.sectorRoute = false;
        update("sector", value);
      }, !compactWorkspace));
  }
  if (active === "search") filter.append(select("분석 범위", state.scope,
    [["", "전체 범위"], ...options(rows, "scope").map(([key]) => [key, scopes[key]])], value => update("scope", value), false));
  if (isStage2 && !setupPrices && !isAll) {
    filter.append(select("Stage", state.stage, [["", "Stage 2 전체"], ...stages2.map(stage => [stage, stage])],
      value => update("stage", value), false));
  } else filter.append(select("Stage", state.stage, [["", compactWorkspace ? "전체 Stage" : "전체"], ...options(rows, "stage_label")],
    value => update("stage", value), !compactWorkspace));
  if (isStage2) {
    filter.append(select("MTT", state.mtt, mttLevels, value => {
      update("mtt", value);
      locationState(true);
    }, false));
  }
  if (isPension) {
    filter.append(select("연금 투자한도", state.limit, [["", "전체 한도"], ["70", "70%"], ["100", "100%"]],
      value => update("limit", value), false));
  }
  if (!isFavorites) {
    const checks = compactWorkspace ? div("candidate-checks") : filter;
    checks.append(check(isPension ? "신규 진입만" : "신규", state.fresh, value => update("fresh", value)));
    if (isStage2) {
      const rs = check("RS", rsHigh13On(), value => {
        update("rsHigh13", value);
        locationState(true);
      });
      rs.title = rsHighHint;
      rs.firstElementChild.setAttribute("aria-description", rsHighHint);
      checks.append(rs);
    }
    // The screener has no favorites-only filter (favorites keep their own menu and the star).
    if (!isStage2) checks.append(check(["markets", "sectors", "stocks"].includes(active) ? "관심" : "관심 목록만", state.favorite, value => update("favorite", value)));
    if (compactWorkspace) filter.append(checks);
  }
  filterBox.append(filter);

  const modes = compactWorkspace
    ? listViewControls(state.display, mode => update("display", mode, false))
    : div("controls segmented");
  if (compactWorkspace) {
    if (isSector && state.countryRoute) {
      filterBox.append(button("← 국가 목록", () => openView("markets"), { class: "sector-back" }));
    }
    const note = isStock && state.route ? constituentNote(state.route) : null;
    if (note) {
      const links = div("stock-route");
      links.append(el("span", note, { class: "route-note" }));
      filterBox.append(links);
    }
  } else {
    for (const [mode, label] of Object.entries(listModes)) {
      modes.append(button(label, () => update("display", mode, false), { "aria-pressed": String(mode === state.display) }));
    }
  }
  if (compactWorkspace) filterBox.append(filterToggle(filterBox));
  filterBox.append(modes);
  if (!matches.length) {
    node.append(notice(isFavorites && !favorites.size ? "조건에 해당하는 자산이 없습니다. 다른 메뉴에서 ☆를 눌러 관심종목을 추가하세요." : "조건에 해당하는 자산이 없습니다."));
    const held = isStage2 || isStock ? heldWeekNote(state.market) : "";
    if (held) node.append(notice(held));
    return node;
  }
  const pageSize = 100;
  const paginated = !isMarket && matches.length > pageSize;
  const selectedIndex = matches.findIndex(row => row.id === state.chosen);
  const listPageCount = Math.ceil(matches.length / pageSize);
  state.listPage = selectedIndex >= 0 && paginated ? Math.floor(selectedIndex / pageSize)
    : Math.min(state.listPage, listPageCount - 1);
  const visible = paginated ? matches.slice(state.listPage * pageSize, (state.listPage + 1) * pageSize) : matches;
  const linkedAlternative = isSector && selectedIndex < 0 ? filtered.find(row => row.id === state.chosen) : null;
  const chosen = selectedIndex >= 0 ? matches[selectedIndex] : linkedAlternative || visible[0];
  if (state.display === "grid") {
    const end = Math.ceil(matches.length / 9);
    state.page = Math.max(0, Math.min(state.page, end - 1));
    const grid = div("grid");
    for (const row of matches.slice(state.page * 9, (state.page + 1) * 9)) grid.append(chartCard(row, state, true));
    node.append(grid);
    if (end > 1) addPager(compactWorkspace ? node : modes, state.page, end, delta => {
      state.page += delta;
      render();
    }, compactWorkspace);
  } else {
    const pagerTarget = compactWorkspace ? div("candidate-list-panel") : modes;
    if (paginated) {
      const move = delta => {
        state.listPage += delta;
        state.chosen = matches[state.listPage * pageSize].id;
        state.scroll[1] = 0;
        locationState(true);
        render();
      };
      addPager(pagerTarget, state.listPage, listPageCount, move, compactWorkspace);
    }
    const split = div("split split-" + active + (setupPrices ? " split-breakout-watch" : ""));
    const list = isMarket ? marketLists(matches, chosen.id, state) : makeTable(visible, chosen.id, selectAsset, state);
    if (compactWorkspace) {
      const table = list.querySelector("table");
      table.style.setProperty("--extra-columns", Math.max(0, table.tHead.rows[0].cells.length - (isFavorites ? 5 : isStock || isPension || isSearch ? 4 : 5)));
      pagerTarget.prepend(list);
    }
    split.append(compactWorkspace ? pagerTarget : list, chartCard(chosen, state));
    node.append(split);
    if (active === "stocks" || active === "stage2") node.append(el("p",
      number(matches.length) + "개 · 저장 가격 " + date(catalog.latest_daily), { class: "data-range" }));
    if (isFavorites) node.append(el("p", "ATR·피벗까지·위험은 종목별 최신 완료 일봉 종가 기준 (장중 가격 미사용) · 저장 가격 "
      + date(catalog.latest_daily), { class: "data-range" }));
  }
  return node;
}

function addPager(parent, page, count, move, compact = false) {
  const controls = div(compact ? "pager compact-pager" : "pager");
  const previous = button(compact ? "‹" : "이전", () => move(-1), { "aria-label": compact ? "이전 페이지" : "이전" });
  const next = button(compact ? "›" : "다음", () => move(1), { "aria-label": compact ? "다음 페이지" : "다음" });
  previous.disabled = page === 0;
  next.disabled = page === count - 1;
  controls.append(previous, el("span", (page + 1) + " / " + count), next);
  parent.append(controls);
}

function marketLists(rows, chosen, state) {
  const items = rows.filter(row => marketGroup(row) !== "글로벌 시장");
  const list = makeTable(items, chosen, selectAsset, state);
  const body = list.querySelector("tbody");
  const grouped = new Map();
  for (const tr of [...body.rows]) {
    const row = items[tr.sectionRowIndex];
    const key = marketGroup(row);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(tr);
  }
  for (const group of ["국가", "원자재", "가상자산"]) {
    if (!grouped.has(group)) continue;
    const divider = el("tr", null, { class: "group-row" });
    divider.append(el("th", group, { colspan: String(list.querySelector("thead tr").cells.length) }));
    body.append(divider, ...grouped.get(group));
  }
  return list;
}

function marketGroup(row) {
  return isHongKongIndex(row) ? "국가" : row.market_menu_group || (row.asset_type_norm === "crypto_asset" ? "가상자산" : "원자재");
}

function saveViewPreferences() {
  try {
    localStorage.setItem("radar-sites-view-preferences", JSON.stringify(Object.fromEntries(Object.entries(views)
      .map(([key, { display, period, scale, chartScales, candidateMode }]) =>
        [key, { display, period, scale, chartScales, ...(key === "stage2" && { candidateMode }) }]))));
  } catch {
    // The current view continues to work when browser storage is unavailable.
  }
}

function controls(state, assetId = null, rsRow = null) {
  const node = div("controls chart-controls");
  const periods = div("joined-control");
  periods.setAttribute("role", "group");
  periods.setAttribute("aria-label", "차트 주기");
  const update = control => {
    const chart = control.closest(".chart");
    const index = chart ? [...main.querySelectorAll(".chart")].indexOf(chart) : -1;
    rememberTable();
    saveViewPreferences();
    render();
    const panel = index < 0 ? main : main.querySelectorAll(".chart")[index];
    const label = control.getAttribute("aria-label");
    panel?.querySelector(`.chart-controls button[aria-label="${label}"]`)?.focus({ preventScroll: true });
  };
  for (const [period, label, description] of [["daily", "일", "일봉"], ["weekly", "주", "주봉"]]) {
    periods.append(button(label, event => {
      if (state.period === period) return;
      state.period = period;
      update(event.currentTarget);
    }, { title: description, "aria-label": description, "aria-pressed": String(state.period === period) }));
  }
  const log = button(null, event => {
    const scale = currentScale(state, assetId) === "log" ? "linear" : "log";
    if (assetId) state.chartScales[assetId] = scale;
    else state.scale = scale;
    update(event.currentTarget);
  }, { class: "log-switch", role: "switch", "aria-label": "로그",
    "aria-checked": String(currentScale(state, assetId) === "log") });
  log.append(el("span", null, { class: "switch-track", "aria-hidden": "true" }), el("span", "로그"));
  node.append(periods, log);
  if (rsRow) {
    const rs = button(null, event => {
      rsOverlay = !rsOverlay;
      try {
        localStorage.setItem("radar-sites-rs-overlay", rsOverlay ? "on" : "off");
      } catch {
        // The current view continues to work when browser storage is unavailable.
      }
      update(event.currentTarget);
    }, { class: "log-switch rs-switch", role: "switch", "aria-label": "RS", title: "시장지수 대비 RS Line 중첩",
      "aria-checked": String(rsOverlay) });
    rs.append(el("span", null, { class: "switch-track", "aria-hidden": "true" }), el("span", "RS"));
    node.append(rs);
  }
  node.append(maMenu(state.period));
  return node;
}

// "MA ▾": checkboxes for the current period; the menu stays open while the charts redraw in place.
function maMenu(period) {
  const wrap = div("ma-menu");
  const toggle = button("MA ▾", () => {
    const open = wrap.classList.toggle("open");
    toggle.setAttribute("aria-expanded", String(open));
  }, { class: "ma-toggle", "aria-haspopup": "true", "aria-expanded": "false" });
  const list = div("ma-list");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "이동평균선 MA");
  for (const [size, color] of maOptions[period]) {
    const unit = period === "weekly" ? "주" : "일";
    const box = el("input", null, { type: "checkbox", "data-ma": String(size), "aria-label": size + unit });
    box.checked = maSelection[period].includes(size);
    box.addEventListener("change", () => {
      const chosen = new Set(maSelection[period]);
      if (box.checked) chosen.add(size);
      else chosen.delete(size);
      maSelection[period] = maOptions[period].map(([item]) => item).filter(item => chosen.has(item));
      try {
        localStorage.setItem("radar-sites-ma-selection", JSON.stringify(maSelection));
      } catch {
        // The current view continues to work when browser storage is unavailable.
      }
      for (const other of main.querySelectorAll(`.ma-menu input[data-ma="${size}"]`)) other.checked = box.checked;
      for (const redraw of [...maRedraws]) redraw();
    });
    const swatch = el("span", null, { class: "ma-swatch", "aria-hidden": "true" });
    swatch.style.background = color;
    const label = el("label", null, { class: "ma-item" });
    label.append(box, el("span", size + unit), swatch);
    list.append(label);
  }
  wrap.append(toggle, list);
  return wrap;
}
document.addEventListener("click", event => {
  for (const wrap of document.querySelectorAll(".ma-menu.open")) {
    if (wrap.contains(event.target)) continue;
    wrap.classList.remove("open");
    wrap.querySelector(".ma-toggle")?.setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  for (const wrap of document.querySelectorAll(".ma-menu.open")) {
    wrap.classList.remove("open");
    wrap.querySelector(".ma-toggle")?.setAttribute("aria-expanded", "false");
  }
});

function currentScale(state, assetId = null) {
  return (assetId ? state.chartScales[assetId] : state.scale) || "log";
}

function getHistory(row) {
  if (!cache.has(row.id)) {
    const snapshotId = ["china-research", "china-stock-research"].includes(row.scope) && catalog.sources.china_retained
      ? catalog.sources.china_retained.id : catalog.snapshot_id;
    const query = new URLSearchParams({ id: row.id, snapshot: snapshotId });
    cache.set(row.id, get("/api/history?" + query).catch(error => {
      cache.delete(row.id);
      throw error;
    }));
  }
  return cache.get(row.id);
}

// Benchmark symbol of a listing's RS Line, or null when it has none (no substitute is chosen).
function rsBenchmarkSymbol(row) {
  const exchange = String(row.id).split("/")[1]?.split(":")[0];
  if (category(row) === "stocks") return Object.hasOwn(rsBenchmarks, exchange) ? rsBenchmarks[exchange] : null;
  if (category(row) !== "sectors") return null;
  if (usExchanges.has(exchange)) return Object.hasOwn(rsSectorUsMarkets, row.market) ? rsSectorUsMarkets[row.market] : null;
  return Object.hasOwn(rsSectorExchanges, exchange) ? rsSectorExchanges[exchange] : null;
}

// Individual stocks and sector ETFs of the supported markets get the RS Line (never market ETFs, crypto or pension ETFs).
function rsEligible(row) {
  const scope = String(row.id).split("/")[0];
  return row.price_available === true && scope !== "pension" && rsBenchmarkSymbol(row) !== null
    && rsBenchmarkSymbol(row) !== row.symbol;
}

// Catalog row of the benchmark that already has saved prices in the listing's currency (operating rows first).
function rsBenchmarkRow(row) {
  const symbol = rsBenchmarkSymbol(row);
  const matches = catalog.rows.filter(item => item.symbol === symbol && item.price_available === true
    && category(item) !== "stocks" && (!row.currency || !item.currency || item.currency === row.currency));
  return { symbol, row: matches.find(item => item.scope === "operating") ?? matches[0] ?? null };
}

const dayMs = 86400000;
const isoDay = time => new Date(time).toISOString().slice(0, 10);

// RS Line per chart bar, indexed to 100 one year before the latest completed session:
// (stock close / benchmark close) / (the same ratio on the base session) x 100, in local currency. The base
// session is the latest common session one year back (the previous common session when that day is closed).
// The base does not depend on the visible range. Null where either price is missing (never interpolated);
// weekly bars use the week's last trading day, weeks older than the saved daily history the two weekly closes.
// Fewer than one year of common history returns a note instead of values, except for a verified new listing
// (row.rs_listing_date, data/us_new_listings.json) less than a year old: its first trading day is the base.
function rsLine(bars, period, own, bench, listingDate = null) {
  const price = bar => numeric(bar?.[4]) && bar[4] > 0 ? bar[4] : null;
  const benchmarkDaily = new Map((bench.daily || []).map(bar => [bar[0], price(bar)]));
  const common = (own.daily || []).filter(bar => price(bar) !== null && benchmarkDaily.get(bar[0]))
    .map(bar => [bar[0], price(bar) / benchmarkDaily.get(bar[0])]);
  if (!common.length) return { note: rsInsufficient };
  const target = new Date(Date.parse(common.at(-1)[0]));
  target.setUTCFullYear(target.getUTCFullYear() - 1);
  const targetDay = target.toISOString().slice(0, 10);
  // Under a year since a verified listing: both closes of the listing day are required and nothing may precede it.
  const listed = Boolean(listingDate) && targetDay < listingDate
    && own.daily[0][0] === listingDate && common[0][0] === listingDate;
  const base = listed ? common[0] : common.findLast(([day]) => day <= targetDay);
  // A history that starts after the base day, or only reaches it across a long gap, cannot be indexed.
  if (!base || (!listed && Date.parse(targetDay) - Date.parse(base[0]) > 10 * dayMs)) return { note: rsInsufficient };
  return { base: base[0], listed, values: rsLineValues(bars, period, own, bench).map(value => value === null ? null : value / base[1] * 100) };
}

// Plain ratios per bar (see rsLine).
function rsLineValues(bars, period, own, bench) {
  const close = bar => numeric(bar?.[4]) && bar[4] > 0 ? bar[4] : null;
  const ratio = (value, base) => value !== null && base !== null && base !== undefined ? value / base : null;
  const benchDaily = new Map((bench.daily || []).map(bar => [bar[0], close(bar)]));
  if (period !== "weekly") return bars.map(bar => ratio(close(bar), benchDaily.get(bar[0])));
  const benchWeekly = new Map((bench.weekly || []).map(bar => [bar[0], close(bar)]));
  const daily = own.daily || [];
  let pointer = 0;
  return bars.map(bar => {
    const end = bar[0];
    if (!daily.length || daily[0][0] > end) return ratio(close(bar), benchWeekly.get(end));
    const start = isoDay(Date.parse(end) - 6 * dayMs);
    while (pointer < daily.length && daily[pointer][0] <= end) pointer++;
    const last = daily[pointer - 1];
    if (!last || last[0] < start) return null;
    return ratio(close(last), benchDaily.get(last[0]) ?? null);
  });
}

const capUnits = {
  KRW: ["원", "KRW"], JPY: ["엔", "JPY"], CNY: ["위안", "CNY"], HKD: ["HKD", "HKD"],
};
const usExchanges = new Set(["NAS", "NYS", "AMS"]);

// Local-currency market cap text: US uses M/B/T, other markets use 억/조.
function capAmount(value, currency) {
  if (currency === "USD") {
    const [divisor, suffix] = value >= 1e12 ? [1e12, "T"] : value >= 1e9 ? [1e9, "B"] : [1e6, "M"];
    return "$" + new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })
      .format(value / divisor) + suffix;
  }
  const unit = capUnits[currency];
  if (!unit) return null;
  const number = (amount, digits) => new Intl.NumberFormat("ko", { maximumFractionDigits: digits }).format(amount);
  const text = value >= 1e12 ? number(value / 1e12, 1) + "조"
    : value >= 1e8 ? number(value / 1e8, value >= 1e10 ? 0 : 1) + "억"
    : number(value, 0);
  return text + " " + unit[0];
}

// Only individual stocks show a market cap. A value without a known currency stays unconfirmed.
// The collection date is when KIS was queried; KIS gives no market-cap as-of date.
function marketCapParts(row) {
  if (category(row) !== "stocks") return { amount: null, title: "" };
  const currency = row.currency || (row.market === "United States" || usExchanges.has(row.exchange) ? "USD" : "");
  const local = numeric(row.market_cap_local) && row.market_cap_local > 0 ? row.market_cap_local
    : currency === "USD" && numeric(row.market_cap_usd) && row.market_cap_usd > 0 ? row.market_cap_usd : null;
  const amount = local === null ? null : capAmount(local, currency);
  if (amount === null) return { amount: null, title: "" };
  const usd = currency !== "USD" && numeric(row.market_cap_usd) && row.market_cap_usd > 0
    ? "달러 환산 약 " + capAmount(row.market_cap_usd, "USD") : "";
  const kis = numeric(row.market_cap_local) && row.market_cap_local > 0 && row.market_cap_source === "kis";
  const origin = kis
    ? "출처 KIS · 수집일 " + String(row.market_cap_collected_at || "").slice(0, 10)
      + " · 해당 상장 주식 종류 기준 · 시가총액 기준일 " + (row.market_cap_asof || "미확인")
    : "";
  return { amount, title: [origin, usd].filter(Boolean).join("\n") };
}

function marketCapLabel(row) {
  if (category(row) !== "stocks") return null;
  const cap = marketCapParts(row);
  return cap.amount === null ? { text: "시가총액 미확인", title: "" } : { text: "시가총액 " + cap.amount, title: cap.title };
}

function chartCard(row, state, compact = false, shared = null, picker = null) {
  const node = div("card chart" + (compact ? " grid-card" : ""));
  const head = div("chart-title");
  const marketAsset = category(row) === "markets";
  const label = row.scope === "pension" ? assetName(row) : marketAsset ? assetName(row) : row.symbol;
  const marketLabel = active === "sectors" && row.market === "중국 본토" ? "중국" : marketCaption(row.market);
  const detailFields = row.scope === "pension"
    ? [row.pension_country, row.pension_sector, row.pension_limit ? "한도 " + row.pension_limit + "%" : "한도 미확인"]
    : marketAsset ? [displayTicker(row), row.name] : [row.name, marketLabel, row.sector];
  const fields = [...new Set(detailFields.filter(value => value && value !== label))];
  const stage = row.stage_label || "판정 보류";
  const heading = div("asset-heading");
  heading.title = [label, ...fields, stage].join(" · ");
  heading.append(el("h2", label));
  for (const field of fields) heading.append(el("span", field));
  heading.append(el("strong", stage, { class: "stage-tag", "data-stage": stageTone(stage) }));
  if (active === "stage2" && !shared && isReentry(row, views.stage2.candidateMode)) {
    heading.append(el("strong", "재진입", { class: "reentry-entry" }));
    heading.title += " · 재진입";
  }
  if (active === "stage2" && !shared) heading.append(...mttBadge(row));
  head.append(favoriteButton(row));
  if (picker) head.append(picker);
  head.append(heading);
  if (marketAsset && (row.asset_type_norm === "market_etf" || isHongKongIndex(row))) {
    head.append(button(wideLabel("업종 보기", " →"), () => {
      const market = isHongKongIndex(row) ? hkLarge : row.market;
      const hasMarket = catalog.rows.some(item => category(item) === "sectors" && inMarket(item, market, "sectors"));
      openView("sectors", { market: hasMarket ? market : "", sector: "", stage: "", query: "",
        chosen: null, display: "list", page: 0, listPage: 0, scroll: [0, 0], countryRoute: true });
    }, { class: "drilldown" }));
  }
  if (category(row) === "sectors") {
    head.append(button(wideLabel("종목 보기", " →"), () => {
      const { exact, market } = linkedStockMarket(row);
      openView("stocks", { market, route: exact ? row.symbol : null, sectorRoute: !exact,
        sector: exact ? "" : row.sector ?? "", query: "", stage: "", scope: "", favorite: false, fresh: false,
        chosen: null, page: 0, listPage: 0, scroll: [0, 0] });
    }, { class: "drilldown" }));
  }
  if (category(row) === "stocks") {
    const link = linkedSectorChart(row);
    if (link) {
      const { sector, provisional } = link;
      const caption = sectorCaption(sector, "sectors") || assetName(sector);
      const tooltip = provisional ? caption + " · 업종 연결 미확정" : caption;
      head.append(button("업종 보기", () => {
        const market = hongKongMarkets.has(sector.market) && inMarket(sector, hkLarge, "sectors")
          ? hkLarge : sector.market;
        openView("sectors", { market, sector: "", stage: "", query: "", route: null, favorite: false,
          fresh: false, chosen: sector.id, display: "list", page: 0, listPage: 0, scroll: [0, 0],
          countryRoute: false });
      }, { class: "drilldown", title: tooltip }));
    }
  }
  node.append(head);
  if (!shared) {
    const tools = controls(state, row.id, rsEligible(row) ? row : null);
    if (!compact) {
      const actions = div("chart-actions");
      const drilldown = head.querySelector(".drilldown");
      if (drilldown) actions.append(drilldown);
      actions.append(button(wideLabel("+ 비교", "에 추가"), () => {
        comparison[comparison[0] && comparison[0] !== row.id ? 1 : 0] = row.id;
        openView("compare");
      }, { class: "compare-action", "aria-label": "비교에 추가" }));
      tools.append(actions);
    }
    node.append(tools);
  }
  const footer = div("chart-footer");
  const benchmark = active === "sectors" && views.sectors.market === hkLarge && row.exchange === "HKS"
    ? "02800" : row.market_benchmark;
  const details = ["기준일 " + date(row.last_daily_date)];
  const showStudy = active === "stage2" && views.stage2.candidateMode === "study";
  const breakout = showStudy ? (row.study_breakout_price ?? null)
    : row.breakout_watch_status === "watch" && !row.data_stale && numeric(row.breakout_price)
    ? row.breakout_price : null;
  const breakoutLabel = breakout === null ? "" : "예상 돌파 가격 " + breakoutPrice(breakout, row.currency);
  if (breakoutLabel) details.push(breakoutLabel);
  // Favorites daily charts mark the pivot and structural stop: dashed for automatic candidates, solid once confirmed.
  const levels = active === "favorites" && !shared ? levelView(row) : null;
  const levelLines = [];
  if (levels && !levels.recheck && state.period === "daily") {
    const dash = levels.saved ? [] : [6, 4];
    const kind = levels.saved ? "확정" : "자동 후보";
    if (numeric(levels.pivot)) levelLines.push({ price: levels.pivot, color: "#0f766e", dash, label: "피벗" });
    if (numeric(levels.stop)) levelLines.push({ price: levels.stop, color: "#c2410c", dash, label: "손절" });
    if (levelLines.length) {
      details.push(levelLines.map(line => line.label + " " + levelPriceText(row, line.price)).join(" · ") + " (" + kind + ")");
    }
  }
  if (showStudy && row.study_peak_date) footer.title = "이전 고점 주 " + date(row.study_peak_date);
  if (active === "markets" && isHongKongIndex(row) && (numeric(row.ret26_pct) || numeric(row.ret1y_pct))) {
    details.push("수익률 HKD 기준");
  }
  if (row.listing_status) {
    details.push("기존 상장 거래 종료 " + date(row.listing_end_date)
      + (row.listing_successor ? " · 관련 종목 " + row.listing_successor.split(":").at(-1) : ""));
  } else if (row.listing_transfer_pending) {
    details.push("거래소 이전 · 새 거래소 시세 확인 전까지 판정·알림 보류");
  } else if (row.data_stale) details.push("이전 가격 · 최신 거래일 미반영");
  if (isNewEntry(row, active === "stage2" ? views.stage2.candidateMode : "confirmed")) details.push("신규 진입");
  if (row.stage2_rs_new_qualification && !row.data_stale) details.push("RS 조건 신규 충족");
  if (row.benchmark_data_stale || row.benchmark_data_missing) details.push("비교 기준 데이터 확인 필요");
  if (category(row) === "sectors" && (row.scope === "japan-research" || row.scope === "china-research") && benchmark) {
    details.push("시장 대비 26주 (" + benchmark + ") " + pct(relativeStrength(row)));
  }
  const cap = marketCapLabel(row);
  if (cap) {
    footer.classList.add("with-cap");
    const capNode = el("span", cap.text, { class: "chart-cap" });
    if (cap.title) capNode.title = cap.title;
    footer.append(el("span", details.join(" · "), { class: "chart-footer-text" }), capNode);
  } else footer.textContent = details.join(" · ");
  if (!row.price_available) {
    node.append(notice("저장된 차트 이력이 없습니다."), footer);
    return node;
  }
  const canvas = el("canvas", null, { role: "img",
    "aria-label": [row.symbol + " 가격과 거래량", breakoutLabel,
      ...levelLines.map(line => line.label + " " + levelPriceText(row, line.price))].filter(Boolean).join(" · "), tabindex: "0" });
  const readout = el("p", "차트를 불러오는 중입니다.", { class: "readout" });
  node.append(canvas, readout, footer);
  const requestGeneration = generation;
  const wantsRs = !shared && rsOverlay && rsEligible(row);
  const history = shared ? null : getHistory(row);
  const priceResult = shared || history.then(series => ({ [row.id]: series[state.period] }));
  const rsBench = wantsRs ? rsBenchmarkRow(row) : null;
  // The benchmark history is read only while the RS switch is on and is shared through the history cache.
  const rsResult = !wantsRs ? null : !rsBench.row ? Promise.resolve({ note: "RS Line 비교 지수 " + rsBench.symbol + " 가격 없음" })
    : Promise.all([history, getHistory(rsBench.row)])
      .then(([own, bench]) => ({ own, bench, symbol: rsBench.symbol }))
      .catch(() => ({ note: "RS Line을 불러오지 못했습니다" }));
  Promise.all([priceResult, rsResult]).then(([result, rsData]) => {
    if (requestGeneration !== generation || !canvas.isConnected) return;
    const bars = result[row.id];
    if (!bars?.length) {
      canvas.remove();
      readout.textContent = "선택한 주기의 차트 이력이 없습니다.";
      return;
    }
    const line = !rsData || rsData.note ? rsData : rsLine(bars, state.period, rsData.own, rsData.bench,
      category(row) === "stocks" ? row.rs_listing_date : null);
    const rs = !rsData ? null : line.note ? { values: null, note: line.note }
      : { values: line.values, base: line.base, symbol: rsData.symbol,
        listing: line.listed ? { kind: rsListingKinds[row.rs_listing_kind] ?? "신규 상장", source: row.rs_listing_source,
          grade: row.rs_listing_grade === "official" ? "공식 발표" : "공개 IPO 목록(공식 확인 전)" } : null };
    plot(canvas, readout, bars, currentScale(state, shared ? null : row.id), state.period, result.axis, breakout, rs, levelLines);
  }).catch(error => {
    if (requestGeneration === generation) readout.textContent = error.message;
  });
  return node;
}

function movingAverage(values, size) {
  let total = 0;
  let count = 0;
  return values.map((value, index) => {
    if (numeric(value)) { total += value; count++; }
    const removed = values[index - size];
    if (numeric(removed)) { total -= removed; count--; }
    return count === size ? total / size : null;
  });
}

// Readable price ticks: choose round prices (1/2/5 x 10^n) first, then map them to coordinates.
function priceTicks(low, high, scale, pixels, minGap = 18) {
  if (!(low > 0) || !(high > 0)) return { values: [], digits: 2 };
  if (low >= high) return { values: [low], digits: 2 };
  const toUnit = value => scale === "log" ? Math.log(value) : value;
  const position = value => (toUnit(value) - toUnit(low)) / (toUnit(high) - toUnit(low)) * pixels;
  const maxCount = Math.max(2, Math.floor(pixels / 22));
  if (scale === "log" && high / low >= 10) {
    // Wide log range: decades first (1), then 5, then 2 times a power of ten.
    const rank = { 1: 0, 5: 1, 2: 2 };
    const wide = [];
    for (let power = Math.floor(Math.log10(low)); power <= Math.ceil(Math.log10(high)); power++) {
      for (const base of [1, 2, 5]) {
        const value = Number((base * 10 ** power).toPrecision(12));
        if (value >= low * (1 - 1e-9) && value <= high * (1 + 1e-9)) wide.push({ value, rank: rank[base] });
      }
    }
    const chosen = [];
    for (const item of wide.sort((x, y) => x.rank - y.rank || x.value - y.value)) {
      if (chosen.every(other => Math.abs(position(item.value) - position(other.value)) >= minGap)) chosen.push(item);
    }
    const values = chosen.map(item => item.value).sort((x, y) => x - y);
    if (values.length) return { values, digits: Math.max(0, -Math.floor(Math.log10(values[0]) + 1e-9)) };
  }
  const exponent = Math.floor(Math.log10(high - low)) - 2;
  let step = null;
  for (let power = exponent; power <= exponent + 6 && step === null; power++) {
    for (const base of [1, 2, 5]) {
      const candidate = base * 10 ** power;
      const count = Math.floor(high / candidate + 1e-9) - Math.ceil(low / candidate - 1e-9) + 1;
      if (count <= maxCount) { step = candidate; break; }
    }
  }
  step ??= 10 ** (exponent + 6);
  const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const first = Math.ceil(low / step - 1e-9), last = Math.floor(high / step + 1e-9);
  const candidates = [];
  for (let k = first; k <= last; k++) candidates.push({ k, value: Number((k * step).toPrecision(12)) });
  // Rounder prices (fewer significant digits) win when labels would overlap.
  const significant = value => Number(value.toPrecision(12)).toString().replace(/^0\.0*|\./g, "").replace(/0+$/, "").length;
  const ranked = [...candidates].sort((x, y) => significant(x.value) - significant(y.value) || x.value - y.value);
  const kept = [];
  for (const item of ranked) {
    if (kept.every(other => Math.abs(position(item.value) - position(other.value)) >= minGap)) kept.push(item);
  }
  const values = kept.map(item => item.value).sort((x, y) => x - y);
  return { values, digits };
}

function formatPrice(value, digits) {
  return new Intl.NumberFormat("ko", { maximumFractionDigits: Math.min(10, Math.max(0, digits)) }).format(value);
}

function breakoutPrice(value, currency) {
  if (!numeric(value)) return "—";
  const label = new Intl.NumberFormat("ko", { maximumFractionDigits: value < 1 ? 8 : 4 }).format(value);
  return currency ? label + " " + currency : label;
}

// Charts are always drawn in the light design (white surface), whatever the device or browser dark setting.
const LIGHT_CHART_PALETTE = Object.freeze({ rs: "#000000", text: "#59616b" });
function chartPalette() {
  return LIGHT_CHART_PALETTE;
}

function plot(canvas, output, rows, scale, period, axis, breakout, rs = null, levelLines = []) {
  const weekly = period === "weekly";
  const volumeAverage = movingAverage(rows.map(bar => bar[5]), weekly ? 10 : 50);
  // Simple averages over the whole saved history (not the visible range); the saved 30-week value is kept for 30주.
  const averageCache = new Map();
  const averageOf = size => {
    if (!averageCache.has(size)) {
      averageCache.set(size, weekly && size === 30 ? rows.map(bar => bar[6]) : movingAverage(rows.map(bar => bar[4]), size));
    }
    return averageCache.get(size);
  };
  const chosenAverages = () => maOptions[period].filter(([size]) => maSelection[period].includes(size))
    .map(([size, color]) => ({ size, color, values: averageOf(size) }));
  const indexFor = new Map(rows.map((bar, index) => [bar, index]));
  axis ??= chartAxis([rows], period);
  const day = axis.coordinate;
  const coordinates = rows.map(day);
  const rowsByDay = weekly ? null : new Map(rows.map((row, index) => [coordinates[index], row]));
  let drag = null;
  let resize = null;
  let redraw = null;
  let priceAxisWidth = 52;
  const rsValues = rs?.values ?? null;
  let cursorY = null;
  const context = canvas.getContext("2d");
  // The right axis is as wide as its widest label over the whole series, so panning never moves the plot.
  const rsFinite = rsValues ? rsValues.filter(value => value !== null) : [];
  let rsInset = 0;
  if (rsFinite.length) {
    context.font = "11px system-ui";
    const [low, high] = [Math.min(...rsFinite), Math.max(...rsFinite)];
    const ticks = priceTicks(low, high, "linear", 200);
    const widest = Math.max(...[...ticks.values, low, high].map(value => context.measureText(formatPrice(value, ticks.digits)).width));
    rsInset = Math.max(28, Math.min(64, Math.ceil(widest) + 6));
  }
  if (rsValues) {
    const baseAt = rows.findIndex(bar => bar[0] === rs.base);
    canvas.dataset.rsBase = rs.base;
    if (rs.listing) {
      // The basis stays out of the value line: tooltip and accessibility text, or a tap on touch screens.
      const basis = "RS 기준 상장일 " + rs.base + " 종가=100 · " + rs.listing.kind + " · " + rs.listing.grade;
      output.title = basis + " · " + rs.listing.source;
      output.tabIndex = 0;
      canvas.setAttribute("aria-description", output.title);
      output.addEventListener("click", () => { output.textContent = basis; });
    }
    if (baseAt >= 0) canvas.dataset.rsBaseValue = String(rsValues[baseAt]);
  }
  function renderPlot() {
    if (!canvas.isConnected) {
      resize?.disconnect();
      maRedraws.delete(redraw);
      axis.listeners.delete(renderPlot);
      axis.insets?.delete(renderPlot);
      return;
    }
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (width < 80 || height < 80) return;
    const palette = chartPalette();
    const ratio = devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    context.scale(ratio, ratio);
    const right = width - 12 - rsInset, top = 8, bottom = height * .74;
    const range = axis.range;
    const cursor = weekly || (axis.cursor >= range[0] && axis.cursor <= range[1]) ? axis.cursor : null;
    const span = range[1] - range[0] || (weekly ? 86400000 : 1);
    const data = rows.filter((row, index) => coordinates[index] >= range[0] && coordinates[index] <= range[1]);
    const averages = chosenAverages();
    const values = data.flatMap(bar => [bar[2], bar[3], ...averages.map(item => item.values[indexFor.get(bar)])]).filter(value => numeric(value) && value > 0);
    const xAt = coordinate => priceAxisWidth + 3 + (coordinate - range[0]) / span * (right - priceAxisWidth - 6);
    const x = bar => xAt(day(bar));
    function drawDatesAndCursor() {
      const first = weekly ? range[0] : Math.ceil(range[0]);
      const last = weekly ? range[0] + span : Math.floor(range[1]);
      const limit = width < 470 ? 2 : 5;
      const count = weekly ? limit : Math.min(limit, last - first + 1);
      const dateLabel = new Intl.DateTimeFormat("ko", { timeZone: "UTC", month: "short", year: "2-digit" });
      context.fillStyle = palette.text;
      context.font = "11px system-ui";
      context.textAlign = "center";
      for (let tick = 0; tick < count; tick++) {
        const fraction = count === 1 ? 0 : tick / (count - 1);
        const coordinate = first + (last - first) * fraction;
        const position = weekly ? priceAxisWidth + fraction * (right - priceAxisWidth) : xAt(Math.round(coordinate));
        const date = weekly ? coordinate : axis.dates[Math.round(coordinate)];
        context.fillText(dateLabel.format(new Date(date)), Math.max(34, Math.min(width - 34, position)), height - 5);
      }
      context.textAlign = "left";
      if (cursor === null) return;
      context.strokeStyle = "rgba(101, 116, 139, .45)";
      context.setLineDash([3, 3]);
      context.beginPath();
      const marker = xAt(cursor);
      context.moveTo(marker, top);
      context.lineTo(marker, height - 18);
      context.stroke();
      context.setLineDash([]);
    }
    const missingPrice = "선택한 날짜 범위의 가격이 없습니다.";
    const missingDay = () => axis.dates[cursor] + " · 거래 데이터 없음";
    if (!values.length) {
      priceAxisWidth = axis.inset ?? 52;
      axis.insets?.set(renderPlot, 52);
      if (!weekly) drawDatesAndCursor();
      output.textContent = !weekly && cursor !== null ? missingDay() : missingPrice;
      return;
    }
    if (breakout > 0) values.push(breakout);
    for (const line of levelLines) values.push(line.price);
    const transform = scale === "log" ? Math.log : value => value;
    const min = transform(Math.min(...values)), max = transform(Math.max(...values));
    const y = value => bottom - (transform(value) - min) / (max - min || 1) * (bottom - top);
    const priceLow = Math.min(...values), priceHigh = Math.max(...values);
    const tick = priceTicks(priceLow, priceHigh, scale, bottom - top);
    const labels = tick.values.map(value => formatPrice(value, tick.digits));
    context.font = "11px system-ui";
    const preferredInset = Math.max(width < 470 ? 44 : 52, Math.min(width * .4, Math.ceil(Math.max(
      ...labels.map(label => context.measureText(label).width),
    )) + 8));
    axis.insets?.set(renderPlot, preferredInset);
    priceAxisWidth = axis.inset ?? preferredInset;
    const left = priceAxisWidth;
    const volumeBase = height - 22;
    const maxVolume = Math.max(...data.flatMap(bar => [bar[5] ?? 0, volumeAverage[indexFor.get(bar)] ?? 0]), 1);
    const volumeY = value => volumeBase - value / maxVolume * (volumeBase - bottom - 18);
    const slots = weekly ? data.length : span + 1;
    const candle = Math.max(1, Math.min(9, (right - left) / slots * .65));
    context.fillStyle = palette.text;
    context.save();
    context.strokeStyle = "#eef1f3";
    context.lineWidth = 1;
    for (const value of tick.values) {
      context.beginPath();
      context.moveTo(left, y(value));
      context.lineTo(right, y(value));
      context.stroke();
    }
    context.restore();
    for (const [i, label] of labels.entries()) context.fillText(label, 2, y(tick.values[i]) + 4, left - 5);
    const [up, down] = ["#0f7a4f", "#c2373f"];
    canvas.dataset.candleUp = up;
    canvas.dataset.candleDown = down;
    for (const bar of data) {
      const at = x(bar), open = y(bar[1]), close = y(bar[4]);
      context.strokeStyle = context.fillStyle = bar[4] >= bar[1] ? up : down;
      context.beginPath();
      context.moveTo(at, y(bar[2]));
      context.lineTo(at, y(bar[3]));
      context.stroke();
      context.fillRect(at - candle / 2, Math.min(open, close), candle, Math.max(1, Math.abs(close - open)));
      const volume = bar[5] || 0;
      context.globalAlpha = .78;
      context.fillRect(at - candle / 2, volumeY(volume), candle, volumeBase - volumeY(volume));
      context.globalAlpha = 1;
    }
    // Right axis: RS Line only, linear and fitted to the visible values whatever the price scale;
    // no reference lines. Missing days break the line.
    function drawRs() {
      const visible = data.map(bar => rsValues[indexFor.get(bar)]).filter(value => value !== null);
      if (!visible.length) { delete canvas.dataset.rsLatest; return; }
      let low = Math.min(...visible), high = Math.max(...visible);
      if (low === high) { low *= .99; high *= 1.01; }
      const toY = value => bottom - (value - low) / (high - low) * (bottom - top);
      canvas.dataset.rsLatest = String(visible.at(-1));
      context.save();
      context.lineWidth = 1.5;
      context.strokeStyle = palette.rs;
      context.lineJoin = "round";
      context.beginPath();
      let begun = false;
      for (const bar of data) {
        const value = rsValues[indexFor.get(bar)];
        if (value === null) { begun = false; continue; }
        context[begun ? "lineTo" : "moveTo"](x(bar), toY(value));
        begun = true;
      }
      context.stroke();
      context.restore();
      const ticks = priceTicks(low, high, "linear", bottom - top);
      context.fillStyle = palette.rs;
      context.font = "11px system-ui";
      context.textAlign = "left";
      for (const value of ticks.values) context.fillText(formatPrice(value, ticks.digits), right + 5, toY(value) + 4, rsInset - 6);
    }
    function drawAverage(values, color, toY) {
      context.strokeStyle = color;
      context.lineWidth = 1;
      context.beginPath();
      let begun = false;
      for (const bar of data) {
        const value = values[indexFor.get(bar)];
        if (!numeric(value) || value <= 0) continue;
        context[begun ? "lineTo" : "moveTo"](x(bar), toY(value));
        begun = true;
      }
      context.stroke();
    }
    for (const item of averages) drawAverage(item.values, item.color, y);
    drawAverage(volumeAverage, "#d97706", volumeY);
    if (rsFinite.length) drawRs();
    if (breakout > 0) {
      context.strokeStyle = "#1d5aac";
      context.setLineDash([5, 4]);
      context.beginPath();
      context.moveTo(left, y(breakout));
      context.lineTo(right, y(breakout));
      context.stroke();
      context.setLineDash([]);
    }
    for (const line of levelLines) {
      context.strokeStyle = line.color;
      context.lineWidth = 1.5;
      context.setLineDash(line.dash);
      context.beginPath();
      context.moveTo(left, y(line.price));
      context.lineTo(right, y(line.price));
      context.stroke();
      context.setLineDash([]);
      context.lineWidth = 1;
      context.fillStyle = line.color;
      context.font = "11px system-ui";
      context.fillText(line.label, left + 4, y(line.price) - 4);
    }
    context.fillStyle = palette.text;
    const compactVolume = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
    for (let step = 0; step <= 3; step++) {
      // Small charts label only the ends of the volume axis so the numbers do not overlap.
      if (height < 330 && step % 3) continue;
      const value = maxVolume * step / 3;
      context.fillText(compactVolume.format(value), 2, volumeY(value) + 3, left - 5);
    }
    drawDatesAndCursor();
    if (cursorY !== null && cursorY >= top && cursorY <= bottom) {
      const fraction = (bottom - cursorY) / (bottom - top);
      const price = scale === "log" ? Math.exp(min + fraction * (max - min)) : min + fraction * (max - min);
      context.strokeStyle = "rgba(101, 116, 139, .45)";
      context.lineWidth = 1;
      context.setLineDash([3, 3]);
      context.beginPath();
      context.moveTo(left, cursorY);
      context.lineTo(right, cursorY);
      context.stroke();
      context.setLineDash([]);
      const text = formatPrice(price, tick.digits + 1);
      const boxWidth = Math.min(left - 1, context.measureText(text).width + 6);
      context.fillStyle = "#485b76";
      context.fillRect(0, cursorY - 8, boxWidth, 16);
      context.fillStyle = "#fff";
      context.fillText(text, 3, cursorY + 4, boxWidth - 4);
    }
    let bar = data.at(-1);
    if (cursor !== null) {
      bar = weekly
        ? data.reduce((candidate, item) => Math.abs(day(item) - cursor) < Math.abs(day(candidate) - cursor) ? item : candidate)
        : rowsByDay.get(cursor);
      if (!bar) {
        output.textContent = missingDay();
        return;
      }
    }
    const index = indexFor.get(bar);
    const rsPoint = rsValues?.[index] ?? null;
    const rsText = !rs ? "" : !rsValues ? " · " + rs.note
      : " · RS Line " + (rsPoint === null ? "산출 없음" : new Intl.NumberFormat("ko", { maximumFractionDigits: 2 }).format(rsPoint));
    const previous = rows[index - 1]?.[4];
    const change = previous > 0 ? (bar[4] / previous - 1) * 100 : null;
    output.textContent = bar[0] + " · 시 " + number(bar[1]) + " · 고 " + number(bar[2]) + " · 저 " + number(bar[3]) +
      " · 종 " + number(bar[4]) + " (" + pct(change) + ") · 거래량 " + number(bar[5]) +
      averages.map(item => " · " + item.size + (weekly ? "주선 " : "일선 ") + number(item.values[index])).join("") +
      " · " + (weekly ? "10주" : "50일") + " 거래량 평균 " + number(volumeAverage[index]) + rsText;
  }
  const ratio = event => {
    const rect = canvas.getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - rect.left - priceAxisWidth - 3)
      / Math.max(1, rect.width - priceAxisWidth - 18 - rsInset)));
  };
  canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0 || event.pointerType === "touch") return;
    drag = { ratio: ratio(event), range: [...axis.range] };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", event => {
    cursorY = event.clientY - canvas.getBoundingClientRect().top;
    const position = ratio(event);
    if (drag) {
      const distance = (drag.ratio - position) * (drag.range[1] - drag.range[0]);
      axis.setRange(drag.range.map(time => time + distance));
    }
    const [start, end] = axis.range;
    const cursor = start + position * (end - start);
    axis.cursor = weekly ? cursor : Math.min(Math.floor(end), Math.max(Math.ceil(start), Math.round(cursor)));
    axis.refresh();
  });
  canvas.addEventListener("lostpointercapture", () => { drag = null; });
  canvas.addEventListener("pointerleave", () => { cursorY = null; axis.cursor = null; axis.refresh(); });
  canvas.addEventListener("wheel", event => {
    if (document.activeElement !== canvas) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? .8 : 1.25;
    const anchor = axis.range[0] + ratio(event) * (axis.range[1] - axis.range[0]);
    axis.setRange(axis.range.map(time => anchor + (time - anchor) * factor));
    axis.refresh();
  }, { passive: false });
  canvas.addEventListener("dblclick", () => { axis.reset(); axis.refresh(); });
  canvas.addEventListener("keydown", event => {
    if (event.key === "Home") axis.reset();
    else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
      const distance = (axis.range[1] - axis.range[0]) / 10 * (event.key === "ArrowLeft" ? -1 : 1);
      axis.setRange(axis.range.map(time => time + distance));
    } else return;
    event.preventDefault();
    axis.refresh();
  });
  axis.listeners.add(renderPlot);
  redraw = axis.insets ? () => axis.refresh() : renderPlot;
  maRedraws.add(redraw);
  resize = new ResizeObserver(redraw);
  resize.observe(canvas);
  redraw();
}

function chartAxis(series, period, comparison = false) {
  const weekly = period === "weekly";
  const dates = weekly ? null : [...new Set(series.flatMap(bars => bars.map(bar => bar[0])))].sort();
  const dayIndices = dates ? new Map(dates.map((date, index) => [date, index])) : null;
  const coordinate = weekly ? row => Date.parse(row[0]) : row => dayIndices.get(row[0]);
  const oldest = Math.min(...series.map(bars => coordinate(bars[0])));
  const start = Math.min(...series.map(bars => coordinate(bars.at(-150) ?? bars[0])));
  const end = Math.max(...series.map(bars => coordinate(bars.at(-1))));
  const bounds = [oldest, end];
  const initialRange = [start, end];
  const minSpan = weekly ? 86400000 * 5 : 5;
  const insets = !weekly && comparison ? new Map() : null;
  return {
    coordinate,
    dates,
    insets,
    inset: insets ? 52 : null,
    range: initialRange,
    cursor: null,
    listeners: new Set(),
    setRange([start, end]) {
      const span = end - start;
      if (span < minSpan) return;
      if (span >= bounds[1] - bounds[0]) {
        this.range = bounds;
        return;
      }
      const left = Math.min(bounds[1] - span, Math.max(bounds[0], start));
      this.range = [left, left + span];
    },
    reset() { this.range = initialRange; },
    refresh() {
      this.listeners.forEach(listener => listener());
      if (!insets) return;
      // Comparison charts need the same plot origin even when their price labels differ in width.
      const inset = Math.max(52, ...insets.values());
      if (inset === this.inset) return;
      this.inset = inset;
      this.listeners.forEach(listener => listener());
    },
  };
}

// Ticker/code match first, then prefix, then partial matches of the ticker or asset names (shared by both pickers).
function matchAssets(rows, query, limit = 8) {
  if (!query) return [];
  const tiers = [[], [], []];
  for (const row of rows) {
    const symbol = row.symbol.toLocaleLowerCase();
    const names = [row.name, assetName(row), row.display_name].map(value => value?.toLocaleLowerCase()).filter(Boolean);
    if (symbol === query) tiers[0].push(row);
    else if (symbol.startsWith(query) || names.some(value => value.startsWith(query))) tiers[1].push(row);
    else if (symbol.includes(query) || names.some(value => value.includes(query))) tiers[2].push(row);
  }
  return tiers.flat().slice(0, limit);
}

function comparisonPicker(available, index) {
  const label = index === 0 ? "상단 자산 검색" : "하단 자산 검색";
  const id = "compare-picker-" + index;
  const picker = div("compare-picker");
  const panel = div("compare-picker-panel");
  panel.id = id;
  panel.hidden = true;
  const input = el("input", null, { type: "search", role: "combobox", placeholder: "티커·자산 이름 검색",
    "aria-label": label, "aria-autocomplete": "list", "aria-controls": id + "-results", "aria-expanded": "false" });
  const list = el("div", null, { id: id + "-results", class: "compare-options", role: "listbox", "aria-label": "검색 결과" });
  const message = el("p", "티커나 자산 이름을 입력하세요.", { role: "status", class: "compare-picker-message" });
  panel.append(input, list, message);
  let matches = [], selected = 0;
  const open = button(null, () => {
    if (!panel.hidden) return close(true);
    panel.hidden = false;
    open.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-expanded", "true");
    input.focus({ preventScroll: true });
    input.select();
  }, { class: "compare-picker-toggle", "aria-label": label, title: label,
    "aria-controls": id, "aria-expanded": "false", "data-compare-slot": index });
  picker.append(open, panel);

  function close(restoreFocus) {
    panel.hidden = true;
    open.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-expanded", "false");
    if (restoreFocus) open.focus({ preventScroll: true });
  }

  function choose(row) {
    if (comparison[index] === row.id) return close(true);
    comparison[index] = row.id;
    locationState();
    render();
    main.querySelector(`[data-compare-slot="${index}"]`)?.focus({ preventScroll: true });
  }

  function highlight(index) {
    selected = index;
    const option = list.children[selected];
    for (const child of list.children) child.setAttribute("aria-selected", String(child === option));
    if (option) input.setAttribute("aria-activedescendant", option.id);
    else input.removeAttribute("aria-activedescendant");
    return option;
  }

  input.addEventListener("input", () => {
    const query = input.value.trim().toLocaleLowerCase();
    matches = matchAssets(available, query);
    list.replaceChildren(...matches.map((row, index) => {
      const option = button(row.symbol, () => choose(row), { id: id + "-option-" + index, role: "option", tabindex: "-1" });
      const name = [...new Set([assetName(row), row.name])].filter(value => value && value !== row.symbol).join(" · ");
      option.append(el("span", name), el("small", [marketCaption(row.market), showScope(row)].filter(Boolean).join(" · ")));
      return option;
    }));
    message.textContent = query ? (matches.length ? "" : "검색 결과가 없습니다.") : "티커나 자산 이름을 입력하세요.";
    highlight(0);
  });
  picker.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      close(true);
    } else if (event.target === input && matches.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      highlight(Math.max(0, Math.min(matches.length - 1, selected + step)))?.scrollIntoView({ block: "nearest" });
    } else if (event.target === input && event.key === "Enter" && matches[selected]) {
      event.preventDefault();
      choose(matches[selected]);
    }
  });
  picker.addEventListener("focusout", event => {
    if (!picker.contains(event.relatedTarget)) close(false);
  });
  return picker;
}

function comparisonPage() {
  const node = div("section compact-workspace compare-workspace");
  const state = views.compare;
  const available = sorted(catalog.rows.filter(row => row.price_available), "symbol");
  const page = heading(title.compare);
  page.classList.add("workspace-heading");
  node.append(page);
  if (!available.length) {
    node.append(notice("비교할 수 있는 차트가 없습니다."));
    return node;
  }
  for (const [index, symbol] of ["SPY", "QQQ"].entries()) {
    if (!available.some(row => row.id === comparison[index])) {
      comparison[index] = available.find(row => row.symbol === symbol)?.id || available[index]?.id || available[0].id;
    }
  }
  node.append(controls(state));
  const rows = comparison.map(id => available.find(row => row.id === id)).filter(Boolean);
  const shared = Promise.all(rows.map(row => getHistory(row))).then(histories => {
    const result = Object.fromEntries(rows.map((row, index) => [row.id, histories[index][state.period]]));
    const series = Object.values(result).filter(bars => bars.length);
    if (series.length) result.axis = chartAxis(series, state.period, true);
    return result;
  });
  const charts = div("compare");
  rows.forEach((row, index) => charts.append(chartCard(row, state, false, shared, comparisonPicker(available, index))));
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
    active === "compare" ? comparisonPage() :
    active === "strategy" ? strategyPage() : listPage();
  clearCellTooltip();
  main.replaceChildren(result);
  const [left, top] = views[active].scroll;
  currentTable()?.scrollTo(left, top);
  if (favoritesError) main.prepend(notice("관심종목 " + favoritesError));
}

nav.addEventListener("click", event => {
  const view = event.target.closest("button")?.dataset.view;
  if (view === "stocks") {
    // Left "종목" always lifts only the limits that a sector chart's "종목 보기" added (ETF-holdings route and
    // linked sector); the user's own sector, market, search and Stage filters stay.
    const stocks = views.stocks;
    openView(view, { route: null, sector: stocks.sectorRoute ? "" : stocks.sector, sectorRoute: false,
      chosen: null, page: 0, listPage: 0, scroll: [0, 0] });
  } else if (view) openView(view);
});
// Autocomplete preview shared by the top search box and each menu's list search box.
// `rows()` supplies the searchable rows at typing time; `choose(row)` opens the chosen asset.
function attachSearchPreview(form, input, { id, rows, choose }) {
  const list = el("div", null, { id, class: "search-preview", role: "listbox", "aria-label": "검색 미리보기", hidden: "" });
  input.setAttribute("aria-controls", id);
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("autocomplete", "off");
  form.classList.add("has-search-preview");
  form.append(list);
  let matches = [], selected = -1;

  function close() {
    list.hidden = true;
    matches = [];
    selected = -1;
    input.removeAttribute("aria-activedescendant");
  }

  function highlight(index) {
    selected = index;
    [...list.children].forEach((option, position) => option.setAttribute("aria-selected", String(position === index)));
    if (index >= 0) input.setAttribute("aria-activedescendant", list.children[index].id);
    else input.removeAttribute("aria-activedescendant");
  }

  function pick(row) {
    close();
    choose(row);
  }

  function show() {
    matches = catalog ? matchAssets(rows(), input.value.trim().toLocaleLowerCase()) : [];
    list.replaceChildren(...matches.map((row, index) => {
      const option = el("div", null, { id: id + "-option-" + index, role: "option", "aria-selected": "false", class: "search-preview-option" });
      option.append(el("b", row.symbol), el("span", assetName(row)), el("small", marketCaption(row.market)));
      // Keep focus in the input so typing (including Korean IME composition) is never interrupted.
      option.addEventListener("mousedown", event => event.preventDefault());
      option.addEventListener("click", () => pick(row));
      return option;
    }));
    highlight(-1);
    list.hidden = !matches.length;
  }

  input.addEventListener("input", () => {
    if (input.value.trim()) show();
    else close();
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape" && !list.hidden) {
      event.preventDefault();
      close();
    } else if (!list.hidden && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      highlight(event.key === "ArrowDown" ? Math.min(matches.length - 1, selected + 1) : Math.max(0, selected - 1));
      list.children[selected]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && !list.hidden && selected >= 0) {
      event.preventDefault();
      pick(matches[selected]);
    }
  });
  const outside = event => {
    if (!form.isConnected) document.removeEventListener("pointerdown", outside);
    else if (!form.contains(event.target)) close();
  };
  document.addEventListener("pointerdown", outside);
  form.addEventListener("submit", close, true);
  return { close };
}

const globalSearch = document.getElementById("global-search");
const globalInput = document.getElementById("search");
const globalPreview = attachSearchPreview(globalSearch, globalInput, { id: "global-search-results", rows: () => catalog.rows,
  choose: row => {
    globalInput.value = "";
    globalInput.blur();
    goTo(row);
  } });
globalSearch.addEventListener("submit", event => {
  event.preventDefault();
  globalPreview.close();
  openView("search", { query: globalInput.value, chosen: null, page: 0 });
});
window.addEventListener("popstate", () => {
  rememberTable();
  const url = new URL(location.href);
  active = Object.hasOwn(views, url.searchParams.get("view")) ? url.searchParams.get("view") : "overview";
  readLocation(url.searchParams);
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
  const [snapshot, saved] = await Promise.allSettled([get("/api/catalog"), get("/api/favorites"), loadSavedLevels()]);
  if (snapshot.status === "rejected") {
    const retry = button("다시 확인", load);
    const diagnostic = el("p", null, { class: "muted" });
    const page = div("section compact-workspace");
    page.append(heading("Global Stage Radar"), notice(snapshot.reason.message), diagnostic, retry);
    if (snapshot.reason.status === 503) page.append(initialSnapshotForm());
    main.replaceChildren(page);
    get("/api/runtime").then(result => {
      const status = available => available ? "정상" : "확인 실패";
      diagnostic.textContent = "Sites 실행 " + status(result.worker) + " · 외부 API " + status(result.external_http) +
        " · D1 " + status(result.d1) + " · R2 " + status(result.r2);
    }).catch(() => { diagnostic.textContent = "Sites 실행 상태를 확인할 수 없습니다."; });
    return;
  }
  if (snapshot.value.snapshot_id !== catalog?.snapshot_id) {
    cache.clear();
    autoLevels.clear();
    levelMemo.clear();
  }
  catalog = snapshot.value;
  showDates();
  if (saved.status === "fulfilled") favorites = new Set(saved.value);
  else favoritesError = saved.reason.message;
  render();
}
load();
registerSiteTools().catch(error => console.warn("Radar site tools unavailable:", error.message));
