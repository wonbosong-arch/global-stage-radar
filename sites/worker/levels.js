// Watchlist trade levels (favorites only): Wilder ATR(20), pivot and structural stop candidates.
// Rules and their reasons: docs/watchlist-levels.md. Daily bars are [date, open, high, low, close, volume, ...]
// and must be completed sessions in date order. build.mjs places this file before app.js; Node tests require it.
const watchLevels = (() => {
  const SWING = 5;            // a pivot high needs 5 lower-or-equal highs on each side
  const BASE_MIN_BARS = 15;   // three weeks of sessions after the base top without a higher high
  const BASE_MIN_DEPTH = .08, BASE_MAX_DEPTH = .5;
  const LOOKBACK = 250;       // about one year of sessions
  const RECENT_BREAK = 10;    // a pivot stays the current one for 10 sessions after the first higher high
  const HANDLE_NEAR_TOP = .85, HANDLE_MIN_DEPTH = .03, HANDLE_MAX_DEPTH = .12;
  const STOP_CONFIRM = 2;     // a stop low needs two later sessions whose lows stay above it
  const PULLBACK_MIN = .03, PULLBACK_WINDOW = 10;
  const REFERENCE_LINE = .92; // pivot −8% reference line (not an order or purchase price)
  const RECHECK_TOLERANCE = .005;
  const RISK_LIMIT = 8;
  const finite = value => typeof value === "number" && Number.isFinite(value);

  function clean(bars) {
    return (bars || []).filter(bar => finite(bar?.[4]) && bar[4] > 0).map(bar => {
      const close = bar[4];
      const high = finite(bar[2]) ? Math.max(bar[2], close) : close;
      const low = finite(bar[3]) ? Math.min(bar[3], close) : close;
      return { date: String(bar[0]).slice(0, 10), high, low, close };
    });
  }

  // Wilder ATR: true ranges from the second bar, seeded with the simple mean of the first `period` ranges.
  // Fewer than period + 1 bars is missing (null), never 0.
  function atr(bars, period = 20) {
    const rows = clean(bars);
    if (rows.length < period + 1) return null;
    let value = 0;
    for (let index = 1; index < rows.length; index++) {
      const { high, low } = rows[index], previous = rows[index - 1].close;
      const range = Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous));
      if (index <= period) value += range / period;
      else value = (value * (period - 1) + range) / period;
    }
    const last = rows.at(-1);
    return { atr: value, pct: value / last.close * 100, date: last.date, close: last.close };
  }

  function firstAbove(rows, from, price) {
    for (let index = from; index < rows.length; index++) if (rows[index].high > price) return index;
    return -1;
  }

  function lowest(rows, from, to) {
    let at = -1;
    for (let index = from; index < to; index++) if (at < 0 || rows[index].low < rows[at].low) at = index;
    return at;
  }

  function swingHigh(rows, index) {
    if (index < SWING || index + SWING >= rows.length) return false;
    for (let offset = 1; offset <= SWING; offset++) {
      if (rows[index - offset].high >= rows[index].high || rows[index + offset].high > rows[index].high) return false;
    }
    return true;
  }

  // A stop low: lower than the previous five lows, followed by at least two sessions, and never undercut since.
  function intactLow(rows, index) {
    if (index < 1 || index + STOP_CONFIRM >= rows.length) return false;
    for (let offset = 1; offset <= SWING && index - offset >= 0; offset++) {
      if (rows[index - offset].low <= rows[index].low) return false;
    }
    for (let next = index + 1; next < rows.length; next++) if (rows[next].low < rows[index].low) return false;
    return true;
  }

  // The base that a pivot high starts: at least three weeks without a higher high (or a first higher high within
  // the last 10 sessions), 8-50% deep, and a right side that has recovered at least half of the depth.
  function baseFrom(rows, top) {
    const price = rows[top].high;
    const broken = firstAbove(rows, top + 1, price);
    if (broken >= 0 && broken < rows.length - RECENT_BREAK) return null;
    const end = broken < 0 ? rows.length : broken;
    if (end - top - 1 < BASE_MIN_BARS) return null;
    const lowAt = lowest(rows, top + 1, end);
    const depth = 1 - rows[lowAt].low / price;
    if (depth < BASE_MIN_DEPTH || depth > BASE_MAX_DEPTH) return null;
    // A valid-depth base whose right side has not recovered yet still governs: a lower high inside it is only
    // short-term resistance, so the search stops there (pivot 미형성).
    const recovered = rows[end - 1].close >= rows[lowAt].low + (price - rows[lowAt].low) / 2;
    if (!recovered) return { unrecovered: true };
    return { top, price, end, broken, lowAt, low: rows[lowAt].low, depth };
  }

  // Latest handle or short contraction inside the upper part of the base: a pivot high at least 85% of the base top
  // and in its upper half, followed by a 3-12% pullback whose low stays in the upper half and is still intact.
  function handleOf(rows, base) {
    const middle = base.low + (base.price - base.low) / 2;
    for (let index = base.end - 1 - SWING; index > base.lowAt; index--) {
      const price = rows[index].high;
      if (!swingHigh(rows, index) || price >= base.price || price < base.price * HANDLE_NEAR_TOP || price < middle) continue;
      const broken = firstAbove(rows, index + 1, price);
      if (broken >= 0 && broken < rows.length - RECENT_BREAK) continue;
      const end = broken < 0 ? rows.length : broken;
      if (end - index - 1 < SWING) continue;
      const lowAt = lowest(rows, index + 1, end);
      const depth = 1 - rows[lowAt].low / price;
      if (depth < HANDLE_MIN_DEPTH || depth > HANDLE_MAX_DEPTH || rows[lowAt].low < middle) continue;
      return { index, price, broken, lowAt, depth };
    }
    return null;
  }

  // Last meaningful pullback low on the right side of a base: at least 3% below the highest high of the
  // previous 10 sessions, still intact today.
  function pullbackLow(rows, base) {
    for (let index = base.end - 1; index >= base.lowAt; index--) {
      if (!intactLow(rows, index)) continue;
      let peak = 0;
      for (let back = Math.max(base.top, index - PULLBACK_WINDOW); back < index; back++) peak = Math.max(peak, rows[back].high);
      if (1 - rows[index].low / peak >= PULLBACK_MIN) return index;
    }
    return -1;
  }

  // study: { price, week } from the snapshot's study candidate; reused only when a daily high matches it.
  function candidate(bars, study = null) {
    const rows = clean(bars);
    if (rows.length < SWING + BASE_MIN_BARS + 1) return { status: "missing", reason: "가격 이력 부족" };
    const tops = [];
    let studyTop = -1;
    if (study && finite(study.price) && study.week) {
      const weekEnd = Date.parse(study.week) + 6 * 86400000;
      studyTop = rows.findIndex(row => Math.abs(row.high - study.price) <= study.price * 1e-9
        && Date.parse(row.date) >= Date.parse(study.week) - 6 * 86400000 && Date.parse(row.date) <= weekEnd);
    }
    for (let index = Math.max(SWING, rows.length - LOOKBACK); index < rows.length - SWING; index++) {
      if (swingHigh(rows, index) || index === studyTop) tops.push(index);
    }
    if (studyTop >= 0 && !tops.includes(studyTop)) tops.push(studyTop);
    // The highest qualifying base top wins; a matching study pivot wins ties at the same price.
    tops.sort((a, b) => rows[b].high - rows[a].high || Number(b === studyTop) - Number(a === studyTop) || b - a);
    let base = null;
    for (const top of tops) {
      base = baseFrom(rows, top);
      if (base) break;
    }
    if (base?.unrecovered) return { status: "missing", reason: "베이스 오른쪽 회복 부족" };
    if (!base) return { status: "missing", reason: "베이스 상단 근거 부족" };
    const fromStudy = base.top === studyTop;
    const baseText = "베이스 상단(" + rows[base.top].date + " 고가, 깊이 " + (base.depth * 100).toFixed(1) + "%)";
    const handle = handleOf(rows, base);
    let pivot, stop = null, reason;
    if (handle) {
      pivot = { price: handle.price, date: rows[handle.index].date, kind: "handle", confirmed: rows[handle.index + SWING].date };
      if (intactLow(rows, handle.lowAt)) {
        stop = { price: rows[handle.lowAt].low, date: rows[handle.lowAt].date, kind: "handle_low",
          confirmed: rows[handle.lowAt + STOP_CONFIRM].date };
      }
      reason = baseText + " 아래 상단부에서 " + (handle.depth * 100).toFixed(1) + "% 눌린 핸들/짧은 수축의 고점";
    } else {
      pivot = { price: base.price, date: rows[base.top].date, kind: "base", confirmed: rows[base.top + BASE_MIN_BARS].date };
      const low = pullbackLow(rows, base);
      if (low >= 0) {
        stop = { price: rows[low].low, date: rows[low].date, kind: low === base.lowAt ? "base_low" : "pullback_low",
          confirmed: rows[low + STOP_CONFIRM].date };
      }
      reason = baseText + ", 오른쪽이 깊이의 절반 이상 회복";
    }
    if (fromStudy) reason += " · 스터디 후보 피벗과 같은 가격";
    if (!stop) reason += " · 피벗을 무효화하는 눌림 저점 미확인";
    const valid = [pivot.confirmed, stop?.confirmed].filter(Boolean).sort().at(-1);
    return { status: "auto", pivot, stop, reason, valid_from: valid, base: { price: base.price, date: rows[base.top].date } };
  }

  // Price relations against the latest completed close. Rounding is display-only.
  function metrics(close, pivot, stop) {
    const result = { gap: null, position: "missing", risk: null, stopDistance: null, reference: null };
    if (!finite(close) || !finite(pivot) || pivot <= 0) return result;
    const same = Math.abs(close - pivot) <= pivot * 1e-9;
    result.position = same ? "at" : close < pivot ? "below" : "above";
    result.gap = same ? 0 : close < pivot ? (pivot / close - 1) * 100 : (close / pivot - 1) * 100;
    result.reference = pivot * REFERENCE_LINE;
    if (finite(stop) && stop > 0 && stop < pivot) {
      result.risk = (stop / pivot - 1) * 100;
      result.stopDistance = (stop / close - 1) * 100;
    }
    return result;
  }

  // A confirmed entry stays as saved. A changed close at its saved reference day (split or restated history)
  // means the saved prices can no longer be compared with the current series.
  function needsRecheck(bars, saved) {
    if (!saved?.ref_date || !finite(saved.ref_close)) return true;
    const row = clean(bars).find(item => item.date === saved.ref_date);
    return !row || Math.abs(row.close / saved.ref_close - 1) > RECHECK_TOLERANCE;
  }

  function signed(value) {
    if (!finite(value)) return "—";
    const text = Math.abs(value).toFixed(1);
    return (text === "0.0" ? "" : value > 0 ? "+" : "−") + text + "%";
  }

  function gapText(value) {
    if (value.position === "missing") return "미형성";
    if (value.position === "at") return "피벗 도달";
    return value.position === "above" ? "돌파 후 " + signed(value.gap) : signed(value.gap);
  }

  // Sorting key for 피벗까지: below or at the pivot first (nearest first), then above, then missing.
  function gapOrder(value) {
    if (!value || value.position === "missing") return null;
    return [value.position === "above" ? 1 : 0, value.gap];
  }

  // Emphasis only above 8%; exactly 8% (within floating-point noise) is not emphasized.
  function riskHigh(value) {
    return finite(value) && Math.abs(value) > RISK_LIMIT + 1e-9;
  }

  return { atr, candidate, metrics, needsRecheck, signed, gapText, gapOrder, riskHigh, REFERENCE_LINE, RISK_LIMIT };
})();
if (typeof module !== "undefined") module.exports = watchLevels;
