// Pure rules of the US pivot-proximity alert (docs/us-pivot-alerts.md). The watcher
// (us-pivot-alerts.mjs) supplies the KIS ticks, the session and the saved data.
import { createRequire } from "node:module";

const levels = createRequire(import.meta.url)("../sites/worker/levels.js");

export const NEAR = 0.99;                 // alert band: pivot × 0.99 ≤ price < pivot
export const MAX_TICK_AGE_MS = 30_000;    // older trades are delayed or stale quotes
export const MAX_CLOCK_SKEW_MS = 5_000;
export const SUBSCRIPTION_LIMIT = 41;     // KIS real-time registrations per app key
export const BAR_LIMIT = 500;
export const AVERAGE_DAYS = 50;
export const FOLLOW_UP_MINUTES = [5, 15, 30, 60];   // volume updates after an alert at the open
export const FOLLOW_UP_HIGH = 1.05;       // update band: pivot × 0.99 ≤ price ≤ pivot × 1.05
export const OPENING_MS = 60_000;         // "at the open": the first minute of the regular session
export const CHECKPOINT_WINDOW_MS = 60_000;   // an update not sent within this time is dropped
export const PACE_MIN_DAYS = 20;          // stored full days needed to project the day's total
export const PACE_FROM_MINUTE = 5;
export const US_EXCHANGES = new Set(["NAS", "NYS", "AMS"]);
export const TICK_COLUMNS = ["RSYM", "SYMB", "ZDIV", "TYMD", "XYMD", "XHMS", "KYMD", "KHMS", "OPEN", "HIGH", "LOW",
  "LAST", "SIGN", "DIFF", "RATE", "PBID", "PASK", "VBID", "VASK", "EVOL", "TVOL", "TAMT", "BIVL", "ASVL", "STRN", "MTYP"];
// MTYP as received on the free US feed (issue #444). The comment in KIS's legacy sample says 1 regular and
// 2 pre-market; on 2026-12-23 every record before the open carried 1, the regular session carried 2 apart from
// opening stragglers, and after-hours carried 3. The session window is checked as well, whatever MTYP says.
export const PRE_MARKET = "1";
export const REGULAR_MARKET = "2";
const finite = value => typeof value === "number" && Number.isFinite(value);

// KIS real-time key: D = free US feed with no delay (R would be the day-session venue).
export function trKey(exchange, symbol) {
  return "D" + exchange + symbol;
}

// "0|HDFSCNT0|002|f1^f2^...^f26^f1^..." carries one or more trades.
export function parseFrame(raw) {
  if (typeof raw !== "string" || (raw[0] !== "0" && raw[0] !== "1")) return [];
  const parts = raw.split("|");
  if (parts.length < 4 || parts[1] !== "HDFSCNT0") return [];
  const fields = parts.slice(3).join("|").split("^");
  const count = Number(parts[2]);
  const ticks = [];
  for (let index = 0; index < count && (index + 1) * TICK_COLUMNS.length <= fields.length; index++) {
    const record = Object.fromEntries(TICK_COLUMNS.map((name, column) => [name, fields[index * TICK_COLUMNS.length + column]]));
    ticks.push({
      key: record.RSYM, symbol: record.SYMB, xymd: record.XYMD, xhms: record.XHMS, kymd: record.KYMD, khms: record.KHMS,
      last: Number(record.LAST), evol: Number(record.EVOL), tvol: Number(record.TVOL), tamt: Number(record.TAMT),
      mtyp: String(record.MTYP ?? "").trim(),
    });
  }
  return ticks;
}

// Trade time from the Korean date and time fields (KST = UTC+9, no daylight saving).
export function tickTime(tick) {
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(tick.kymd ?? ""), time = /^(\d{2})(\d{2})(\d{2})$/.exec(tick.khms ?? "");
  if (!date || !time) return null;
  return Date.UTC(+date[1], +date[2] - 1, +date[3], +time[1] - 9, +time[2], +time[3]);
}

export function compactDate(isoDate) {
  return isoDate.replaceAll("-", "");
}

// UTC minus New York local time, taken from the 09:30 open so daylight saving follows the calendar.
function newYorkOffset(session) {
  return session.open ? Date.parse(session.open) - Date.parse(session.date + "T09:30:00Z") : null;
}

// Whether the Korean and New York date-time fields name one instant: null when either cannot be read.
export function timesAgree(tick, session) {
  const at = tickTime(tick), local = tickTime({ kymd: tick.xymd, khms: tick.xhms });   // local parsed as if KST
  const offset = newYorkOffset(session);
  return at === null || local === null || offset === null ? null : Math.abs(at - (local + 9 * 3_600_000 + offset)) <= 1000;
}

// Why a record cannot trigger an alert, in a fixed order; empty means it can.
export function tickIssues(tick, session, now) {
  const at = tickTime(tick), issues = [];
  if (tick.mtyp !== REGULAR_MARKET) issues.push("not_regular");
  if (tick.xymd !== compactDate(session.date)) issues.push("other_date");
  if (!finite(tick.last) || tick.last <= 0) issues.push("price");
  if (!finite(tick.evol) || tick.evol <= 0) issues.push("volume");
  if (at === null) issues.push("time");
  else {
    if (timesAgree(tick, session) !== true) issues.push("time_conflict");
    if (!session.open || at < Date.parse(session.open) || at >= Date.parse(session.close)) issues.push("outside_session");
    if (now >= Date.parse(session.close)) issues.push("received_after_close");
    if (now - at > MAX_TICK_AGE_MS) issues.push("stale");
    if (at - now > MAX_CLOCK_SKEW_MS) issues.push("future");
  }
  return issues;
}

// A trade that can trigger an alert: regular session of today's New York date, inside the session window,
// a positive price and volume, and received within 30 seconds of the trade.
export function validTick(tick, session, now) {
  return tickIssues(tick, session, now).length === 0;
}

// What a record may do to today's turnover: "add" a fresh regular trade or a fresh pre-market baseline
// stamped before the open, mark a "gap" for any record inside regular hours that had to be rejected (another
// MTYP, delayed, unreadable or conflicting time, bad price) or a late regular trade, or be ignored (null).
export function turnoverUse(tick, issues, session) {
  if (!issues.length) return "add";
  if (issues.includes("other_date")) return null;
  const at = tickTime(tick), broken = issues.some(issue => ["price", "time", "time_conflict", "stale", "future"].includes(issue));
  if (at !== null && at < Date.parse(session.open)) {
    return tick.mtyp === PRE_MARKET && !broken ? "add" : null;
  }
  if (at !== null && at >= Date.parse(session.close)) return null;
  if (issues.length === 1 && issues[0] === "volume") return null;        // no trade to miss
  return "gap";
}

const LAG_BUCKETS = [["future", -MAX_CLOCK_SKEW_MS], ["0-5s", 5_000], ["5-30s", MAX_TICK_AGE_MS], ["30-60s", 60_000],
  ["1-10m", 600_000], ["10-20m", 1_200_000], ["20m+", Infinity]];

// Regular-session totals of one public sample symbol, from records that passed every alert check, to compare
// with an independent source after the close. Never used for a watched asset.
export function addToTape(tape, tick, issues, session, preMarketTvol) {
  if (issues.length) return tape;
  const at = tickTime(tick);
  if (!tape) {
    return { trades: 1, volume: tick.evol, open: tick.last, high: tick.last, low: tick.last, last: tick.last,
      firstTvol: tick.tvol, lastTvol: tick.tvol, breaks: 0, lastAt: at,
      fromOpen: tick.tvol === tick.evol || tick.tvol === preMarketTvol + tick.evol };
  }
  if (tick.tvol !== tape.lastTvol + tick.evol) tape.breaks++;     // missed, repeated or reordered trades
  tape.trades++;
  tape.volume += tick.evol;
  tape.high = Math.max(tape.high, tick.last);
  tape.low = Math.min(tape.low, tick.last);
  tape.last = tick.last;
  tape.lastTvol = tick.tvol;
  tape.lastAt = at;
  return tape;
}

// A tape is a whole session only with a proven start, a trade in the last minute and no break.
export function tapeReport(tape, session) {
  const { lastAt, fromOpen, ...totals } = tape;
  const toClose = lastAt >= Date.parse(session.close) - 60_000;
  return { ...totals, fromOpen, toClose, complete: fromOpen && toClose && totals.breaks === 0 };
}

// Aggregate reception counts for the public log: no symbol, price, pivot or raw record is kept.
export class Diagnostics {
  constructor(session) {
    this.session = session;
    this.phases = new Map();
  }

  phase(now) {
    return now < Date.parse(this.session.open) ? "pre" : now < Date.parse(this.session.close) ? "regular" : "post";
  }

  add(tick, issues, now) {
    const name = this.phase(now);
    let stats = this.phases.get(name);
    if (!stats) {
      stats = { records: 0, valid: 0, mtyp: {}, issues: {}, lags: [], buckets: {}, et: { match: 0, differ: 0, unread: 0 },
        keys: new Set(), validKeys: new Set() };
      this.phases.set(name, stats);
    }
    stats.records++;
    stats.keys.add(tick.key);
    const mtyp = /^[0-9A-Za-z]{0,2}$/.test(tick.mtyp) ? tick.mtyp || "blank" : "other";
    stats.mtyp[mtyp] = (stats.mtyp[mtyp] ?? 0) + 1;
    for (const issue of issues) stats.issues[issue] = (stats.issues[issue] ?? 0) + 1;
    if (!issues.length) {
      stats.valid++;
      stats.validKeys.add(tick.key);
    }
    const at = tickTime(tick);
    if (at === null) return;
    const lag = now - at;
    stats.lags.push(lag);
    const bucket = LAG_BUCKETS.find(([, limit]) => lag < limit || (limit > 0 && lag === limit))[0];
    stats.buckets[bucket] = (stats.buckets[bucket] ?? 0) + 1;
    const agree = timesAgree(tick, this.session);
    stats.et[agree === null ? "unread" : agree ? "match" : "differ"]++;
  }

  summary() {
    const result = {};
    for (const [name, stats] of this.phases) {
      const lags = [...stats.lags].sort((left, right) => left - right);
      const at = share => lags.length ? Math.round(lags[Math.min(lags.length - 1, Math.floor(lags.length * share))] / 100) / 10 : null;
      result[name] = { records: stats.records, valid: stats.valid, symbols: stats.keys.size, validSymbols: stats.validKeys.size,
        mtyp: stats.mtyp, rejected: stats.issues, lag: stats.buckets,
        lagSec: { min: at(0), p50: at(0.5), p90: at(0.9), p99: at(0.99) }, kstVsEt: stats.et };
    }
    return result;
  }
}

export function inBand(price, pivot) {
  return finite(price) && finite(pivot) && pivot > 0 && price >= pivot * NEAR && price < pivot;
}

export function inFollowBand(price, pivot) {
  return finite(price) && finite(pivot) && pivot > 0 && price >= pivot * NEAR - 1e-9 && price <= pivot * FOLLOW_UP_HIGH + 1e-9;
}

// Close of the previous completed regular session; null when the saved series does not reach it.
export function previousSessionClose(asset, session) {
  return String(asset.bars?.at(-1)?.[0]).slice(0, 10) === session.previous?.[0]?.date && finite(asset.previousClose)
    ? asset.previousClose : null;
}

// A live price near an integer split ratio of the previous close means the saved series and the pivot are
// on another price basis (a split or consolidation that the saved history does not reflect yet).
export function splitSuspect(price, previousClose) {
  if (!finite(price) || !finite(previousClose) || previousClose <= 0) return false;
  const ratio = price / previousClose;
  for (let n = 2; n <= 20; n++) {
    if (Math.abs(ratio * n - 1) <= 0.05 || Math.abs(ratio / n - 1) <= 0.05) return true;
  }
  return false;
}

// Completed sessions before today only, never past the asset's latest saved close.
export function completedBars(bars, session, lastDailyDate) {
  return (bars ?? []).filter(bar => {
    const day = String(bar[0]).slice(0, 10);
    return day < session.date && (!lastDailyDate || day <= lastDailyDate);
  });
}

// ATR (20) % of the previous completed regular session, from the same Wilder ATR as the watchlist table.
// Fixed for the whole day: it never reads intraday prices. Unconfirmed when the latest saved bar is not the
// previous session or the history is too short.
export function previousAtr(bars, session) {
  const previous = session.previous?.[0]?.date;
  if (!bars.length || String(bars.at(-1)[0]).slice(0, 10) !== previous) return null;
  const value = levels.atr(bars, 20);
  return value && finite(value.pct) ? { pct: value.pct, date: value.date, close: value.close } : null;
}

// The confirmed pivot is on the current price basis when its saved reference close still matches.
export function sameBasis(bars, saved) {
  return !levels.needsRecheck(bars, saved);
}

// Decides which confirmed US favorites are watched: US venue, confirmed pivot on the current price basis.
// Over the subscription limit, the assets nearest to their pivot (by the previous close) are kept.
export function selectWatch(assets, session, limit = SUBSCRIPTION_LIMIT) {
  const eligible = [], excluded = [];
  for (const asset of assets) {
    if (!US_EXCHANGES.has(asset.exchange) || !finite(asset.pivot) || asset.pivot <= 0) {
      excluded.push({ asset, reason: "not_us" });
      continue;
    }
    const bars = completedBars(asset.bars, session, asset.last_daily_date);
    if (!sameBasis(bars, asset)) {
      excluded.push({ asset, reason: "basis" });
      continue;
    }
    const close = bars.at(-1)?.[4];
    eligible.push({ ...asset, bars, previousClose: finite(close) ? close : null, atr: previousAtr(bars, session),
      distance: finite(close) ? Math.abs(asset.pivot / close - 1) : Infinity });
  }
  eligible.sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id));
  return { watch: eligible.slice(0, limit), omitted: eligible.slice(limit), excluded };
}

// Regular-session cumulative USD turnover of one listing. Provider cumulative values come first; they are
// used once the start of the regular session is identified (reset at the open, or continuing from the last
// pre-market value) and agree with the summed trades. Otherwise the gap-checked sum of price × volume is
// used, then cumulative regular volume × the current price as an estimate.
export class TurnoverTracker {
  constructor({ connectedBeforeOpen, saved } = {}) {
    this.connectedBeforeOpen = Boolean(connectedBeforeOpen);
    this.base = saved?.base ?? null;            // { tamt, tvol, provider_ok }
    this.premarket = null;
    this.seenRegular = Boolean(this.base);
    this.sum = 0;
    this.sumValid = false;
    this.lastTvol = null;
    this.last = null;
    this.tamt = null;
    this.tvol = null;
    this.providerBad = this.base ? this.base.provider_ok === false : false;
    this.gapped = false;
    this.stragglerLow = null;                   // lowest price among opening records still coded pre-market
    // Whether such a record traded before or after the open is unknown, so the volume counted here may miss it.
    this.partial = Boolean(this.base?.partial);
  }

  // Accepted only before the first regular trade, when it follows the last pre-market volume without a break.
  straggler(tick) {
    if (!this.connectedBeforeOpen || this.seenRegular || this.gapped || !this.premarket
        || !finite(tick.tvol) || tick.tvol !== this.premarket.tvol + tick.evol) return false;
    this.premarket = { tamt: tick.tamt, tvol: tick.tvol };
    this.stragglerLow = Math.min(this.stragglerLow ?? tick.last, tick.last);
    this.partial = true;
    return true;
  }

  update(tick) {
    if (!finite(tick.tvol)) return;
    if (tick.mtyp !== REGULAR_MARKET) {
      if (!this.seenRegular && tick.mtyp === PRE_MARKET) this.premarket = { tamt: tick.tamt, tvol: tick.tvol };
      return;
    }
    if (!finite(tick.last) || !finite(tick.evol)) return;
    if (!this.seenRegular) {
      this.seenRegular = true;
      // Complete only from a proven start: a volume reset at this trade, or continuing the pre-market volume.
      if (this.connectedBeforeOpen && !this.gapped) {
        if (tick.tvol === tick.evol) this.base = { tamt: 0, tvol: 0, provider_ok: null };
        else if (this.premarket && tick.tvol === this.premarket.tvol + tick.evol) {
          this.base = { tamt: this.premarket.tamt, tvol: this.premarket.tvol, provider_ok: null };
        }
        this.sumValid = Boolean(this.base);
        if (this.base && this.partial) this.base.partial = true;    // kept with the stored day, across restarts
      }
    } else if (this.sumValid && this.lastTvol !== null && tick.tvol !== this.lastTvol + tick.evol) {
      this.sumValid = false;                    // a missed trade: the sum is no longer complete
    }
    if (this.sumValid) this.sum += tick.last * tick.evol;
    this.lastTvol = tick.tvol;
    this.last = tick.last;
    this.tamt = tick.tamt;
    this.tvol = tick.tvol;
    const provider = this.providerValue();
    if (provider !== null && this.sumValid && this.sum > 0) {
      const agrees = Math.abs(provider / this.sum - 1) <= 0.02;
      if (!agrees) this.providerBad = true;
      if (this.base && this.base.provider_ok !== false) this.base.provider_ok = agrees && !this.providerBad;
    }
  }

  // A rejected regular trade: the sum of trades no longer covers the session.
  gap() {
    if (this.seenRegular) this.sumValid = false;
    else this.gapped = true;
  }

  // Regular-session shares seen on this feed, known only from a proven start.
  shares() {
    return this.base && finite(this.tvol) && this.tvol > this.base.tvol ? this.tvol - this.base.tvol : null;
  }

  providerValue() {
    if (!this.base || !finite(this.tamt) || this.tamt <= 0) return null;
    const value = this.tamt - this.base.tamt;
    return value >= 0 ? value : null;
  }

  current() {
    const value = this.volume();
    return value && this.partial ? { ...value, partial: true } : value;
  }

  volume() {
    if (!this.seenRegular) return this.connectedBeforeOpen && !this.gapped ? { usd: 0, source: "sum" } : null;
    const provider = this.providerValue();
    if (provider !== null && !this.providerBad && (this.base.provider_ok === true || (this.sumValid && this.sum > 0))) {
      return { usd: provider, source: "provider" };
    }
    if (this.sumValid && this.sum > 0) return { usd: this.sum, source: "sum" };
    if (this.base && finite(this.tvol) && finite(this.last) && this.tvol - this.base.tvol > 0) {
      return { usd: (this.tvol - this.base.tvol) * this.last, source: "estimate" };
    }
    return null;
  }
}

const sourceRank = { provider: 0, sum: 1, estimate: 2 };
export function worseSource(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  return sourceRank[left] >= sourceRank[right] ? left : right;
}

// Cumulative values by elapsed regular-session minute (index 0 = first minute after the open).
export function sessionMinutes(session) {
  return Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000);
}

export function minuteIndex(session, at) {
  const index = Math.floor((at - Date.parse(session.open)) / 60_000);
  return index >= 0 && index < sessionMinutes(session) ? index : null;
}

// Comparisons of today's cumulative turnover with this watcher's own stored days only: the free feed is a part
// of the consolidated market, so the consolidated daily bars are never mixed in. Same elapsed time: the 50
// latest completed full-length sessions must all have a stored value at this minute. Daily average: the 50
// latest completed sessions with complete stored days. Projection (full-length days only): today's totals
// divided by the median share of the day that stored complete days had reached at this minute.
export function turnoverComparisons({ current, index, session, history, shares = null }) {
  const result = { cumulative: current ?? null, shares, sameTime: null, daily: null, projection: null, days: 0 };
  const stored = new Map((history ?? []).map(day => [day.us_date, day]));
  const recent = (session.previous ?? []).slice(0, AVERAGE_DAYS);
  const days = recent.map(day => stored.get(day.date));
  const complete = day => Boolean(day?.complete) && finite(day.minutes?.at(-1)) && day.minutes.at(-1) > 0;
  result.days = days.filter(complete).length;
  if (!current || !finite(current.usd) || current.usd <= 0 || current.partial) return result;
  const estimate = current.source === "estimate";
  const full = (session.previous ?? []).filter(day => !day.early).slice(0, AVERAGE_DAYS);
  if (index !== null && full.length === AVERAGE_DAYS) {
    const values = full.map(day => stored.get(day.date)).map(day => ({ day, value: day?.minutes?.[index] }));
    if (values.every(item => finite(item.value) && item.value > 0)) {
      const average = values.reduce((total, item) => total + item.value, 0) / AVERAGE_DAYS;
      result.sameTime = { ratio: current.usd / average,
        estimated: estimate || values.some(item => item.day.source === "estimate") };
    }
  }
  if (recent.length === AVERAGE_DAYS && days.every(complete)) {
    const average = days.reduce((total, day) => total + day.minutes.at(-1), 0) / AVERAGE_DAYS;
    result.daily = { pct: current.usd / average * 100, estimated: estimate || days.some(day => day.source === "estimate") };
  }
  if (!estimate && index !== null && index >= PACE_FROM_MINUTE - 1 && sessionMinutes(session) === 390) {
    const reached = full.map(day => stored.get(day.date))
      .filter(day => complete(day) && day.source !== "estimate" && day.minutes.length === 390 && day.minutes[index] > 0)
      .map(day => day.minutes[index] / day.minutes.at(-1)).sort((left, right) => left - right);
    if (reached.length >= PACE_MIN_DAYS) {
      const middle = reached.length >> 1;
      const share = reached.length % 2 ? reached[middle] : (reached[middle - 1] + reached[middle]) / 2;
      const usd = current.usd / share;
      // Turnover (USD) only: the share-count curve differs and is not stored, so no share total is projected.
      result.projection = { usd, samples: reached.length,
        pct: result.daily ? result.daily.pct / share : null };
    }
  }
  return result;
}

export function formatUsdKorean(value) {
  if (!finite(value) || value < 0) return null;
  if (value < 1e4) return "$" + Math.round(value).toLocaleString("en-US");
  if (value < 1e8) return "$" + Math.round(value / 1e4).toLocaleString("en-US") + "만";
  const eok = value / 1e8;
  return "$" + (eok >= 100 ? Math.round(eok).toLocaleString("en-US") : eok.toFixed(1).replace(/\.0$/, "")) + "억";
}

export function formatPrice(value) {
  return "$" + value.toLocaleString("en-US", { minimumFractionDigits: value < 1 ? 4 : 2, maximumFractionDigits: value < 1 ? 4 : 2 });
}

export function kstTime(at) {
  const date = new Date(at + 9 * 3600_000);
  return String(date.getUTCHours()).padStart(2, "0") + ":" + String(date.getUTCMinutes()).padStart(2, "0") + " KST";
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

const formatShares = value => Math.round(value).toLocaleString("en-US") + "주";

// Comparisons from KIS 1-minute bars: today and the earlier sessions come from the same source, and the number
// of sessions behind them is always the real one.
function barsText(bars) {
  if (!bars) return [];
  const head = "KIS 1분봉(부분 시세) 개장 " + bars.minutes + "분 마감 누적 " + formatUsdKorean(bars.usd);
  if (!bars.daily) return [head + " · 분봉 비교 미확인(확보 " + bars.days + "일)"];
  const days = "최근 " + bars.days + "일";
  const text = [head];
  if (bars.sameTime !== null) text.push(days + " 같은 시점 평균 " + bars.sameTime.toFixed(2) + "배");
  text.push(days + " 하루 평균의 " + Math.round(bars.daily) + "%");
  if (bars.projection) {
    text.push("당일 예상 거래대금(추정) " + formatUsdKorean(bars.projection.usd) + " · " + days + " 평균 거래대금의 "
      + Math.round(bars.projection.pct) + "% · 같은 경과분 비중 중앙값, 과거→다음 날 검정 중앙 절대상대오차 "
      + Math.round(bars.projection.error) + "%(" + bars.projection.samples + "회)");
  }
  return text;
}

// Volume text. Every number is what the free KIS feed delivered, never the consolidated market total.
function volumeText(turnover, update) {
  const cumulative = turnover?.cumulative, bars = turnover?.bars, compared = barsText(bars);
  if (!cumulative || !finite(cumulative.usd) || cumulative.usd <= 0) {
    return ["KIS 부분 시세 거래량 미확인", ...compared].join(" · ");
  }
  const flow = ["KIS 부분 시세 " + (update ? "개장 " + update + "분 마감 기준 " : "") + "누적 " + (finite(turnover.shares) ? formatShares(turnover.shares) + " · " : "")
    + formatUsdKorean(cumulative.usd) + (cumulative.source === "estimate" ? "(추정)" : "")
    + (cumulative.partial ? "(부분: 개장 첫 체결 미확정)" : "")];
  // Minute-bar comparisons, when there are enough stored sessions, stand in for the live feed's own history.
  const replaced = Boolean(bars?.daily);
  if (replaced) flow.push(...compared);
  else if (turnover.sameTime) flow.push("50일 같은 시점" + (turnover.sameTime.minutes ? "(개장 " + turnover.sameTime.minutes + "분 마감)" : "") + " 평균 " + turnover.sameTime.ratio.toFixed(2) + "배" + (turnover.sameTime.estimated ? "(추정)" : ""));
  if (!replaced && turnover.daily) flow.push("50일 하루 평균의 " + Math.round(turnover.daily.pct) + "%" + (turnover.daily.estimated ? "(추정)" : ""));
  if (replaced) { /* compared above */ }
  else if (cumulative.partial) flow.push("50일 비교 미확인(부분 데이터)");
  else if (!turnover.sameTime && !turnover.daily) flow.push("50일 비교 미확인(완전 수집 " + (turnover.days ?? 0) + "일)");
  if (!replaced) flow.push(...compared);
  if (update && replaced) flow.push("통합 시장 거래량·배수 미확인");
  else if (update) {
    const projection = turnover.projection;
    flow.push(projection
      ? "당일 예상 거래대금(추정, KIS 부분 시세) " + formatUsdKorean(projection.usd)
        + (finite(projection.pct) ? " · 50일 평균 거래대금의 " + Math.round(projection.pct) + "%" : "")
        + " · 과거 " + projection.samples + "일 같은 경과분 거래대금 비중 중앙값 기준, 오차 미검증 · 당일 예상 주수 미확인"
      : "당일 예상 미확인");
    flow.push("통합 시장 거래량·배수 미확인");
  }
  return flow.join(" · ");
}

// [피벗 임박] RBRK | $99.42 / 피벗 $100.00 (0.58% 남음) | 전일 ATR (20) % 3.2% | KIS 부분 시세 누적 … | 00:30 KST | GSR 차트
// kind "gap": the first regular trade opened at or above the pivot; "update": a volume update `minutes` after the open.
export function formatAlert({ symbol, price, pivot, atr, turnover, at, chartUrl, kind = "near", minutes = null }) {
  const title = { near: "[피벗 임박] ", gap: "[피벗 갭상승] ", update: "[거래량 업데이트] " }[kind];
  const distance = (price - pivot) / pivot * 100;
  const parts = [title + escapeHtml(symbol)];
  if (minutes !== null) parts.push("개장 " + minutes + "분");
  parts.push(formatPrice(price) + " / 피벗 " + formatPrice(pivot) + " ("
    + (kind === "near" ? (-distance).toFixed(2) + "% 남음" : (distance >= 0 ? "+" : "") + distance.toFixed(2) + "%") + ")");
  parts.push("전일 ATR (20) % " + (atr && finite(atr.pct) ? atr.pct.toFixed(1) + "%" : "미확인"));
  parts.push(volumeText(turnover, kind === "update" ? minutes : null));
  parts.push(kstTime(at));
  if (chartUrl) parts.push('<a href="' + escapeHtml(chartUrl) + '">GSR 차트</a>');
  return parts.join(" | ");
}

export function chartLink(siteUrl, assetId) {
  if (!siteUrl) return null;
  return siteUrl.replace(/\/$/, "") + "/?view=favorites&id=" + encodeURIComponent(assetId);
}

export function alertKey(assetId, sessionDate) {
  return "pivot:" + sessionDate + ":" + assetId;
}

// The pivot an alert belongs to: a re-confirmed or changed pivot is another version.
export function pivotVersion(asset) {
  return asset.pivot + ":" + String(asset.confirmed_at ?? "").replace(/\D/g, "");
}

export function followKey(assetId, sessionDate, minutes) {
  return alertKey(assetId, sessionDate) + ":m" + minutes;
}

// Marks an alert at the open, so a restarted watcher continues its volume updates for the same pivot only.
export function openingKey(asset, sessionDate) {
  return alertKey(asset.id, sessionDate) + ":open:" + pivotVersion(asset);
}
