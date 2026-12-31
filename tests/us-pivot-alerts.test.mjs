// Regression checks for the US pivot-proximity alert (docs/us-pivot-alerts.md).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  TICK_COLUMNS, TurnoverTracker, completedBars, formatAlert, formatUsdKorean, inBand, parseFrame, previousAtr, addToTape, tapeReport, tickTime,
  selectWatch, splitSuspect, tickIssues, turnoverComparisons, turnoverUse, validTick, Diagnostics,
} from "../automation/pivot-alerts-core.mjs";
import { SAMPLE_KEYS, SAMPLE_RULE, TURNOVER_SINCE, Watcher, probeAllowed, sendText } from "../automation/us-pivot-alerts.mjs";
import { MinuteVolume, parseBars } from "../automation/pivot-minute-volume.mjs";
import { minuteBarReader, sharedToken } from "../automation/kis-minute-bars.mjs";

const levels = createRequire(import.meta.url)("../sites/worker/levels.js");

// 2026-12-21 (EST): regular session 14:30-21:00 UTC; 60 previous sessions (weekdays, one early close).
const previous = [];
for (let day = Date.UTC(2026, 11, 18); previous.length < 60; day -= 86_400_000) {
  const weekday = new Date(day).getUTCDay();
  if (weekday === 0 || weekday === 6) continue;
  const date = new Date(day).toISOString().slice(0, 10);
  previous.push({ date, early: date === "2026-11-27" });
}
const session = { date: "2026-12-21", open: "2026-12-21T14:30:00Z", close: "2026-12-21T21:00:00Z", previous };
const open = Date.parse(session.open);

// KIS tick at a UTC instant (KST fields), regular session unless stated.
function tick(at, last, { evol = 100, tvol = 1000, tamt = 0, mtyp = "2", key = "DNASRBRK", xymd = "20261221" } = {}) {
  const kst = new Date(at + 9 * 3_600_000).toISOString();
  return { key, symbol: key.slice(4), xymd, kymd: kst.slice(0, 10).replaceAll("-", ""),
    khms: kst.slice(11, 19).replaceAll(":", ""), xhms: new Date(at - 5 * 3_600_000).toISOString().slice(11, 19).replaceAll(":", ""),
    last, evol, tvol, tamt, mtyp };
}

function frame(ticks) {
  const record = item => TICK_COLUMNS.map(name => ({ RSYM: item.key, SYMB: item.symbol, XYMD: item.xymd, XHMS: item.xhms, KYMD: item.kymd,
    KHMS: item.khms, LAST: item.last, EVOL: item.evol, TVOL: item.tvol, TAMT: item.tamt, MTYP: item.mtyp })[name] ?? "0").join("^");
  return "0|HDFSCNT0|" + String(ticks.length).padStart(3, "0") + "|" + ticks.map(record).join("^");
}

// Daily bars [date, open, high, low, close, volume] for the previous sessions (oldest first), close 95.
const sessionsAsc = [...previous].reverse().map(day => day.date);
const bars = sessionsAsc.map((date, index) => [date, 95, 96 + (index % 3) * .1, 94, 95, 1_000_000]);

test("alert band is pivot × 0.99 or more and below the pivot", () => {
  assert.equal(inBand(99, 100), true);
  assert.equal(inBand(99.99, 100), true);
  assert.equal(inBand(98.99, 100), false);
  assert.equal(inBand(100, 100), false, "reaching the pivot is not an alert");
  assert.equal(inBand(101, 100), false, "a breakout is not an alert");
});

test("only fresh regular-session trades of today's New York date count", () => {
  const now = open + 3_600_000;
  assert.equal(validTick(tick(now - 1000, 99.5), session, now), true);
  assert.equal(validTick(tick(now - 1000, 99.5, { mtyp: "1" }), session, now), false, "pre-market");
  assert.equal(validTick(tick(now - 1000, 99.5, { mtyp: "3" }), session, now), false, "after-hours");
  assert.equal(validTick(tick(now - 31_000, 99.5), session, now), false, "delayed or stale");
  assert.equal(validTick(tick(now - 1000, 99.5, { xymd: "20261218" }), session, now), false, "previous day");
  assert.equal(validTick(tick(open - 1000, 99.5), session, open), false, "before the open");
  assert.equal(validTick(tick(now - 1000, 99.5, { evol: 0 }), session, now), false, "no traded volume");
});

test("a KIS frame with several trades is split into ticks", () => {
  const first = tick(open + 1000, 99.1), second = tick(open + 2000, 99.2, { tvol: 1100 });
  const parsed = parseFrame(frame([first, second]));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].last, 99.2);
  assert.equal(parsed[1].tvol, 1100);
  assert.equal(parsed[0].key, "DNASRBRK");
  assert.deepEqual(parseFrame('{"header":{"tr_id":"PINGPONG"}}'), []);
});

test("previous-session ATR (20) % is the watchlist Wilder ATR and ignores today's bar", () => {
  const withToday = [...bars, ["2026-12-21", 95, 140, 60, 120, 9e6]];
  const atr = previousAtr(completedBars(withToday, session, null), session);
  const expected = levels.atr(bars, 20);
  assert.equal(atr.pct, expected.pct);
  assert.equal(atr.date, "2026-12-18");
  // Ticks during the day never change it: it is computed from completed bars only.
  const later = previousAtr(completedBars([...withToday, ["2026-12-21", 1, 500, 1, 400, 1]], session, null), session);
  assert.equal(later.pct, atr.pct);
  // The latest saved bar must be the previous completed session; otherwise unconfirmed.
  assert.equal(previousAtr(bars.slice(0, -1), session), null);
  assert.equal(previousAtr(bars.slice(-20), session), null, "fewer than 21 bars");
  // A saved bar newer than the asset's latest close date is not used.
  assert.equal(completedBars(bars, session, "2026-12-17").at(-1)[0], "2026-12-17");
});

function asset(symbol, pivot, extra = {}) {
  return { id: "us-research/NAS:" + symbol, symbol, exchange: "NAS", pivot, pivot_kind: "user", ref_date: "2026-12-18",
    ref_close: 95, last_daily_date: "2026-12-18", bars, ...extra };
}

test("watch list: US confirmed pivots on the current basis, nearest first within the KIS limit", () => {
  const assets = [asset("FAR", 200), asset("NEAR", 96), asset("SPLIT", 100, { ref_close: 190 }),
    asset("TOKYO", 100, { exchange: "TSE" }), ...Array.from({ length: 41 }, (_, index) => asset("X" + index, 110 + index))];
  const { watch, omitted, excluded } = selectWatch(assets, session);
  assert.equal(watch.length, 41);
  assert.equal(watch[0].symbol, "NEAR");
  assert.deepEqual(omitted.map(item => item.symbol), ["X40", "FAR"]);
  assert.deepEqual(excluded.map(item => [item.asset.symbol, item.reason]), [["SPLIT", "basis"], ["TOKYO", "not_us"]]);
  assert.equal(watch[0].previousClose, 95);
  assert.equal(watch[0].atr.date, "2026-12-18");
});

test("a live price at a split ratio of the previous close is another price basis", () => {
  assert.equal(splitSuspect(47.6, 95), true);
  assert.equal(splitSuspect(950, 95), true);
  assert.equal(splitSuspect(94, 95), false);
  assert.equal(splitSuspect(70, 95), false);
});

test("regular-session turnover: provider total after an open reset", () => {
  const tracker = new TurnoverTracker({ connectedBeforeOpen: true });
  tracker.update(tick(open - 60_000, 98, { mtyp: "1", evol: 10, tvol: 10, tamt: 980 }));
  tracker.update(tick(open + 1000, 99, { evol: 100, tvol: 100, tamt: 9900 }));
  tracker.update(tick(open + 2000, 100, { evol: 50, tvol: 150, tamt: 14900 }));
  assert.deepEqual(tracker.current(), { usd: 14900, source: "provider" });
  assert.deepEqual(tracker.base, { tamt: 0, tvol: 0, provider_ok: true });
});

test("regular-session turnover: provider total continuing from pre-market subtracts it", () => {
  const tracker = new TurnoverTracker({ connectedBeforeOpen: true });
  tracker.update(tick(open - 60_000, 98, { mtyp: "1", evol: 10, tvol: 10, tamt: 980 }));
  tracker.update(tick(open + 1000, 99, { evol: 100, tvol: 110, tamt: 10880 }));
  assert.deepEqual(tracker.current(), { usd: 9900, source: "provider" });
});

test("regular-session turnover: disagreeing provider falls back to the gap-checked sum, then the estimate", () => {
  const tracker = new TurnoverTracker({ connectedBeforeOpen: true });
  tracker.update(tick(open + 1000, 99, { evol: 100, tvol: 100, tamt: 9.9 }));      // provider in other units
  assert.deepEqual(tracker.current(), { usd: 9900, source: "sum" });
  tracker.update(tick(open + 2000, 100, { evol: 50, tvol: 400, tamt: 40 }));        // a missed trade
  assert.equal(tracker.sumValid, false);
  assert.deepEqual(tracker.current(), { usd: 40000, source: "estimate" });
});

test("regular-session turnover: a restart keeps a verified start, and an unknown start shows nothing", () => {
  const restarted = new TurnoverTracker({ connectedBeforeOpen: false, saved: { base: { tamt: 980, tvol: 10, provider_ok: true } } });
  restarted.update(tick(open + 3_600_000, 99, { evol: 5, tvol: 1010, tamt: 100980 }));
  assert.deepEqual(restarted.current(), { usd: 100000, source: "provider" });
  const late = new TurnoverTracker({ connectedBeforeOpen: false });
  late.update(tick(open + 3_600_000, 99, { evol: 5, tvol: 1010, tamt: 100980 }));
  assert.equal(late.current(), null);
});

function storedDays(valueAt) {
  return previous.map(day => ({ us_date: day.date, source: "provider", complete: true,
    minutes: Array.from({ length: day.early ? 210 : 390 }, (_, index) => valueAt(index)) }));
}

test("turnover comparisons need 50 completed sessions and never extrapolate", () => {
  const current = { usd: 2_000_000, source: "provider" };
  const history = storedDays(index => (index + 1) * 10_000);
  const result = turnoverComparisons({ current, index: 99, session, history, bars });
  assert.equal(result.sameTime.ratio, 2);
  assert.equal(result.sameTime.estimated, false);
  // The daily average covers the latest 50 sessions, including the early close (2,100,000 for its 210 minutes).
  const totals = previous.slice(0, 50).map(day => day.early ? 2_100_000 : 3_900_000);
  assert.equal(result.daily.pct, 2_000_000 / (totals.reduce((sum, value) => sum + value, 0) / 50) * 100);
  assert.equal(result.daily.estimated, false);
  // Late in the day the same-time average uses the 50 latest full-length sessions (the early close is skipped).
  const afternoon = turnoverComparisons({ current, index: 300, session, history, bars });
  assert.equal(afternoon.sameTime.ratio, 2_000_000 / 3_010_000);
  // Only 49 stored days: no comparison. The consolidated daily bars are never mixed with this partial feed.
  const short = turnoverComparisons({ current, index: 99, session, history: history.slice(1), bars });
  assert.equal(short.sameTime, null);
  assert.equal(short.daily, null);
  assert.equal(short.days, 49);
  // An estimated numerator marks every comparison as an estimate.
  const estimated = turnoverComparisons({ current: { usd: 2_000_000, source: "estimate" }, index: 99, session, history, bars });
  assert.equal(estimated.sameTime.estimated, true);
  assert.equal(estimated.daily.estimated, true);
});

test("message format follows the owner's example", () => {
  const text = formatAlert({ symbol: "RBRK", price: 99.42, pivot: 100, atr: { pct: 3.2 },
    turnover: { cumulative: { usd: 34_000_000, source: "provider" }, sameTime: { ratio: 1.42, estimated: false },
      daily: { pct: 38, estimated: false } }, at: Date.UTC(2026, 11, 21, 15, 30), chartUrl: "https://gsr.example.chatgpt.site/?view=favorites&id=x" });
  assert.equal(text, "[피벗 임박] RBRK | $99.42 / 피벗 $100.00 (0.58% 남음) | 전일 ATR (20) % 3.2% | "
    + "KIS 부분 시세 누적 $3,400만 · 50일 같은 시점 평균 1.42배 · 50일 하루 평균의 38% | 00:30 KST | "
    + '<a href="https://gsr.example.chatgpt.site/?view=favorites&amp;id=x">GSR 차트</a>');
  const bare = formatAlert({ symbol: "ABC", price: 9.95, pivot: 10, atr: null, turnover: null, at: Date.UTC(2026, 11, 21, 15, 30) });
  assert.equal(bare, "[피벗 임박] ABC | $9.95 / 피벗 $10.00 (0.50% 남음) | 전일 ATR (20) % 미확인 | KIS 부분 시세 거래량 미확인 | 00:30 KST");
  assert.equal(formatUsdKorean(1_234_000_000), "$12.3억");
  assert.equal(formatUsdKorean(5_000), "$5,000");
});

// Site stand-in with the Worker's claim semantics, shared across restarts.
// A stand-in for sendText: composes the text the way a send attempt does, then hands it over.
const composed = deliver => async (content, until) => {
  const text = typeof content === "function" ? await content() : content;
  return text === null ? null : deliver(text, until);
};

function fakeSite(assets) {
  const log = new Map();
  const call = async (method, path, body) => {
    if (path === "watch") return { assets };
    if (path.startsWith("turnover?")) return [];
    if (path === "turnover") return { saved: true };
    const entry = log.get(body.key);
    if (path === "claim") {
      // As the Worker does: an unsent claim can be taken over after the 120-second lease, a sent key never.
      if (entry && (entry.sent || Date.now() - entry.at <= 120_000)) return { claimed: false };
      log.set(body.key, { sent: false, at: Date.now() });
      return { claimed: true };
    }
    if (path === "sent") entry.sent = true;
    if (path === "release" && entry && !entry.sent) log.delete(body.key);
    return {};
  };
  return { call, log };
}

test("one alert per asset and US date, also across restarts; reaching or breaking the pivot is silent", async () => {
  const site = fakeSite([asset("RBRK", 100)]);
  const sent = [];
  const send = composed(async text => (sent.push(text), true));
  const watcher = new Watcher(session, site.call, send);
  await watcher.refresh();
  const at = open + 3_600_000;
  const realNow = Date.now;
  Date.now = () => at;
  try {
    watcher.receive(frame([tick(at - 500, 100.2, { tvol: 1000 })]));      // above the pivot: no alert
    watcher.receive(frame([tick(at - 400, 100, { tvol: 1100 })]));        // at the pivot: no alert
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 0);
    watcher.receive(frame([tick(at - 300, 99.42, { tvol: 1200 })]));      // first trade in the band; the message carries the newest price
    watcher.receive(frame([tick(at - 200, 99.5, { tvol: 1300 })]));
    await new Promise(resolve => setTimeout(resolve, 10));
    watcher.receive(frame([tick(at - 100, 99.6, { tvol: 1400 })]));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^\[피벗 임박\] RBRK \| \$99\.50 \/ 피벗 \$100\.00 \(0\.50% 남음\) \| 전일 ATR \(20\) % \d+\.\d% \| /);
    const restarted = new Watcher(session, site.call, send);
    await restarted.refresh();
    restarted.receive(frame([tick(at - 50, 99.3, { tvol: 1500 })]));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent.length, 1, "no duplicate after a restart");
    // A delayed trade in the band never alerts.
    const other = new Watcher({ ...session }, fakeSite([asset("RBRK", 100)]).call, send);
    await other.refresh();
    other.receive(frame([tick(at - 40_000, 99.5)]));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent.length, 1);
  } finally {
    Date.now = realNow;
  }
});

test("a failed Telegram send releases the claim so the next trade in the band retries", async () => {
  const site = fakeSite([asset("RBRK", 100)]);
  let accept = false;
  const sent = [];
  const watcher = new Watcher(session, site.call, composed(async text => (accept ? (sent.push(text), true) : null)));
  await watcher.refresh();
  const at = open + 3_600_000, realNow = Date.now, realLog = console.log, logged = [];
  Date.now = () => at;
  console.log = text => logged.push(text);   // keep the expected ::warning:: out of the CI annotations
  try {
    watcher.receive(frame([tick(at - 300, 99.5)]));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent.length, 0);
    accept = true;
    watcher.receive(frame([tick(at - 200, 99.6, { tvol: 1100 })]));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent.length, 1);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^::warning::An alert was not sent/);
  } finally {
    Date.now = realNow;
    console.log = realLog;
  }
});

test("watch list changes are picked up on refresh", async () => {
  const assets = [asset("RBRK", 100)];
  const watcher = new Watcher(session, fakeSite(assets).call, async () => true);
  await watcher.refresh();
  assert.deepEqual([...watcher.assets.keys()], ["DNASRBRK"]);
  assets.push(asset("NEWW", 97));
  assets.shift();
  await watcher.refresh();
  assert.deepEqual([...watcher.assets.keys()], ["DNASNEWW"]);
});

test("the socket subscribes the watch list, answers PINGPONG and unsubscribes removed assets", async () => {
  const sockets = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    constructor(url) { super(); this.url = url; this.sent = []; this.readyState = 0; sockets.push(this); }
    send(text) { this.sent.push(text); }
    close() { this.readyState = 3; }
    emit(type, data) { if (type === "open") this.readyState = 1; const event = new Event(type); event.data = data; this.dispatchEvent(event); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  try {
    const assets = [asset("RBRK", 100), asset("NEWW", 97)];
    const watcher = new Watcher(session, fakeSite(assets).call, async () => true);
    watcher.approval = "approval";
    await watcher.refresh();
    watcher.connect();
    const socket = sockets[0];
    assert.match(socket.url, /^ws:\/\/ops\.koreainvestment\.com:21000\//);
    socket.emit("open");
    const subscribed = socket.sent.map(text => JSON.parse(text)).map(item => [item.header.tr_type, item.body.input.tr_id, item.body.input.tr_key]);
    assert.deepEqual(subscribed, [["1", "HDFSCNT0", "DNASNEWW"], ["1", "HDFSCNT0", "DNASRBRK"],
      ...SAMPLE_KEYS.map(key => ["1", "HDFSCNT0", key])]);
    const ping = '{"header":{"tr_id":"PINGPONG","datetime":"20261221233000"}}';
    socket.emit("message", ping);
    assert.equal(socket.sent.at(-1), ping);
    assets.shift();
    await watcher.refresh();
    assert.deepEqual(JSON.parse(socket.sent.at(-1)).header.tr_type, "2");
    assert.equal(JSON.parse(socket.sent.at(-1)).body.input.tr_key, "DNASRBRK");
  } finally {
    globalThis.WebSocket = original;
  }
});

test("every rejection reason is named without loosening the alert rule", () => {
  const now = open + 3_600_000;
  assert.deepEqual(tickIssues(tick(now - 1000, 99), session, now), []);
  assert.deepEqual(tickIssues(tick(now - 31_000, 99, { evol: 0 }), session, now), ["volume", "stale"]);
  assert.deepEqual(tickIssues(tick(now + 6000, 99, { mtyp: "1" }), session, now), ["not_regular", "future"]);
  assert.deepEqual(tickIssues({ ...tick(now, 0), kymd: "" }, session, now), ["price", "time"]);
});

test("reception diagnostics are aggregates that expose no watched symbol or price", () => {
  const stats = new Diagnostics(session), now = open + 60_000;
  const fresh = tick(now - 2000, 99.42);
  const late = { ...tick(now - 900_000, 99.42, { key: "DNASNEWW" }), xhms: "000000" };
  for (const item of [fresh, late]) stats.add(item, tickIssues(item, session, now), now);
  const { regular } = stats.summary();
  assert.equal(regular.records, 2);
  assert.equal(regular.valid, 1);
  assert.equal(regular.symbols, 2);
  assert.equal(regular.validSymbols, 1);
  assert.deepEqual(regular.lag, { "0-5s": 1, "10-20m": 1 });
  assert.deepEqual(regular.kstVsEt, { match: 1, differ: 1, unread: 0 });
  assert.deepEqual(regular.rejected, { time_conflict: 1, outside_session: 1, stale: 1 });
  assert.doesNotMatch(JSON.stringify(stats.summary()), /RBRK|NEWW|99\.42/);
});

test("delayed trades never become today's turnover, and a silent asset leaves the minute missing", async () => {
  const use = (item, now = open + 1000) => turnoverUse(item, tickIssues(item, session, now), session);
  assert.equal(use(tick(open, 99), open + 40_000), "gap");
  assert.equal(use(tick(open - 500, 99, { mtyp: "1" })), "add");
  assert.equal(use(tick(open - 500, 99, { mtyp: "1" }), open + 60_000), null, "stale pre-market");
  assert.equal(use(tick(open, 99, { mtyp: "1" })), "gap", "another code inside regular hours");
  assert.equal(use(tick(open, 99, { mtyp: "3" })), "gap");
  const realNow = Date.now;
  let at = open + 60_000;
  Date.now = () => at;
  try {
    const watcher = new Watcher(session, fakeSite([asset("RBRK", 200)]).call, async () => true);
    watcher.connectedBeforeOpen = true;
    await watcher.refresh();
    const id = "us-research/NAS:RBRK", values = () => watcher.minutes.get(id).values;
    watcher.receive(frame([tick(at - 40_000, 99, { evol: 100, tvol: 100, tamt: 9900 })]));
    watcher.record(at + 5000);
    assert.equal(watcher.trackers.get(id).current(), null, "a delayed trade adds nothing and hides the start");
    assert.equal(values()[0], null);
    watcher.receive(frame([tick(at - 500, 99, { evol: 50, tvol: 150, tamt: 14850 })]));
    assert.equal(watcher.trackers.get(id).current(), null);
    const complete = new Watcher(session, fakeSite([asset("RBRK", 200)]).call, async () => true);
    complete.connectedBeforeOpen = true;
    await complete.refresh();
    complete.receive(frame([tick(at - 500, 99, { evol: 100, tvol: 100, tamt: 9900 })]));
    at += 5000;
    complete.lastMessage = at;
    complete.record(at);
    assert.equal(complete.minutes.get(id).values[0], 9900);
    at += 175_000;
    complete.lastMessage = at;
    complete.record(at);
    assert.equal(complete.minutes.get(id).values[4], null, "no accepted trade for over two minutes");
    assert.equal(complete.reliable(), true);
    assert.equal(watcher.reliable(), true, "half of the records passed");
    watcher.receive(frame([tick(at - 40_000, 99)]));
    assert.equal(watcher.reliable(), false);
  } finally {
    Date.now = realNow;
  }
});

test("the sample shares the watcher's connection only within the KIS limit, and the probe avoids its hours", async () => {
  const watcher = new Watcher(session, fakeSite(Array.from({ length: 40 }, (_, index) => asset("X" + index, 110))).call, async () => true);
  await watcher.refresh();
  assert.equal(watcher.wanted().size, 41);
  assert.equal(probeAllowed(session, open - 3_600_000), true);
  assert.equal(probeAllowed(session, open - 1000), false);
  assert.equal(probeAllowed(session, open + 3_600_000), false);
  assert.equal(probeAllowed(session, Date.parse(session.close) + 3_600_000), true);
});

test("a refused subscription logs its answer code, never the provider text", () => {
  const watcher = new Watcher(session, fakeSite([]).call, async () => true);
  const realLog = console.log, logged = [];
  console.log = text => logged.push(text);
  try {
    for (const msg_cd of ["OPSP0008", "DNASRBRK"]) {
      watcher.receive(JSON.stringify({ header: { tr_id: "HDFSCNT0" }, body: { rt_cd: "1", msg_cd, msg1: "refused DNASRBRK" } }));
    }
  } finally {
    console.log = realLog;
  }
  assert.deepEqual(logged, ["::warning::KIS subscription refused: OPSP0008", "::warning::KIS subscription refused: unknown code"]);
});

test("MTYP as KIS sends it: 2 is the regular session, 1 pre-market, 3 after-hours (#444)", () => {
  const now = open + 3_600_000;
  const record = mtyp => parseFrame(frame([tick(now - 800, 99.5, { mtyp })]))[0];
  assert.equal(validTick(record("2"), session, now), true);
  assert.equal(validTick(record("1"), session, now), false);
  assert.equal(validTick(record("3"), session, now), false);
  const tracker = new TurnoverTracker({ connectedBeforeOpen: true });
  tracker.update(tick(open - 60_000, 98, { mtyp: "1", evol: 10, tvol: 10, tamt: 980 }));
  tracker.update(tick(open + 1000, 99, { mtyp: "2", evol: 100, tvol: 110, tamt: 10880 }));
  assert.deepEqual(tracker.current(), { usd: 9900, source: "provider" });
});

test("turnover stored while MTYP was read the wrong way round is not compared against", async () => {
  const stored = ["2026-12-23", TURNOVER_SINCE, "2026-12-28"].map(us_date => ({ asset_id: "us-research/NAS:RBRK", us_date,
    base: { sample: SAMPLE_RULE } }));
  const site = fakeSite([asset("RBRK", 100)]);
  const call = async (method, path, body) => path.startsWith("turnover?") ? stored : site.call(method, path, body);
  const watcher = new Watcher({ ...session, date: "2026-12-29", previous: [{ date: "2026-12-28" }] }, call, async () => true);
  await watcher.loadTurnover([asset("RBRK", 100)]);
  assert.deepEqual(watcher.history.get("us-research/NAS:RBRK").map(day => day.us_date), [TURNOVER_SINCE, "2026-12-28"]);
});

test("the 2026-12-23 pattern: only fresh regular-hours MTYP 2 trades pass, also on an early close (#444)", () => {
  const close = Date.parse(session.close);
  const passes = (at, mtyp, now = at + 800, day = session) => validTick(tick(at, 99.5, { mtyp }), day, now);
  assert.equal(passes(open - 1000, "1", open + 500), false, "pre-market print arriving after the open");
  assert.equal(passes(open - 1000, "2", open + 500), false);
  assert.equal(passes(open, "1"), false, "opening straggler still marked pre-market");
  assert.equal(passes(open + 60_000, "2"), true);
  for (const mtyp of ["1", "2", "3"]) assert.equal(passes(open + 60_000, mtyp, open + 100_000), false, "stale " + mtyp);
  assert.equal(passes(close, "2"), false, "stamped at the close");
  assert.equal(passes(close + 60_000, "3"), false);
  const early = { ...session, close: "2026-12-21T18:00:00Z" };
  assert.equal(passes(Date.parse(early.close) + 1000, "2", undefined, early), false, "after an early close");
});

test("the public sample tape counts only accepted trades and calls itself whole only when it is", () => {
  const close = Date.parse(session.close);
  const run = (items, pre) => items.reduce((tape, [item, now = item.at]) =>
    addToTape(tape, item, tickIssues(item, session, now), session, pre), undefined);
  const at = (time, last, extra) => [{ ...tick(time, last, extra), at: time + 500 }];
  const whole = run([at(open + 1000, 99, { evol: 100, tvol: 100 }), at(open + 2000, 101, { evol: 50, tvol: 150 }),
    at(close - 1000, 98, { evol: 10, tvol: 160 }), at(close + 1000, 70)]);
  assert.deepEqual(tapeReport(whole, session), { trades: 3, volume: 160, open: 99, high: 101, low: 98, last: 98,
    firstTvol: 100, lastTvol: 160, breaks: 0, fromOpen: true, toClose: true, complete: true });
  assert.equal(tapeReport(run([at(close - 1000, 98, { evol: 10, tvol: 110 })], 100), session).complete, true, "after pre-market");
  assert.equal(tapeReport(run([at(close - 1000, 98, { evol: 10, tvol: 500 })], 100), session).complete, false, "late start");
  const broken = run([at(open + 1000, 99, { evol: 100, tvol: 100 }), at(close - 1000, 98, { evol: 10, tvol: 900 })]);
  assert.equal(tapeReport(broken, session).complete, false, "a gap");
  assert.equal(tapeReport(run([at(open + 1000, 99, { evol: 100, tvol: 100 })]), session).complete, false, "no close");
});

test("MTYP 2 is accepted only with agreeing Korean and New York times, received before the close (#444)", () => {
  const close = Date.parse(session.close), now = open + 3_600_000;
  const good = tick(now - 1000, 99);
  assert.deepEqual(tickIssues(good, session, now), []);
  assert.deepEqual(tickIssues({ ...good, xhms: "113000" }, session, now), ["time_conflict"]);
  assert.deepEqual(tickIssues({ ...good, xhms: "" }, session, now), ["time_conflict"]);
  assert.deepEqual(tickIssues(tick(close - 1000, 99), session, close + 1000), ["received_after_close"]);
  for (const mtyp of ["1", "2", "3"]) {
    assert.equal(validTick(tick(open - 1000, 99, { mtyp }), session, open), false, "before the open " + mtyp);
    assert.equal(validTick(tick(close + 1000, 99, { mtyp }), session, close + 2000), false, "after the close " + mtyp);
    assert.equal(validTick(tick(now + 10_000, 99, { mtyp }), session, now), false, "future " + mtyp);
    assert.equal(validTick({ ...tick(now - 1000, 99, { mtyp }), xhms: "010101" }, session, now), false, "conflict " + mtyp);
  }
});

test("turnover is complete only from a proven start across the open (#444)", () => {
  const feed = (records, tracker = new TurnoverTracker({ connectedBeforeOpen: true })) => {
    for (const item of records) {
      const issues = tickIssues(item, session, Math.max(tickTime(item), open - 60_000) + 500);
      const use = turnoverUse(item, issues, session);
      if (use === "add") tracker.update(item);
      else if (use === "gap") tracker.gap();
    }
    return tracker.current();
  };
  const pre = tick(open - 1000, 98, { mtyp: "1", evol: 10, tvol: 10, tamt: 980 });
  const regular = (seconds, tvol, tamt) => tick(open + seconds * 1000, 99, { evol: 100, tvol, tamt });
  assert.deepEqual(feed([pre, regular(1, 110, 10880)]), { usd: 9900, source: "provider" }, "continues pre-market");
  assert.deepEqual(feed([pre, regular(1, 100, 9900)]), { usd: 9900, source: "provider" }, "reset at the open");
  assert.equal(feed([pre, regular(1, 250, 24000)]), null, "first regular trade missed");
  assert.equal(feed([regular(1, 250, 24000)]), null, "no baseline at all");
  const straggler = tick(open + 500, 99, { mtyp: "1", evol: 100, tvol: 110, tamt: 10880 });
  assert.equal(feed([pre, straggler, regular(1, 210, 20780)]), null, "code 1 inside regular hours before the first 2");
  const crossed = new TurnoverTracker({ connectedBeforeOpen: true });
  feed([pre, regular(1, 110, 10880), { ...straggler, tvol: 210 }, regular(2, 310, 30680)], crossed);
  assert.equal(crossed.sumValid, false, "1 between two 2s");
});

// Issue #495: gap-up alerts and volume updates, driven through Watcher.run() (the `watch` entry point) with a
// fake KIS socket, a Site stand-in and a mocked clock.
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

async function live(t, { assets = [asset("RBRK", 100)], site = fakeSite(assets), start = open - 60_000, send, day = session,
  history = null, real = false, telegram = null, beat = false } = {}) {
  // `beat`: a second watched asset far below its pivot that trades every five minutes, so that a long test with few
  // trades of the asset under test is not a list without reception.
  if (beat) assets.push(asset("BEAT", 200));
  const sockets = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    constructor() { super(); this.readyState = 1; sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send() {}
    close() { this.readyState = 3; }
  }
  const originalSocket = globalThis.WebSocket, originalFetch = globalThis.fetch, originalLog = console.log;
  globalThis.WebSocket = FakeSocket;
  globalThis.fetch = async (url, options) => String(url).includes("api.telegram.org")
    ? telegram(JSON.parse(options.body).text) : new Response('{"approval_key":"k"}');
  console.log = () => {};
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
  const sent = [];
  const call = history ? async (method, path, body) => path.startsWith("turnover?") ? history : site.call(method, path, body) : site.call;
  const deliver = send ?? (async text => (sent.push(text), true));
  const watcher = new Watcher(day, call, real ? sendText : composed(deliver));
  const deadline = Date.parse(day.close);
  let running = true;
  const run = watcher.run(deadline).then(() => { running = false; });
  t.after(async () => {
    while (running) { t.mock.timers.tick(Math.max(1000, deadline - Date.now())); await flush(); }
    await run;
    Object.assign(globalThis, { WebSocket: originalSocket, fetch: originalFetch });
    console.log = originalLog;
  });
  await flush();
  const to = async at => {
    while (Date.now() < at) {
      t.mock.timers.tick(Math.min(1000, at - Date.now()));
      const socket = sockets.at(-1), event = new Event("message");
      event.data = '{"header":{"tr_id":"OTHER"}}';        // keeps the silent-socket reconnect away
      socket.dispatchEvent(event);
      const now = Date.now();
      if (beat && now > open && now < Date.parse(day.close) && (now - open) % 300_000 === 0) {
        const trade = new Event("message");
        trade.data = frame([tick(now, 95, { key: "DNASBEAT" })]);
        socket.dispatchEvent(trade);
      }
      await flush();
    }
  };
  const feed = async (at, price, extra = {}, symbol = "RBRK") => {
    await to(at);
    const event = new Event("message");
    event.data = frame([tick(at, price, { key: "DNAS" + symbol, ...extra })]);
    sockets.at(-1).dispatchEvent(event);
    await flush();
  };
  return { watcher, sent, site, assets, to, feed, sockets };
}
const minute = value => open + value * 60_000;
const first = { evol: 100, tvol: 100, tamt: 10150 };      // a volume reset: the proven first regular trade
const next = tvol => ({ evol: 100, tvol, tamt: 0 });

test("a gap over the pivot on the proven first trade alerts once, also beyond +5%", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 101.5, first);
  await run.feed(open + 3000, 99.5, next(200));
  assert.equal(run.sent.length, 1);
  assert.match(run.sent[0], /^\[피벗 갭상승\] RBRK \| 개장 0분 \| \$101\.50 \/ 피벗 \$100\.00 \(\+1\.50%\) \| .*KIS 부분 시세 누적 100주/);
});

for (const [name, price, extra, options] of [
  ["exactly the pivot", 100, first, {}],
  ["+6%", 106, first, {}],
]) {
  test("gap alert: first trade at " + name, async t => {
    const run = await live(t, options);
    await run.feed(open + 2000, price, extra);
    assert.equal(run.sent.filter(text => text.startsWith("[피벗 갭상승]")).length, 1);
  });
}

for (const [name, options, extra] of [
  ["the previous close was above the pivot", { assets: [asset("RBRK", 90, { ref_close: 95 })] }, first],
  ["the watcher started after the open", { start: open + 1000 }, first],
  ["the first trade was missed", {}, { evol: 100, tvol: 900, tamt: 0 }],
  ["the saved bars stop before the previous session", { assets: [asset("RBRK", 100, { bars: bars.slice(0, -1),
    ref_date: bars.at(-2)[0], last_daily_date: bars.at(-2)[0] })] }, first],
]) {
  test("no gap alert when " + name, async t => {
    const run = await live(t, options);
    await run.feed(open + 2000, 101.5, extra);
    assert.equal(run.sent.length, 0);
  });
}

test("no gap alert after a rejected opening record, a late trade, a split price or a reconnect", async t => {
  const assets = [asset("RBRK", 100), asset("LATE", 100), asset("SPLT", 100), asset("DOWN", 100)];
  const run = await live(t, { assets });
  await run.feed(open + 1000, 101, { mtyp: "1", ...first });             // rejected straggler comes first
  await run.feed(open + 2000, 101, next(200));
  await run.to(open + 40_000);
  const stale = new Event("message");
  stale.data = frame([tick(open + 1000, 101, { key: "DNASLATE", ...first })]);
  run.sockets.at(-1).dispatchEvent(stale);
  await run.feed(open + 41_000, 101, next(200), "LATE");
  await run.feed(open + 42_000, 190, first, "SPLT");
  run.watcher.connect();
  await run.feed(open + 43_000, 101, first, "DOWN");
  assert.equal(run.sent.length, 0);
});

test("a failed gap send is retried only within its minute", async t => {
  let accept = false;
  const texts = [];
  const run = await live(t, { send: async text => accept ? (texts.push(text), true) : null });
  await run.feed(open + 2000, 101, first);
  accept = true;
  await run.feed(open + 63_000, 101, next(200));
  assert.equal(texts.length, 0);
});

test("updates at 5, 15, 30 and 60 minutes follow the -1% to +5% band and are never sent later", async t => {
  const run = await live(t, { beat: true });
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(5) - 2000, 105, next(200));      // +5%: inside
  await run.to(minute(5) + 7000);
  await run.feed(minute(15) - 2000, 105.01, next(300));  // out: skipped
  await run.to(minute(15) + 8000);
  await run.feed(minute(16), 101, next(400));            // back in: nothing for minute 15
  await run.feed(minute(30) - 2000, 99, next(500));      // -1%: inside
  await run.to(minute(30) + 7000);
  await run.feed(minute(60) - 40_000, 101, next(600));   // too old at minute 60
  await run.to(minute(62));
  await run.feed(minute(62), 101, next(700));
  assert.deepEqual(run.sent.map(text => text.split(" | ").slice(0, 2).join(" ")), [
    "[피벗 임박] RBRK $99.50 / 피벗 $100.00 (0.50% 남음)",
    "[거래량 업데이트] RBRK 개장 5분", "[거래량 업데이트] RBRK 개장 30분"]);
  assert.match(run.sent[1], /\(\+5\.00%\).*누적 200주.*50일 비교 미확인\(완전 수집 0일\) · 당일 예상 미확인 · 통합 시장 거래량·배수 미확인/);
});

test("no updates for an alert after the first minute, or from a watcher that started late", async t => {
  const run = await live(t);
  await run.feed(open + 61_000, 99.5, next(900));
  await run.feed(minute(5) - 1000, 100, next(1000));
  await run.to(minute(5) + 7000);
  assert.equal(run.sent.length, 1);
});

test("a late-started watcher sends no updates", async t => {
  const run = await live(t, { start: open + 1000 });
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(5) - 1000, 100, next(200));
  await run.to(minute(5) + 7000);
  assert.equal(run.sent.length, 1);
});

for (const [name, change] of [
  ["changed", assets => { assets[0] = { ...assets[0], pivot: 101, confirmed_at: "2026-12-21 14:32:00" }; }],
  ["deleted", assets => assets.splice(0)],
]) {
  test("a " + name + " pivot ends its updates", async t => {
    const run = await live(t);
    await run.feed(open + 2000, 99.5, first);
    change(run.assets);
    await run.feed(minute(5) - 1000, 100, next(200));
    await run.to(minute(5) + 7000);
    assert.equal(run.sent.length, 1);
  });
}

test("a restarted watcher continues the updates once, without duplicates", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(5) - 1000, 100, next(200));
  await run.to(minute(5) + 7000);
  assert.equal(run.sent.length, 2);
  // A second runner on the same Site: it restores the marker, and the claims stop a second minute-5 update.
  const texts = [];
  const other = new Watcher(session, run.site.call, composed(async text => (texts.push(text), true)));
  await other.refresh();
  assert.equal(other.follow.size, 0, "a refused claim alone is not proof of a sent alert");
  t.mock.timers.setTime(Date.now() + 122_000);
  await other.refresh();
  assert.equal(other.follow.size, 1);
  other.latest.set(run.assets[0].id, { price: 100, at: Date.now() });
  await other.followUps();
  assert.equal(texts.length, 0);
  await run.to(minute(15) - 1000);
  other.latest.set(run.assets[0].id, { price: 100, at: Date.now() });
  await run.to(minute(15) + 5000);
  await other.followUps();
  assert.equal(texts.length, 1);
  assert.match(texts[0], /^\[거래량 업데이트\] RBRK \| 개장 15분/);
});

test("a failed update send is retried within its minute only", async t => {
  let fail = 0;
  const texts = [];
  const run = await live(t, { send: async text => text.startsWith("[거래량") && fail-- > 0 ? null : (texts.push(text), true) });
  await run.feed(open + 2000, 99.5, first);
  fail = 1;
  await run.feed(minute(5) - 1000, 100, next(200));
  await run.to(minute(5) + 10_000);
  assert.equal(texts.length, 2);
  fail = 1000;
  await run.feed(minute(15) - 1000, 100, next(300));
  await run.to(minute(17));
  fail = 0;
  await run.feed(minute(17), 100, next(400));
  assert.equal(texts.length, 2);
});

test("an early close keeps the four updates and projects nothing", async t => {
  const early = { ...session, close: "2026-12-21T18:00:00Z" };
  const run = await live(t, { day: early, history: [], beat: true });
  await run.feed(open + 2000, 99.5, first);
  for (const [index, value] of [5, 15, 30, 60].entries()) {
    await run.feed(minute(value) - 1000, 100, next(200 + index * 100));
    await run.to(minute(value) + 7000);
  }
  assert.equal(run.sent.length, 5);
});

test("the projection uses this feed's stored full days and needs 20 of them", () => {
  const current = { usd: 2_000_000, source: "provider" };
  const history = storedDays(index => (index + 1) * 10_000).filter(day => day.minutes.length === 390);
  const project = (days, extra = {}) => turnoverComparisons({ current, shares: 1000, index: 38, session, history: days, ...extra });
  const result = project(history.slice(0, 20));
  assert.deepEqual(result.projection, { usd: 20_000_000, samples: 20, pct: null });
  assert.equal(result.daily, null, "20 days are not a 50-day average");
  assert.equal(project(history.slice(0, 19)).projection, null);
  assert.equal(project(history, { current: { ...current, source: "estimate" } }).projection, null);
  assert.equal(project(history, { session: { ...session, close: "2026-12-21T18:00:00Z" } }).projection, null);
  const text = formatAlert({ symbol: "A", price: 100, pivot: 100, atr: null, turnover: result, at: open, kind: "update", minutes: 39 });
  assert.match(text, /당일 예상 거래대금\(추정, KIS 부분 시세\) \$2,000만 · 과거 20일 같은 경과분 거래대금 비중 중앙값 기준, 오차 미검증 · 당일 예상 주수 미확인/);
  assert.doesNotMatch(text, /10,000주/, "a share total is never projected from the turnover curve");
});

// Issue #499: what no longer holds is never sent, checked again before every send attempt.
const moves = {
  "leaves the band": async run => run.feed(Date.now(), 106, next(900)),
  "pivot is changed": async run => { run.assets[0] = { ...run.assets[0], pivot: 101, confirmed_at: "2026-12-21 14:35:00" }; },
  "pivot is deleted": async run => { run.assets.splice(0); },
};

// A Site whose next claim of a matching key waits while `during` happens.
function slowClaim(assets, matches, during) {
  const site = fakeSite(assets);
  let pending = true;
  return { ...site, call: async (method, path, body) => {
    const answer = await site.call(method, path, body);
    if (pending && path === "claim" && matches(body.key)) {
      pending = false;
      await during();
    }
    return answer;
  } };
}

for (const [name, move] of Object.entries(moves)) {
  test("no update when the price " + name + " while its claim waits", async t => {
    const assets = [asset("RBRK", 100)];
    let run;
    run = await live(t, { assets, site: slowClaim(assets, key => key.endsWith(":m5"), () => move(run)) });
    await run.feed(open + 2000, 99.5, first);
    await run.feed(minute(5) - 1000, 100, next(200));
    await run.to(minute(5) + 8000);
    if (name === "leaves the band") await run.feed(minute(5) + 10_000, 100, next(1000));   // back in: already decided
    await run.to(minute(6) + 2000);
    assert.equal(run.sent.length, 1);
  });

  test("no first alert when the price " + name + " while its claim waits", async t => {
    const assets = [asset("RBRK", 100)];
    let run;
    run = await live(t, { assets, site: slowClaim(assets, key => !key.includes(":open:"), () => move(run)) });
    await run.feed(open + 2000, 99.5, first);
    await run.to(open + 5000);
    assert.equal(run.sent.length, 0);
    assert.equal(run.site.log.size, 0, "the claim is released");
  });

  test("a 429 retry sends nothing once the price " + name, async t => {
    const attempts = [];
    let limited = false;
    const run = await live(t, { real: true, telegram: text => {
      attempts.push(text);
      return limited ? new Response('{"ok":false,"parameters":{"retry_after":3}}', { status: 429 })
        : new Response('{"ok":true,"result":{}}');
    } });
    await run.feed(open + 2000, 99.5, first);
    limited = true;
    await run.feed(minute(5) - 1000, 100, next(200));
    await run.to(minute(5) + 6500);
    assert.equal(attempts.length, 2, "one update attempt was made");
    limited = false;
    await move(run);
    await run.to(minute(6) + 2000);
    assert.equal(attempts.length, 2);
  });
}

test("a 429 retry rewrites the message with the current price", async t => {
  const attempts = [];
  let limit = 0;
  const run = await live(t, { real: true, telegram: text => {
    attempts.push(text);
    return limit-- > 0 ? new Response('{"ok":false,"parameters":{"retry_after":3}}', { status: 429 })
      : new Response('{"ok":true,"result":{}}');
  } });
  await run.feed(open + 2000, 99.5, first);
  limit = 1;
  await run.feed(minute(5) - 1000, 101, next(200));
  await run.to(minute(5) + 6500);
  await run.feed(minute(5) + 7000, 102, next(300));
  await run.to(minute(6) + 2000);
  assert.equal(attempts.length, 3);
  assert.match(attempts[1], /\$101\.00/);
  assert.match(attempts[2], /\$102\.00.*개장 5분 마감 기준 누적 200주/);
});

test("a price gone stale during the claim is not sent; a new trade inside the window is", async t => {
  const assets = [asset("RBRK", 100)];
  const site = slowClaim(assets, key => key.endsWith(":m5"), async () => t.mock.timers.setTime(Date.now() + 31_000));
  const run = await live(t, { assets, site });
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(5) - 1000, 100, next(200));
  await run.to(minute(5) + 33_000);
  assert.equal(run.sent.length, 1);
  await run.feed(minute(5) + 40_000, 101, next(300));
  await run.to(minute(5) + 42_000);
  assert.equal(run.sent.length, 2);
  assert.match(run.sent[1], /\$101\.00/);
});

test("an update's volume is that of the closed checkpoint minute, not of the sending time", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(4), 99.5, next(200));
  await run.to(minute(5) + 5000);                      // no current price yet
  assert.equal(run.sent.length, 1);
  await run.feed(minute(5) + 58_000, 100, { evol: 100, tvol: 90_000, tamt: 0 });
  await run.to(minute(6));
  assert.equal(run.sent.length, 2);
  assert.match(run.sent[1], /KIS 부분 시세 개장 5분 마감 기준 누적 200주/);
  assert.doesNotMatch(run.sent[1], /90,000주/);
});

test("an update shows no volume without a trade in the last two minutes of its checkpoint", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(5), 100, next(200));           // belongs to the sixth minute
  await run.to(minute(5) + 7000);
  assert.match(run.sent[1], /KIS 부분 시세 거래량 미확인/);
});

// A run that starts after the open, on a Site left behind by an earlier run.
async function restarted(t, marker, failRelease = false) {
  const assets = [asset("RBRK", 100)];
  const site = fakeSite(assets);
  const key = "pivot:2026-12-21:" + assets[0].id + ":open:100:";
  t.mock.timers.enable({ apis: ["Date"], now: open + 90_000 });
  if (marker) await site.call("POST", "claim", { key });
  if (marker === "sent") await site.call("POST", "sent", { key });
  const call = async (method, path, body) => {
    if (failRelease && path === "release") throw new Error("down");
    return site.call(method, path, body);
  };
  const watcher = new Watcher(session, call, async () => true);
  const realLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = realLog; });
  const refresh = async at => { t.mock.timers.setTime(at); await watcher.refresh(); };
  return { watcher, refresh, site, key };
}

for (const [name, marker, expected] of [
  ["no first alert was sent", null, 0],
  ["an earlier run stopped between claiming and marking", "claimed", 0],
  ["the first alert was really sent", "sent", 1],
]) {
  test("restoring updates when " + name, async t => {
    const run = await restarted(t, marker);
    await run.refresh(open + 90_000);
    assert.equal(run.watcher.follow.size, 0);
    await run.refresh(open + 150_000);                   // inside the lease: still unknown
    assert.equal(run.watcher.follow.size, 0);
    await run.refresh(open + 212_000);
    assert.equal(run.watcher.follow.size, expected);
  });
}

test("a lookup whose release fails is not read as proof by the next run", async t => {
  const run = await restarted(t, null, true);
  await run.refresh(open + 90_000);
  assert.equal(run.watcher.follow.size, 0);
  const next = new Watcher(session, run.site.call, async () => true);
  t.mock.timers.setTime(open + 100_000);
  await next.refresh();                                  // the abandoned lookup is still leased
  t.mock.timers.setTime(open + 222_000);
  await next.refresh();
  assert.equal(next.follow.size, 0);
  assert.equal(run.site.log.has(run.key), false);
});

test("the watch loop finishes an opening-marker lookup on time", async t => {
  const assets = [asset("RBRK", 100)];
  const site = fakeSite(assets);
  const key = "pivot:2026-12-21:" + assets[0].id + ":open:100:";
  await site.call("POST", "claim", { key });
  await site.call("POST", "sent", { key });
  const run = await live(t, { assets, site, start: open + 90_000 });
  await run.to(open + 211_000);
  assert.equal(run.watcher.follow.size, 0);
  await run.to(open + 214_000);
  assert.equal(run.watcher.follow.size, 1);
  await run.feed(minute(5) - 1000, 100, next(900));
  await run.to(minute(5) + 7000);
  assert.equal(run.sent.length, 1);
  assert.match(run.sent[0], /개장 5분/);
});

test("an opening-marker lookup ends with its asset or its window", async t => {
  const run = await restarted(t, "claimed");
  await run.refresh(open + 90_000);
  assert.equal(run.watcher.proofs.size, 1);
  await run.refresh(open + 62 * 60_000);
  assert.equal(run.watcher.proofs.size, 0);
  run.watcher.proofs.set("us-research/NAS:GONE", { key: "x", due: 0 });
  await run.refresh(open + 100_000);
  assert.equal(run.watcher.proofs.has("us-research/NAS:GONE"), false);
});

test("how each opening record was judged is counted without symbols or prices", async t => {
  const assets = [asset("RBRK", 100), asset("STRG", 100), asset("MISS", 100)];
  const run = await live(t, { assets });
  await run.feed(open + 1000, 99, first);
  await run.feed(open + 2000, 99, { mtyp: "1", ...first }, "STRG");
  await run.feed(open + 3000, 99, next(900), "MISS");
  assert.deepEqual(run.watcher.openings, { proven: 1, pre_market_code: 1, unproven_volume: 1 });
  assert.match(run.watcher.report(), /"openings":\{"proven":1,"pre_market_code":1,"unproven_volume":1\}/);
});

// Issue #500: today's volume and the stored history follow one sample rule, by trade time.
const RBRK = "us-research/NAS:RBRK";

test("a trade stamped before the close and received after it counts in that minute, today and in history", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 99.5, first);                                // usd 10,150
  await run.to(minute(5) + 2000);
  const late = new Event("message");                                      // stamped 09:34:59, received 09:35:02
  late.data = frame([tick(minute(5) - 1000, 100, { evol: 100, tvol: 200, tamt: 20150 })]);
  run.sockets.at(-1).dispatchEvent(late);
  await flush();
  await run.to(minute(5) + 7000);
  assert.match(run.sent[1], /개장 5분 마감 기준 누적 200주 · \$2만/);
  const { values } = run.watcher.minutes.get(RBRK);
  assert.equal(values[4], 19950, "the stored minute is the one the message showed");
  assert.equal(values[5], null, "not stored before its own minute has closed");
});

test("a trade after the grace time or out of minute order never fills a closed minute", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 99.5, first);
  await run.to(minute(1) + 6000);
  const receive = async (at, tvol, tamt) => {
    const event = new Event("message");
    event.data = frame([tick(at, 99.5, { evol: 100, tvol, tamt })]);
    run.sockets.at(-1).dispatchEvent(event);
    await flush();
  };
  await receive(minute(1) - 1000, 200, 20100);                            // 7 seconds late
  assert.equal(run.watcher.minutes.get(RBRK).values[0], 9950);
  await run.feed(minute(3) + 1000, 99.5, { evol: 100, tvol: 300, tamt: 30050 });
  await receive(minute(3) - 1000, 400, 40000);                            // minute 3 after a trade of minute 4
  await run.to(minute(4) + 7000);
  assert.equal(run.watcher.minutes.get(RBRK).values[2], null);
  assert.equal(run.watcher.minutes.get(RBRK).values[3], 29850);
});

test("a minute is not stored across a reconnect or a silent connection", async t => {
  const realNow = Date.now;
  let at = open + 2000;
  Date.now = () => at;
  t.after(() => { Date.now = realNow; });
  const watcher = new Watcher(session, fakeSite([asset("RBRK", 200)]).call, async () => true);
  watcher.connectedBeforeOpen = true;
  await watcher.refresh();
  const trade = () => watcher.receive(frame([tick(at - 500, 99, first)]));
  trade();
  at = minute(1) + 5000;
  watcher.record(at);                                                     // nothing heard since the close
  assert.equal(watcher.minutes.get(RBRK).values[0], null);
  watcher.link++;                                                         // reconnected
  watcher.lastMessage = at;
  watcher.record(at);
  assert.equal(watcher.minutes.get(RBRK).values[0], null);
});

test("stored days of another sample rule are neither compared nor overwritten", async () => {
  const day = (us_date, base) => ({ asset_id: RBRK, us_date, source: "provider", minutes: Array(390).fill(1), base });
  const saved = [day("2026-12-24", { tamt: 0, tvol: 0 }), day("2026-12-28", { sample: SAMPLE_RULE }), day("2026-12-29", { tamt: 0, tvol: 0 })];
  const puts = [];
  const site = fakeSite([asset("RBRK", 100)]);
  const call = async (method, path, body) => path.startsWith("turnover?") ? saved
    : path === "turnover" ? puts.push(body) : site.call(method, path, body);
  const watcher = new Watcher({ ...session, date: "2026-12-29", previous: [{ date: "2026-12-28" }] }, call, async () => true);
  await watcher.loadTurnover([asset("RBRK", 100)]);
  assert.deepEqual(watcher.history.get(RBRK).map(item => item.us_date), ["2026-12-28"]);
  assert.equal(watcher.minutes.get(RBRK).frozen, true);
  watcher.assets.set("DNASRBRK", asset("RBRK", 100));
  watcher.minutes.get(RBRK).dirty = true;
  watcher.minutes.get(RBRK).source = null;
  await watcher.save();
  assert.equal(puts.length, 0);
});

test("a first alert compares the same time only at the last closed minute", async t => {
  const history = previous.map(item => ({ asset_id: RBRK, us_date: item.date, source: "provider", complete: true,
    base: { sample: SAMPLE_RULE }, minutes: Array.from({ length: item.early ? 210 : 390 }, (_, index) => (index + 1) * 10_000) }));
  const run = await live(t, { history: [] });
  run.watcher.history.set(RBRK, history);                                 // synthetic dates before the boundary
  await run.feed(open + 2000, 98, first);
  await run.feed(minute(2) - 1000, 98, { evol: 100, tvol: 200, tamt: 20000 });
  await run.feed(minute(2) + 30_000, 99.5, { evol: 100, tvol: 300, tamt: 60000 });
  assert.match(run.sent[0], /누적 300주 · \$3만 · 50일 같은 시점\(개장 2분 마감\) 평균 0\.98배 · 50일 하루 평균의 1%/);
});

// Overlapping refreshes must not read each other's claim as a sent alert.
for (const [name, marker, expected] of [["unsent", "claimed", 0], ["sent", "sent", 1]]) {
  test("concurrent refreshes restore a " + name + " marker correctly", async t => {
    const run = await restarted(t, marker);
    await run.refresh(open + 90_000);
    const call = run.watcher.call, gates = [];
    run.watcher.call = async (method, path, body) => {                    // claim and release answer late
      const answer = await call(method, path, body);
      if (path === "claim" || path === "release") await new Promise(resolve => gates.push(resolve));
      return answer;
    };
    t.mock.timers.setTime(open + 212_000);                                // the lease of the unsent claim is over
    const both = Promise.all([run.watcher.refresh(), run.watcher.refresh()]);
    for (let i = 0; i < 10; i++) {
      await flush();
      gates.splice(0).forEach(resolve => resolve());
    }
    await both;
    assert.equal(run.watcher.follow.size, expected);
    assert.equal(run.watcher.proofs.size, 0);
  });
}

// Issue #501: the continuation run could not start for 97 minutes and still ended as a success.
const connectTimeout = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });

async function startUp(t, { site = fakeSite([asset("RBRK", 100)]), approval } = {}) {
  const originalFetch = globalThis.fetch, originalLog = console.log;
  const lines = [], calls = { approval: 0 };
  globalThis.fetch = async () => { calls.approval++; return approval(calls.approval); };
  console.log = line => lines.push(line);
  t.after(() => { globalThis.fetch = originalFetch; console.log = originalLog; });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open + 3 * 3_600_000 });
  const watcher = new Watcher(session, site.call, async () => true);
  let ended = null;
  const run = watcher.run(Date.parse(session.close) + 60_000).then(() => { ended = Date.now(); });
  for (let i = 0; i < 1000 && ended === null; i++) { await flush(); t.mock.timers.tick(1000); await flush(); }
  await run;
  return { watcher, lines, calls, seconds: (ended - (open + 3 * 3_600_000)) / 1000 };
}

test("a run that cannot start ends as failed after 10 minutes and names the failed operation only", async t => {
  const run = await startUp(t, { approval: () => { throw connectTimeout(); } });
  assert.ok(run.seconds <= 600, "handed to a new runner, not retried until the close: " + run.seconds);
  assert.deepEqual(run.watcher.outcome(), { status: "failed", reasons: ["not_started"] });
  assert.match(run.lines[0], /Start-up failed \(attempt 1\): KIS approval \(openapi\.koreainvestment\.com\): UND_ERR_CONNECT_TIMEOUT$/);
});

test("a refused KIS approval is named by its HTTP status", async t => {
  const refused = await startUp(t, { approval: () => new Response("{}", { status: 403 }) });
  assert.match(refused.watcher.startCause, /^KIS approval \(openapi\.koreainvestment\.com\): HTTP 403$/);
});

test("a Site failure during start-up is named by operation, without leaking its message", async t => {
  const site = { call: async () => { throw Object.assign(new Error("secret https://private.example/token"), { step: "Site GET watch", status: 502 }); } };
  const run = await startUp(t, { site, approval: () => new Response('{"approval_key":"k"}') });
  assert.equal(run.watcher.startCause, "Site GET watch: HTTP 502");
  assert.equal(run.calls.approval, 1);
  assert.ok(run.lines.every(line => !/secret|private\.example/.test(line)));
});

test("no trade data for 10 minutes of the session ends the run as failed", async t => {
  const run = await live(t, {});
  await run.to(open + 9 * 60_000);
  assert.equal(run.watcher.stalled, false);
  await run.to(open + 11 * 60_000);
  assert.equal(run.watcher.stalled, true);
  assert.deepEqual(run.watcher.outcome(), { status: "failed", reasons: ["no_reception"] });
});

test("outcomes: complete, partial, nothing to watch, and no subscription", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 90, first);
  run.watcher.feed.accepted = 1;
  const close = Date.parse(session.close);
  let tvol = 100;
  for (let at = open + 9 * 60_000; at < close; at += 9 * 60_000) {
    t.mock.timers.setTime(at);
    run.watcher.receive(frame([tick(at, 90, next(tvol += 100))]));
  }
  assert.deepEqual(run.watcher.outcome(close), { status: "complete", reasons: [] });
  assert.deepEqual(run.watcher.outcome(open + 3_600_000), { status: "partial", reasons: ["ended_before_close"] });
  run.watcher.counts.reconnects = 1;
  assert.deepEqual(run.watcher.outcome(close), { status: "partial", reasons: ["reconnected"] });
  const silent = new Watcher(session, run.site.call, async () => true);
  Object.assign(silent, { started: open, maxWatched: 1 });
  assert.deepEqual(silent.outcome(close), { status: "failed", reasons: ["no_subscription"] });
  silent.maxWatched = 0;
  assert.deepEqual(silent.outcome(close), { status: "no_targets", reasons: [] });
});

test("nothing to watch never stalls, and a full session ends without a stall at the close", async t => {
  const run = await live(t, { assets: [] });
  await run.to(open + 30 * 60_000);
  assert.equal(run.watcher.stalled, false);
  assert.equal(run.watcher.outcome(Date.parse(session.close)).status, "no_targets");
});

// The opening straggler coded pre-market (#444): 14 of 15 first records on 2026-12-28.
const preMarket = { mtyp: "1", evol: 100, tvol: 500, tamt: 45000 };
async function opening(t, records) {
  const run = await live(t);
  await run.feed(open - 5000, 98, preMarket);
  for (const [at, price, extra] of records) await run.feed(open + at, price, extra);
  return run;
}
const straggler = tvol => ({ mtyp: "1", evol: 100, tvol, tamt: 55150 });

test("a gap alert follows a pre-market-coded opening record that continues the volume", async t => {
  const run = await opening(t, [[1000, 101, straggler(600)], [2000, 101.5, next(700)]]);
  assert.equal(run.sent.filter(text => text.startsWith("[피벗 갭상승]")).length, 1);
  assert.deepEqual(run.watcher.openings, { proven_after_pre_market_code: 1 });
  assert.deepEqual(run.watcher.alertSummary(), { gap: { sent: 1 } });
});

for (const [name, records] of [
  ["the straggler breaks the volume", [[1000, 101, straggler(900)], [2000, 101, next(1000)]]],
  ["a trade is missing after the straggler", [[1000, 101, straggler(600)], [2000, 101, next(900)]]],
  ["the straggler was below the pivot", [[1000, 99, straggler(600)], [2000, 101, next(700)]]],
]) {
  test("no gap alert when " + name, async t => {
    const run = await opening(t, records);
    assert.equal(run.sent.filter(text => text.startsWith("[피벗 갭상승]")).length, 0);
  });
}

test("alert results are counted by kind and checkpoint without symbols", async t => {
  const run = await live(t, { beat: true });
  await run.feed(open + 2000, 99.5, first);
  await run.feed(minute(5) + 6000, 101, next(200));
  await run.feed(minute(15) + 6000, 110, next(300));
  await run.to(minute(32));
  await run.to(minute(62));
  assert.deepEqual(run.watcher.alertSummary(),
    { near: { sent: 1 }, 5: { sent_history_short: 1 }, 15: { price_out: 1 }, 30: { no_quote: 1 }, 60: { no_quote: 1 } });
  assert.doesNotMatch(JSON.stringify(run.watcher.alertSummary()), /RBRK/);
});

// Review of #502 (#503): only valid regular trades of watched assets count as reception.
const message = data => Object.assign(new Event("message"), { data });
const noise = {
  "public sample trades": now => frame([tick(now - 500, 200, { key: "DNASAAPL" })]),
  "empty frames": () => "0|HDFSCNT0|000|",
  "stale trades": now => frame([tick(now - 40_000, 90, next(900))]),
  "rejected records": now => frame([tick(now - 500, 90, { ...next(900), mtyp: "3" })]),
  "pings": () => '{"header":{"tr_id":"PINGPONG"}}',
};
for (const [name, data] of Object.entries(noise)) {
  test("after one valid trade, ten minutes of " + name + " are no reception", async t => {
    const run = await live(t);
    await run.feed(open + 2000, 90, first);
    for (let at = open + 60_000; at <= open + 11 * 60_000; at += 60_000) {
      await run.to(at);
      run.sockets.at(-1).dispatchEvent(message(data(at)));
      await flush();
    }
    assert.equal(run.watcher.stalled, true);
    assert.deepEqual(run.watcher.outcome(), { status: "failed", reasons: ["no_reception"] });
  });
}

// Trades of the given assets every nine minutes through the session, without running the loop for hours.
async function trading(t, symbols, tradingSymbols) {
  const run = await live(t, { assets: symbols.map(symbol => asset(symbol, 200)) });
  run.watcher.feed.accepted = symbols.length;
  let tvol = 0;
  const trade = (at, list) => {
    t.mock.timers.setTime(at);
    for (const symbol of list) run.watcher.receive(frame([tick(at, 95, { key: "DNAS" + symbol, ...next(tvol += 100) })]));
  };
  for (let at = open + 1000; at < Date.parse(session.close); at += 9 * 60_000) trade(at, tradingSymbols);
  return { ...run, trade };
}

test("one asset of fifteen with valid trades is partial with the others unconfirmed, never complete", async t => {
  const symbols = Array.from({ length: 15 }, (_, index) => "S" + index);
  const run = await trading(t, symbols, ["S0"]);
  run.watcher.feed.refused = 3;
  const close = Date.parse(session.close);
  assert.deepEqual(run.watcher.coverageSummary(close), { confirmed: 1, unconfirmed: 14 });
  assert.deepEqual(run.watcher.outcome(close), { status: "partial", reasons: ["subscriptions_refused", "assets_unconfirmed"] });
  assert.match(run.watcher.report(), /"coverage":\{"confirmed":1,"unconfirmed":14\}/);
});

test("quiet stretches under ten minutes are normal, also when the close cuts the last one short", async t => {
  const run = await trading(t, ["AAA", "BBB"], ["AAA", "BBB"]);
  const close = Date.parse(session.close);
  assert.deepEqual(run.watcher.outcome(close), { status: "complete", reasons: [] });
  assert.deepEqual(run.watcher.outcome(close + 60 * 60_000), { status: "complete", reasons: [] }, "time after the close is not silence");
});

test("an asset that fell quiet for over ten minutes stays unconfirmed after it trades again", async t => {
  const run = await live(t, { assets: [asset("AAA", 200), asset("BBB", 200)] });
  const trade = async (at, symbol) => run.feed(at, 95, next(at - open), symbol);
  await trade(open + 1000, "BBB");
  for (let value = 1; value <= 19; value += 9) await trade(minute(value), "AAA");
  await trade(minute(19) + 1000, "BBB");
  assert.equal(run.watcher.stalled, false, "one quiet asset never restarts the watch");
  assert.deepEqual(run.watcher.coverageSummary(), { confirmed: 1, unconfirmed: 1 });
});

test("a run that stops long after the last valid trade is failed, not partial", async t => {
  const run = await live(t);
  await run.feed(open + 2000, 90, first);
  assert.deepEqual(run.watcher.outcome(open + 3_600_000), { status: "failed", reasons: ["no_reception"] });
});

// Review of #502 (#503): a pre-market-coded opening record proves the price, not where its volume belongs.
test("volume after a pre-market-coded opening record is partial: labelled, not compared, never a complete day", async t => {
  const puts = [];
  const site = fakeSite([asset("RBRK", 100)]);
  const recording = { ...site, call: async (method, path, body) => {
    if (path === "turnover") puts.push(structuredClone(body));
    return site.call(method, path, body);
  } };
  const history = previous.map(item => ({ asset_id: RBRK, us_date: item.date, source: "provider", complete: true,
    base: { sample: SAMPLE_RULE }, minutes: Array.from({ length: item.early ? 210 : 390 }, (_, index) => (index + 1) * 10_000) }));
  const run = await live(t, { site: recording, history: [] });
  run.watcher.history.set(RBRK, history);
  await run.feed(open - 5000, 98, preMarket);
  await run.feed(open + 1000, 101, straggler(600));
  await run.feed(open + 2000, 101.5, { evol: 100, tvol: 700, tamt: 65300 });
  const tracker = run.watcher.trackers.get(RBRK);
  assert.deepEqual(tracker.current(), { usd: 10150, source: "provider", partial: true });
  assert.equal(tracker.shares(), 100);
  assert.match(run.sent[0], /^\[피벗 갭상승\].*누적 100주 · \$1만\(부분: 개장 첫 체결 미확정\) · 50일 비교 미확인\(부분 데이터\)/);
  assert.doesNotMatch(run.sent[0], /평균/);
  for (let value = 1; value <= 5; value++) await run.feed(minute(value) - 1000, 101, { evol: 100, tvol: 700 + value * 100, tamt: 65300 + value * 10100 });
  await run.to(minute(5) + 7000);
  assert.match(run.sent[1], /^\[거래량 업데이트\].*\(부분: 개장 첫 체결 미확정\) · 50일 비교 미확인\(부분 데이터\) · 당일 예상 미확인/);
  const saved = puts.at(-1);
  assert.equal(saved.complete, false);
  assert.equal(saved.base.partial, true);

  // A restarted watcher keeps the flag from the stored day, also when every minute has a value.
  const full = { ...saved, asset_id: RBRK, us_date: session.date, minutes: Array(390).fill(1000) };
  const again = new Watcher(session, async (method, path, body) => path.startsWith("turnover?")
    ? [full, { ...full, us_date: "2026-12-24", complete: true }] : recording.call(method, path, body), async () => true);
  await again.loadTurnover([asset("RBRK", 100)]);
  assert.deepEqual(again.history.get(RBRK), [], "a partial day is never compared against");
  again.trackers.get(RBRK).update(tick(minute(20), 101, { evol: 100, tvol: 2000, tamt: 200000 }));
  assert.equal(again.trackers.get(RBRK).current().partial, true);
  again.assets.set("DNASRBRK", asset("RBRK", 100));
  again.minutes.get(RBRK).dirty = true;
  await again.save();
  assert.equal(puts.at(-1).complete, false);
  assert.equal(puts.at(-1).base.partial, true);
});

test("missing settings fail the watch and ask for no new run", () => {
  const dir = mkdtempSync(join(tmpdir(), "pivot-"));
  const path = join(dir, "session.json"), output = join(dir, "output");
  writeFileSync(path, JSON.stringify({ date: "2999-01-02", open: "2999-01-02T14:30:00Z", close: "2999-01-02T21:00:00Z", previous: [] }));
  writeFileSync(output, "");
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../automation/us-pivot-alerts.mjs", import.meta.url)), "watch", path],
    { env: { GITHUB_OUTPUT: output }, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::Pivot alerts are not running; missing settings/);
  assert.equal(readFileSync(output, "utf8"), "retry=false\n");
  rmSync(dir, { recursive: true });
});

// Issue #507: comparisons from KIS 1-minute bars, today and history alike.
// Every earlier session trades 1,000 USD a minute (390,000 a day); today trades 2,000 a minute.
// One bar as KIS sends it: amount, shares and last price of that minute (price 100).
const bar = (xymd, index, usd) => {
  const at = 570 + index;
  return { xymd, xhms: String(Math.floor(at / 60)).padStart(2, "0") + String(at % 60).padStart(2, "0") + "00",
    eamt: String(usd), evol: String(Number(usd) / 100), last: "100" };
};

function barSource({ days = 21, fail = false, todayValue = 2000 } = {}) {
  const dates = previous.filter(day => !day.early).slice(0, days).map(day => day.date.replaceAll("-", ""));
  const old = [];
  for (const xymd of dates) {
    old.push(bar(xymd, -30, 500));                                     // pre-market: left out
    for (let index = 0; index < 390; index++) old.push(bar(xymd, index, 1000));
  }
  const requests = [];
  const fetchPage = async ({ key }) => {
    requests.push(key);
    if (fail) throw new Error("down");
    const today = [];
    for (let index = -1; index < Math.floor((Date.now() - open) / 60_000) && index < 390; index++) {
      today.push(bar("20261221", index, index < 0 ? 700 : todayValue));
    }
    return [...old, ...today].filter(row => !key || row.xymd + row.xhms <= key)
      .sort((left, right) => (right.xymd + right.xhms).localeCompare(left.xymd + left.xhms)).slice(0, 120);
  };
  return { fetchPage, requests };
}

function barSite(assets) {
  const site = fakeSite(assets), rows = new Map();
  const call = async (method, path, body) => {
    if (path.startsWith("turnover?") && path.includes("R1M")) {
      const id = new URLSearchParams(path.split("?")[1]).get("ids");
      return [...rows.values()].filter(row => row.asset_id === id);
    }
    if (path === "turnover" && body.asset_id.endsWith("/R1M")) rows.set(body.asset_id + body.us_date, structuredClone(body));
    return site.call(method, path, body);
  };
  return { call, log: site.log, rows };
}

async function withBars(t, options = {}) {
  const source = barSource(options), site = barSite([asset("RBRK", 100)]);
  const run = await live(t, { site });
  run.watcher.volume = new MinuteVolume({ session, call: site.call, fetchPage: source.fetchPage });
  run.watcher.volume.track(run.assets);
  return { ...run, source, store: site };
}

test("alerts compare minute bars with the sessions really stored and project the day", async t => {
  const run = await withBars(t);
  await run.feed(open + 2000, 101.5, first);
  await run.feed(minute(5) + 6000, 101, next(200));
  await run.to(minute(5) + 20_000);
  assert.equal(run.store.rows.size, 21);
  const update = run.sent.find(text => text.startsWith("[거래량 업데이트]"));
  assert.match(update, /KIS 1분봉\(부분 시세\) 개장 [45]분 마감 누적 \$[\d,]+만?/);
  assert.match(update, /최근 21일 같은 시점 평균 2\.00배 · 최근 21일 하루 평균의 [23]%/);
  assert.match(update, /당일 예상 거래대금\(추정\) \$78만 · 최근 21일 평균 거래대금의 200% · .*과거→다음 날 검정 중앙 절대상대오차 0%\(11회\)/);
  assert.doesNotMatch(update, /50일|당일 예상 미확인/);
});

test("fewer than 20 stored sessions are named as they are and compared with nothing", async t => {
  const run = await withBars(t, { days: 7 });
  await run.feed(minute(5), 98, next(500));                     // near the pivot: today's bars are read ahead
  await run.feed(minute(10), 99.5, next(1000));
  assert.match(run.sent[0], /분봉 비교 미확인\(확보 7일\)/);
  assert.doesNotMatch(run.sent[0], /최근 7일 (같은|하루)|당일 예상 거래대금/);
});

test("a failing minute-bar source changes neither the alert nor its timing", async t => {
  const run = await withBars(t, { fail: true });
  await run.feed(minute(10), 99.5, next(1000));
  assert.equal(run.sent.length, 1);
  // Word for word what is sent without the minute bars.
  assert.equal(run.sent[0].replace(/ \| <a href.*/, ""),
    "[피벗 임박] RBRK | $99.50 / 피벗 $100.00 (0.50% 남음) | 전일 ATR (20) % 2.2% | KIS 부분 시세 거래량 미확인 | 23:40 KST");
  assert.ok(run.source.requests.length < 30, "failures back off");
});

test("stored sessions are not fetched again, and live-feed rows keep their own ids", async t => {
  const source = barSource(), site = barSite([]);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const read = async () => {
    const volume = new MinuteVolume({ session, call: site.call, fetchPage: source.fetchPage });
    volume.track([asset("RBRK", 100)]);
    while (await volume.step()) { /* until nothing is due */ }
    return volume;
  };
  await read();
  const firstRead = source.requests.length;
  assert.ok(firstRead >= 21 * 3);
  assert.ok([...site.rows.values()].every(row => row.asset_id === "us-research/NAS:RBRK/R1M" && row.minutes.at(-1) === 390_000));
  await read();
  assert.equal(source.requests.length, firstRead + 1, "one look beyond the depth, no stored session again");
});

test("today's bars are not used when they lag more than two minutes", t => {
  const volume = new MinuteVolume({ session, call: async () => [], fetchPage: async () => [] });
  volume.track([asset("RBRK", 100)]);
  const state = volume.states.get("us-research/NAS:RBRK");
  state.today = { bars: new Map(Array.from({ length: 10 }, (_, index) => [index, 500])), through: 10 };
  assert.equal(volume.compare("us-research/NAS:RBRK", 12).minutes, 10);
  assert.equal(volume.compare("us-research/NAS:RBRK", 13), null);
});

// Issue #509: what was not really received is never counted.
const RBRK_ID = "us-research/NAS:RBRK";
const newestFirst = rows => [...rows].sort((left, right) => (right.xymd + right.xhms).localeCompare(left.xymd + left.xhms));
const span = (xymd, from, to, usd = 2000) => Array.from({ length: to - from }, (_, index) => bar(xymd, from + index, usd));

// Today's reader on its own, at `minute` minutes after the open, with a source that answers `pages(key)`.
async function todayReader(t, atMinute, pages, limits) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: minute(atMinute) + 4000 });
  const keys = [];
  const volume = new MinuteVolume({ session, call: async () => [], limits: { history: 0, ...limits },
    fetchPage: async ({ key }) => (keys.push(key), pages(key, keys.length)) });
  volume.track([asset("RBRK", 100)]);
  const read = async () => { while (await volume.step()) { /* until nothing is due */ } };
  await read();
  return { volume, keys, read, state: volume.states.get(RBRK_ID) };
}

const paged = rows => key => newestFirst(rows).filter(row => !key || row.xymd + row.xhms <= key).slice(0, 120);

test("one past minute with pre-market bars confirms one minute, never the minute asked for", async t => {
  const run = await todayReader(t, 5, paged([bar("20261221", -2, 900), bar("20261221", -1, 900), bar("20261221", 0, 700)]));
  assert.equal(run.state.today.through, 1);
  assert.equal(run.volume.compare(RBRK_ID, 5), null);
  assert.deepEqual([run.volume.compare(RBRK_ID, 1).usd, run.volume.compare(RBRK_ID, 1).minutes], [700, 1]);
});

test("an empty or old answer confirms nothing and is not asked again at once", async t => {
  for (const rows of [[], span("20261218", 0, 390)]) {
    const run = await todayReader(t, 5, paged(rows));
    assert.equal(run.state.today.through, 0);
    assert.equal(run.volume.compare(RBRK_ID, 5), null);
    assert.equal(run.keys.length, 1);
    t.mock.timers.reset();
  }
});

test("a delayed feed is named by its real minute, and three minutes behind is not used", async t => {
  const late = await todayReader(t, 5, paged(span("20261221", 0, 4)));
  assert.equal(late.volume.compare(RBRK_ID, 5).minutes, 4);
  assert.equal(late.volume.compare(RBRK_ID, 5).usd, 8000);
  t.mock.timers.reset();
  const later = await todayReader(t, 5, paged(span("20261221", 0, 2)));
  assert.equal(later.volume.compare(RBRK_ID, 5), null);
});

test("a follow-up with bars up to minute 4 says 4 minutes", async t => {
  const source = barSource(), site = barSite([asset("RBRK", 100)]);
  const run = await live(t, { site });
  run.watcher.volume = new MinuteVolume({ session, call: site.call, fetchPage: async request =>
    (await source.fetchPage(request)).filter(row => row.xymd !== "20261221" || row.xhms <= "093300") });
  run.watcher.volume.track(run.assets);
  await run.feed(open + 2000, 101.5, first);
  await run.feed(minute(5) + 6000, 101, next(200));
  await run.to(minute(5) + 20_000);
  const update = run.sent.find(text => text.startsWith("[거래량 업데이트]"));
  assert.match(update, /KIS 1분봉\(부분 시세\) 개장 4분 마감 누적/);
  assert.doesNotMatch(update, /1분봉\(부분 시세\) 개장 5분|당일 예상 거래대금\(추정\)/);
});

test("a missing minute is not zero, an explicit trade-less minute is", async t => {
  const hole = await todayReader(t, 10, paged([...span("20261221", 0, 3), ...span("20261221", 4, 10)]));
  assert.equal(hole.state.today.through, 3);
  assert.equal(hole.volume.compare(RBRK_ID, 10), null);
  t.mock.timers.reset();
  const quiet = await todayReader(t, 10, paged([...span("20261221", 0, 3), ...span("20261221", 3, 6, 0), ...span("20261221", 6, 10)]));
  assert.deepEqual([quiet.state.today.through, quiet.volume.compare(RBRK_ID, 10).usd], [10, 14_000]);
});

test("missing, non-numeric, negative or wrong-unit amounts leave their minute unconfirmed", () => {
  const good = bar("20261221", 0, 1000);
  assert.equal(parseBars([good])[0].usd, 1000);
  for (const change of [{ eamt: "" }, { eamt: "abc" }, { eamt: "-5" }, { eamt: "NaN" }, { eamt: undefined },
    { evol: "" }, { last: "0" }, { eamt: "1" }, { eamt: "0" }, { evol: "0" }]) {
    assert.equal(parseBars([{ ...good, ...change }])[0].usd, null, JSON.stringify(change));
  }
  for (const rows of [[good, good], [bar("20261221", 0, 1), bar("20261221", 1, 1)], [{ ...good, xhms: "0930" }],
    [{ ...good, xhms: "093030" }], [{ ...good, xymd: "" }]]) assert.throws(() => parseBars(rows), /minute bars/);
});

test("pages are followed to the open; a repeated or lost page confirms only what is contiguous", async t => {
  const rows = span("20261221", 0, 300);
  const full = await todayReader(t, 300, paged(rows));
  assert.deepEqual([full.state.today.through, full.keys.length], [300, 3]);
  t.mock.timers.reset();
  // The source ignores the cursor and sends the newest page again: the reader gives up instead of looping.
  const repeated = await todayReader(t, 300, () => newestFirst(rows).slice(0, 120));
  assert.equal(repeated.state.today.through, 0);
  assert.equal(repeated.keys.length, 2);
  t.mock.timers.reset();
  // The second page is lost: minutes 60 to 179 never arrive.
  const lost = await todayReader(t, 300, paged(rows.filter((_, index) => index < 60 || index >= 180)));
  assert.equal(lost.state.today.through, 60);
  assert.equal(lost.volume.compare(RBRK_ID, 300), null);
});

test("a later correction of a bar replaces what was held", async t => {
  let value = 2000;
  const run = await todayReader(t, 5, key => paged(span("20261221", 0, 6, value))(key));
  assert.equal(run.volume.compare(RBRK_ID, 5).usd, 10_000);
  value = 3000;
  t.mock.timers.tick(60_000);
  await run.read();
  assert.equal(run.volume.compare(RBRK_ID, 6).usd, 18_000);
});

// Earlier sessions: `edit(date index, rows)` changes what the source holds for one of them.
function historySource({ days = 21, edit = (_, rows) => rows } = {}) {
  const dates = previous.filter(day => !day.early).slice(0, days).map(day => day.date.replaceAll("-", ""));
  const all = newestFirst(dates.flatMap((xymd, i) => edit(i, [bar(xymd, -30, 500), ...span(xymd, 0, 390, 1000)])));
  const keys = [];
  return { keys, dates, fetchPage: async ({ key }) => (keys.push(key), all.filter(row => row.xymd + row.xhms <= key).slice(0, 120)) };
}

async function fill(site, source, options = {}) {
  const volume = new MinuteVolume({ session, call: site.call, fetchPage: source.fetchPage, limits: { today: 0 }, ...options });
  volume.track([asset("RBRK", 100)]);
  for (let guard = 0; guard < 2000 && await volume.step(); guard++) { /* until nothing is due */ }
  return { volume, history: volume.states.get(RBRK_ID).history };
}

const isoDate = xymd => xymd.slice(0, 4) + "-" + xymd.slice(4, 6) + "-" + xymd.slice(6);
const rowOf = (site, xymd) => site.rows.get(RBRK_ID + "/R1M" + isoDate(xymd));

test("a session with a gap, a late start or an early end is not complete, and is retried three times at most", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const cut = { 1: index => index !== 200, 3: index => index >= 10, 5: index => index < 380 };
  const edit = (i, rows) => cut[i] ? rows.filter(row => {
    const index = Number(row.xhms.slice(0, 2)) * 60 + Number(row.xhms.slice(2, 4)) - 570;
    return index < 0 || cut[i](index);
  }) : rows;
  const site = barSite([]), source = historySource({ edit });
  const { history } = await fill(site, source);
  assert.equal(history.days.size, 18);
  for (const i of [1, 3, 5]) {
    assert.equal(rowOf(site, source.dates[i]).complete, false);
    assert.equal(rowOf(site, source.dates[i]).base.tries, 1);
  }
  assert.equal(rowOf(site, source.dates[1]).base.missing, 1);
  await fill(site, source);
  await fill(site, source);
  assert.equal(rowOf(site, source.dates[1]).base.tries, 3);
  const before = source.keys.length;
  const last = await fill(site, source);
  assert.equal(last.history.days.size, 18, "never filled with zeros");
  assert.ok(source.keys.length - before <= 2, "only the depth end is looked at again");
});

test("a failed save and a hole older than newer stored sessions are read again; nothing stored is", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const site = barSite([]), source = historySource();
  const failing = { rows: site.rows, call: async (method, path, body) => {
    if (method === "PUT" && body.us_date === isoDate(source.dates[7])) throw new Error("save failed");
    return site.call(method, path, body);
  } };
  await fill(failing, source);
  assert.equal(site.rows.size, 20, "newer and older sessions are still saved");
  const before = source.keys.length;
  const { history } = await fill(site, source);
  assert.equal(history.days.size, 21);
  assert.equal(site.rows.size, 21);
  assert.equal(source.keys[before], source.dates[7] + "155900");
  assert.ok(source.keys.length - before <= 6, "only the hole and the depth end");
});

test("malformed or partial cache rows are not used, and a failed page is asked again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const site = barSite([]), source = historySource();
  const minutes = Array.from({ length: 390 }, (_, index) => (index + 1) * 1000);
  const put = (i, changes) => site.call("PUT", "turnover", { asset_id: RBRK_ID + "/R1M",
    us_date: isoDate(source.dates[i]), complete: true, minutes, base: { sample: "rest1m" }, ...changes });
  await put(0, { minutes: minutes.slice(0, 200) });
  await put(1, { minutes: minutes.map(() => null) });
  await put(2, { minutes: [...minutes].reverse() });
  await put(3, { base: { sample: "close+5s" } });
  let calls = 0;
  const flaky = { dates: source.dates, fetchPage: async request => {
    if (++calls === 3) throw new Error("page failed");
    return source.fetchPage(request);
  } };
  const volume = new MinuteVolume({ session, call: site.call, fetchPage: flaky.fetchPage, limits: { today: 0 } });
  volume.track([asset("RBRK", 100)]);
  for (let guard = 0; guard < 2000; guard++) if (!await volume.step()) t.mock.timers.tick(61_000);
  const days = volume.states.get(RBRK_ID).history.days;
  assert.equal(days.size, 21);
  assert.ok([...days.values()].every(day => day.length === 390 && day.at(-1) === 390_000));
});

test("a run stops at its request limits, and a rate limit or a missing token pauses everything", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const limited = await fill(barSite([]), historySource(), { limits: { history: 5, today: 0 } });
  assert.equal(limited.volume.requests, 5);
  // Stored sessions are loaded even when no history request is left.
  const stored = barSite([]);
  await fill(stored, historySource());
  const spent = await fill(stored, historySource(), { limits: { history: 0, today: 0 } });
  assert.deepEqual([spent.history.days.size, spent.volume.requests], [21, 0]);
  for (const [error, pause] of [[{ rateLimited: true }, 5 * 60_000], [{ unavailable: true }, 10 * 60_000]]) {
    const run = await fill(barSite([]), { fetchPage: async () => { throw Object.assign(new Error("x"), error); } });
    assert.equal(run.volume.requests, 1);
    assert.equal(run.volume.resume - Date.now(), pause);
  }
});

test("the reader names rate limits, and reads the token again only after a rejection", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  t.mock.timers.enable({ apis: ["Date"], now: open });
  let reads = 0, reply;
  globalThis.fetch = async () => reply;
  const read = minuteBarReader({ appKey: "k", appSecret: "s", token: async () => (reads++, "t") });
  const request = () => read({ exchange: "NAS", symbol: "RBRK", key: "" });
  reply = new Response("{}", { status: 429 });
  await assert.rejects(request, error => error.rateLimited === true);
  reply = new Response('{"rt_cd":"1","msg_cd":"EGW00201"}', { status: 500 });
  await assert.rejects(request, error => error.rateLimited === true);
  assert.equal(reads, 1);
  reply = new Response('{"rt_cd":"1","msg_cd":"EGW00123"}', { status: 500 });
  await assert.rejects(request);
  await assert.rejects(request, error => error.unavailable === true, "not at once");
  t.mock.timers.tick(10 * 60_000);
  reply = new Response('{"rt_cd":"0","output2":[]}');
  assert.deepEqual(await request(), []);
  assert.equal(reads, 2);
});

test("today's bars are read for follow-up and near assets only", async () => {
  const watcher = new Watcher(session, fakeSite([]).call, async () => true);
  for (const [symbol, price] of [["FAR", 90], ["NEAR", 98], ["HELD", 99.5], ["DONE", 99.5], ["OVER", 103], ["UPD", 104]]) {
    const item = asset(symbol, 100);
    watcher.assets.set("DNAS" + symbol, item);
    watcher.latest.set(item.id, { price, at: open });
  }
  watcher.done.add("us-research/NAS:DONE");
  watcher.done.add("us-research/NAS:UPD");
  watcher.follow.set("us-research/NAS:UPD", { done: new Set([5]) });
  const names = () => watcher.barFocus(open + 600_000).map(id => id.split(":")[1]);
  assert.deepEqual(names(), ["UPD", "HELD", "NEAR"]);
  watcher.follow.get("us-research/NAS:UPD").done.add(60);
  assert.deepEqual(names(), ["HELD", "NEAR"]);
});

// First run with nothing stored: one asset needs about ten pages a session (04:00-20:00 bars), 21 sessions.
async function firstRun(t, count, lead = 30) {
  const dates = previous.filter(day => !day.early).slice(0, 21).map(day => day.date.replaceAll("-", ""));
  const all = newestFirst(dates.flatMap(xymd => span(xymd, -330, 630, 1000)));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - lead * 60_000 });
  const volume = new MinuteVolume({ session, call: async (method) => method === "GET" ? [] : {},
    fetchPage: async ({ key }) => {
      const stamp = row => row.xymd + row.xhms;
      if (!key) return newestFirst(span("20261221", 0, Math.max(0, Math.floor((Date.now() - open) / 60_000)))).slice(0, 120);
      if (key.startsWith("20261221")) return newestFirst(span("20261221", 0, 390)).filter(row => stamp(row) <= key).slice(0, 120);
      let low = 0, high = all.length;
      while (low < high) { const middle = (low + high) >> 1; if (stamp(all[middle]) > key) low = middle + 1; else high = middle; }
      return all.slice(low, low + 120);
    } });
  const assets = Array.from({ length: count }, (_, index) => asset("S" + index, 100));
  volume.track(assets);
  volume.focus(assets.map(item => item.id));                          // the worst case: all of them alert at the open
  const ready = () => assets.filter(item => volume.states.get(item.id).history.days.size >= 20).length;
  const found = {};
  for (let second = -lead * 60; second <= 900; second++) {
    volume.pump();
    for (let wait = 0; wait < 2; wait++) { await flush(); t.mock.timers.tick(500); }
    if (second === 0 || second === 300 || second === 900) found[second / 60] = ready();
  }
  return { found, used: volume.used };
}

test("first run: how many of 15 and 41 assets are ready at the open and 5 and 15 minutes later", async t => {
  const results = {};
  for (const [count, lead] of [[15, 30], [41, 30], [15, 0], [41, 0]]) {
    results[count + " assets, " + lead + " minutes early"] = await firstRun(t, count, lead);
    t.mock.timers.reset();
  }
  t.diagnostic(JSON.stringify(results));
  assert.equal(results["15 assets, 30 minutes early"].found[0], 15);
  assert.equal(results["41 assets, 30 minutes early"].found[0], 41);
  const late = results["41 assets, 0 minutes early"];
  assert.ok(late.found[5] < 41, "a run that starts at the open cannot have them all by minute 5");
  for (const { used } of Object.values(results)) assert.ok(used.history <= 4000 && used.today <= 6000);
});

// Issue #510: the log says why nothing is compared, also when the feature is off.
const reported = watcher => JSON.parse(watcher.report().slice("Reception ".length)).minuteBars;

test("the report says that minute bars are off without the shared token store", () => {
  const watcher = new Watcher(session, fakeSite([]).call, async () => true);
  assert.deepEqual(reported(watcher), { enabled: false, reason: "KIS_TOKEN_STORE_CONFIG not set" });
});

for (const [days, eligible] of [[21, "compared"], [19, "shortHistory"]]) {
  test("the report counts requests, cache reads and writes, and " + days + " stored days as " + eligible, async t => {
    const run = await withBars(t, { days });
    await run.feed(minute(5), 98, next(500));
    await run.to(minute(10));
    const counts = reported(run.watcher);
    assert.deepEqual([counts.token, counts.cacheRead, counts.daysSaved, counts.fullDays.max, counts.assetsWith20Days],
      ["ok", 1, days, days, days >= 20 ? 1 : 0]);
    assert.equal(counts.eligible[eligible], 1);
    assert.equal(counts.answered, counts.attempts.history + counts.attempts.today);
    assert.doesNotMatch(JSON.stringify(counts), /RBRK/);
  });
}

test("an unreadable token is named, costs no request and is not read again at once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => assert.fail("KIS was called without a token");
  for (const reason of ["store_unavailable", "expired", "no_token"]) {
    let reads = 0;
    const fetchPage = minuteBarReader({ appKey: "k", appSecret: "s",
      token: async () => { reads++; throw Object.assign(new Error("x"), { unavailable: true, reason }); } });
    const volume = new MinuteVolume({ session, call: async () => [], fetchPage });
    volume.track([asset("RBRK", 100)]);
    await volume.step();
    await volume.step();
    await assert.rejects(fetchPage({ exchange: "NAS", symbol: "RBRK", key: "" }), error => error.reason === reason);
    const counts = volume.summary();
    // An attempt without a token never reaches KIS: nothing is answered or failed, and the token is read once.
    assert.deepEqual([counts.token, counts.attempts.history, counts.answered, counts.failed, reads], [reason, 1, 0, 0, 1]);
  }
});

test("a failed cache read or save is counted", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: open - 60_000 });
  const run = await fill(barSite([]), historySource(), { limits: { today: 0 } });
  assert.equal(run.volume.summary().daysSaved, 21);
  const volume = new MinuteVolume({ session, call: async () => { throw new Error("x"); }, fetchPage: async () => [] });
  volume.track([asset("RBRK", 100)]);
  await volume.step();
  assert.equal(volume.summary().cacheReadFailed, 1);
});

test("the real token reader names a missing store", { skip: !hasReader() }, async t => {
  const held = process.env.KIS_TOKEN_STORE_CONFIG;
  delete process.env.KIS_TOKEN_STORE_CONFIG;
  t.after(() => { if (held !== undefined) process.env.KIS_TOKEN_STORE_CONFIG = held; });
  await assert.rejects(sharedToken(), error => error.reason === "not_configured");
});

function hasReader() {
  return spawnSync("python3", ["-c", "import requests, pandas"]).status === 0;
}
