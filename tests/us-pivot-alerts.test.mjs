// Regression checks for the US pivot-proximity alert (docs/us-pivot-alerts.md).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  TICK_COLUMNS, TurnoverTracker, completedBars, formatAlert, formatUsdKorean, inBand, parseFrame, previousAtr, addToTape, tapeReport, tickTime,
  selectWatch, splitSuspect, tickIssues, turnoverComparisons, turnoverUse, validTick, Diagnostics,
} from "../automation/pivot-alerts-core.mjs";
import { SAMPLE_KEYS, TURNOVER_SINCE, Watcher, probeAllowed } from "../automation/us-pivot-alerts.mjs";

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
  // Only 49 stored days: no same-time comparison, and the daily average falls back to close × volume (estimate).
  const short = turnoverComparisons({ current, index: 99, session, history: history.slice(1), bars });
  assert.equal(short.sameTime, null);
  assert.deepEqual(short.daily, { pct: 2_000_000 / 95_000_000 * 100, estimated: true });
  // No daily volume either: the comparison is omitted.
  const none = turnoverComparisons({ current, index: 99, session, history: [], bars: bars.map(bar => bar.slice(0, 5)) });
  assert.equal(none.daily, null);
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
    + "누적 $3,400만 · 같은 시점 평균 1.42배 · 하루 평균의 38% | 00:30 KST | "
    + '<a href="https://gsr.example.chatgpt.site/?view=favorites&amp;id=x">GSR 차트</a>');
  const bare = formatAlert({ symbol: "ABC", price: 9.95, pivot: 10, atr: null, turnover: null, at: Date.UTC(2026, 11, 21, 15, 30) });
  assert.equal(bare, "[피벗 임박] ABC | $9.95 / 피벗 $10.00 (0.50% 남음) | 전일 ATR (20) % 미확인 | 00:30 KST");
  assert.equal(formatUsdKorean(1_234_000_000), "$12.3억");
  assert.equal(formatUsdKorean(5_000), "$5,000");
});

// Site stand-in with the Worker's claim semantics, shared across restarts.
function fakeSite(assets) {
  const log = new Map();
  const call = async (method, path, body) => {
    if (path === "watch") return { assets };
    if (path.startsWith("turnover?")) return [];
    if (path === "turnover") return { saved: true };
    const entry = log.get(body.key);
    if (path === "claim") {
      if (entry) return { claimed: false };
      log.set(body.key, { sent: false });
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
  const send = async text => (sent.push(text), true);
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
    watcher.receive(frame([tick(at - 300, 99.42, { tvol: 1200 })]));      // first trade in the band
    watcher.receive(frame([tick(at - 200, 99.5, { tvol: 1300 })]));
    await new Promise(resolve => setTimeout(resolve, 10));
    watcher.receive(frame([tick(at - 100, 99.6, { tvol: 1400 })]));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^\[피벗 임박\] RBRK \| \$99\.42 \/ 피벗 \$100\.00 \(0\.58% 남음\) \| 전일 ATR \(20\) % \d+\.\d% \| /);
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
  const watcher = new Watcher(session, site.call, async text => (accept ? (sent.push(text), true) : null));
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
    assert.match(logged[0], /^::warning::Telegram did not accept an alert/);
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
    watcher.record(at);
    assert.equal(watcher.trackers.get(id).current(), null, "a delayed trade adds nothing and hides the start");
    assert.equal(values()[1], null);
    watcher.receive(frame([tick(at - 500, 99, { evol: 50, tvol: 150, tamt: 14850 })]));
    assert.equal(watcher.trackers.get(id).current(), null);
    const complete = new Watcher(session, fakeSite([asset("RBRK", 200)]).call, async () => true);
    complete.connectedBeforeOpen = true;
    await complete.refresh();
    complete.receive(frame([tick(at - 500, 99, { evol: 100, tvol: 100, tamt: 9900 })]));
    complete.record(at);
    assert.equal(complete.minutes.get(id).values[1], 9900);
    at += 180_000;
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
  const stored = ["2026-12-23", TURNOVER_SINCE, "2026-12-28"].map(us_date => ({ asset_id: "us-research/NAS:RBRK", us_date }));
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
