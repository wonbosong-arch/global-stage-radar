// Calculation checks for the watchlist ATR, pivot and structural stop (docs/watchlist-levels.md).
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const levels = createRequire(import.meta.url)("./worker/levels.js");
const near = (actual, expected, digits = 6) => assert(Math.abs(actual - expected) < 10 ** -digits, actual + " != " + expected);

// Completed sessions from close waypoints [session, close]; highs and lows are 0.4% around the close.
function series(points, start = Date.UTC(2025, 0, 1)) {
  const bars = [];
  for (let leg = 1; leg < points.length; leg++) {
    const [fromAt, from] = points[leg - 1], [toAt, to] = points[leg];
    for (let at = fromAt + (leg === 1 ? 0 : 1); at <= toAt; at++) {
      const close = from + (to - from) * (at - fromAt) / (toAt - fromAt);
      bars.push([new Date(start + at * 86400000).toISOString().slice(0, 10), close, close * 1.004, close * .996, close, 1000]);
    }
  }
  return bars;
}

// ATR: hand-computed Wilder values (period 3 for readability, the same code path as 20).
const atrBars = [["d0", 9, 10, 8, 9], ["d1", 10, 11, 9, 10], ["d2", 10, 12, 9, 11], ["d3", 11, 11, 10, 10.5],
  ["d4", 11, 14, 10, 13], ["d5", 13, 13, 12, 12.5]];
const small = levels.atr(atrBars, 3);
near(small.atr, (((2 + 3 + 1) / 3 * 2 + 4) / 3 * 2 + 1) / 3);
near(small.pct, small.atr / 12.5 * 100);
assert.equal(small.date, "d5");
// A gap uses the previous close: high 20, low 19 after a close of 10 has a true range of 10.
const gapped = levels.atr([["a", 10, 10, 10, 10], ["b", 19, 20, 19, 19.5], ["c", 19.5, 19.5, 19.5, 19.5]], 2);
near(gapped.atr, (10 + 0) / 2);
// Insufficient history is missing, not zero; 21 sessions are enough for ATR(20).
const flat = Array.from({ length: 21 }, (_, index) => ["d" + index, 50, 51, 49, 50]);
assert.equal(levels.atr(flat.slice(0, 20), 20), null);
near(levels.atr(flat, 20).atr, 2);
near(levels.atr(flat, 20).pct, 4);
assert.equal(levels.atr([], 20), null);

// HNGE fixed relations (reference close 121.73, pivot 126.40, structural stop 114.02).
const hnge = levels.metrics(121.73, 126.40, 114.02);
assert.equal(levels.gapText(hnge), "+3.8%");
assert.equal(levels.signed(hnge.stopDistance), "−6.3%");
assert.equal(levels.signed(hnge.risk), "−9.8%");
assert.equal(hnge.reference.toFixed(2), "116.29");
near(hnge.gap, (126.40 / 121.73 - 1) * 100, 12);
assert(levels.riskHigh(hnge.risk));
// 8% boundary: exactly 8% is not emphasized (including floating-point forms such as 115 / 125), above 8% is.
assert.equal(levels.riskHigh(levels.metrics(100, 100, 92).risk), false);
assert.equal(levels.riskHigh(levels.metrics(120, 125, 115).risk), false);
assert.equal(levels.riskHigh(levels.metrics(100, 100, 91.99).risk), true);
assert.equal(levels.riskHigh(null), false);
// At and above the pivot; above uses close / pivot. Missing pivot and stop leave every value empty.
assert.equal(levels.gapText(levels.metrics(126.40, 126.40, 114.02)), "피벗 도달");
const above = levels.metrics(130, 126.40, 114.02);
assert.equal(levels.gapText(above), "돌파 후 +2.8%");
near(above.gap, (130 / 126.40 - 1) * 100, 12);
assert.deepEqual(levels.metrics(100, null, 90), { gap: null, position: "missing", risk: null, stopDistance: null, reference: null });
const noStop = levels.metrics(100, 110, null);
assert.equal(noStop.risk, null);
assert.equal(noStop.stopDistance, null);
// 피벗까지 order: below/at nearest first, then above, then missing (null sorts last in the table).
const order = [levels.metrics(100, 110), levels.metrics(110, 100), levels.metrics(100, 100), levels.metrics(100, 103), levels.metrics(1, null)]
  .map(levels.gapOrder);
assert.deepEqual(order.map(item => item && item[0]), [0, 1, 0, 0, null]);

// Base top with no handle: rise to 100, 25% base, right side back to 94 after a pullback low at 86.
const base = series([[0, 60], [60, 100], [90, 75], [120, 92], [128, 86], [140, 94]]);
const found = levels.candidate(base);
assert.equal(found.status, "auto");
assert.equal(found.pivot.kind, "base");
near(found.pivot.price, 100 * 1.004);
assert.equal(found.pivot.date, base[60][0]);
assert.equal(found.stop.kind, "pullback_low");
near(found.stop.price, 86 * .996);
assert.equal(found.stop.date, base[128][0]);
// Valid only once confirmed by later sessions: 15 sessions after the top and 2 after the stop low.
assert.equal(found.valid_from, base[130][0]);
// No future bars: the same history cut before the stop's confirmation shows the pivot without that stop.
for (const cut of [129, 130]) assert.notEqual(levels.candidate(base.slice(0, cut)).stop?.date, base[128][0]);
// Cut before the base has three weeks, the top is not yet a pivot.
assert.equal(levels.candidate(base.slice(0, 75)).status, "missing");

// Handle: base 100 -> 75, recovery to 97, a 7% handle to about 90 and a close at 94.
const handle = series([[0, 60], [60, 100], [90, 75], [125, 97], [133, 90.2], [140, 94]]);
const withHandle = levels.candidate(handle);
assert.equal(withHandle.pivot.kind, "handle");
near(withHandle.pivot.price, 97 * 1.004);
assert.equal(withHandle.stop.kind, "handle_low");
near(withHandle.stop.price, 90.2 * .996);
assert.equal(withHandle.base.date, handle[60][0]);

// CareDx-like: short-term resistance (82) far below the base top (100) is not a handle; the pivot stays the base top.
const shortTerm = series([[0, 60], [60, 100], [90, 65], [115, 82], [125, 74], [140, 84]]);
const resisted = levels.candidate(shortTerm);
assert.equal(resisted.pivot.kind, "base");
near(resisted.pivot.price, 100 * 1.004);
assert(resisted.reason.includes("베이스 상단"));
// Not enough evidence: a right side that has not recovered half of the base stays 미형성.
const weak = series([[0, 60], [60, 100], [90, 65], [115, 78], [125, 70], [140, 76]]);
assert.equal(levels.candidate(weak).status, "missing");
// After a decline deeper than 50%, a new lower base can form its own pivot.
const stair = levels.candidate(series([[0, 70], [40, 100], [120, 45], [160, 55], [185, 48], [205, 54]]));
assert.equal(stair.pivot.kind, "base");
near(stair.pivot.price, 55 * 1.004);
// A one-way decline has no base and no pivot.
assert.equal(levels.candidate(series([[0, 100], [200, 50]])).status, "missing");
assert.equal(levels.candidate(series([[0, 100], [10, 101]])).reason, "가격 이력 부족");

// Already above: a breakout within the last 10 sessions keeps that pivot.
const broke = series([[0, 60], [60, 100], [90, 75], [120, 92], [128, 86], [140, 99], [145, 104]]);
const brokeLevels = levels.candidate(broke);
near(brokeLevels.pivot.price, 100 * 1.004);
assert.equal(levels.metrics(broke.at(-1)[4], brokeLevels.pivot.price).position, "above");

// The study pivot is reused when a daily high in that week matches it.
const study = levels.candidate(base, { price: base[60][2], week: base[58][0] });
assert(study.reason.includes("스터디 후보 피벗"));

// Saved daily prices (data/candidate_daily_prices.csv, 2026-08-01..2026-12-16) of the two named examples.
// HNGE: the 2026-11-11 base top 126.40 and the 2026-12-14 pullback low 114.02 against the 121.73 close.
const hngeBars = [
  ["2026-08-03", 76.11, 79.14, 75.53, 77.65],
  ["2026-08-04", 78.01, 81.67, 77.5, 79.42],
  ["2026-08-05", 76.46, 89.78, 75.19, 80.79],
  ["2026-08-06", 78.6, 80.9, 78.0, 80.08],
  ["2026-08-07", 80.38, 90.4, 80.36, 89.33],
  ["2026-08-10", 89.88, 92.89, 89.13, 91.57],
  ["2026-08-11", 90.5, 93.13, 88.99, 89.01],
  ["2026-08-12", 89.1, 89.32, 86.0, 86.32],
  ["2026-08-13", 86.96, 88.66, 86.0, 87.42],
  ["2026-08-14", 87.75, 88.895, 86.1601, 88.49],
  ["2026-08-17", 87.38, 89.75, 86.45, 87.87],
  ["2026-08-18", 87.11, 89.96, 85.01, 88.24],
  ["2026-08-19", 89.35, 90.6988, 87.29, 88.46],
  ["2026-08-20", 88.23, 89.86, 85.33, 85.62],
  ["2026-08-21", 85.7, 89.14, 84.23, 88.42],
  ["2026-08-24", 88.42, 92.23, 87.4573, 89.98],
  ["2026-08-25", 90.06, 91.89, 86.7, 89.87],
  ["2026-08-26", 89.3, 93.5, 88.51, 90.5],
  ["2026-08-27", 91.61, 95.57, 91.11, 92.85],
  ["2026-08-28", 92.0, 92.605, 87.06, 87.35],
  ["2026-08-31", 86.88, 92.69, 85.75, 92.56],
  ["2026-09-01", 91.39, 92.24, 89.27, 90.02],
  ["2026-09-02", 90.55, 93.2973, 89.96, 91.85],
  ["2026-09-03", 92.61, 92.99, 88.82, 90.76],
  ["2026-09-04", 90.0, 93.14, 89.4082, 92.37],
  ["2026-09-08", 91.88, 93.5, 90.075, 92.69],
  ["2026-09-09", 93.76, 93.76, 89.07, 91.31],
  ["2026-09-10", 89.0, 91.76, 86.78, 88.26],
  ["2026-09-11", 89.5, 90.808, 86.2901, 88.59],
  ["2026-09-14", 88.69, 94.86, 88.53, 94.79],
  ["2026-09-15", 94.73, 95.5, 92.36, 92.39],
  ["2026-09-16", 92.08, 95.62, 91.62, 93.73],
  ["2026-09-17", 93.69, 96.6599, 93.655, 94.72],
  ["2026-09-18", 95.39, 96.26, 92.6, 94.9],
  ["2026-09-21", 95.08, 95.825, 92.92, 94.45],
  ["2026-09-22", 94.45, 94.6, 91.7801, 94.15],
  ["2026-09-23", 93.63, 94.28, 89.75, 92.28],
  ["2026-09-24", 91.52, 93.6, 90.335, 91.98],
  ["2026-09-25", 91.94, 96.45, 91.0332, 95.57],
  ["2026-09-28", 93.98, 94.155, 91.76, 92.45],
  ["2026-09-29", 94.2, 97.9499, 91.52, 95.21],
  ["2026-09-30", 95.52, 98.4095, 94.5, 97.24],
  ["2026-10-01", 97.0, 98.46, 96.325, 97.94],
  ["2026-10-02", 98.3, 99.7296, 96.95, 97.67],
  ["2026-10-05", 99.0, 99.805, 97.363, 98.35],
  ["2026-10-06", 98.93, 100.3599, 96.0201, 98.35],
  ["2026-10-07", 97.2, 99.79, 96.8396, 97.86],
  ["2026-10-08", 97.36, 98.75, 96.04, 98.0],
  ["2026-10-09", 98.6, 103.28, 98.24, 102.9],
  ["2026-10-12", 102.29, 104.925, 100.9, 104.82],
  ["2026-10-13", 107.0, 107.0, 103.175, 105.14],
  ["2026-10-14", 104.02, 106.3228, 100.75, 105.0],
  ["2026-10-15", 103.42, 105.8, 102.305, 104.96],
  ["2026-10-16", 106.53, 106.7099, 97.44, 99.16],
  ["2026-10-19", 100.31, 104.19, 99.99, 103.96],
  ["2026-10-20", 103.64, 108.0, 103.3, 107.51],
  ["2026-10-21", 108.16, 112.24, 107.8179, 112.0],
  ["2026-10-22", 112.59, 113.48, 108.5, 109.93],
  ["2026-10-23", 109.51, 112.58, 109.14, 111.52],
  ["2026-10-26", 111.69, 113.48, 110.49, 111.71],
  ["2026-10-27", 111.6, 114.405, 111.01, 113.9],
  ["2026-10-28", 113.21, 116.0, 112.16, 115.28],
  ["2026-10-29", 114.09, 117.55, 113.56, 116.9],
  ["2026-10-30", 114.44, 115.8, 111.43, 114.32],
  ["2026-11-02", 115.75, 118.865, 113.01, 115.48],
  ["2026-11-03", 113.07, 118.85, 112.0, 116.84],
  ["2026-11-04", 116.79, 124.94, 116.0, 120.87],
  ["2026-11-05", 120.78, 122.0, 114.9, 115.98],
  ["2026-11-06", 116.51, 118.7, 111.0041, 115.76],
  ["2026-11-09", 116.22, 122.2, 116.01, 122.19],
  ["2026-11-10", 121.8, 123.77, 118.75, 123.23],
  ["2026-11-11", 125.0, 126.4, 121.07, 121.72],
  ["2026-11-12", 120.79, 122.29, 119.1, 120.99],
  ["2026-11-13", 121.34, 121.4503, 112.8, 115.39],
  ["2026-11-16", 115.95, 121.9267, 115.39, 121.29],
  ["2026-11-17", 120.9, 121.177, 113.11, 114.41],
  ["2026-11-18", 115.32, 118.87, 113.6031, 114.53],
  ["2026-11-19", 115.93, 117.35, 107.5801, 108.1],
  ["2026-11-20", 107.05, 109.18, 103.12, 105.78],
  ["2026-11-23", 110.38, 111.41, 107.385, 110.65],
  ["2026-11-24", 109.05, 110.5899, 107.43, 109.03],
  ["2026-11-25", 106.4, 110.79, 103.07, 109.06],
  ["2026-11-27", 110.56, 111.31, 109.885, 111.17],
  ["2026-11-30", 112.0, 114.2661, 107.565, 108.54],
  ["2026-12-01", 107.9, 110.86, 106.4, 108.39],
  ["2026-12-02", 107.89, 119.19, 107.89, 118.38],
  ["2026-12-03", 118.99, 118.99, 114.5284, 117.14],
  ["2026-12-04", 116.23, 121.575, 115.0, 118.72],
  ["2026-12-07", 118.9, 121.15, 118.3, 119.04],
  ["2026-12-08", 119.95, 122.85, 119.645, 122.65],
  ["2026-12-09", 121.46, 124.0, 118.4, 120.35],
  ["2026-12-10", 119.57, 121.25, 116.82, 118.52],
  ["2026-12-11", 117.76, 118.615, 114.52, 115.06],
  ["2026-12-14", 115.25, 117.56, 114.02, 117.56],
  ["2026-12-15", 118.0, 120.4, 117.56, 119.69],
  ["2026-12-16", 119.93, 125.4, 119.93, 121.73],
];
const cdnaBars = [
  ["2026-08-03", 47.218, 49.76, 44.5418, 47.85],
  ["2026-08-04", 47.0, 48.0, 46.24, 47.09],
  ["2026-08-05", 47.0, 47.08, 45.39, 45.5],
  ["2026-08-06", 46.0, 46.0, 44.58, 44.81],
  ["2026-08-07", 44.88, 46.74, 44.57, 46.69],
  ["2026-08-10", 46.58, 48.2936, 46.088, 47.07],
  ["2026-08-11", 47.07, 47.94, 46.2606, 47.23],
  ["2026-08-12", 47.47, 47.55, 46.5401, 47.31],
  ["2026-08-13", 47.53, 47.95, 46.51, 47.38],
  ["2026-08-14", 47.035, 47.3425, 45.25, 45.32],
  ["2026-08-17", 45.325, 47.075, 45.02, 46.38],
  ["2026-08-18", 45.68, 46.5174, 44.8, 46.18],
  ["2026-08-19", 46.85, 48.4299, 46.41, 46.51],
  ["2026-08-20", 45.902, 47.845, 45.332, 46.99],
  ["2026-08-21", 46.99, 48.72, 46.0497, 48.61],
  ["2026-08-24", 48.3, 48.51, 46.92, 47.5],
  ["2026-08-25", 48.13, 51.125, 47.234, 50.8],
  ["2026-08-26", 50.15, 51.08, 49.0666, 50.96],
  ["2026-08-27", 51.0, 53.6712, 50.765, 52.36],
  ["2026-08-28", 51.495, 52.38, 49.6, 49.79],
  ["2026-08-31", 49.16, 50.28, 46.6879, 50.11],
  ["2026-09-01", 49.93, 50.62, 48.2501, 48.97],
  ["2026-09-02", 49.55, 51.37, 48.4, 49.6],
  ["2026-09-03", 49.75, 50.5, 48.3856, 49.86],
  ["2026-09-04", 49.65, 50.99, 48.68, 50.88],
  ["2026-09-08", 50.5, 50.87, 49.46, 50.31],
  ["2026-09-09", 49.875, 51.33, 49.64, 50.03],
  ["2026-09-10", 49.19, 51.69, 48.64, 50.02],
  ["2026-09-11", 50.14, 50.85, 49.57, 50.26],
  ["2026-09-14", 50.49, 52.67, 50.17, 52.37],
  ["2026-09-15", 52.2, 53.74, 51.7301, 52.64],
  ["2026-09-16", 52.61, 54.488, 52.61, 53.55],
  ["2026-09-17", 54.0, 55.16, 53.206, 54.28],
  ["2026-09-18", 53.97, 54.46, 53.12, 53.83],
  ["2026-09-21", 53.82, 54.86, 53.5, 54.33],
  ["2026-09-22", 54.44, 56.85, 53.78, 56.49],
  ["2026-09-23", 56.25, 57.16, 54.0, 54.31],
  ["2026-09-24", 55.29, 63.09, 54.52, 61.37],
  ["2026-09-25", 61.33, 65.19, 60.51, 63.68],
  ["2026-09-28", 62.3, 65.495, 62.3, 64.6],
  ["2026-09-29", 64.74, 65.5, 62.895, 64.02],
  ["2026-09-30", 63.87, 65.63, 63.115, 65.0],
  ["2026-10-01", 64.955, 67.2896, 64.15, 66.23],
  ["2026-10-02", 66.33, 69.8, 65.88, 67.15],
  ["2026-10-05", 66.89, 70.75, 66.17, 69.85],
  ["2026-10-06", 70.89, 72.51, 63.74, 63.79],
  ["2026-10-07", 61.382, 65.0999, 61.382, 63.04],
  ["2026-10-08", 61.885, 63.45, 61.19, 62.205],
  ["2026-10-09", 62.21, 65.13, 62.21, 63.67],
  ["2026-10-12", 63.28, 64.47, 61.34, 63.12],
  ["2026-10-13", 62.57, 67.39, 62.225, 65.43],
  ["2026-10-14", 64.4, 67.73, 63.342, 64.69],
  ["2026-10-15", 63.72, 68.17, 62.21, 66.675],
  ["2026-10-16", 66.34, 68.09, 62.85, 64.0],
  ["2026-10-19", 65.0, 68.05, 64.555, 67.08],
  ["2026-10-20", 67.2, 70.81, 65.89, 69.2],
  ["2026-10-21", 68.39, 72.71, 68.28, 70.74],
  ["2026-10-22", 69.65, 71.51, 66.84, 69.16],
  ["2026-10-23", 68.54, 70.48, 67.4301, 69.21],
  ["2026-10-26", 68.87, 70.31, 68.33, 69.1],
  ["2026-10-27", 69.1, 72.48, 68.6, 70.53],
  ["2026-10-28", 69.91, 73.43, 69.0, 72.13],
  ["2026-10-29", 72.02, 73.08, 69.95, 71.52],
  ["2026-10-30", 80.615, 90.87, 80.44, 87.41],
  ["2026-11-02", 87.47, 89.1375, 83.06, 85.88],
  ["2026-11-03", 85.63, 90.05, 85.44, 88.47],
  ["2026-11-04", 89.0, 89.85, 83.13, 85.86],
  ["2026-11-05", 83.6, 83.6, 75.81, 76.33],
  ["2026-11-06", 77.875, 80.55, 75.9257, 78.56],
  ["2026-11-09", 80.26, 85.7407, 80.0, 84.42],
  ["2026-11-10", 84.09, 84.5754, 79.27, 80.77],
  ["2026-11-11", 81.99, 84.1, 80.18, 81.17],
  ["2026-11-12", 78.54, 80.07, 76.5526, 79.81],
  ["2026-11-13", 78.51, 80.0, 76.66, 77.88],
  ["2026-11-16", 77.28, 78.36, 73.31, 73.72],
  ["2026-11-17", 74.26, 75.53, 72.02, 74.56],
  ["2026-11-18", 74.81, 75.58, 72.32, 74.44],
  ["2026-11-19", 74.56, 76.8999, 71.59, 71.92],
  ["2026-11-20", 70.56, 72.94, 69.26, 70.0],
  ["2026-11-23", 74.95, 75.99, 73.2901, 75.75],
  ["2026-11-24", 75.75, 78.295, 72.66, 77.83],
  ["2026-11-25", 75.76, 77.8, 73.3, 75.86],
  ["2026-11-27", 77.78, 78.4282, 75.502, 77.16],
  ["2026-11-30", 79.225, 80.62, 77.1585, 78.83],
  ["2026-12-01", 78.88, 81.27, 78.86, 79.05],
  ["2026-12-02", 77.76, 88.22, 77.76, 87.01],
  ["2026-12-03", 85.8, 87.37, 82.02, 84.71],
  ["2026-12-04", 83.05, 84.82, 80.5601, 83.24],
  ["2026-12-07", 85.195, 86.48, 82.78, 85.56],
  ["2026-12-08", 85.98, 87.9173, 84.38, 85.0],
  ["2026-12-09", 86.385, 87.9807, 83.54, 84.47],
  ["2026-12-10", 83.64, 85.0, 78.43, 78.93],
  ["2026-12-11", 79.15, 81.75, 78.1, 81.17],
  ["2026-12-14", 82.48, 83.5, 80.92, 82.85],
  ["2026-12-15", 83.86, 86.03, 81.01, 81.7],
  ["2026-12-16", 83.94, 88.51, 83.0, 88.25],
];
const real = levels.candidate(hngeBars);
assert.deepEqual([real.pivot.kind, real.pivot.price, real.pivot.date, real.stop.kind, real.stop.price, real.stop.date],
  ["base", 126.4, "2026-11-11", "pullback_low", 114.02, "2026-12-14"]);
const realValues = levels.metrics(hngeBars.at(-1)[4], real.pivot.price, real.stop.price);
assert.deepEqual([levels.gapText(realValues), levels.signed(realValues.stopDistance), levels.signed(realValues.risk)], ["+3.8%", "−6.3%", "−9.8%"]);
assert.equal(real.valid_from, "2026-12-16");
// One session earlier the 2026-12-14 low is not yet confirmed and is not shown as if it had existed.
assert.notEqual(levels.candidate(hngeBars.slice(0, -1)).stop?.date, "2026-12-14");
// The 2026-12-09 short-term high (124.00) is not a handle: its pullback low sits below the middle of the base.
assert.notEqual(real.pivot.price, 124);
// CareDx: short-term resistance at 88.22 (2026-12-02) differs from the 2026-10-30 base top 90.87; the pivot is the base top.
const caredx = levels.candidate(cdnaBars);
assert.deepEqual([caredx.pivot.kind, caredx.pivot.price, caredx.pivot.date], ["base", 90.87, "2026-10-30"]);
// Before the base had three weeks after the 90.87 top, there was no CareDx pivot (insufficient evidence).
assert.equal(levels.candidate(cdnaBars.filter(bar => bar[0] <= "2026-11-19")).status, "missing");

// Saved values against restated history (for example a 2:1 split) need a recheck.
assert.equal(levels.needsRecheck(base, { ref_date: base[100][0], ref_close: base[100][4] }), false);
assert.equal(levels.needsRecheck(base, { ref_date: base[100][0], ref_close: base[100][4] * 2 }), true);
assert.equal(levels.needsRecheck(base, { ref_date: "1999-01-01", ref_close: 1 }), true);
console.log("Watchlist level checks passed: ATR, HNGE relations, 8% boundary, base/handle/short-term resistance, confirmation timing, recheck.");
