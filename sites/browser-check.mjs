import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

// RS Line fixture: daily bars n = 0..399 end on 2026-01-23. The stock closes 101 + n and SPY closes (101 + n) * (1 + .002 n),
// so the ratio of bar n is 1 / (1 + .002 n). SPY has no close on 2025-01-23 (the base target day, so the base moves to
// 2025-01-22 = bar 33) and on 2026-01-14 and 2026-01-16 (benchmark gaps). ST002 has only 250 bars (under one year).
const rsBenchmarkSymbols = new Set(["SPY", "ACWI", "MCHI", "510300"]);
const benchmarkGaps = new Set(["2025-01-23", "2026-01-14", "2026-01-16"]);
const rsBaseBar = 33, latestBar = 399, latestDay = Date.UTC(2026, 0, 23);
const barOf = day => latestBar - Math.round((latestDay - Date.parse(day)) / 86400000);
const rsIndexAt = bar => 100 * (1 + .002 * rsBaseBar) / (1 + .002 * bar);
const rsText = bar => "RS Line " + new Intl.NumberFormat("ko", { maximumFractionDigits: 2 }).format(rsIndexAt(bar));
const { chromium } = createRequire(import.meta.url)("playwright");
// Watchlist level fixtures (docs/watchlist-levels.md): completed daily sessions ending 2026-01-23 from close waypoints,
// highs and lows 0.4% around the close. ST090 ends at 121.73 (the HNGE reference close); its automatic candidate is a
// handle the test then edits to the HNGE values. ST091 is a base without a handle (risk above 8%), ST092 is above its
// pivot, ST093 has no base (미형성) and ST094 has 20 sessions (ATR missing).
function levelSeries(points) {
  const closes = [];
  for (let leg = 1; leg < points.length; leg++) {
    const [fromAt, from] = points[leg - 1], [toAt, to] = points[leg];
    for (let at = fromAt + (leg === 1 ? 0 : 1); at <= toAt; at++) closes.push(from + (to - from) * (at - fromAt) / (toAt - fromAt));
  }
  return closes.map((close, index) => [new Date(Date.UTC(2026, 0, 23) - (closes.length - 1 - index) * 86400000).toISOString().slice(0, 10),
    close, close * 1.004, close * .996, close, 1000, close]);
}
const levelBars = {
  ST090: levelSeries([[0, 80], [60, 130], [90, 100], [120, 126], [128, 117], [140, 121.73]]),
  ST091: levelSeries([[0, 60], [60, 100], [90, 75], [120, 92], [128, 86], [140, 94]]),
  ST092: levelSeries([[0, 60], [60, 100], [90, 75], [120, 92], [128, 86], [140, 99], [145, 104]]),
  ST093: levelSeries([[0, 100], [200, 50]]),
  ST094: levelSeries([[0, 50], [19, 55]]),
};
const bundle = process.argv[2] ? resolve(process.argv[2]) : null;
const packagePath = process.argv[3];
const { default: worker } = await import(pathToFileURL(resolve("sites/dist/server/index.js")));
const fixture = bundle ? null : syntheticSnapshot();
const manifestBytes = bundle ? await readFile(resolve(bundle, "manifest.json")) : fixture.get("manifest.json");

// Individual stocks show a market cap at the bottom right of every chart; the footer never overlaps or clips.
async function assertChartCap(page, expected, tooltip = "") {
  const caps = page.locator(".chart-cap");
  await caps.first().waitFor();
  assert.deepEqual(await caps.allTextContents(), expected);
  if (tooltip) assert.equal(await caps.first().getAttribute("title"), tooltip);
  const boxes = await page.locator(".chart-footer.with-cap").evaluateAll(items => items.map(item => {
    const [text, cap] = [item.querySelector(".chart-footer-text"), item.querySelector(".chart-cap")];
    const [frame, left, right] = [item, text, cap].map(node => node.getBoundingClientRect());
    // A footer longer than its line scrolls inside itself, so the cap may sit past the visible edge only then.
    const scrolls = item.scrollWidth > item.clientWidth + 1;
    return { clipped: !scrolls && (right.right > frame.right + 1 || right.left < frame.left - 1),
      overlap: left.width > 0 && left.height > 0 && left.right > right.left + 1
        && left.bottom > right.top + 1 && left.top < right.bottom - 1 };
  }));
  for (const box of boxes) assert(!box.clipped && !box.overlap, JSON.stringify(box));
  // Footer and readout keep one fixed line: every chart has the same candle-area top, height and bottom height.
  const geometry = await page.locator(".chart").evaluateAll(cards => cards.map(card => {
    const [canvas, footer, readout] = ["canvas", ".chart-footer", ".readout"].map(query => card.querySelector(query));
    if (!canvas || !footer || !readout) return null;
    const [box, top] = [canvas.getBoundingClientRect(), card.getBoundingClientRect()];
    return { y: Math.round(box.top - top.top), height: Math.round(box.height), footer: Math.round(footer.getBoundingClientRect().height),
      readout: Math.round(readout.getBoundingClientRect().height),
      lines: getComputedStyle(footer).whiteSpace === "nowrap" && getComputedStyle(readout).whiteSpace === "nowrap" };
  }).filter(Boolean));
  for (const item of geometry) assert(item.lines && JSON.stringify(item) === JSON.stringify({ ...geometry[0] }), JSON.stringify(geometry));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "No page-wide horizontal scroll");
}

async function assertViewModeIcons(toolbar) {
  const modes = toolbar.getByRole("group", { name: "보기 방식" });
  assert.deepEqual(await modes.getByRole("button").allTextContents(), ["", ""]);
  for (const label of ["목록", "3×3"]) {
    const mode = modes.getByRole("button", { name: label, exact: true });
    assert.equal(await mode.getAttribute("title"), label);
    assert.equal(await mode.locator('.view-icon[aria-hidden="true"] span').count(), label === "목록" ? 3 : 9);
  }
  const [on, off] = await Promise.all([true, false].map(pressed =>
    modes.getByRole("button", { pressed }).evaluate(button => getComputedStyle(button).backgroundColor)));
  assert.notEqual(on, off);
}

// Screener MTT: independent filter crossed with discovery type, market and Stage; the verdict sits beside Stage.
async function assertScreenerMtt(page, width) {
  const filters = page.locator(".candidate-filter-panel");
  const names = () => page.locator("tbody .asset-name").allTextContents();
  const modes = filters.getByRole("combobox", { name: "탐색 유형" });
  const level = filters.getByRole("combobox", { name: "MTT" });
  const groups = filters.getByRole("combobox", { name: "자산 유형" });
  const views = filters.getByRole("group", { name: "보기 방식" });
  const table = page.locator(".split-stage2 .table-wrap");
  // A favorites-only flag saved by an older screener in this browser session cannot hide rows.
  await page.goto(origin + "/?view=stage2&candidateMode=all");
  await modes.waitFor();
  await filters.getByRole("checkbox", { name: "신규", exact: true }).uncheck();
  assert.equal(await modes.inputValue(), "all");
  assert.equal(await level.inputValue(), "");
  assert.equal(await level.locator("option:checked").textContent(), "MTT 미적용");
  assert.deepEqual(await filters.getByRole("checkbox").evaluateAll(items => items.map(item => item.parentElement.textContent)),
    ["신규", "RS"]);
  const search = filters.getByRole("searchbox", { name: "이름·티커 검색" });
  const find = async query => {
    await search.fill(query);
    await search.press("Enter");
    return names();
  };
  // 전체 covers every Stage-menu asset with a chart (not pension ETFs), with or without candidate status.
  for (const name of ["ST102", "ST103", "금", "미국"]) assert((await find(name)).includes(name), name);
  assert.deepEqual(await find("KODEX 200"), []);
  await find("");
  // RS (13-week RS Line high): off by default outside study candidates; latest completed weekly RS Line is the highest (ties included) of 13 completed weeks.
  // Unknown (short history), outdated results and non-stocks never match. Crosses MTT and 신규; off restores the list.
  const rsHigh = filters.getByRole("checkbox", { name: "RS", exact: true });
  const fresh = filters.getByRole("checkbox", { name: "신규", exact: true });
  assert.equal(await rsHigh.isChecked(), false);
  const unfiltered = await names();
  await rsHigh.check();
  assert.deepEqual((await names()).sort(), ["ST000", "ST004", "ST102", "WATCH"]);
  assert.equal(new URL(page.url()).searchParams.get("rsHigh13"), "1");
  await level.selectOption("formal");
  assert.deepEqual((await names()).sort(), ["ST000", "ST102"]);
  await level.selectOption("");
  await fresh.check();
  const freshHigh = await names();
  await rsHigh.uncheck();
  const freshOnly = await names();
  assert.deepEqual(freshHigh, freshOnly.filter(name => ["ST000", "ST004", "ST102", "WATCH"].includes(name)));
  await fresh.uncheck();
  assert.deepEqual(await names(), unfiltered, "Turning the filter off restores the list and its order");
  assert.equal(new URL(page.url()).searchParams.get("rsHigh13"), "0");
  // An empty list names a market held for a missing completed week instead of implying "no candidates".
  const heldNote = page.locator("main .notice", { hasText: "판정을 보류한 시장: 일본. 후보가 없다는 뜻이 아닙니다." });
  await page.goto(origin + "/?view=stage2&candidateMode=all");
  // A list with rows also shows that a market is on hold and how far each roster is covered.
  assert.ok((await names()).length);
  const weekGap = page.locator("#as-of .week-gap");
  assert.equal(await weekGap.textContent(), "보류 ⓘ");
  await weekGap.click();
  const gapText = await page.locator("#as-of .dash-info-text").innerText();
  assert.ok(gapText.includes("일본 0/498 (시장 벤치마크 누락, 최신 종가 누락 498) · 미국 2,300/2,301 (최신 종가 누락 1)"), gapText);
  assert.ok(!gapText.includes("602"), "Complete markets are not listed as gaps");
  await weekGap.click();
  await page.getByPlaceholder("이름·티커 검색").fill("no-such-asset");
  await page.getByPlaceholder("이름·티커 검색").press("Enter");
  await heldNote.waitFor();
  await page.goto(origin + "/?view=stage2&candidateMode=all&market=United%20States");
  await page.getByPlaceholder("이름·티커 검색").fill("no-such-asset");
  await page.getByPlaceholder("이름·티커 검색").press("Enter");
  await page.getByText("조건에 해당하는 자산이 없습니다.").waitFor();
  assert.equal(await heldNote.count(), 0);
  await page.goto(origin + "/?view=stage2&candidateMode=all&rsHigh13=1");
  await rsHigh.waitFor();
  assert.equal(await rsHigh.isChecked(), true, "The filter is kept in the address");
  await fresh.uncheck();
  assert.deepEqual((await names()).sort(), ["ST000", "ST004", "ST102", "WATCH"]);
  await rsHigh.uncheck();
  // RS Rating follows the 26-week return, beyond the default visible columns; no MTT column.
  const headers = await table.locator("thead th").allTextContents();
  assert.equal(headers[headers.indexOf("26주 수익률") + 1], "RS Rating");
  assert.equal(await table.locator("thead th.col-mtt").count(), 0);
  if (width === 1440) await assertDesktopTable(page, "ret26_pct");
  const rsBox = await table.locator("thead th.col-rs_rating").evaluate(header => {
    const wrap = header.closest(".table-wrap");
    return { left: header.getBoundingClientRect().left - wrap.getBoundingClientRect().left, visible: wrap.clientWidth };
  });
  assert(rsBox.left >= rsBox.visible - 2, "RS Rating needs a horizontal scroll: " + JSON.stringify(rsBox));
  await table.getByRole("button", { name: "RS Rating" }).click();
  assert.equal(await table.locator("th.col-rs_rating").getAttribute("aria-sort"), "descending");
  const ranked = await names();
  assert.deepEqual(ranked.slice(0, 6).sort(), ["9766", "ST000", "ST003", "ST004", "ST008", "ST102"]);
  assert.equal(ranked[6], "ST005");
  assert.deepEqual(await table.locator("td.col-rs_rating").evaluateAll(cells => cells.slice(0, 8).map(cell => cell.textContent)),
    ["92", "92", "92", "92", "92", "92", "40", "—"]);
  await level.selectOption("formal");
  assert.deepEqual((await names()).sort(), ["ST000", "ST003", "ST102"]);
  await table.getByRole("button", { name: "26주 수익률" }).click();
  assert.equal(await table.locator("th.col-ret26_pct").getAttribute("aria-sort"), "descending");
  // MTT applies to stocks only: SPY (an ETF) never matches even with a result.
  assert.deepEqual(await names(), ["ST000", "ST003", "ST102"]);
  assert.equal(new URL(page.url()).searchParams.get("mtt"), "formal");
  assert.equal(await table.locator("thead th.col-mtt").count(), 0);
  await level.selectOption("relaxed");
  assert.deepEqual(await names(), ["ST000", "ST003", "ST004", "ST008", "9766", "ST102"]);
  // Stage and MTT cross: only the Stage 4B- stock that meets MTT.
  const stage = filters.getByRole("combobox", { name: "Stage", exact: true });
  await stage.selectOption("Stage 4B-");
  assert.deepEqual(await names(), ["ST102"]);
  await stage.selectOption("");
  await level.selectOption("formal");
  // Discovery type and MTT cross: confirmed candidates that also meet MTT (ST102 is not a candidate).
  await modes.selectOption("confirmed");
  assert.deepEqual(await names(), ["ST000", "ST003"]);
  await modes.selectOption("study");
  assert.equal(await rsHigh.isChecked(), false, "A cleared RS stays cleared when the discovery type changes");
  assert.deepEqual(await names(), []);
  await level.selectOption("relaxed");
  assert.deepEqual(await names(), ["9766"]);
  await page.getByLabel("국가 / 시장").selectOption("United States");
  assert.equal(await page.locator("tbody .asset-name").count(), 0);
  await page.reload();
  await level.waitFor();
  assert.equal(await level.inputValue(), "relaxed");
  assert.equal(await modes.inputValue(), "study");
  // Chart top: MTT verdict beside Stage, same badge as Stage; relaxed items only where relaxed applied.
  await page.goto(origin + "/?view=stage2&candidateMode=all&id=us-research/NAS:ST000");
  await filters.getByRole("checkbox", { name: "신규", exact: true }).uncheck();
  const heading = page.locator(".split .asset-heading");
  const badge = heading.locator(".mtt-badge");
  await badge.waitFor();
  assert.equal(await badge.textContent(), "MTT 정식");
  assert.equal(await heading.locator(".mtt-relaxed-items").count(), 0);
  const [stageStyle, badgeStyle] = await heading.locator("strong").evaluateAll(items => items.map(item => {
    const style = getComputedStyle(item);
    return { font: style.font, size: [item.offsetHeight], radius: style.borderRadius, padding: style.padding,
      color: style.color, background: style.backgroundColor };
  }));
  assert.equal(badgeStyle.font, stageStyle.font);
  assert.deepEqual([badgeStyle.size, badgeStyle.radius, badgeStyle.padding], [stageStyle.size, stageStyle.radius, stageStyle.padding]);
  assert.notEqual(badgeStyle.background, stageStyle.background);
  assert.equal(await page.locator(".mtt-result, .mtt-conditions, .mtt-status").count(), 0, "No MTT area below the chart");
  assert.doesNotMatch(await heading.textContent(), /기준일|신규/);
  assert.match(await page.locator(".split .chart-footer").textContent(), /기준일 2026-01-23/);
  const statusOf = async query => {
    await search.fill(query);
    await search.press("Enter");
    await page.locator(`tbody .asset-name:text-is("${query}")`).click();
    await page.locator(".split .asset-heading h2", { hasText: query }).waitFor();
    return { badge: await badge.textContent(), title: await badge.getAttribute("title"),
      items: await heading.locator(".mtt-relaxed-items").allTextContents(),
      detail: await heading.locator(".mtt-relaxed-items").evaluateAll(items => items.map(item => item.title)) };
  };
  assert.deepEqual(await statusOf("ST004"), { badge: "MTT 완화", title: "MTT 완화 기준 충족", items: ["완화: 정배열"],
    detail: ["150일선 450 · 200일선 430 (200일선 대비 104.65%, 완화 기준 97% 이상)"] });
  assert.deepEqual(await statusOf("ST008"), { badge: "MTT 완화", title: "MTT 완화 기준 충족", items: ["완화: 정배열·200일선 상승"],
    detail: ["150일선 425 · 200일선 430 (200일선 대비 98.84%, 완화 기준 97% 이상)\n200일선 1개월 변화 -0.40% (완화 기준 -1% 이상)"] });
  assert.deepEqual((await statusOf("ST005")).badge, "MTT 미충족");
  assert.deepEqual(await statusOf("ST006"), { badge: "MTT 보류", title: "MTT 판정 보류 · RS Rating 미확정", items: [], detail: [] });
  assert.equal((await statusOf("ST007")).title, "MTT 판정 보류 · 최신 일봉 판정 대기");
  assert.equal((await statusOf("ST010")).title, "MTT 판정 보류 · 판정 자료 없음");
  await assertChartCap(page, ["시가총액 $3.0B"]);
  await search.fill("금");
  await search.press("Enter");
  assert.equal(await page.locator(".split .mtt-badge").count(), 0, "No MTT for non-stock assets");
  await search.fill("");
  await search.press("Enter");
  await level.selectOption("relaxed");
  await views.getByRole("button", { name: "3×3" }).click();
  assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), ["ST000", "ST003", "ST004", "ST008", "9766", "ST102"]);
  assert.deepEqual(await page.locator(".grid-card .mtt-badge").allTextContents(),
    ["MTT 정식", "MTT 정식", "MTT 완화", "MTT 완화", "MTT 완화", "MTT 정식"]);
  assert.deepEqual(await page.locator(".grid-card .mtt-relaxed-items").allTextContents(),
    ["완화: 정배열", "완화: 정배열·200일선 상승", "완화: 200일선 상승"]);
  for (const card of await page.locator(".grid-card").all()) {
    const box = await card.locator(".asset-heading").boundingBox();
    const tag = await card.locator(".mtt-badge").boundingBox();
    assert(tag.x + tag.width <= box.x + box.width + 1 || width === 390, "MTT badge stays in the card heading");
  }
  await views.getByRole("button", { name: "목록" }).click();
  // Other menus never show MTT.
  await page.goto(origin + "/?view=stocks&market=United%20States");
  await page.locator(".split .chart-footer").waitFor();
  assert.equal(await page.locator(".mtt-badge").count(), 0);
  await page.goto(origin + "/?view=stage2&candidateMode=confirmed");
  await groups.waitFor();
}

function syntheticSnapshot() {
  const stage = "Stage 2";
  const common = { scope: "operating", stage_label: stage, previous_stage_label: stage,
    price_available: true, stage2_candidate: true, market: "United States", last_daily_date: "2026-01-23", last_date: "2026-01-23",
    stage_comparable: true, return1w: 2.5, ret1y_pct: 8, ret26_pct: 4 };
  const row = (symbol, asset_type_norm, fields = {}) => ({
    ...common, id: (fields.scope || common.scope) + "/" + (fields.exchange || "NAS") + ":" + symbol, symbol, name: symbol, asset_type_norm, ...fields,
  });
  const study = { study_status: "candidate", study_breakout_price: 270, study_breakout_gap_pct: 8 };
  const chinaMarket = { scope: "china-research", market: "중국 본토", exchange: "SHS", currency: "CNY", market_menu_group: "국가" };
  const hkMarket = { scope: "china-research", market: "홍콩 상장 대형주", exchange: "HKS", currency: "HKD", market_menu_group: "국가" };
  const markets = [
    row("ACWI", "market_etf", { display_name: "전세계", market_menu_group: "글로벌 시장" }),
    row("URTH", "market_etf", { display_name: "선진국", market_menu_group: "글로벌 시장" }),
    row("IEMG", "market_etf", { display_name: "신흥국", market_menu_group: "글로벌 시장" }),
    row("SPY", "market_etf", { display_name: "미국", market_menu_group: "국가", ret26_pct: 12 }),
    row("EWJ", "market_etf", { market: "Japan", display_name: "일본", market_menu_group: "국가" }),
    row("QQQ", "benchmark", { market_menu_group: "국가" }),
    row("MCHI", "market_etf", { market: "China", display_name: "중국", market_menu_group: "국가" }),
    row("EWH", "market_etf", { market: "Hong Kong", display_name: "홍콩 자체 시장", market_menu_group: "국가" }),
    row("02828", "market_etf", { ...hkMarket, market: "홍콩 상장 중국기업" }),
    row("510300", "market_etf", { ...chinaMarket, display_name: "중국 본토", ret26_pct: null, ret1y_pct: null }),
    row("02800", "benchmark", hkMarket),
    row("BTC", "crypto_asset", { market: "Crypto", display_name: "Bitcoin" }),
    ...Array.from({ length: 22 }, (_, index) => row("M" + index, "market_etf", {
      market: "테스트 시장 " + index, market_menu_group: "국가",
      display_name: "상세 지역명을 보여 주는 긴 국가 이름 " + index, ret26_pct: index === 0 ? 8 : -index,
    })),
    row("GLD", "commodity_etf", { ...study, display_name: "금", sector: "귀금속", market_menu_group: "원자재" }),
  ];
  const sectors = [row("XLK", "sector_etf", { ...study, sector: "기술", ret26_pct: 11 }),
    row("XLF", "sector_etf", { sector: "Financials" }),
    row("SMH", "sector_etf", { exchange: "NYS", sector: "Semiconductors" }),
    row("091160", "sector_etf", { market: "South Korea", sector: "Semiconductors" }),
    row("2640", "research_sector_etf", { market_menu_group: "국가", scope: "japan-research", market: "Japan",
      exchange: "TSE", sector: "게임·애니메이션", stage2_research_comparable: true }),
    row("2646", "research_sector_etf", { scope: "japan-research", market: "Japan", sector: "금속·소재" }),
    row("512880", "sector_etf", { market: "China", exchange: "SHS", sector: "Financials - brokerage" }),
    row("512880", "research_sector_etf", { ...chinaMarket, sector: "Financials - brokerage",
      stage2_candidate: false, ret26_pct: 6.25 }),
    row("512000", "research_sector_etf", { ...chinaMarket, sector: "Batteries",
      market_benchmark: "510300", market_rs_26w_pct: 3 }),
    row("512700", "research_sector_etf", { ...chinaMarket, sector: "Banks", name: "China Southern CSI Banks ETF",
      stage2_candidate: false, ret26_pct: 18.26 }),
    row("512800", "research_sector_etf", { ...chinaMarket, sector: "Banks", name: "Hwabao WP Bank ETF",
      stage2_candidate: false, ret26_pct: 17.65 }),
    row("512800", "sector_etf", { market: "China", exchange: "SHS", sector: "Banks", name: "Hwabao WP Bank ETF",
      stage2_candidate: false, ret26_pct: 5.73, data_stale: true }),
    row("03033", "research_sector_etf", { ...hkMarket, market: "홍콩 상장 중국기업", sector: "홍콩 상장 기술주",
      market_benchmark: "02828", market_rs_26w_pct: 1, hk_wide_rs_26w_pct: 7 }),
    row("03102", "research_sector_etf", { ...hkMarket, sector: "역외 중국 인터넷", hk_wide_rs_26w_pct: 5 }),
    row("URA", "sector_etf", { market: "Global", exchange: "AMS", sector: "Uranium", market_benchmark: "ACWI" }),
    // Sector ETF RS Line cases (one year of history each): Global -> ACWI, US-listed China -> MCHI, mainland China -> 510300,
    // no saved benchmark (India), and a benchmark in another currency (never compared).
    ...[["RSXG", { market: "Global", exchange: "NYS" }], ["RSXC", { market: "China", exchange: "NYS" }],
      ["RSXM", { market: "China", exchange: "SHS", currency: "CNY", market_benchmark: "MCHI" }],
      ["RSXI", { market: "India", exchange: "NYS" }], ["RSXY", { market: "China", exchange: "SHS", currency: "USD" }],
    ].map(([symbol, fields], index) => row(symbol, "sector_etf", { ...fields, sector: "RS 시험 " + symbol,
      stage_label: "Stage 4", stage2_candidate: false, ret26_pct: -200 - index })),
    ...Array.from({ length: 100 }, (_, index) => row("SECT" + index, "sector_etf", {
      market: "테스트 업종 시장", sector: "테스트 업종 " + index, ret26_pct: -index,
      stage_label: "Stage 4", stage2_candidate: false,
    }))];
  const stocks = Array.from({ length: 105 }, (_, index) => row("ST" + String(index).padStart(3, "0"), "stock", {
    scope: "us-research", market_cap_usd: 2e9 + index * 1e8, sector: "기술", proposed_sector_benchmark: "XLK",
    stage2_research_comparable: true, stage2_new_entry: index === 0, ret26_pct: 105 - index,
    previous_stage_label: index === 0 ? "Stage 1/3" : stage,
    stage_label: index === 0 ? "Stage 2A" : index === 1 ? "Stage 2B-"
      : index === 102 ? "Stage 4B-" : index === 103 ? "가격 이력 부족 · 연구 판정 보류" : stage,
    stage2_candidate: index !== 1 && index !== 102 && index !== 103,
    ...(index === 10 ? { theme_etfs: ["URA"] } : {}),
    // KIS value (collected, not as-of dated): shown in the local currency with source and collection date.
    ...(index === 5 ? { currency: "USD", market_cap_local: 4.5e9, market_cap_source: "kis", market_cap_basis: "kis_listed_share_class",
      market_cap_collected_at: "2026-12-14T00:40:00+00:00" } : {}),
  }));
  const japan = { scope: "japan-research", market: "Japan", exchange: "TSE", currency: "JPY",
    sector: "게임·애니메이션", market_benchmark: "1306", sector_benchmark: "2640" };
  stocks.push(row("9766", "stock", { ...japan, ...study, study_breakout_gap_pct: 2,
    market_cap_local: 3.5e12, market_cap_usd: 2.3e10,
    name: "일본 테스트 종목", stage2_research_comparable: true, stage_label: "Stage 2B", study_new_entry: true, study_entry: "new",
    theme_etfs: ["URA"] }),
    row("4816", "stock", { ...japan, stage_label: "가격 데이터 미확인 · 연구 보류", price_available: false }));
  stocks.push(row("00700", "stock", { scope: "china-stock-research", market: "홍콩", exchange: "HKS", currency: "HKD",
    name: "TENCENT", sector: "Information Technology", market_benchmark: "02800", sector_benchmark: "03033",
    market_cap_local: 4.2e10, stage2_research_comparable: true }));
  const waiting = { ...japan, stage2_research_comparable: true, stage_label: "Stage 1/3", stage2_candidate: false,
    breakout_watch_status: "watch", breakout_price: 254.5, breakout_gap_pct: 2.5 };
  stocks.push(// A study re-entry still carries the stored new-entry flag; the screener follows the base-aware field instead.
  row("WATCH", "stock", { ...waiting, ...study, name: "돌파 대기 테스트", ret26_pct: 9, breakout_watch_new_entry: true,
      study_new_entry: true, study_entry: "reentry" }),
    row("WATCHLOW", "stock", { ...waiting, stage_label: "Stage 1+", breakout_gap_pct: 1, ret26_pct: 2 }),
    row("STALE", "stock", { ...waiting, ...study, data_stale: true }));
  const pensionRow = (symbol, name, country, sector, limit, fields = {}) => row(symbol, "pension_etf", {
    scope: "pension", exchange: "KRX", market: country, name, display_name: name, currency: "KRW",
    pension_country: country, pension_sector: sector, pension_limit: limit, sector, stage2_candidate: false,
    stage2_new_entry: false, market_benchmark: "", sector_benchmark: "", ...fields,
  });
  const pension = [
    pensionRow("069500", "KODEX 200", "대한민국", "시장", 70, { stage_label: "Stage 2A", stage2_new_entry: true, ret26_pct: 12 }),
    pensionRow("360750", "TIGER 미국S&P500", "미국", "시장", 100, { ret26_pct: 9 }),
    pensionRow("091160", "KODEX 반도체", "대한민국", "반도체", 70, { stage_label: "Stage 4", ret26_pct: -3 }),
    pensionRow("133690", "TIGER 미국나스닥100", "미국", "시장", 100, { stage_label: "Stage 1/3", ret26_pct: 1 }),
    pensionRow("114260", "KODEX 국고채3년", "대한민국", "채권·국고채", 70, { stage_label: "Stage 3", ret26_pct: 0.5 }),
    pensionRow("999999", "한도 미확인 ETF", "글로벌", "미분류", null, { stage_label: "판정 보류", ret26_pct: null }),
  ];
  const source_commit = "a".repeat(40);
  const as_of = "2026-01-24T12:00:00Z";
  const id = Date.parse(as_of) / 1000 + "-" + source_commit;
  const catalog = { source_commit, as_of, latest_week: "2026-01-23", latest_daily: "2026-01-23",
    sources: { china_notes: [] }, coverage: { operating_assets: markets.length + sectors.length,
    us_research_histories: 105, us_research_stage_comparable: 105,
    completed_weeks: {
      Japan: { week: "2026-01-23", held: true, state: "held", expected: 498, on_week: 0, no_history: 0, short_history: 0, stale: 498,
        benchmarks_behind: ["1306"], sector_benchmarks_behind: [], sector_benchmark_stocks: 0 },
      "United States": { week: "2026-01-23", held: false, state: "partial", expected: 2301, on_week: 2300, no_history: 0, short_history: 0,
        stale: 1, benchmarks_behind: [], sector_benchmarks_behind: [], sector_benchmark_stocks: 0 },
      "중국 본토": { week: "2026-01-23", held: false, state: "complete", expected: 602, on_week: 602, no_history: 0, short_history: 0,
        stale: 0, benchmarks_behind: [], sector_benchmarks_behind: [], sector_benchmark_stocks: 0 } } }, status: { daily_prices: { updated_at_utc: "2026-01-23T22:03:00+00:00", updated_at_kst: "2026-01-24T07:03:00+09:00",
      requested_symbols: 3, error_count: 0, latest_date: "2026-01-23" },
      candidate_daily_prices: { updated_at_utc: "2026-01-23T22:03:00+00:00", requested_symbols: 5, error_count: 1,
      error_log: [{ symbol: "BAD", error: "empty_response" }] },
      market_caps: { finished_at_utc: "2025-12-01T00:00:00+00:00", error_count: 0, requested_symbols: 4, successful_symbols: 4 } }, weekly_stage: {},
    rows: [...markets, ...sectors, ...stocks, ...pension],
    etf_constituents: { URA: { as_of: "2026-01-22", holdings: 4, linked: 2, linked_pct: 50, linked_weight_pct: 61.5,
      linked_by_market: { US: 1, JP: 1 }, unlinked_by_reason: { non_kis_market: 2 }, unlinked: [] } } };
  const bars = (symbol, count, step, offset) => Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(2026, 0, 23) - ((count - index - 1) * step + offset) * 86400000).toISOString().slice(0, 10);
    const priceFactor = symbol === "GLD" ? .000001 : symbol === "BTC" ? (step === 1 ? 1e7 : 100) : 1;
    const drift = rsBenchmarkSymbols.has(symbol) ? 1 + index * .002 : 1;
    return [date, (100 + index) * priceFactor * drift, (102 + index) * priceFactor * drift, (99 + index) * priceFactor * drift,
      (101 + index) * priceFactor * drift, 1000 + index, (90 + index) * priceFactor * drift];
  });
  const data = new Map();
  for (const { id, symbol, price_available } of catalog.rows) {
    if (!price_available) continue;
    const name = "bars-" + createHash("sha256").update(id).digest("hex").slice(0, 2) + ".json.gz";
    if (!data.has(name)) data.set(name, {});
    const offset = symbol === "QQQ" ? 2 : 0;
    let daily = bars(symbol, rsBenchmarkSymbols.has(symbol) || symbol.startsWith("RSX") || (symbol.startsWith("ST") && symbol !== "ST002" && !symbol.startsWith("STA")) ? 400 : 250, 1, offset);
    if (levelBars[symbol]) daily = levelBars[symbol];
    if (symbol === "SPY") daily = daily.filter(([date]) => !benchmarkGaps.has(date));
    if (symbol === "EWJ") daily = daily.filter(([date]) =>
      ![0, 6].includes(new Date(date).getUTCDay()) && date !== "2026-01-12");
    data.get(name)[id] = { weekly: bars(symbol, 180, 7, offset), daily };
  }
  data.set("catalog.json.gz", catalog);
  const files = new Map([...data].map(([name, body]) => [name, gzipSync(JSON.stringify(body))]));
  // Screener MTT results (sites/mtt.py) in the private store; stocks without an entry are pending.
  const met = Array(8).fill(true);
  const values = { close: 504, sma50: 480, sma150: 450, sma200: 430, sma200_1m_pct: 1.2, low52: 300, high52: 510,
    from_low_pct: 68, from_high_pct: -1.18, rs: 92 };
  const mtt = (fields) => ({ d: "2026-01-23", s: "formal", r: null, f: met, x: [true, true], nf: false, nr: false,
    v: values, m: "us", rh: { d: "2026-01-23", h: false, r: null }, ...fields });
  const high = { d: "2026-01-23", h: true, r: null }, unknown = { d: "2026-01-23", h: null, r: "rs_history" };
  files.set("mtt", gzipSync(JSON.stringify({ schema: "gsr-mtt/1", version: "mtt-v1", snapshot_id: id,
    snapshot_as_of: as_of, generated_at: "2026-01-24T12:05:00+00:00", rows: {
      "us-research/NAS:ST000": mtt({ nf: true, nr: true, rh: high }),
      "us-research/NAS:ST003": mtt(),
      "us-research/NAS:ST102": mtt({ rh: high }),
      "us-research/NAS:ST004": mtt({ s: "relaxed", f: [true, false, true, true, true, true, true, true], nr: true, rh: high }),
      "us-research/NAS:ST008": mtt({ s: "relaxed", f: [true, false, false, true, true, true, true, true], nr: true, rh: unknown,
        v: { ...values, sma150: 425, sma200_1m_pct: -0.4 } }),
      "us-research/NAS:ST005": mtt({ s: "none", f: [true, true, true, true, true, true, true, false], x: [true, true],
        v: { ...values, rs: 40 } }),
      "us-research/NAS:ST006": mtt({ s: "pending", r: "rs_unconfirmed", f: [...met.slice(0, 7), null],
        nf: null, nr: null, v: { ...values, rs: undefined } }),
      "us-research/NAS:ST007": mtt({ d: "2026-01-22", rh: high }),
      "japan-research/TSE:9766": mtt({ s: "relaxed", f: [true, true, false, true, true, true, true, true], m: "jp" }),
      "operating/NAS:SPY": mtt({ rh: high }),
      "japan-research/TSE:WATCH": mtt({ s: "none", m: "jp", rh: high, v: { ...values, rs: undefined } }),
    } })));
  const manifest = { version: 1, id, as_of, source_commit, coverage: catalog.coverage,
    files: [...files].map(([name, bytes]) => ({ name, size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex") })) };
  files.set("manifest.json", Buffer.from(JSON.stringify(manifest)));
  return files;
}
const rsRequests = [];
const manifest = JSON.parse(manifestBytes.toString("utf8"));
const db = new DatabaseSync(":memory:");
const uploadedObjects = new Map();
function storedObject({ body, digest, etag }) {
  return { etag, size: body.byteLength, customMetadata: { sha256: digest },
    body: new Blob([body]).stream(), json: () => JSON.parse(new TextDecoder().decode(body)) };
}
db.exec(await readFile("sites/drizzle/0000_favorites.sql", "utf8"));
db.exec(await readFile("sites/drizzle/0001_favorite_levels.sql", "utf8"));
const env = {
  RADAR_OWNER_EMAIL: "owner@example.invalid",
  DB: {
    prepare(statement) {
      const query = db.prepare(statement);
      return { first: async () => query.get(), bind: (...args) => ({
        all: async () => ({ results: query.all(...args) }),
        run: async () => query.run(...args),
      }) };
    },
  },
  BUCKET: {
    async get(key) {
      if (packagePath) return uploadedObjects.has(key) ? storedObject(uploadedObjects.get(key)) : null;
      if (key === "tracking-source/mtt_screen.json.gz") {
        return fixture?.has("mtt") ? { body: new Blob([fixture.get("mtt")]).stream() } : null;
      }
      const filename = key === "current.json" ? "manifest.json" : key.split("/").at(-1);
      if (!manifest.files.some(item => item.name === filename) && filename !== "manifest.json") return null;
      const bytes = filename === "manifest.json" ? manifestBytes : (bundle ? await readFile(resolve(bundle, filename)) : fixture.get(filename));
      return { body: new Blob([bytes]).stream(), json: () => JSON.parse(bytes.toString("utf8")) };
    },
    async head(key) { return this.get(key); },
    async put(key, body, options) {
      const existing = uploadedObjects.get(key);
      if ((existing && options.onlyIf.etagDoesNotMatch === "*")
          || (options.onlyIf.etagMatches && existing?.etag !== options.onlyIf.etagMatches)) return null;
      const stored = { body: typeof body === "string" ? new TextEncoder().encode(body) : body,
        etag: key, digest: options.customMetadata?.sha256 };
      uploadedObjects.set(key, stored);
      return storedObject(stored);
    },
    async list({ prefix }) {
      return { truncated: false, objects: [...uploadedObjects].filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, ...storedObject(value) })) };
    },
  },
};

const server = createServer(async (incoming, outgoing) => {
  const headers = { ...incoming.headers, "oai-authenticated-user-email": "owner@example.invalid" };
  const options = { method: incoming.method, headers };
  if (incoming.method !== "GET") {
    options.body = Readable.toWeb(incoming);
    options.duplex = "half";
  }
  const result = await worker.fetch(new Request(origin + incoming.url, options), env);
  outgoing.writeHead(result.status, Object.fromEntries(result.headers));
  if (result.body) Readable.fromWeb(result.body).pipe(outgoing);
  else outgoing.end();
});
await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({
  ...(process.env.RADAR_CHROMIUM ? { executablePath: process.env.RADAR_CHROMIUM } : {}),
  args: ["--no-sandbox"],
});

// Stage badges are coloured by direction; the date line and the checkbox names are shared by every menu.
async function assertTheme(page) {
  await page.goto(origin + "/?view=stocks&market=United%20States");
  const tones = await page.locator("td.col-stage_label .stage-tag").evaluateAll(tags =>
    Object.fromEntries(tags.map(tag => [tag.textContent, tag.dataset.stage])));
  for (const [label, tone] of Object.entries({ "Stage 2A": "up", "Stage 2B-": "pull", "Stage 4B-": "bounce", "보류": "none" })) {
    if (label in tones) assert.equal(tones[label], tone, label);
  }
  assert.equal(tones["Stage 2A"], "up");
  assert.equal(await page.locator(".chart .asset-heading .stage-tag").first().getAttribute("data-stage"), "up");
  assert.deepEqual(await page.locator(".candidate-checks label").allTextContents(), ["신규", "관심"]);
  // The menu is one short row (or the side column of narrow desktops) and never pushes the content off the screen.
  const viewport = page.viewportSize();
  for (const width of [360, 800, 950, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    const [menu, content] = await Promise.all([page.getByRole("navigation"), page.locator("main")].map(item => item.boundingBox()));
    assert(content.y < 160 && (menu.height < 60 || menu.width < 200), "The menu leaves room for the page at " + width);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "No sideways scroll at " + width);
  }
  await page.setViewportSize(viewport);
  assert.match(await page.locator("#as-of").innerText(), /가격 (?:\d{4}-)?\d{2}-\d{2}/);
}

// The page ends with its content (no empty area to scroll into), and desktop lists fit the window.
async function assertPageEnd(page, width) {
  for (const view of ["markets", "sectors", "stocks&market=United%20States", "stage2&candidateMode=all&rsHigh13=0", "pension",
    "search&q=ST0", "compare", "status", "strategy", "overview"]) {
    await page.goto(origin + "/?view=" + view);
    await page.locator("main :is(table,.chart,.notice,.strategy-today)").first().waitFor();
    const { height, viewport, content } = await page.evaluate(() => ({ height: document.documentElement.scrollHeight, viewport: innerHeight,
      content: Math.max(...[...document.querySelectorAll("main > * > *")].map(node => node.getBoundingClientRect().bottom + scrollY)) }));
    assert(height <= Math.max(viewport, content + 60), view + " scrolls " + (height - content) + "px past its content");
    if (width > 900 && !["compare", "status", "strategy", "overview"].includes(view)) assert(height <= viewport, view + " fits the window");
  }
  const lines = await page.locator(".dash-kpi-head").evaluateAll(heads => heads.map(head =>
    [...head.querySelectorAll(".dash-link, strong, .dash-count, .dash-delta")].map(node => {
      const box = node.getBoundingClientRect();
      return { middle: box.top + box.height / 2, size: getComputedStyle(node).fontSize };
    })));
  for (const line of lines) {
    assert(Math.max(...line.map(item => item.middle)) - Math.min(...line.map(item => item.middle)) < 4, "Each summary is one line");
    assert.equal(line[0].size, line[1].size, "The share is as large as its name");
  }
}

// Weekly briefing flow cards: the titles, with each market, sector and stock count taken unchanged from the snapshot.
async function assertDashboardFlows(width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.route("**/api/catalog", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const summary = (entries, exits) => ({ candidates: 10, current: 10, stage2: 5, ratio: 50, compared: 10, delta: 0, trend: [50],
      fixed: 10, entries, exits, entry_ids: [], exit_ids: [] });
    body.dashboard = { week: "2026-01-19", week_end: "2026-01-23", weeks: ["2026-01-19"], week_ends: ["2026-01-23"],
      markets: summary(1, 4), sectors: summary(2, 5), stocks: summary(3, 6), stock_markets: [],
      market_table: { rows: [], compared: 0 }, leadership: { countries: [], strengthening: [], weakening: [], min_pool: 5 },
      global_sectors: { rows: [], countries: [] } };
    await route.fulfill({ response, json: body });
  });
  await page.goto(origin + "/?view=overview");
  const cards = page.locator(".dash-card:has(.dash-flow)");
  await cards.first().waitFor();
  assert.deepEqual(await cards.locator("h2").allTextContents(), ["Stage 2 진입", "Stage 2 이탈"]);
  assert.deepEqual(await cards.locator(".dash-num").allTextContents(), ["1", "2", "3", "4", "5", "6"]);
  await page.close();
}

// Phones: folded filters keep the choice visible, and tapping a row keeps the page still under a visible chart.
async function assertPhoneLayout() {
  const page = await browser.newPage({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });
  await page.goto(origin + "/?view=stocks&market=United%20States");
  const toggle = page.locator(".filter-toggle");
  const stage = page.getByRole("combobox", { name: "Stage", exact: true });
  await toggle.waitFor();
  assert.equal(await stage.isVisible(), false, "Filters start folded");
  const row = page.locator("tbody .asset-name").nth(8);
  const name = await row.textContent();
  await row.evaluate(node => window.scrollTo(0, window.scrollY + node.getBoundingClientRect().top - innerHeight * .8));
  const before = await page.evaluate(() => scrollY);
  assert(before > 0, "The list scrolls with the page");
  const box = await row.boundingBox();
  await page.touchscreen.tap(box.x + 10, box.y + box.height / 2);
  await page.locator(".split .asset-heading h2").filter({ hasText: name }).waitFor();
  assert.equal(await page.evaluate(() => scrollY), before, "Choosing a row does not move the page");
  const chart = await page.locator(".split .chart canvas").boundingBox();
  const menu = await page.getByRole("navigation").boundingBox();
  assert(chart.y >= menu.y + menu.height - 1 && chart.y + chart.height <= 664, "The chosen chart is fully visible");
  await page.evaluate(() => window.scrollTo(0, 0));
  await toggle.tap();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  await stage.selectOption("Stage 2A");
  assert.equal(await stage.isVisible(), true, "Filters stay open while choosing");
  await toggle.tap();
  assert.equal(await toggle.textContent(), "Stage 2A", "The folded button names the applied filter");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.close();
}

async function assertDesktopTable(page, lastColumn) {
  const pane = page.locator(".split .table-wrap");
  const panel = page.locator(".split").locator(":scope > :is(.candidate-list-panel,.table-wrap)");
  assert.equal((await panel.boundingBox()).height, (await page.locator(".split .chart").boundingBox()).height);
  const { columnRight, visibleWidth } = await pane.locator("thead th.col-" + lastColumn).evaluate(header => {
    const table = header.closest(".table-wrap");
    return { columnRight: header.getBoundingClientRect().right - table.getBoundingClientRect().left,
      visibleWidth: table.clientWidth + 1 };
  });
  assert(columnRight <= visibleWidth, lastColumn + " ends at " + columnRight + "px of " + visibleWidth + "px");
}

async function assertCompactTable(pane, firstExtraColumn = "ret1y_pct") {
  const edges = await pane.evaluate((element, extra) => ({
    viewport: element.getBoundingClientRect().left + element.clientWidth,
    firstExtra: element.querySelector("th.col-" + extra).getBoundingClientRect().left,
    lastVisible: element.querySelector("th.col-ret26_pct").getBoundingClientRect().right,
  }), firstExtraColumn);
  assert(Math.abs(edges.firstExtra - edges.viewport) < 1 && Math.abs(edges.lastVisible - edges.viewport) < 1);
  // Phones scroll the whole page, so only wider lists have a scrollbar to clear.
  if (pane.page().viewportSize().width > 640) assert(await pane.evaluate(element => {
    const right = element.getBoundingClientRect().left + element.clientWidth;
    const header = element.querySelector("th.col-ret26_pct button");
    const value = document.createRange();
    value.selectNodeContents(element.querySelector("td.col-ret26_pct"));
    return Math.min(right - header.getBoundingClientRect().right, right - value.getBoundingClientRect().right) >= 19;
  }), "26-week returns clear the vertical scrollbar");
  await pane.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  assert(await pane.evaluate(element => element.querySelector("th.col-ret1y_pct").getBoundingClientRect().right
    <= element.getBoundingClientRect().left + element.clientWidth + 1));
  await pane.evaluate(element => { element.scrollLeft = 0; });
}

async function assertBreakoutReturnsFit(pane) {
  await pane.evaluate(wrap => { wrap.style.scrollbarGutter = "stable"; });
  try {
    const layout = await pane.evaluate(wrap => {
      const right = wrap.getBoundingClientRect().left + wrap.clientWidth;
      const cells = [...wrap.querySelectorAll("th.col-ret26_pct, td.col-ret26_pct")];
      return {
        gutter: wrap.offsetWidth - wrap.clientWidth,
        cells: cells.length,
        columnsFit: cells.every(cell => cell.getBoundingClientRect().right <= right + 1),
        textFits: cells.every(cell => cell.scrollWidth <= cell.clientWidth),
      };
    });
    assert(layout.gutter >= 15, "The test reserves space for a classic vertical scrollbar");
    assert(layout.cells > 1 && layout.columnsFit && layout.textFits,
      "26-week return cells and their text fit before the scrollbar");
  } finally {
    await pane.evaluate(wrap => { wrap.style.removeProperty("scrollbar-gutter"); });
  }
}

// Sector ETF RS Line: the benchmark follows the market the ETF invests in, in the ETF's own currency; funds without a
// valid benchmark show a note, never a substitute. The switch is shared with stocks and off by default.
async function assertSectorRsLine(page, marketFilter, search, table) {
  const readout = page.locator(".split .readout");
  const canvas = page.locator(".split .chart canvas");
  const open = async symbol => {
    await marketFilter.selectOption("");
    await search.fill(symbol);
    await search.press("Enter");
    await table.locator(".asset-name").first().click();
    await page.locator(".split .chart-footer").waitFor();
  };
  const expected = (benchmark, baseBar) => "RS Line " + new Intl.NumberFormat("ko", { maximumFractionDigits: 2 })
    .format(100 * (1 + .002 * baseBar) / (1 + .002 * latestBar));
  await open("RSXG");
  const rsSwitch = page.getByRole("switch", { name: "RS", exact: true });
  assert.equal(await rsSwitch.getAttribute("aria-checked"), "false", "Off by default");
  assert.equal(await readout.filter({ hasText: /RS Line/ }).count(), 0);
  await rsSwitch.click();
  await readout.filter({ hasText: expected("ACWI", 34) }).waitFor();
  await page.getByRole("button", { name: "일봉", exact: true }).click();
  await readout.filter({ hasText: expected("ACWI", 34) }).waitFor();
  assert.equal(await canvas.getAttribute("data-rs-base-value"), "100", "Base day is exactly 100");
  await page.getByRole("switch", { name: "로그", checked: true }).click();
  await readout.filter({ hasText: expected("ACWI", 34) }).waitFor();
  await page.getByRole("switch", { name: "로그", checked: false }).click();
  await page.getByRole("button", { name: "주봉", exact: true }).click();
  await readout.filter({ hasText: expected("ACWI", 34) }).waitFor();
  await open("RSXC");
  await readout.filter({ hasText: expected("MCHI", 34) }).waitFor();
  await open("RSXM");
  await readout.filter({ hasText: expected("510300", 34) }).waitFor();
  await open("RSXI");
  await readout.filter({ hasText: "RS Line 비교 지수 INDA 가격 없음" }).waitFor();
  await open("RSXY");
  await readout.filter({ hasText: "RS Line 비교 지수 510300 가격 없음" }).waitFor();
  await rsSwitch.click();
  await page.getByRole("switch", { name: "RS", checked: false }).waitFor();
  await marketFilter.selectOption("");
  await search.fill("RSXG");
  await search.press("Enter");
  await page.getByRole("button", { name: "3×3", exact: true }).click();
  await page.locator(".grid-card canvas").first().waitFor();
  assert.equal(await page.locator(".grid-card").getByRole("switch", { name: "RS", exact: true }).count(), 1);
  await page.getByRole("button", { name: "목록", exact: true }).click();
  await search.fill("");
  await search.press("Enter");
}

// RS Line overlay (indexed to 100 one year back): off by default, benchmark read only while on, 1.5px line on its own
// right axis in the line colour, thin averages, black on light and white on dark, kept across reloads.
async function assertRsOverlay(page, requests, width) {
  const shots = process.env.RADAR_RS_SHOTS;
  const rsSwitch = page.getByRole("switch", { name: "RS", exact: true });
  const benchmarkAsks = () => requests.filter(url => url.includes("/api/history") && url.includes("SPY")).length;
  const canvas = page.locator(".split .chart canvas");
  const labels = () => canvas.evaluate(element => (element.rsLabels ?? []).slice());
  const readout = page.locator(".split .readout");
  const hasLine = /RS Line [\d.,]+$/;
  await page.getByRole("switch", { name: "로그" }).waitFor();
  assert.equal(await rsSwitch.getAttribute("aria-checked"), "false");
  assert.equal(await page.locator(".split .readout", { hasText: /RS Line/ }).count(), 0);
  const [logBox, rsBox] = await Promise.all([page.getByRole("switch", { name: "로그" }), rsSwitch].map(item => item.boundingBox()));
  assert(Math.abs(logBox.y - rsBox.y) < 2 && rsBox.x >= logBox.x + logBox.width - 1, "RS switch sits beside the log switch");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const card = page.locator(".split .chart");
  const chartHeight = (await card.boundingBox()).height;
  const before = benchmarkAsks();
  const candleBefore = await canvas.evaluate(element => {
    const { top, height } = element.getBoundingClientRect();
    return { top: Math.round(top + scrollY), height: Math.round(height) };
  });
  await rsSwitch.click();
  await page.getByRole("switch", { name: "RS", checked: true }).waitFor();
  await readout.filter({ hasText: hasLine }).waitFor();
  assert(benchmarkAsks() - before <= 1, "The benchmark history is read at most once");
  assert.equal((await card.boundingBox()).height, chartHeight, "Chart height is unchanged");
  const candleBox = async () => canvas.evaluate(element => {
    const { top, height } = element.getBoundingClientRect();
    return { top: Math.round(top + scrollY), height: Math.round(height) };
  });
  assert.deepEqual(await candleBox(), candleBefore, "The candle area does not move when the RS value appears");
  // The base session is exactly 100 and does not depend on the weekly or daily view.
  assert.equal(await canvas.getAttribute("data-rs-base"), "2025-01-22", "A closed base day moves to the previous common session");
  const weekly = await readout.textContent();
  assert(weekly.includes(rsText(latestBar)), weekly);
  // Style: 1.5px line, 1px averages, axis labels in the line colour.
  assert.deepEqual(await canvas.evaluate(element => element.rsStroke), { width: 1.5, dash: "", color: "#000000" });
  assert.deepEqual(await canvas.evaluate(element => element.averageWidths), { "#16a34a": 1, "#d97706": 1 });
  const axis = await labels();
  assert(axis.length >= 3 && axis.every(([text]) => /^\d{2,3}(,\d{3})*$/.test(text)), JSON.stringify(axis));
  assert.equal(new Set(axis.map(([text]) => text)).size, axis.length, "No repeated axis numbers");
  assert(axis.every(([text], index) => index === 0 || Number(text.replace(",", "")) > Number(axis[index - 1][0].replace(",", ""))));
  const step = Number(axis[1][0]) - Number(axis[0][0]);
  assert([1, 2, 5, 10, 20, 25, 50].includes(step), "Axis steps are round numbers: " + step);
  if (shots) await card.screenshot({ path: shots + "/rsline-list-" + width + "-weekly.png" });
  // The RS axis ignores the price scale.
  const axisAt = list => list.map(([text, y]) => [text, Math.round(y)]);
  await page.getByRole("switch", { name: "로그" }).click();
  await page.getByRole("switch", { name: "RS", checked: true }).waitFor();
  assert.deepEqual(axisAt(await labels()), axisAt(axis), "The RS axis ignores the log switch");
  await page.getByRole("switch", { name: "로그" }).click();
  // Scan a chart and return the crosshair readout of every bar date.
  const scan = async () => {
    await canvas.evaluate(element => element.scrollIntoView({ block: "center" }));
    const box = await canvas.boundingBox();
    const seen = new Map();
    for (let x = 40; x < box.width - 10; x += width > 800 ? 2 : 1) {
      await page.mouse.move(box.x + x, box.y + box.height / 2);
      const text = await readout.textContent();
      seen.set(text.slice(0, 10), text);
    }
    return seen;
  };
  const rsOf = (seen, day) => seen.get(day)?.match(/ · (RS Line .*)$/)?.[1];
  const empty = "RS Line 산출 없음";
  const weeklyScan = await scan();
  assert.equal(rsOf(weeklyScan, "2026-01-23"), rsText(latestBar));
  assert.equal(rsOf(weeklyScan, "2026-01-09"), rsText(barOf("2026-01-09")), "A week uses its last trading day");
  assert.equal(rsOf(weeklyScan, "2026-01-16"), empty, "A benchmark gap on the last day leaves the week empty");
  const olderWeek = new Date(latestDay - 79 * 7 * 86400000).toISOString().slice(0, 10);  // weekly bar 100, before the daily history
  assert.equal(rsOf(weeklyScan, olderWeek), "RS Line " + new Intl.NumberFormat("ko", { maximumFractionDigits: 2 })
    .format(100 * (1 + .002 * rsBaseBar) / (1 + .002 * 100)), "Older weeks use weekly closes and the same base");
  // Daily chart: the same session has the same value; benchmark gaps are not connected; zooming keeps the base.
  await page.getByRole("button", { name: "일봉", exact: true }).click();
  await readout.filter({ hasText: hasLine }).waitFor();
  assert.equal(await canvas.getAttribute("data-rs-base-value"), "100", "The base session is exactly 100");
  const dailyScan = await scan();
  assert.equal(rsOf(dailyScan, "2026-01-23"), rsOf(weeklyScan, "2026-01-23"), "Daily and weekly agree on the same session");
  assert.equal(rsOf(dailyScan, "2026-01-09"), rsOf(weeklyScan, "2026-01-09"));
  assert.equal(rsOf(dailyScan, "2026-01-20"), rsText(barOf("2026-01-20")));
  assert.equal(rsOf(dailyScan, "2026-01-14"), empty, "A missing benchmark close is not filled in");
  assert.equal(rsOf(dailyScan, "2026-01-16"), empty);
  await canvas.focus();
  const zoomBox = await canvas.boundingBox();
  await page.mouse.move(zoomBox.x + zoomBox.width / 2, zoomBox.y + zoomBox.height / 2);
  for (let step = 0; step < 3; step++) await page.mouse.wheel(0, 300);
  const zoomed = await scan();
  assert(zoomed.size > dailyScan.size, "Zooming out shows more sessions");
  assert.equal(rsOf(zoomed, "2026-01-20"), rsText(barOf("2026-01-20")), "Zooming does not move the base");
  assert.equal(rsOf(zoomed, "2025-06-02"), rsText(barOf("2025-06-02")));
  assert.equal(await canvas.getAttribute("data-rs-base-value"), "100");
  await canvas.dblclick();
  if (shots) await card.screenshot({ path: shots + "/rsline-list-" + width + "-daily.png" });
  // Dark settings do not change charts: even a dark surface behind the chart keeps the light colours.
  await page.locator(".chart").first().evaluate(node => { node.style.color = "#e6ebf2"; });
  await page.mouse.move(zoomBox.x + 60, zoomBox.y + zoomBox.height / 2);
  assert.equal((await canvas.evaluate(element => element.rsStroke)).color, "#000000");
  assert((await labels()).length > 0);
  assert.equal(await page.locator(".chart").first().evaluate(node => getComputedStyle(node).backgroundColor), "rgb(255, 255, 255)");
  assert.equal(await canvas.evaluate(element => getComputedStyle(element).backgroundColor), "rgb(255, 255, 255)");
  if (shots) await card.screenshot({ path: shots + "/rsline-list-" + width + "-dark.png" });
  await page.locator(".chart").first().evaluate(node => { node.style.color = ""; });
  await page.getByRole("button", { name: "주봉", exact: true }).click();
  // Another stock: cached benchmark; fewer than 250 sessions of history cannot be indexed.
  const asked = benchmarkAsks();
  const selected = page.locator('tr[aria-selected="true"] .asset-name');
  await selected.focus();
  await page.keyboard.press("ArrowDown");
  await selected.filter({ hasText: "ST002" }).waitFor();
  await readout.filter({ hasText: "RS Line 1년 이력 부족" }).waitFor();
  assert.equal(await canvas.evaluate(element => (element.rsLabels ?? []).length), 0, "No RS axis without a base");
  assert.equal(benchmarkAsks(), asked, "The benchmark is not read twice");
  await page.keyboard.press("ArrowUp");
  await selected.filter({ hasText: "ST001" }).waitFor();
  // 3x3 view: every stock chart has the switch and the readable axes.
  await page.getByRole("button", { name: "3×3", exact: true }).click();
  await page.locator(".grid-card canvas").first().waitFor();
  assert.equal(await page.locator(".grid-card").getByRole("switch", { name: "RS", exact: true }).count(), 9);
  await page.locator(".grid-card .readout").filter({ hasText: hasLine }).first().waitFor();
  if (shots) await page.locator(".grid-card").first().scrollIntoViewIfNeeded();
  if (shots) await page.screenshot({ path: shots + "/rsline-grid-" + width + ".png" });
  await page.getByRole("button", { name: "목록", exact: true }).click();
  await canvas.waitFor();
  // The choice is kept across reloads; off hides the line and the axis and reads nothing for RS.
  await page.reload();
  await page.getByRole("switch", { name: "RS", checked: true }).waitFor();
  await rsSwitch.click();
  await page.getByRole("switch", { name: "RS", checked: false }).waitFor();
  assert.equal(await canvas.evaluate(element => (element.rsLabels ?? []).length), 0, "No RS drawing while off");
  const afterOff = benchmarkAsks();
  await page.getByRole("button", { name: "일봉", exact: true }).click();
  await page.getByRole("button", { name: "주봉", exact: true }).click();
  assert.equal(benchmarkAsks(), afterOff, "No RS request while the switch is off");
  await page.reload();
  await page.getByRole("switch", { name: "RS", checked: false }).waitFor();
  assert.equal(await page.locator(".readout", { hasText: /RS Line/ }).count(), 0);
}

// New listing under a year old (docs/rs-rating.md): 100 on its verified first trading day, only when that day is also
// the first saved bar; after a year, or without a verified day, the one-year rule is unchanged.
async function assertRsNewListing(page) {
  const listed = new Date(latestDay - 249 * 86400000).toISOString().slice(0, 10);  // ST002's first bar
  const ratio = bar => (101 + bar - 150) / ((101 + bar) * (1 + .002 * bar));  // ST002 bar n is benchmark bar n + 150
  const value = new Intl.NumberFormat("ko", { maximumFractionDigits: 2 }).format(100 * ratio(latestBar) / ratio(150));
  const canvas = page.locator(".split .chart canvas");
  const readout = page.locator(".split .readout");
  const selected = page.locator('tr[aria-selected="true"] .asset-name');
  let dates = {};
  const route = async handler => {
    const response = await handler.fetch();
    const body = await response.json();
    for (const row of body.rows) {
      if (dates[row.symbol]) Object.assign(row, { rs_listing_date: dates[row.symbol], rs_listing_kind: "ipo",
        rs_listing_source: "https://exchange.example/listing", rs_listing_grade: "official" });
    }
    await handler.fulfill({ response, json: body });
  };
  const open = async symbol => {
    await page.reload();
    await page.getByRole("switch", { name: "RS", exact: true }).waitFor();
    await page.locator("tbody .asset-name").first().focus();
    for (let step = 0; step < 5 && await selected.textContent() !== symbol; step++) await page.keyboard.press("ArrowDown");
    await selected.filter({ hasText: symbol }).waitFor();
  };
  await page.route("**/api/catalog", route);
  await page.getByRole("switch", { name: "RS", exact: true }).click();
  dates = { ST002: listed };
  await open("ST002");
  const line = new RegExp("RS Line " + value.replace(".", "\\.") + "$");  // the value line carries the number only
  await readout.filter({ hasText: line }).waitFor();
  assert.equal(await canvas.getAttribute("data-rs-base"), listed);
  const basis = "RS 기준 상장일 " + listed + " 종가=100 · IPO · 공식 발표";
  assert.equal(await readout.getAttribute("title"), basis + " · https://exchange.example/listing");
  assert.equal(await canvas.getAttribute("aria-description"), basis + " · https://exchange.example/listing");
  await readout.click();  // touch screens have no tooltip
  assert.equal(await readout.textContent(), basis);
  await page.getByRole("button", { name: "일봉", exact: true }).click();
  await readout.filter({ hasText: line }).waitFor();
  assert.equal(await canvas.getAttribute("data-rs-base-value"), "100", "The listing day is exactly 100");
  await page.getByRole("button", { name: "주봉", exact: true }).click();
  // A day that is not the first saved bar (another security, partial history) is not used.
  dates = { ST002: new Date(latestDay - 248 * 86400000).toISOString().slice(0, 10) };
  await open("ST002");
  await readout.filter({ hasText: "RS Line 1년 이력 부족" }).waitFor();
  assert.equal(await readout.getAttribute("title"), null, "No stale listing tooltip");
  // Listed more than a year ago: the rolling one-year base.
  dates = { ST001: new Date(latestDay - 399 * 86400000).toISOString().slice(0, 10) };
  await open("ST001");
  await readout.filter({ hasText: /RS Line [\d.,]+$/ }).waitFor();
  assert.equal(await canvas.getAttribute("data-rs-base"), "2025-01-22");
  assert.equal(await readout.getAttribute("title"), null);
  assert.equal(await canvas.getAttribute("aria-description"), null);
  await page.unroute("**/api/catalog", route);
  await page.getByRole("switch", { name: "RS", exact: true }).click();
  await page.reload();
  await page.getByRole("switch", { name: "RS", checked: false }).waitFor();
}

// MA ▾: per-period multi-select shared by all charts, applied at once with the menu left open, kept across reloads.
// Every row is one line: checkbox 14px | period | swatch 24px in fixed columns, centred, 28px high.
async function assertMaRows(list) {
  const rows = await list.locator(".ma-item").evaluateAll(items => items.map(item => {
    const rect = node => node.getBoundingClientRect();
    const [box, text, swatch] = [item.querySelector("input"), item.querySelector("span:not(.ma-swatch)"), item.querySelector(".ma-swatch")].map(node => rect(node));
    return { row: rect(item), box, text, swatch };
  }));
  assert(rows.length >= 4);
  for (const { row, box, text, swatch } of rows) {
    assert(Math.abs(row.height - 28) < .6, "Row height 28px: " + row.height);
    assert(Math.abs(box.width - 14) < .6 && Math.abs(box.height - 14) < .6, "Checkbox 14px");
    assert(Math.abs(swatch.width - 24) < .6, "Swatch 24px");
    const centre = row.top + row.height / 2;
    for (const part of [box, text, swatch]) assert(Math.abs(part.top + part.height / 2 - centre) < 1.2, "Vertically centred");
    assert(box.right <= text.left + .5 && text.right <= swatch.left + .5, "One horizontal line: checkbox, period, swatch");
    assert(text.height < 20, "The period does not wrap");
  }
  for (const key of ["box", "swatch"]) {
    assert(rows.every(item => Math.abs(item[key].left - rows[0][key].left) < .6), key + " column is fixed");
  }
  assert(rows.every((item, index) => index === 0 || Math.abs(item.row.top - rows[index - 1].row.bottom) < .6), "No extra gaps between rows");
}

async function assertMaMenu(page) {
  const chart = page.locator(".split .chart");
  const canvas = chart.locator("canvas");
  const menu = chart.locator(".ma-menu");
  const list = menu.locator(".ma-list");
  const shown = () => canvas.evaluate(element => Object.keys(element.chartTrace.averages).filter(color => color !== "#d97706").sort());
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem("radar-sites-ma-selection") || "null"));
  const [rsBox, maBox] = await Promise.all([chart.getByRole("switch", { name: "RS", exact: true }), menu.getByRole("button", { name: /MA/ })]
    .map(item => item.boundingBox()));
  assert(Math.abs(rsBox.y + rsBox.height / 2 - maBox.y - maBox.height / 2) < 2 && maBox.x >= rsBox.x + rsBox.width - 1, "MA menu sits right of the RS switch");
  await page.getByRole("button", { name: "주봉", exact: true, pressed: true }).waitFor();
  await menu.getByRole("button", { name: /MA/ }).click();
  assert.deepEqual(await list.locator("label").allTextContents(), ["10주", "20주", "30주", "40주"]);
  await assertMaRows(list);
  assert.deepEqual(await shown(), ["#16a34a"], "Default is the 30-week line");
  assert.equal(await list.getByRole("checkbox", { name: "30주" }).isChecked(), true);
  await list.getByRole("checkbox", { name: "10주" }).check();
  await list.getByRole("checkbox", { name: "40주" }).check();
  assert(await list.isVisible(), "The menu stays open for repeated choices");
  assert.deepEqual(await shown(), ["#16a34a", "#2563eb", "#f97316"]);
  assert.deepEqual(await canvas.evaluate(element => element.averageWidths["#2563eb"]), 1);
  assert.match(await chart.locator(".readout").textContent(), /10주선 .*30주선 .*40주선 /);
  await list.getByRole("checkbox", { name: "30주" }).uncheck();
  await list.getByRole("checkbox", { name: "10주" }).uncheck();
  await list.getByRole("checkbox", { name: "40주" }).uncheck();
  assert.deepEqual(await shown(), [], "All lines can be cleared");
  await list.getByRole("checkbox", { name: "20주" }).check();
  // Daily keeps its own selection.
  await page.getByRole("button", { name: "일봉", exact: true }).click();
  await menu.getByRole("button", { name: /MA/ }).click();
  assert.deepEqual(await list.locator("label").allTextContents(), ["10일", "20일", "50일", "100일", "150일", "200일"]);
  await assertMaRows(list);
  assert.deepEqual(await shown(), ["#16a34a"]);
  await list.getByRole("checkbox", { name: "200일" }).check();
  await list.getByRole("checkbox", { name: "10일" }).check();
  assert.deepEqual(await shown(), ["#16a34a", "#2563eb", "#dc2626"]);
  // Zoom keeps the choice; so does a reload.
  const box = await canvas.boundingBox();
  await canvas.focus();
  await page.mouse.move(box.x + box.width / 2, box.y + 50);
  await page.mouse.wheel(0, -250);
  assert.deepEqual(await shown(), ["#16a34a", "#2563eb", "#dc2626"]);
  assert.deepEqual(await stored(), { daily: [10, 50, 200], weekly: [20] });
  await page.reload();
  await page.getByRole("button", { name: "일봉", exact: true, pressed: true }).waitFor();
  assert.deepEqual(await shown(), ["#16a34a", "#2563eb", "#dc2626"]);
  await page.getByRole("button", { name: "주봉", exact: true }).click();
  assert.deepEqual(await shown(), ["#9333ea"]);
  // Back to the defaults so later checks see the former chart.
  await page.evaluate(() => localStorage.removeItem("radar-sites-ma-selection"));
  await page.reload();
  await page.getByRole("button", { name: "주봉", exact: true, pressed: true }).waitFor();
  assert.deepEqual(await shown(), ["#16a34a"]);
}

async function captureChart(canvas) {
  return canvas.evaluate(element => element.chartTrace);
}

function assertSameX(...positions) {
  assert(positions.every(x => Math.abs(x - positions[0]) < .01), positions.join(", "));
}

// Favorites-only ATR, pivot and structural stop: values, sorting, detail, confirmation, recheck and isolation.
async function assertWatchLevels(page, width, navigate) {
  const ids = ["ST090", "ST091", "ST092", "ST093", "ST094"].map(symbol => "us-research/NAS:" + symbol);
  const api = (path, method, body) => page.evaluate(async ([path, method, body]) => {
    const response = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, [path, method, body]);
  for (const id of ids) assert.equal((await api("/api/favorites", "PUT", { id })).status, 200);
  // ST094 has 20 sessions: confirm an exact 8% risk there (pivot 125, stop 115) to check the boundary.
  const st094 = levelBars.ST094.at(-1);
  assert.equal((await api("/api/favorites/levels", "PUT", { id: ids[4], pivot: 125, stop: 115, pivot_kind: "user", stop_kind: "user",
    pivot_date: null, stop_date: null, ref_date: st094[0], ref_close: st094[4] })).status, 200);
  // Invalid input is refused: stop at or above the pivot, bad kinds and malformed IDs.
  for (const body of [{ id: ids[0], pivot: 100, stop: 100, pivot_kind: "user", ref_date: "2026-01-23", ref_close: 1 },
    { id: ids[0], pivot: 100, stop: 90, pivot_kind: "other", ref_date: "2026-01-23", ref_close: 1 },
    { id: "bad", pivot: 100, pivot_kind: "user", ref_date: "2026-01-23", ref_close: 1 }]) {
    assert.equal((await api("/api/favorites/levels", "PUT", body)).status, 400);
  }
  await page.reload();
  await navigate("관심");
  const table = page.locator(".favorites-workspace .candidate-list-panel .table-wrap");
  const rowOf = symbol => table.locator("tbody tr:not(.level-detail-row)").filter({ has: page.getByRole("button", { name: symbol, exact: true }) });
  const cells = async symbol => {
    const row = rowOf(symbol);
    return Object.fromEntries(await Promise.all(["atr20_pct", "pivot_gap", "pivot_risk"].map(async key =>
      [key, await row.locator("td.col-" + key).evaluate(cell => {
        const copy = cell.cloneNode(true);
        for (const hidden of copy.querySelectorAll(".visually-hidden")) hidden.remove();
        return copy.textContent.trim();
      })])));
  };
  await table.locator("td.col-pivot_gap").filter({ hasText: "미형성" }).first().waitFor();
  const before = await cells("ST090");
  assert.match(before.atr20_pct, /^\d+\.\d%$/);
  assert.equal(before.pivot_gap, "+3.9%");
  assert.deepEqual(await cells("ST091"), { ...await cells("ST091"), pivot_gap: "+6.8%", pivot_risk: "−14.7%" });
  assert.equal(await rowOf("ST091").locator(".risk-high").count(), 1);
  assert.match((await cells("ST092")).pivot_gap, /^돌파 후 \+\d+\.\d%$/);
  assert.deepEqual(await cells("ST093"), { atr20_pct: (await cells("ST093")).atr20_pct, pivot_gap: "미형성", pivot_risk: "—" });
  // 20 sessions: ATR is missing (not 0%); the confirmed exact 8% risk is shown without emphasis.
  assert.deepEqual(await cells("ST094"), { atr20_pct: "—", pivot_gap: (await cells("ST094")).pivot_gap, pivot_risk: "−8.0%" });
  assert.equal(await rowOf("ST094").locator(".risk-high").count(), 0);
  // Cells hold one line; numbers are right-aligned.
  for (const key of ["atr20_pct", "pivot_gap", "pivot_risk"]) {
    assert.equal(await table.locator("td.col-" + key).first().evaluate(cell => getComputedStyle(cell).textAlign), "right");
  }
  assert(await table.locator("tbody tr:not(.level-detail-row) td.col-pivot_gap").evaluateAll(items =>
    items.every(item => item.getBoundingClientRect().height < 46)));
  // 피벗까지 sorts below/at nearest first, then above, then 미형성; ATR and risk put missing values last.
  const names = () => table.locator("tbody tr:not(.level-detail-row) .asset-name").allTextContents();
  await table.getByRole("button", { name: "피벗까지", exact: true }).click();
  assert.deepEqual(await names(), ["ST090", "ST091", "ST094", "ST092", "ST093"]);
  await table.getByRole("button", { name: "피벗까지", exact: true }).click();
  assert.deepEqual(await names(), ["ST094", "ST091", "ST090", "ST092", "ST093"]);
  await table.getByRole("button", { name: "ATR (20) %", exact: true }).click();
  assert.equal((await names()).at(-1), "ST094");
  await table.getByRole("button", { name: "피벗 진입 위험", exact: true }).click();
  // Descending: −7.9% (ST090 automatic handle), −8.0%, then the −14.7% bases; 미형성 last.
  assert.deepEqual((await names()).slice(0, 2), ["ST090", "ST094"]);
  assert.equal((await names()).at(-1), "ST093");
  // The name keeps opening the chart; a separate toggle opens the detail by keyboard.
  await rowOf("ST090").getByRole("button", { name: "ST090", exact: true }).click();
  assert.equal(await rowOf("ST090").getAttribute("aria-selected"), "true");
  assert.equal(await table.locator(".level-detail-row").count(), 0);
  const toggle = rowOf("ST090").getByRole("button", { name: "ST090 피벗·손절 상세" });
  await toggle.focus();
  await page.keyboard.press("Enter");
  const panel = table.locator(".level-panel");
  await panel.waitFor();
  assert.equal(await rowOf("ST090").getByRole("button", { name: "ST090 피벗·손절 상세" }).getAttribute("aria-expanded"), "true");
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.levelToggle), "us-research/NAS:ST090");
  const detail = await panel.textContent();
  for (const text of ["자동 후보 · 확인일", "핸들/짧은 수축", "핸들 저점", "기준 봉 ", "121.73 · 2026-01-23 종가", "선정 이유", "참고용"]) {
    assert(detail.includes(text), text + " in " + detail);
  }
  // The toggle and detail stay inside the visible list width (no clipping) on desktop and mobile.
  const fits = await panel.evaluate(node => {
    const wrap = node.closest(".table-wrap").getBoundingClientRect(), box = node.getBoundingClientRect();
    return box.left >= wrap.left - 1 && box.right <= wrap.right + 1;
  });
  assert(fits, "detail panel fits the list");
  const toggleBox = await rowOf("ST090").locator(".level-toggle").boundingBox();
  const wrapBox = await table.boundingBox();
  assert(toggleBox.x >= wrapBox.x && toggleBox.x + toggleBox.width <= wrapBox.x + wrapBox.width);
  if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/watch-levels-detail-" + width + ".png" });
  // Daily chart: automatic candidates are dashed lines.
  await page.locator(".favorites-workspace .chart").getByRole("button", { name: "일봉", exact: true }).click();
  const canvas = page.locator(".favorites-workspace .chart canvas");
  await page.locator(".favorites-workspace .chart-footer").filter({ hasText: "(자동 후보)" }).waitFor();
  await page.waitForFunction(() => document.querySelector(".favorites-workspace .chart canvas")?.levelStrokes?.length >= 2);
  assert.deepEqual(await canvas.evaluate(node => node.levelStrokes.slice(-2)), [
    { color: "#0f766e", dash: "6,4" }, { color: "#c2410c", dash: "6,4" }]);
  // Confirm the HNGE values (edited from the automatic candidate).
  await panel.getByLabel("피벗").fill("126.40");
  await panel.getByLabel("구조적 손절").fill("114.02");
  await panel.getByRole("button", { name: "확정" }).click();
  await table.locator(".level-panel").filter({ hasText: "사용자 확정" }).waitFor();
  const confirmed = async () => {
    assert.deepEqual({ ...(await cells("ST090")), atr20_pct: "" }, { atr20_pct: "", pivot_gap: "+3.8%", pivot_risk: "−9.8%" });
    assert.equal(await rowOf("ST090").locator(".risk-high").count(), 1);
    assert.equal(await rowOf("ST090").locator(".risk-high .visually-hidden").textContent(), " (8% 초과)");
  };
  await confirmed();
  let text = await table.locator(".level-panel").textContent();
  for (const value of ["126.4 · 사용자 입력 · 기준 봉 없음", "114.02 · 사용자 입력", "−6.3%", "116.29 ·", "새 자동 후보"]) {
    assert(text.includes(value), value + " in " + text);
  }
  await page.locator(".favorites-workspace .chart-footer").filter({ hasText: "(확정)" }).waitFor();
  await page.waitForFunction(() => document.querySelector(".favorites-workspace .chart canvas")?.levelStrokes?.at(-1)?.dash === "");
  if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/watch-levels-confirmed-" + width + ".png" });
  // Reload (re-read), unstar and star again, a later daily bar and a study exclusion keep the confirmed values.
  await rowOf("ST090").locator(".favorite-star").click();
  await rowOf("ST090").waitFor({ state: "detached" });
  assert.equal((await api("/api/favorites", "PUT", { id: ids[0] })).status, 200);
  await page.route("**/api/history?*", async route => {
    const response = await route.fetch();
    const body = await response.json();
    if (route.request().url().includes(encodeURIComponent(ids[0]))) body.daily.push(["2026-01-24", 121, 124, 120, 123, 1000, 0]);
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/catalog", async route => {
    const response = await route.fetch();
    const body = await response.json();
    for (const row of body.rows) {
      if (row.id === ids[0]) Object.assign(row, { last_daily_date: "2026-01-24", study_status: "already_broken", study_breakout_price: null });
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await navigate("관심");
  await table.locator("td.col-pivot_gap").filter({ hasText: "미형성" }).first().waitFor();
  assert.deepEqual({ ...(await cells("ST090")), atr20_pct: "" }, { atr20_pct: "", pivot_gap: "+2.8%", pivot_risk: "−9.8%" });
  await page.unrouteAll({ behavior: "wait" });
  // Restated history (for example a split) asks for a recheck and never overwrites the saved values.
  db.prepare("UPDATE favorite_levels SET ref_close = ref_close * 2 WHERE asset_id = ?").run(ids[0]);
  await page.reload();
  await navigate("관심");
  await table.locator("td.col-pivot_gap").filter({ hasText: "재확인 필요" }).waitFor();
  assert.equal((await cells("ST090")).pivot_risk, "−9.8%");
  assert.equal(db.prepare("SELECT pivot, stop FROM favorite_levels WHERE asset_id = ?").get(ids[0]).pivot, 126.4);
  // Another account never sees the owner's values.
  const viewer = await worker.fetch(new Request(origin + "/api/favorites/levels",
    { headers: { "oai-authenticated-user-email": "viewer@example.invalid" } }), env);
  assert.deepEqual(await viewer.json(), []);
  // Back to the automatic candidate.
  await rowOf("ST090").getByRole("button", { name: "ST090 피벗·손절 상세" }).click();
  await table.getByRole("button", { name: "자동 후보로 되돌리기" }).click();
  await table.locator(".level-panel").filter({ hasText: "자동 후보 · 확인일" }).waitFor();
  assert.equal((await cells("ST090")).pivot_gap, "+3.9%");
  // The screener and the full stock list show none of the new columns or lines.
  await navigate("종목");
  assert.equal(await page.locator("th.col-pivot_gap, th.col-atr20_pct, th.col-level_detail").count(), 0);
  assert.equal(await page.locator(".chart-footer").filter({ hasText: "피벗" }).count(), 0);
  await navigate("스크리너");
  assert.equal(await page.locator("th.col-pivot_gap, th.col-atr20_pct, th.col-level_detail").count(), 0);
  for (const id of ids) await api("/api/favorites", "DELETE", { id });
  for (const id of ids) await api("/api/favorites/levels", "DELETE", { id });
}

try {
  for (const width of [1440, 1880, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const failures = [];
    page.on("pageerror", error => failures.push(error.message));
    rsRequests.length = 0;
    page.on("request", request => rsRequests.push(request.url()));
    await page.addInitScript(() => {
      const key = "radar-sites-view-preferences";
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
        markets: { display: "heat" }, sectors: { display: "heat" },
      }));
    });
    // Phones fold the filters behind one button (assertPhoneLayout); the shared checks run with them unfolded.
    if (width === 390) await page.addInitScript(() => new MutationObserver(() =>
      document.querySelector('.filter-toggle[aria-expanded="false"]')?.click())
      .observe(document, { childList: true, subtree: true }));
    if (fixture) await page.addInitScript(() => {
      const ctx = CanvasRenderingContext2D.prototype;
      const scale = ctx.scale, fillText = ctx.fillText, fillRect = ctx.fillRect;
      const tracked = ["#2563eb", "#9333ea", "#16a34a", "#f97316", "#92400e", "#dc2626", "#d97706"];
      const beginPath = ctx.beginPath, moveTo = ctx.moveTo, lineTo = ctx.lineTo, stroke = ctx.stroke;
      ctx.scale = function (...args) {
        this.canvas.chartTrace = { candles: [], volumes: [], averages: {}, dates: [], cursor: null };
        this.canvas.rsLabels = [];
        scale.apply(this, args);
      };
      ctx.fillText = function (label, x, ...args) {
        if (["#000000", "#fdfdfd"].includes(this.fillStyle)) (this.canvas.rsLabels ??= []).push([label, args[0]]);
        if (x === 2) (this.canvas.axisLabels ??= []).push(label);
        else if (this.textAlign === "center") this.canvas.chartTrace.dates.push(label);
        fillText.call(this, label, x, ...args);
      };
      ctx.fillRect = function (x, y, width, height) {
        this.canvas.chartTrace[this.globalAlpha < 1 ? "volumes" : "candles"].push(x + width / 2);
        fillRect.call(this, x, y, width, height);
      };
      ctx.beginPath = function () {
        this.pathX = [];
        beginPath.call(this);
      };
      ctx.moveTo = function (x, y) {
        this.pathX.push(x);
        moveTo.call(this, x, y);
      };
      ctx.lineTo = function (x, y) {
        this.pathX.push(x);
        lineTo.call(this, x, y);
      };
      ctx.stroke = function () {
        const pattern = this.getLineDash().join(",");
        if (pattern === "3,3") this.canvas.chartTrace.cursor = this.pathX[0];
        if (tracked.includes(this.strokeStyle)) {
          this.canvas.chartTrace.averages[this.strokeStyle] = this.pathX;
        }
        if (tracked.includes(this.strokeStyle)) (this.canvas.averageWidths ??= {})[this.strokeStyle] = this.lineWidth;
        if (["#0f766e", "#c2410c"].includes(this.strokeStyle)) {
          (this.canvas.levelStrokes ??= []).push({ color: this.strokeStyle, dash: pattern });
        }
        if (["#000000", "#fdfdfd"].includes(this.strokeStyle)) this.canvas.rsStroke = { width: this.lineWidth, dash: pattern, color: this.strokeStyle };
        stroke.call(this);
      };
    });
    const startup = performance.now();
    await page.goto(origin);
    if (packagePath && width === 1440) {
      const upload = page.getByLabel("시장 스냅샷 파일");
      const publish = page.getByRole("button", { name: "스냅샷 게시" });
      await upload.setInputFiles({ name: "invalid.radar", mimeType: "application/octet-stream", buffer: Buffer.from("invalid") });
      await publish.click();
      await page.getByText("게시 실패 · 스냅샷 파일 형식을 확인하세요.").waitFor();
      await upload.setInputFiles(packagePath);
      await publish.click();
    }
    await page.getByRole("heading", { name: "주간 브리핑", exact: true }).waitFor();
    assert.equal(await page.getByLabel("시장 스냅샷 파일").count(), 0);
    const briefingMs = Math.round(performance.now() - startup);
    const navigate = async label => {
      await page.getByRole("navigation").getByRole("button", { name: label, exact: true }).click();
      await page.getByRole("heading", { name: label, exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, label);
    };
    const checkPriceTicks = async pattern => {
      await page.locator(".readout").filter({ hasText: /거래량/ }).waitFor();
      // Price labels precede the volume labels: five and four, or three and the two ends on small charts.
      const [ticks, count] = await page.locator("canvas").evaluate(canvas => {
        const [prices, volumes] = canvas.clientHeight < 330 ? [3, 2] : [5, 4];
        return [canvas.axisLabels.slice(-volumes - prices, -volumes), prices];
      });
      assert.equal(new Set(ticks).size, count);
      for (const tick of ticks) assert.match(tick, pattern);
    };
    await navigate("국가/원자재");
    const markets = page.locator(".markets-workspace");
    const marketToolbar = markets.locator(".candidate-filter-panel");
    assert.equal(await markets.locator(".workspace-heading").evaluate(node => getComputedStyle(node).clipPath), "inset(50%)");
    assert.deepEqual(await markets.locator(".global-markets > .global-quote button").allTextContents(),
      ["전세계", "선진국", "신흥국"]);
    assert.equal(await markets.locator(".global-markets > *").count(), 3);
    await assertViewModeIcons(marketToolbar);
    await marketToolbar.getByRole("button", { name: "목록", exact: true, pressed: true }).waitFor();
    await page.getByRole("button", { name: "전세계", exact: true }).click();
    await page.locator(".chart-title h2").filter({ hasText: /^전세계$/ }).waitFor();
    assert.deepEqual((await markets.locator("thead th").allTextContents()).slice(0, 6),
      ["☆", "이름", "신규", "Stage", "26주 수익률", "1년 수익률"]);
    await assertCompactTable(markets.locator(".table-wrap"));
    if (width === 1440) {
      await assertDesktopTable(page, "ret26_pct");
      const centers = await marketToolbar.locator(":is(input,select,.list-view-controls)").evaluateAll(items =>
        items.map(item => {
          const rect = item.getBoundingClientRect();
          return rect.top + rect.height / 2;
        }));
      assert(Math.max(...centers) - Math.min(...centers) < 2, "Market filters share one desktop row");
    } else {
      assert((await markets.locator(".split .chart canvas").boundingBox()).height >= 170,
        "The pinned phone chart reserves space for the price and volume axes");
    }
    await page.getByRole("button", { name: "3×3", exact: true }).click();
    assert.equal(await page.locator(".grid-card").count(), 9);
    const gridLogs = page.locator(".grid-card").getByRole("switch", { name: "로그", exact: true });
    await gridLogs.first().click();
    assert.equal(await gridLogs.first().getAttribute("aria-checked"), "false");
    assert.equal(await gridLogs.nth(1).getAttribute("aria-checked"), "true");
    assert.equal(await page.locator(".grid-card").getByRole("switch", { name: "RS", exact: true }).count(), 0,
      "ETF and crypto charts have no RS switch");
    if (fixture) {
      const next = page.getByRole("button", { name: "다음 페이지", exact: true });
      const toolbarTop = await marketToolbar.evaluate(element => element.offsetTop);
      await next.click();
      assert.equal(await marketToolbar.evaluate(element => element.offsetTop), toolbarTop);
      await page.getByRole("button", { name: "목록", exact: true }).click();
      const table = page.locator(".split .table-wrap");
      await page.getByLabel("그룹", { exact: true }).selectOption("귀금속");
      await table.getByRole("button", { name: "금", exact: true }).waitFor();
      assert.equal(await table.locator("tbody .asset-name").count(), 1);
      await checkPriceTicks(/^0\.000\d*[1-9]$/);
      await page.getByRole("switch", { name: "로그" }).click();
      await checkPriceTicks(/^0\.000\d*[1-9]$/);
      await page.getByLabel("그룹", { exact: true }).selectOption("");
      if (width === 1440) {
        const clipped = table.getByRole("button", { name: /긴 국가 이름 0$/ });
        await clipped.hover();
        await page.getByRole("tooltip").filter({ hasText: /긴 국가 이름 0$/ }).waitFor();
        await table.evaluate(element => { element.scrollLeft = 160; element.scrollTop = 64; });
        await page.getByRole("tooltip").waitFor({ state: "detached" });
        const scrollLeft = await table.evaluate(element => element.scrollLeft);
        assert(scrollLeft > 0);
        const sticky = table.locator("thead th.col-name");
        assert.equal(await sticky.evaluate(element => Math.round(element.getBoundingClientRect().left -
          element.closest(".table-wrap").getBoundingClientRect().left)), 36);
        await table.evaluate(element => element.scrollTo(0, 0));
      }
      await table.getByRole("button", { name: "미국", exact: true }).click();
      await page.getByRole("button", { name: /^업종 보기( →)?$/ }).click();
      assert.equal(await page.getByLabel("국가 / 시장").inputValue(), "United States");
      await page.getByRole("button", { name: /^종목 보기( →)?$/ }).click();
      assert.equal(await page.getByLabel("국가 / 시장").inputValue(), "United States");
      await navigate("업종");
      await page.getByRole("button", { name: "← 국가 목록" }).click();
      await page.locator(".chart-title h2").filter({ hasText: /^미국$/ }).waitFor();

      const marketOptions = await page.getByLabel("국가 / 시장").locator("option").allTextContents();
      assert(marketOptions.includes("중국 본토") && marketOptions.includes("홍콩"));
      assert(!marketOptions.includes("홍콩 상장 대형주"));
      const names = await table.locator("tbody .asset-name").allTextContents();
      const expected = ["미국", "일본", "중국 본토", "홍콩", "금", "비트코인",
        ...Array.from({ length: 22 }, (_, index) => "상세 지역명을 보여 주는 긴 국가 이름 " + index)];
      assert.deepEqual(names.sort(), expected.sort());
      await table.getByRole("button", { name: "비트코인", exact: true }).click();
      await checkPriceTicks(/^\d{1,3},\d{3}$/);
      const tileNames = expected.map(name => name === "비트코인" ? "Bitcoin" : name);
      await page.getByRole("button", { name: "3×3", exact: true }).click();
      const gridNames = await page.locator(".grid-card h2").allTextContents();
      while (await next.isEnabled()) {
        await next.click();
        gridNames.push(...await page.locator(".grid-card h2").allTextContents());
      }
      assert.deepEqual(gridNames.sort(), [...tileNames, "전세계", "선진국", "신흥국"].sort());

      await page.getByRole("button", { name: "목록", exact: true }).click();
      for (const [marketName, symbol, sectorSymbol, benchmark, strength] of [
        ["중국 본토", "510300", "512000", "510300", "3.00%"],
        ["홍콩", "02800", "03033", "02800", "7.00%"],
      ]) {
        await table.getByRole("button", { name: marketName, exact: true }).click();
        await page.getByRole("img", { name: symbol + " 가격과 거래량" }).waitFor();
        await page.locator(".readout").filter({ hasText: /거래량/ }).waitFor();
        if (symbol === "02800") {
          await page.locator(".asset-heading").getByText("2800", { exact: true }).waitFor();
          await page.locator(".chart-footer").filter({ hasText: "수익률 HKD 기준" }).waitFor();
        }
        await page.getByRole("button", { name: /^업종 보기( →)?$/ }).click();
        const sectorLabel = symbol === "510300" ? "중국 · 배터리" : "홍콩 · 기술주";
        await page.locator("tbody").getByRole("button", { name: sectorLabel, exact: true }).click();
        await page.getByRole("img", { name: sectorSymbol + " 가격과 거래량" }).waitFor();
        await page.locator(".readout").filter({ hasText: /거래량/ }).waitFor();
        assert.equal(await page.locator(".chart-cap").count(), 0, "ETFs and markets show no market cap");
        assert.match(await page.locator(".asset-heading strong").textContent(), /Stage 2/);
        const footer = await page.locator(".chart-footer").textContent();
        assert(footer.includes("시장 대비 26주 (" + benchmark + ")") && footer.includes(strength), footer);
        await page.getByRole("button", { name: "← 국가 목록" }).click();
      }
    }
    await navigate("업종");
    const sectorWorkspace = page.locator(".sectors-workspace");
    const sectorToolbar = sectorWorkspace.locator(".candidate-filter-panel");
    const sectorPane = sectorWorkspace.locator(".table-wrap");
    assert.equal(await sectorWorkspace.locator(".workspace-heading").evaluate(node => getComputedStyle(node).clipPath), "inset(50%)");
    await assertViewModeIcons(sectorToolbar);
    await sectorToolbar.getByRole("button", { name: "목록", exact: true, pressed: true }).waitFor();
    assert.deepEqual((await sectorPane.locator("thead th").allTextContents()).slice(0, 6),
      ["☆", "업종", "신규", "Stage", "26주 수익률", "1년 수익률"]);
    await assertCompactTable(sectorPane);
    if (width === 1440) {
      await assertDesktopTable(page, "ret26_pct");
      const centers = await sectorToolbar.locator(":is(input,select,.list-view-controls)").evaluateAll(items =>
        items.map(item => {
          const rect = item.getBoundingClientRect();
          return rect.top + rect.height / 2;
        }));
      assert(Math.max(...centers) - Math.min(...centers) < 2, "Sector filters share one desktop row");
    }
    if (fixture) {
      const marketFilter = page.getByLabel("국가 / 시장", { exact: true });
      const sectorFilter = page.getByRole("combobox", { name: "업종", exact: true });
      const table = page.locator("tbody");
      const chart = page.locator(".chart-title h2");
      await marketFilter.selectOption("");
      const pager = sectorWorkspace.locator(".candidate-list-panel .compact-pager");
      assert.equal(await table.locator(".asset-name").count(), 100);
      assert.equal(await pager.locator("span").textContent(), "1 / 2");
      await pager.getByRole("button", { name: "다음 페이지" }).click();
      assert.equal(await pager.locator("span").textContent(), "2 / 2");
      await pager.getByRole("button", { name: "이전 페이지" }).click();
      assert.equal(await pager.locator("span").textContent(), "1 / 2");
      for (const label of ["미국 · 반도체(MVIS)", "미국 · 금융", "한국 · 반도체", "일본 · 게임·애니메이션",
        "일본 · 금속·소재", "중국 · 증권", "홍콩 · 기술주", "홍콩 · 역외 중국 인터넷"]) {
        await table.getByRole("button", { name: label, exact: true }).waitFor();
      }
      const bank = table.getByRole("button", { name: "중국 · 은행", exact: true });
      assert.equal(await bank.count(), 1);
      assert.equal(await table.getByRole("button", { name: "중국 · 증권", exact: true }).count(), 1);
      await bank.click();
      assert.equal(await chart.textContent(), "512800");
      const search = page.getByRole("searchbox", { name: "이 목록에서 검색" });
      await search.fill("중국 본토 · 은행");
      await search.press("Enter");
      assert.deepEqual(await table.locator(".asset-name").allTextContents(), ["중국 · 은행"]);
      assert.equal(await pager.count(), 0);
      await search.fill("512700");
      await search.press("Enter");
      await table.locator(".col-ret26_pct").filter({ hasText: /^\+18\.26%$/ }).waitFor();
      await bank.click();
      assert.equal(await chart.textContent(), "512700");
      await page.reload();
      await chart.filter({ hasText: /^512700$/ }).waitFor();
      assert.equal(await bank.count(), 1);
      assert.equal(await table.getByRole("row").filter({ has: page.getByRole("button", { name: "중국 · 은행", exact: true }) })
        .locator(".col-ret26_pct").textContent(), "+17.65%");
      await marketFilter.selectOption("중국 본토");
      assert.equal(await marketFilter.locator('option:checked').textContent(), "중국");
      await page.getByRole("button", { name: "3×3", exact: true }).click();
      assert((await sectorWorkspace.locator(".grid-card h2").allTextContents()).includes("512800"));
      assert(!(await sectorWorkspace.locator(".grid-card h2").allTextContents()).includes("512700"));
      await page.getByRole("button", { name: "목록", exact: true }).click();
      await marketFilter.selectOption("");
      await sectorFilter.selectOption("Semiconductors");
      assert.deepEqual((await table.locator(".asset-name").allTextContents()).sort(), ["미국 · 반도체(MVIS)", "한국 · 반도체"]);
      assert.equal(new URL(page.url()).searchParams.get("sector"), "Semiconductors");
      await marketFilter.selectOption("United States");
      assert.equal(await sectorFilter.locator('option[value="Semiconductors"]').textContent(), "미국 · 반도체");
      for (const query of ["미국 · 반도체", "SMH"]) {
        await search.fill(query);
        await search.press("Enter");
        assert.deepEqual(await table.locator(".asset-name").allTextContents(), ["미국 · 반도체(MVIS)"]);
      }
      if (fixture) await assertSectorRsLine(page, marketFilter, search, table);
      await marketFilter.selectOption("United States");
      for (const query of ["미국 · 반도체", "SMH"]) {
        await search.fill(query);
        await search.press("Enter");
      }
      await table.getByRole("button", { name: "미국 · 반도체(MVIS)", exact: true }).click();
      assert.equal(await chart.textContent(), "SMH");
      assert.equal(await page.locator(".asset-heading > span").last().textContent(), "Semiconductors");
      await page.getByRole("button", { name: "3×3", exact: true }).click();
      assert.equal(await chart.textContent(), "SMH");
      await page.getByRole("button", { name: "목록", exact: true }).click();
      await search.fill("");
      await search.press("Enter");
      await marketFilter.selectOption("Japan");
      await table.getByRole("button", { name: "일본 · 게임·애니메이션", exact: true }).click();
      await page.getByRole("button", { name: /^종목 보기( →)?$/ }).click();
      assert.equal(await marketFilter.inputValue(), "Japan");
      assert.equal(new URL(page.url()).searchParams.get("benchmark"), "2640");
      assert.deepEqual((await table.locator(".asset-name").allTextContents()).sort(), ["4816", "9766", "STALE", "WATCH", "WATCHLOW"]);
      assert.equal(await table.locator("tr", { hasText: "WATCHLOW" }).locator("td.col-stage_label").textContent(), "Stage 1+");
      await table.getByRole("button", { name: "9766", exact: true }).click();
      await page.getByRole("img", { name: "9766 가격과 거래량" }).waitFor();
      await page.locator(".readout").filter({ hasText: /거래량/ }).waitFor();
      await assertChartCap(page, ["시가총액 3.5조 엔"], "달러 환산 약 $23.0B");
      // Linked local industry wins over unrelated global theme membership, and back restores the stock.
      await page.getByRole("button", { name: "업종 보기", exact: true }).click();
      assert.equal(await marketFilter.inputValue(), "Japan");
      await chart.filter({ hasText: /^2640$/ }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("view"), "sectors");
      await page.goBack();
      await page.getByRole("img", { name: "9766 가격과 거래량" }).waitFor();
      await table.getByRole("button", { name: "4816", exact: true }).click();
      await page.getByText("저장된 차트 이력이 없습니다.", { exact: true }).waitFor();
      assert.equal(await table.locator('[aria-selected="true"] td.col-stage_label').textContent(), "보류");
      await navigate("업종");
      await chart.filter({ hasText: /^2640$/ }).waitFor();
      await marketFilter.selectOption("홍콩 상장 대형주");
      await table.getByRole("button", { name: "홍콩 · 기술주", exact: true }).click();
      await page.getByRole("button", { name: /^종목 보기( →)?$/ }).click();
      assert.equal(await marketFilter.inputValue(), "홍콩");
      assert.equal(new URL(page.url()).searchParams.get("benchmark"), "03033");
      assert.deepEqual(await table.locator(".asset-name").allTextContents(), ["00700"]);
      await assertChartCap(page, ["시가총액 420억 HKD"]);
      await page.getByRole("button", { name: "업종 보기", exact: true }).click();
      await chart.filter({ hasText: /^03033$/ }).waitFor();
      assert.equal(await marketFilter.inputValue(), "홍콩 상장 대형주");
      await page.goBack();
      await assertChartCap(page, ["시가총액 420억 HKD"]);
      await navigate("업종");
      // A global theme ETF lists its linked holdings across every market.
      await marketFilter.selectOption("Global");
      await table.locator(".asset-name").first().click();
      await page.getByRole("button", { name: /^종목 보기( →)?$/ }).click();
      assert.equal(await marketFilter.inputValue(), "");
      assert.equal(new URL(page.url()).searchParams.get("benchmark"), "URA");
      assert.deepEqual((await table.locator(".asset-name").allTextContents()).sort(), ["9766", "ST010"]);
      await page.locator(".route-note").filter({ hasText: "구성 종목 4개 중 2개 연결 · 편입 비중 61.5%" }).waitFor();
      // Left "종목" lifts only the automatic ETF-holdings limit, every time, and browser back restores it.
      for (let again = 0; again < 2; again += 1) {
        await navigate("종목");
        assert.equal(new URL(page.url()).searchParams.get("benchmark"), null);
        assert.equal(await page.locator(".route-note").count(), 0);
        assert((await table.locator(".asset-name").count()) > 2);
      }
      await page.goBack();
      await page.goBack();
      await page.locator(".route-note").filter({ hasText: "구성 종목 4개 중 2개 연결" }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("benchmark"), "URA");
      // Filters the user chose by hand survive the left "종목" menu.
      await navigate("종목");
      const manualSector = page.getByLabel("업종", { exact: true });
      const sectorChoice = (await manualSector.locator("option").evaluateAll(items => items.map(item => item.value))).find(Boolean);
      if (sectorChoice) {
        await manualSector.selectOption(sectorChoice);
        await navigate("종목");
        assert.equal(await manualSector.inputValue(), sectorChoice);
        assert.equal(new URL(page.url()).searchParams.get("linked"), null);
        await manualSector.selectOption("");
      }
      if (sectorChoice) {
        // A sector added by a sector chart's "종목 보기" (linked=1) is lifted by left "종목"; a shared link keeps working.
        const linkedUrl = new URL(page.url());
        linkedUrl.search = "";
        for (const [key, value] of [["view", "stocks"], ["market", ""], ["sector", sectorChoice], ["linked", "1"]]) linkedUrl.searchParams.set(key, value);
        await page.goto(linkedUrl.href);
        await page.getByRole("heading", { name: "종목", exact: true }).waitFor();
        assert.equal(await manualSector.inputValue(), sectorChoice);
        await navigate("종목");
        assert.equal(await manualSector.inputValue(), "");
        assert.equal(new URL(page.url()).searchParams.get("sector"), null);
        await page.goBack();
        assert.equal(await manualSector.inputValue(), sectorChoice);
      }
      for (let back = 0; back < 8 && new URL(page.url()).searchParams.get("benchmark") !== "URA"; back += 1) await page.goBack();
      await page.locator(".route-note").filter({ hasText: "구성 종목 4개 중 2개 연결" }).waitFor();
      await table.getByRole("button", { name: "ST010", exact: true }).click();
      const linkedIndustry = page.getByRole("button", { name: "업종 보기", exact: true });
      assert.match(await linkedIndustry.getAttribute("title"), /업종 연결 미확정/);
      await linkedIndustry.click();
      await chart.filter({ hasText: /^XLK$/ }).waitFor();
      assert.equal(await marketFilter.inputValue(), "United States");
      await page.goBack();
      await chart.filter({ hasText: /^ST010$/ }).waitFor();
      await navigate("업종");
      await marketFilter.selectOption("Japan");
      await chart.filter({ hasText: /^2640$/ }).waitFor();
    }
    await navigate("종목");
    const stockMarket = page.getByLabel("국가 / 시장");
    if (fixture) await stockMarket.selectOption("United States");
    assert.equal(await stockMarket.inputValue(), "United States");
    const stockWorkspace = page.locator(".stocks-workspace");
    const stockToolbar = stockWorkspace.locator(".candidate-filter-panel");
    const stockPane = stockWorkspace.locator(".table-wrap");
    assert.equal(await stockWorkspace.locator(".workspace-heading").evaluate(node => getComputedStyle(node).clipPath), "inset(50%)");
    await assertViewModeIcons(stockToolbar);
    assert.deepEqual((await stockPane.locator("thead th").allTextContents()).slice(0, 6),
      ["☆", "티커", "Stage", "26주 수익률", "시가총액", "1년 수익률"]);
    await assertCompactTable(stockPane, "market_cap_usd");
    const capCells = await stockPane.locator("td.col-market_cap_usd").evaluateAll(cells => cells.map(cell => [cell.textContent.trim(), cell.title]));
    assert(capCells.every(([text]) => /^(?:\$\d[\d,.]*[MBT]|—)$/.test(text)), "market caps use local-currency units");
    assert(capCells.some(([text]) => text === "$4.5B") ? capCells.some(([text, title]) => text === "$4.5B" && /출처 KIS · 수집일 2026-12-14 · .*기준일 미확인/.test(title)) : true,
      "KIS market cap tooltip names the source and collection date");
    if (width === 1440) {
      await assertDesktopTable(page, "ret26_pct");
      const centers = await stockToolbar.locator(":is(input,select,.list-view-controls)").evaluateAll(items =>
        items.map(item => {
          const rect = item.getBoundingClientRect();
          return rect.top + rect.height / 2;
        }));
      assert(Math.max(...centers) - Math.min(...centers) < 2, "Stock filters share one desktop row");
    }
    if (fixture) {
      const stockPager = stockWorkspace.locator(".candidate-list-panel .compact-pager");
      assert.equal(await stockPager.locator("span").textContent(), "1 / 2");
      await stockPager.getByRole("button", { name: "다음 페이지" }).click();
      assert.equal(await stockPager.locator("span").textContent(), "2 / 2");
      const classified = stockPane.locator("td.col-stage_label").filter({ hasText: /^Stage 4B-$/ });
      assert(await classified.evaluate(cell => cell.scrollWidth <= cell.clientWidth));
      const deferred = stockPane.locator("td.col-stage_label").filter({ hasText: /^보류$/ });
      assert.equal(await deferred.getAttribute("title"), "가격 이력 부족 · 연구 판정 보류");
      await stockPager.getByRole("button", { name: "이전 페이지" }).click();
      const sectorFilter = page.getByRole("combobox", { name: "업종", exact: true });
      assert.equal(await sectorFilter.locator('option[value="기술"]').textContent(), "미국 · 기술");
      await sectorFilter.selectOption("기술");
      await page.locator("tbody .asset-name").first().focus();
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator('tr[aria-selected="true"] .asset-name').textContent(), "ST001");
      await assertChartCap(page, ["시가총액 $2.1B"]);
      await assertRsOverlay(page, rsRequests, width);
      await assertRsNewListing(page);
      await assertMaMenu(page);
      await page.getByRole("button", { name: "일봉", exact: true }).click();
      // Daily opens on log by default; an explicit linear choice survives period switches and reloads.
      await page.getByRole("switch", { name: "로그", checked: true }).click();
      await page.getByRole("button", { name: "주봉", exact: true }).click();
      await page.getByRole("button", { name: "일봉", exact: true }).click();
      await page.getByRole("switch", { name: "로그", checked: false }).waitFor();
      await page.reload();
      await page.getByRole("button", { name: "일봉", exact: true, pressed: true }).waitFor();
      await page.getByRole("switch", { name: "로그", checked: false }).waitFor();
      const search = page.getByRole("searchbox", { name: "이 목록에서 검색" });
      await search.fill("ST104");
      await search.press("Enter");
      assert.equal(await page.locator("tbody tr").count(), 1);
    }
    await navigate("스크리너");
    const candidateGroups = page.getByRole("combobox", { name: "자산 유형" });
    const breakoutModes = page.getByRole("combobox", { name: "탐색 유형" });
    const filters = page.locator(".candidate-filter-panel");
    const viewModes = filters.getByRole("group", { name: "보기 방식" });
    const candidateTable = page.locator(".split-stage2 .table-wrap");
    await page.evaluate(() => document.fonts.ready);
    assert(await page.evaluate(() => Array.from(document.fonts).some(font =>
      font.family.includes("Radar Noto Sans KR") && font.status === "loaded")));
    const heading = page.getByRole("heading", { name: "스크리너" });
    assert.equal(await heading.locator("..").evaluate(node => getComputedStyle(node).clipPath), "inset(50%)");
    assert.equal(await page.getByRole("button", { name: /필터 (숨기기|표시)/ }).count(), 0);
    const scopes = await candidateGroups.boundingBox();
    const modes = await viewModes.boundingBox();
    if (width === 1440) assert(modes.x >= scopes.x + scopes.width - 1);
    else {
      const panel = await filters.boundingBox();
      assert(panel.x + panel.width - (modes.x + modes.width) < 12);
    }
    await assertViewModeIcons(filters);
    assert.equal(await breakoutModes.inputValue(), "study", "Stage 2 opens on study candidates");
    assert.equal(await filters.getByRole("checkbox", { name: "신규", exact: true }).isChecked(), true,
      "Stage 2 opens with new entries only");
    const defaultRs = filters.getByRole("checkbox", { name: "RS", exact: true });
    assert.equal(await defaultRs.isChecked(), true, "Stage 2 opens with the 13-week RS high only");
    await defaultRs.uncheck(); // the column checks need rows that do not depend on the RS high
    await assertBreakoutReturnsFit(candidateTable);
    if (width === 390) {
      await page.setViewportSize({ width: 320, height: 900 });
      await assertBreakoutReturnsFit(candidateTable);
      await page.setViewportSize({ width, height: 900 });
    }
    // The remaining checks start from the confirmed list, so change the defaults the way a user can.
    await breakoutModes.selectOption("confirmed");
    await filters.getByRole("checkbox", { name: "신규", exact: true }).uncheck();
    assert.deepEqual(await filters.locator("input[type=search], select").evaluateAll(inputs => inputs.map(input =>
      input.getAttribute("aria-label"))), ["이름·티커 검색", "탐색 유형", "자산 유형", "국가 / 시장", "업종", "Stage", "MTT"]);
    assert.deepEqual(await breakoutModes.locator("option").allTextContents(), ["전체", "돌파 확인", "돌파 대기", "스터디 후보"]);
    assert.deepEqual(await filters.getByRole("combobox", { name: "MTT" }).locator("option").allTextContents(),
      ["MTT 미적용", "MTT 완화 충족", "MTT 정식 충족"]);
    if (width === 1440) {
      const centers = await filters.locator(":is(input,select,.list-view-controls)").evaluateAll(items =>
        items.map(item => {
          const rect = item.getBoundingClientRect();
          return rect.top + rect.height / 2;
        }));
      assert(Math.max(...centers) - Math.min(...centers) < 2, "Stage 2 filters share one desktop row");
    }
    await assertCompactTable(candidateTable, "rs_rating");
    if (fixture) {
      assert.equal(await candidateTable.locator("tbody tr").count(), 100);
      const confirmedOrder = (await candidateTable.locator("tbody .asset-name").allTextContents()).slice(0, 9);
      assert.equal(await candidateTable.locator("th.col-ret26_pct").getAttribute("aria-sort"), "descending");
      await viewModes.getByRole("button", { name: "3×3" }).click();
      assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), confirmedOrder);
      await viewModes.getByRole("button", { name: "목록" }).click();
      const pager = page.locator(".candidate-list-panel .compact-pager");
      const newOnly = filters.getByRole("checkbox", { name: "신규", exact: true });
      await newOnly.check();
      await viewModes.getByRole("button", { name: "3×3" }).click();
      await page.locator(".grid-card").first().waitFor();
      assert.equal(await newOnly.isChecked(), true);
      await viewModes.getByRole("button", { name: "목록" }).click();
      assert.equal(await newOnly.isChecked(), true);
      await newOnly.uncheck();
      await pager.getByRole("button", { name: "다음 페이지" }).click();
      assert.match(await pager.innerText(), /2 \/ 2/);
      assert.equal(await filters.isVisible(), true);
      await pager.getByRole("button", { name: "이전 페이지" }).click();
    }
    const candidateCount = async () => (await page.locator(".data-range").count())
      ? Number((await page.locator(".data-range").textContent()).split("개")[0].replaceAll(",", "")) : 0;
    const allCount = await candidateCount();
    assert(allCount > 0);
    assert.equal(await candidateGroups.inputValue(), "");
    assert.deepEqual((await page.locator("thead th").allTextContents()).slice(0, 5), ["☆", "이름", "신규", "Stage", "26주 수익률"]);
    if (width === 1440) await assertDesktopTable(page, "ret26_pct");
    let groupedCount = 0;
    for (const group of ["국가 및 원자재", "업종", "종목"]) {
      await candidateGroups.selectOption({ label: group });
      groupedCount += await candidateCount();
      assert.equal(await page.getByRole("combobox", { name: "업종", exact: true }).count(),
        group === "국가 및 원자재" ? 0 : 1);
      if (fixture && group !== "종목") {
        const names = await page.locator("tbody .asset-name").allTextContents();
        for (const name of group === "업종" ? ["미국 · 반도체", "일본 · 게임·애니메이션"] : ["일본", "금", "비트코인"]) {
          assert(names.includes(name), name);
        }
      }
    }
    assert.equal(groupedCount, allCount);
    const joinedPeriods = page.getByRole("group", { name: "차트 주기" });
    assert(await joinedPeriods.evaluate(group => {
      const [daily, weekly] = group.querySelectorAll("button");
      return getComputedStyle(group).backgroundColor === "rgb(244, 246, 247)"
        && getComputedStyle(weekly).backgroundColor !== getComputedStyle(daily).backgroundColor
        && daily.getBoundingClientRect().right === weekly.getBoundingClientRect().left;
    }));
    if (fixture) {
      await page.goto(origin + "/?view=stage2&scope=japan-research&assetType=crypto_asset&benchmark=2640&candidateMode=confirmed");
      await candidateGroups.waitFor();
      await filters.getByRole("checkbox", { name: "신규", exact: true }).uncheck(); // new entries only is the default
      assert.equal(await candidateCount(), allCount);
      assert.equal(await page.getByLabel("분석 범위").count(), 0);
      assert.equal(await page.getByLabel("자산 영역").count(), 0);
      const sector = page.getByRole("combobox", { name: "업종", exact: true });
      await page.getByLabel("국가 / 시장").selectOption("South Korea");
      await sector.selectOption("Semiconductors");
      await candidateGroups.selectOption("markets");
      assert.equal(await page.getByLabel("국가 / 시장").inputValue(), "");
      assert.equal(await sector.count(), 0);
      assert(await candidateCount() > 1);
      await candidateGroups.selectOption("stocks");
      await page.getByLabel("국가 / 시장").selectOption("Japan");
      assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["9766"]);
      const stage = page.getByRole("combobox", { name: "Stage", exact: true });
      await stage.selectOption("Stage 2A");
      assert.equal(await page.locator("tbody .asset-name").count(), 0);
      await stage.selectOption("Stage 2B");
      assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["9766"]);
      const search = page.getByRole("searchbox", { name: "이름·티커 검색" });
      for (const query of ["일본 테스트 종목", "9766"]) {
        await search.fill(query);
        await search.press("Enter");
        assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["9766"]);
      }
      await page.addInitScript(() => {
        const setLineDash = CanvasRenderingContext2D.prototype.setLineDash;
        CanvasRenderingContext2D.prototype.setLineDash = function (pattern) {
          if (pattern.join(",") === "5,4") this.canvas.dataset.breakoutLine = "true";
          return setLineDash.call(this, pattern);
        };
      });
      await page.goto(origin + "/?view=stage2&candidateMode=watch&market=Japan");
      await candidateTable.waitFor();
      await filters.getByRole("checkbox", { name: "신규", exact: true }).uncheck(); // new entries only is the default
      assert.deepEqual(await page.locator("thead th").allTextContents(),
        ["☆", "이름", "Stage", "남은 상승률", "26주 수익률", "RS Rating"]);
      assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["돌파 대기 테스트", "WATCHLOW"]);
      // Stage 1+ waits below a valid prior high and joins the breakout watch with its own filter.
      const watchStage = filters.getByRole("combobox", { name: "Stage", exact: true });
      assert.deepEqual(await watchStage.locator("option").allTextContents(), ["전체 Stage", "Stage 1+", "Stage 1/3"]);
      await watchStage.selectOption("Stage 1+");
      assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["WATCHLOW"]);
      await watchStage.selectOption("");
      assert.match(await page.locator("td.col-breakout_gap_pct").first().textContent(), /2\.50%/);
      assert.equal(await page.locator("th.col-ret26_pct").getAttribute("aria-sort"), "descending");
      if (width === 1440) await assertDesktopTable(page, "ret26_pct");
      await page.getByRole("img", { name: /^WATCH .*예상 돌파 가격/ }).waitFor();
      await page.locator('.split canvas[data-breakout-line="true"]').waitFor();
      const star = candidateTable.getByRole("button", { name: "돌파 대기 테스트 관심종목" });
      await star.click();
      await candidateTable.getByRole("button", { name: "돌파 대기 테스트 관심종목", pressed: true }).waitFor();
      await viewModes.getByRole("button", { name: "3×3" }).click();
      await page.locator(".grid-card").getByRole("img", { name: /^WATCH .*예상 돌파 가격/ }).waitFor();
      assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), ["WATCH", "WATCHLOW"]);
      await viewModes.getByRole("button", { name: "목록" }).click();
      await star.click();
      await candidateTable.getByRole("button", { name: "돌파 대기 테스트 관심종목", pressed: false }).waitFor();
      const newOnly = filters.getByRole("checkbox", { name: "신규", exact: true });
      const visibleNames = () => page.locator("tbody .asset-name").allTextContents();
      await candidateGroups.selectOption("stocks");
      await page.getByRole("combobox", { name: "업종", exact: true }).selectOption("게임·애니메이션");
      await newOnly.check();
      assert.deepEqual(await visibleNames(), ["돌파 대기 테스트"]);
      // The screener has no favorites-only filter; the star stays.
      assert.equal(await filters.getByRole("checkbox", { name: "관심 목록만" }).count(), 0);
      await viewModes.getByRole("button", { name: "3×3" }).click();
      assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), ["WATCH"]);
      await breakoutModes.selectOption("study");
      assert.equal(await newOnly.isChecked(), true);
      // RS starts on for study candidates; turning it off stays off across views and modes.
      const rsOnly = filters.getByRole("checkbox", { name: "RS", exact: true });
      assert.equal(await rsOnly.isChecked(), true);
      await rsOnly.uncheck();
      assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), ["9766"]);
      await viewModes.getByRole("button", { name: "목록" }).click();
      assert.deepEqual(await visibleNames(), ["9766"]);
      await breakoutModes.selectOption("confirmed");
      assert.equal(await newOnly.isChecked(), true);
      assert.deepEqual(await visibleNames(), []);
      await newOnly.uncheck();
      await candidateGroups.selectOption("");
      await breakoutModes.selectOption("watch");
      await breakoutModes.selectOption("confirmed");
      assert((await page.locator("tbody .asset-name").allTextContents()).includes("9766"));
      assert.equal(await page.getByText("돌파 대기 테스트", { exact: true }).count(), 0);
      await breakoutModes.selectOption("study");
      assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["WATCH", "9766"]);
      // Re-entries are badged beside the chart's Stage, never in the table, and only in the study mode.
      assert.equal(await rsOnly.isChecked(), false);
      assert.equal(await page.locator("tbody .reentry-entry").count(), 0);
      const chart = page.locator(".split .chart");
      const badgeAfterStage = chart.locator(".asset-heading strong + strong.reentry-entry");
      const chartHeights = [];
      for (const [name, count] of [["WATCH", 1], ["9766", 0], ["WATCH", 1]]) {
        await page.locator(`tbody .asset-name:text-is("${name}")`).click();
        await chart.locator(".asset-heading h2", { hasText: name === "WATCH" ? "WATCH" : "9766" }).waitFor();
        assert.equal(await badgeAfterStage.count(), count, name);
        assert.equal(await rsOnly.isChecked(), false, "Selecting a row keeps the choice");
        await chart.locator(".readout").getByText(/거래량/).waitFor();
        chartHeights.push((await chart.boundingBox()).height);
      }
      assert.equal(new Set(chartHeights).size, 1, "The badge does not change the chart height: " + chartHeights);
      const [headingBox, badgeBox] = await Promise.all([chart.locator(".asset-heading"), badgeAfterStage]
        .map(item => item.boundingBox()));
      assert(badgeBox.x + badgeBox.width <= headingBox.x + headingBox.width + 1, "Re-entry badge stays visible");
      assert.deepEqual((await page.locator("thead th").allTextContents()).slice(0, 6),
        ["☆", "이름", "Stage", "남은 상승률", "26주 수익률", "RS Rating"]);
      await viewModes.getByRole("button", { name: "3×3" }).click();
      assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), ["WATCH", "9766"]);
      assert.equal(await page.locator(".grid-card", { hasText: "WATCH" }).locator(".asset-heading .reentry-entry").count(), 1);
      assert.equal(await page.locator(".grid-card", { hasText: "9766" }).locator(".reentry-entry").count(), 0);
      assert.doesNotMatch((await page.locator(".grid-card .chart-footer-text").allInnerTexts()).join(), /재진입/);
      await assertChartCap(page, ["시가총액 미확인", "시가총액 3.5조 엔"]);
      await viewModes.getByRole("button", { name: "목록" }).click();
      await candidateTable.getByRole("button", { name: "남은 상승률" }).click();
      await candidateTable.getByRole("button", { name: "남은 상승률" }).click();
      assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), ["9766", "WATCH"]);
      await viewModes.getByRole("button", { name: "3×3" }).click();
      assert.deepEqual(await page.locator(".grid-card h2").allTextContents(), ["9766", "WATCH"]);
      await viewModes.getByRole("button", { name: "목록" }).click();
      await page.getByRole("combobox", { name: "업종", exact: true }).selectOption("게임·애니메이션");
      await candidateGroups.selectOption("stocks");
      await star.click();
      // A favorite never hides the other rows (no hidden favorites-only state in the screener).
      assert.deepEqual((await page.locator("tbody .asset-name").allTextContents()).sort(), ["9766", "WATCH"]);
      await viewModes.getByRole("button", { name: "3×3" }).click();
      await page.locator(".grid-card").getByRole("img", { name: /WATCH.*예상 돌파 가격 270 JPY/ }).waitFor();
      await page.locator('.grid-card canvas[data-breakout-line="true"]').first().waitFor();
      await viewModes.getByRole("button", { name: "목록" }).click();
      await breakoutModes.selectOption("watch");
      assert.equal(await candidateGroups.inputValue(), "stocks");
      assert.equal(await page.getByRole("combobox", { name: "업종", exact: true }).inputValue(), "게임·애니메이션");
      await candidateTable.getByRole("button", { name: "돌파 대기 테스트 관심종목", pressed: true }).waitFor();
      await page.getByRole("img", { name: /WATCH.*예상 돌파 가격 254\.5 JPY/ }).waitFor();
      await star.click();
      await breakoutModes.selectOption("study");
      await page.goto(origin + "/?view=stage2");
      assert.equal(await breakoutModes.inputValue(), "study");
      // Opening the screener applies both default conditions together; each can be cleared and set again.
      const studyNew = filters.getByRole("checkbox", { name: "신규", exact: true });
      const studyRs = filters.getByRole("checkbox", { name: "RS", exact: true });
      const shown = () => page.locator("tbody .asset-name").allTextContents();
      assert.deepEqual([await studyNew.isChecked(), await studyRs.isChecked()], [true, true]);
      assert.match(await studyRs.getAttribute("aria-description"), /13주 RS Line 최고/);
      assert.deepEqual(await shown(), [], "9766 is new without the RS high, WATCH has it but is a re-entry");
      await studyNew.uncheck();
      assert.equal(await studyRs.isChecked(), true);
      assert.deepEqual(await shown(), ["WATCH"]);
      await studyRs.uncheck();
      await studyRs.check();
      await studyNew.check();
      assert.deepEqual(await shown(), []);
      await studyRs.uncheck();
      assert.deepEqual(await shown(), ["9766"]);
      await page.reload();
      await studyRs.waitFor();
      assert.equal(await studyRs.isChecked(), false, "A cleared RS stays cleared after a reload");
      await studyNew.uncheck();
      for (const [group, name] of [["markets", "금"], ["sectors", "미국 · 기술"]]) {
        await candidateGroups.selectOption(group);
        assert.deepEqual(await page.locator("tbody .asset-name").allTextContents(), [name]);
      }
      await breakoutModes.selectOption("confirmed");
      await assertScreenerMtt(page, width);
    }
    await navigate("비교");
    const compare = page.locator(".compare-workspace");
    const topChart = compare.locator(".chart").first();
    const bottomChart = compare.locator(".chart").last();
    const topSearch = topChart.getByRole("button", { name: "상단 자산 검색" });
    const bottomSearch = bottomChart.getByRole("button", { name: "하단 자산 검색" });
    await topChart.locator(".readout").getByText(/거래량/).waitFor();
    assert.equal(await compare.locator("canvas").count(), 2);
    assert.equal(await compare.locator("select").count(), 0);
    assert.equal(await compare.getByRole("switch", { name: "로그" }).count(), 1);
    await topSearch.click();
    const topInput = topChart.getByRole("combobox", { name: "상단 자산 검색" });
    await topInput.fill("___no_match___");
    await topChart.getByRole("status").getByText("검색 결과가 없습니다.").waitFor();
    await topInput.press("Escape");
    assert.equal(await topSearch.getAttribute("aria-expanded"), "false");
    assert(await topSearch.evaluate(button => button === document.activeElement));
    await topSearch.click();
    await topInput.fill("EWJ");
    await topChart.getByRole("option", { name: /^EWJ/ }).first().waitFor();
    await topInput.press("Enter");
    await topChart.getByRole("img", { name: "EWJ 가격과 거래량" }).waitFor();
    await bottomChart.getByRole("img", { name: "QQQ 가격과 거래량" }).waitFor();
    await bottomSearch.click();
    await bottomChart.getByRole("combobox", { name: "하단 자산 검색" }).fill("Bitcoin");
    await bottomChart.getByRole("option", { name: /^BTC/ }).first().click();
    await topChart.getByRole("img", { name: "EWJ 가격과 거래량" }).waitFor();
    await bottomChart.getByRole("img", { name: "BTC 가격과 거래량" }).waitFor();
    await page.reload();
    await topChart.getByRole("img", { name: "EWJ 가격과 거래량" }).waitFor();
    await bottomChart.getByRole("img", { name: "BTC 가격과 거래량" }).waitFor();
    await page.getByRole("switch", { name: "로그", checked: true }).waitFor();
    await page.getByRole("button", { name: "일봉", exact: true }).click();
    await page.getByRole("switch", { name: "로그", checked: true }).waitFor();
    if (fixture) {
      const top = topChart.locator("canvas");
      const bottom = bottomChart.locator("canvas");
      await bottomChart.locator(".readout").getByText(/50일선/).waitFor();
      const [japan, crypto] = await Promise.all([captureChart(top), captureChart(bottom)]);
      assert.deepEqual(japan.dates, crypto.dates, "Comparison uses common date labels");
      assert.deepEqual(japan.candles, japan.volumes);
      assert.deepEqual(crypto.candles, crypto.volumes);
      const friday = crypto.candles.at(-15);
      const saturday = crypto.candles.at(-14);
      const tuesday = crypto.candles.at(-11);
      const step = saturday - friday;
      assert(step > 0);
      assertSameX(tuesday, friday + 4 * step);
      assertSameX(japan.candles.at(-10), friday);
      assertSameX(japan.candles.at(-9), tuesday);
      assert(!japan.candles.some(x => Math.abs(x - saturday) < .01));
      for (const chart of [japan, crypto]) {
        for (const color of ["#16a34a", "#d97706"]) {
          assertSameX(chart.averages[color].at(-1), chart.candles.at(-1));
        }
      }
      await top.dispatchEvent("pointermove", { clientX: (await top.boundingBox()).x + saturday });
      await topChart.locator(".readout").getByText("2026-01-10 · 거래 데이터 없음").waitFor();
      await bottomChart.locator(".readout").getByText(/^2026-01-10 · 시/).waitFor();
      const [japanHover, cryptoHover] = await Promise.all([captureChart(top), captureChart(bottom)]);
      assertSameX(japanHover.cursor, cryptoHover.cursor, saturday);
      await bottom.dispatchEvent("pointermove", { clientX: (await bottom.boundingBox()).x + tuesday });
      await topChart.locator(".readout").getByText(/^2026-01-13 · 시/).waitFor();
      await bottomChart.locator(".readout").getByText(/^2026-01-13 · 시/).waitFor();
      const before = (await captureChart(bottom)).candles;
      const box = await top.boundingBox();
      await top.focus();
      await page.mouse.move(box.x + box.width / 2, box.y + 50);
      await page.mouse.wheel(0, -250);
      await top.press("ArrowLeft");
      assert.notDeepEqual((await captureChart(bottom)).candles, before);
      await top.dispatchEvent("pointerleave");
      await top.press("Home");
      assert.deepEqual((await captureChart(bottom)).candles, before);
    }
    await page.locator(".readout").first().getByText(/50일선.*50일 거래량 평균/).waitFor();
    await navigate("데이터");
    if (fixture) {
      await page.getByRole("searchbox", { name: "전체 자산 검색" }).fill("EWJ");
      await page.getByRole("searchbox", { name: "전체 자산 검색" }).press("Enter");
        await page.locator(".search-workspace tbody tr").first().waitFor();
      const chart = page.locator(".chart").first();
      const canvas = chart.locator("canvas");
      await chart.getByRole("button", { name: "일봉", exact: true }).click();
      await chart.locator(".readout").getByText(/50일선/).waitFor();
      const { candles } = await captureChart(canvas);
      const friday = candles.at(-10), tuesday = candles.at(-9), wednesday = candles.at(-8);
      assertSameX(tuesday - friday, wednesday - tuesday);
      await canvas.dispatchEvent("pointermove", { clientX: (await canvas.boundingBox()).x + tuesday });
      await chart.locator(".readout").getByText(/^2026-01-13 · 시/).waitFor();
      assertSameX((await captureChart(canvas)).cursor, tuesday);
      await navigate("데이터");
    }
    if (fixture) {
      await navigate("연금");
      const pensionPanel = page.locator(".pension-workspace .candidate-filter-panel");
      const pensionTable = page.locator(".pension-workspace .candidate-list-panel table");
      const pensionNames = async () => pensionTable.locator("tbody .asset-name").allTextContents();
      assert.deepEqual(await pensionTable.locator("thead th").allTextContents(), ["☆", "이름", "Stage", "26주 수익률"]);
      assert.equal((await pensionNames()).length, 6);
      const controls = await pensionPanel.locator('input[type=search], select, input[type=checkbox], [role=group][aria-label="보기 방식"]')
        .evaluateAll(nodes => nodes.map(node => {
          const rect = node.getBoundingClientRect();
          return [node.getAttribute("aria-label") || node.closest("label")?.textContent.trim(), rect.left, rect.top + rect.height / 2];
        }));
      assert.deepEqual(controls.map(([label]) => label), ["이 목록에서 검색", "국가 / 시장", "업종", "Stage", "연금 투자한도",
        "신규 진입만", "관심 목록만", "보기 방식"]);
      if (width === 1440) {
        assert(Math.max(...controls.map(item => item[2])) - Math.min(...controls.map(item => item[2])) < 3, "pension filters share one row");
        assert(controls.every((item, index) => index === 0 || item[1] > controls[index - 1][1]), "pension filter order");
      }
      const panelBox = await page.locator(".pension-workspace .candidate-list-panel").boundingBox();
      const chartBox = await page.locator(".pension-workspace .chart").first().boundingBox();
      if (width === 1440) assert(Math.abs(panelBox.height - chartBox.height) < 3, "pension table and chart share a height");
      const limit = pensionPanel.getByRole("combobox", { name: "연금 투자한도" });
      await limit.selectOption("100");
      assert.deepEqual((await pensionNames()).sort(), ["TIGER 미국S&P500", "TIGER 미국나스닥100"]);
      await limit.selectOption("");
      await pensionPanel.getByRole("combobox", { name: "국가 / 시장" }).selectOption("대한민국");
      assert.equal((await pensionNames()).length, 3);
      await pensionPanel.getByRole("combobox", { name: "업종" }).selectOption("반도체");
      assert.deepEqual(await pensionNames(), ["KODEX 반도체"]);
      await pensionPanel.getByRole("combobox", { name: "업종" }).selectOption("");
      await pensionPanel.getByRole("combobox", { name: "국가 / 시장" }).selectOption("");
      const pensionNew = pensionPanel.getByRole("checkbox", { name: "신규 진입만" });
      await pensionNew.check();
      assert.deepEqual(await pensionNames(), ["KODEX 200"]);
      await pensionPanel.getByRole("button", { name: "3×3" }).click();
      await page.locator(".grid-card").first().waitFor();
      assert.equal(await page.locator(".grid-card").count(), 1);
      assert.equal(await pensionNew.isChecked(), true);
      await pensionPanel.getByRole("button", { name: "목록" }).click();
      await pensionNew.uncheck();
      await pensionTable.getByRole("button", { name: "TIGER 미국S&P500", exact: true }).click();
      const heading = page.locator(".pension-workspace .chart .asset-heading");
      assert.equal(await heading.innerText(), "TIGER 미국S&P500\n미국\n시장\n한도 100%\nStage 2");
      if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/pension-" + width + ".png" });
      await page.locator(".pension-workspace .chart-title .favorite-star").click();
      await page.locator(".pension-workspace .chart-title .favorite-star[aria-pressed=true]").waitFor();
      await pensionPanel.getByRole("checkbox", { name: "관심 목록만" }).check();
      assert.deepEqual(await pensionNames(), ["TIGER 미국S&P500"]);
      await pensionPanel.getByRole("checkbox", { name: "관심 목록만" }).uncheck();
      await page.locator(".pension-workspace .chart-title .favorite-star").click();
      await page.locator(".pension-workspace .chart-title .favorite-star[aria-pressed=false]").waitFor();
      const search = pensionPanel.getByRole("searchbox");
      await search.fill("나스닥");
      await search.press("Enter");
      assert.deepEqual(await pensionNames(), ["TIGER 미국나스닥100"]);
      await search.fill("");
      await search.press("Enter");
      // Other menus never list pension ETFs.
      await navigate("종목");
      assert.equal(await page.locator("tbody .asset-name", { hasText: "KODEX 200" }).count(), 0);
      await navigate("업종");
      assert.equal(await page.locator("tbody .asset-name", { hasText: "KODEX 200" }).count(), 0);
    }
    {
      // Global search autocomplete: preview before Enter, up to 8 results with ticker/name/country only.
      const box = page.getByRole("searchbox", { name: "전체 자산 검색" });
      const preview = page.locator("#global-search-results");
      await box.fill("SPY");
      await preview.waitFor();
      const options = preview.getByRole("option");
      assert.ok(await options.count() >= 1 && await options.count() <= 8);
      assert.equal(await options.first().locator("b").textContent(), "SPY", "Exact ticker first");
      assert.equal(await options.first().locator("small").count(), 1);
      assert.doesNotMatch(await options.first().textContent(), /Stage|%|시가총액/);
      // Escape closes; deleting the text closes; outside click closes; the typed text survives.
      await box.press("Escape");
      assert.equal(await preview.isHidden(), true);
      assert.equal(await box.inputValue(), "SPY");
      await box.fill("SP");
      await preview.waitFor();
      await box.fill("");
      assert.equal(await preview.isHidden(), true);
      await box.fill("SPY");
      await preview.waitFor();
      await page.locator("main").click({ position: { x: 5, y: 5 } });
      assert.equal(await preview.isHidden(), true);
      // Enter without choosing a preview keeps the full search page.
      await box.fill("SPY");
      await preview.waitFor();
      await box.press("Enter");
      await page.locator(".search-workspace tbody tr").first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get("view"), "search");
      // Keyboard choice opens that asset's chart.
      await box.fill("SPY");
      await preview.waitFor();
      await box.press("ArrowDown");
      await box.press("Enter");
      assert.equal(await preview.isHidden(), true);
      await page.locator(".asset-heading", { hasText: "SPY" }).first().waitFor();
      assert.ok(new URL(page.url()).searchParams.get("id"));
      // Mouse choice.
      await box.fill("QQQ");
      await preview.waitFor();
      await preview.getByRole("option").first().click();
      await page.locator(".asset-heading", { hasText: "QQQ" }).first().waitFor();
    }
    for (const [label, query] of [["국가/원자재", "SPY"], ["업종", "5128"], ["종목", "ST00"], ["스크리너", "ST00"], ["연금", "KODEX"], ["관심", "ST0"]]) {
      // Menu search autocomplete: stays in the menu, keeps its filters, Enter without a choice filters the list.
      await navigate(label);
      const menuBox = page.locator(".candidate-filter-panel form[role=search] input");
      const names = await page.locator(".split tbody .asset-name").allTextContents();
      if (!names.length) continue;
      const preview = page.locator("#list-search-results");
      const market = page.getByRole("combobox", { name: "국가 / 시장" });
      const before = await market.inputValue();
      const view = new URL(page.url()).searchParams.get("view");
      await menuBox.fill(query);
      await preview.waitFor();
      assert.ok(await preview.getByRole("option").count() <= 8, label);
      assert.doesNotMatch(await preview.textContent(), /Stage|%|시가총액/, label);
      await menuBox.press("Escape");
      assert.equal(await preview.isHidden(), true, label);
      await menuBox.fill(query);
      await preview.waitFor();
      const last = preview.getByRole("option").last();
      const symbol = await last.locator("b").textContent();
      const shownName = await last.locator("span").textContent();
      await menuBox.press("End");
      for (let step = await preview.getByRole("option").count(); step > 0; step--) await menuBox.press("ArrowDown");
      await menuBox.press("Enter");
      assert.equal(await preview.isHidden(), true, label);
      assert.equal(new URL(page.url()).searchParams.get("view"), view, label);
      assert.equal(await market.inputValue(), before, label + " keeps filters");
      await page.locator(".split .asset-heading", { hasText: label === "연금" ? shownName : symbol }).first().waitFor();
      // Without a chosen preview item, Enter runs the ordinary list filter.
      await menuBox.fill(query);
      await preview.waitFor();
      await menuBox.press("Enter");
      await page.locator(".split tbody tr").first().waitFor();
      assert.equal(await preview.isHidden(), true, label);
      await menuBox.fill("");
      await menuBox.press("Enter");
    }
    await page.getByRole("searchbox", { name: "전체 자산 검색" }).fill("SPY");
    await page.getByRole("searchbox", { name: "전체 자산 검색" }).press("Enter");
    await page.locator(".search-workspace .candidate-list-panel tbody tr").first().waitFor();
    // The search page shares the compact layout: no body title, one filter row, list and chart of equal height.
    assert.equal(await page.getByRole("heading", { name: "전체 자산 검색" }).count(), 0);
    const searchToolbar = page.locator(".search-workspace .candidate-filter-panel");
    await assertViewModeIcons(searchToolbar);
    assert.deepEqual(await page.locator(".search-workspace .candidate-list-panel thead th").allTextContents(), ["☆", "이름", "Stage", "26주 수익률"]);
    if (width === 1440) {
      const tops = await searchToolbar.locator("form[role=search], select, input[type=checkbox], .list-view-controls").evaluateAll(
        items => items.map(item => Math.round(item.getBoundingClientRect().top / 20)));
      assert.equal(new Set(tops).size, 1, "search filters share one row: " + tops);
      const [listBox, chartBox] = await Promise.all([".candidate-list-panel", ".chart"].map(selector =>
        page.locator(".search-workspace " + selector).first().boundingBox()));
      assert(Math.abs(listBox.height - chartBox.height) < 3, "search list and chart panels share one height");
      assert.equal(await page.locator(".search-workspace .candidate-list-panel").evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
    }
    if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/search-" + width + ".png" });
    await page.locator(".chart-title .favorite-star").click();
    await page.locator(".chart-title .favorite-star[aria-pressed=true]").waitFor();
    await navigate("관심");
    await page.locator("tbody tr").first().waitFor();
    await assertViewModeIcons(page.locator(".favorites-workspace .candidate-filter-panel"));
    assert.deepEqual(await page.locator(".favorites-workspace .candidate-list-panel thead th").allTextContents(),
      ["☆", "상세", "이름", "Stage", "26주 수익률", "ATR (20) %", "피벗까지", "피벗 진입 위험"]);
    {
      // Compact list: no value is cut off, and the list stays within 600px beside a wider chart on desktop.
      const cut = await page.locator(".favorites-workspace .candidate-list-panel tbody tr:not(.level-detail-row) td").evaluateAll(
        cells => cells.filter(cell => cell.scrollWidth > cell.clientWidth + 1 && !cell.classList.contains("col-name")).map(cell => cell.textContent));
      assert.deepEqual(cut, [], "favorites values are not truncated");
      if (width >= 1440) {
        const listBox = await page.locator(".favorites-workspace .candidate-list-panel").first().boundingBox();
        assert(listBox.width <= 601, "favorites list is at most 600px wide: " + listBox.width);
      } else {
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "mobile page does not scroll sideways");
      }
      const colors = await page.locator(".favorites-workspace .chart canvas").first().evaluate(c => [c.dataset.candleUp, c.dataset.candleDown]);
      assert.deepEqual(colors, ["#0f7a4f", "#c2373f"], "favorites candle colors");
    }
    if (width === 1440) {
      const [listBox, chartBox] = await Promise.all([".candidate-list-panel", ".chart"].map(selector =>
        page.locator(".favorites-workspace " + selector).first().boundingBox()));
      assert(Math.abs(listBox.height - chartBox.height) < 3, "favorites list and chart panels share one height");
    }
    if (process.env.RADAR_SHOTS) await page.screenshot({ path: process.env.RADAR_SHOTS + "/favorites-" + width + ".png" });
    await page.locator(".favorites-workspace .candidate-filter-panel").getByRole("button", { name: "3×3" }).click();
    await page.locator(".grid-card").first().waitFor();
    await page.locator(".favorites-workspace .candidate-filter-panel").getByRole("button", { name: "목록" }).click();
    await page.reload();
    await page.locator("tbody tr").first().waitFor();
    await page.locator(".chart-title .favorite-star").click();
    await page.getByText("조건에 해당하는 자산이 없습니다.").waitFor();
    if (fixture) await assertWatchLevels(page, width, navigate);
    await navigate("데이터");
    await page.locator(".status-workspace .status-jobs").first().waitFor();
    assert.deepEqual(await page.locator(".status-workspace .dash-kpi-head strong").allTextContents(), ["3", "1", "2"]);
    assert.deepEqual(await page.locator(".status-workspace .status-jobs").first().locator("thead th").allTextContents(),
      ["수집 대상", "정기 수집 일정", "최근 수집 기준일", "수집 상태"]);
    assert.deepEqual(await page.locator(".status-workspace .status-badge").allTextContents(), ["오류", "갱신 지연", "정상"]);
    assert(await page.locator(".status-coverage tbody tr").count() > 0);
    assert.equal(await page.locator(".status-details").getAttribute("open"), null);
    assert((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, "no page-level horizontal scroll");
    if (process.env.RADAR_SHOTS) {
      await page.screenshot({ path: process.env.RADAR_SHOTS + "/status-" + width + ".png", fullPage: true });
      await page.locator(".status-details > summary").click();
      await page.screenshot({ path: process.env.RADAR_SHOTS + "/status-open-" + width + ".png", fullPage: true });
    }
    assert.deepEqual(failures, []);
    if (fixture) {
      await assertTheme(page);
      await assertPageEnd(page, width);
      await assertDashboardFlows(width);
      if (width === 390) await assertPhoneLayout();
    }
    console.log(JSON.stringify({ width, briefingMs, menus: 9, charts: "weekly/daily and comparison", favorites: "add/reload/remove" }));
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
  db.close();
}
