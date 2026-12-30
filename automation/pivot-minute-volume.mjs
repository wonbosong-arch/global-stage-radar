// Turnover comparisons of the pivot alerts from KIS 1-minute bars (HHDFS76950200), for today and for earlier
// sessions alike (docs/us-pivot-alerts.md, "Minute-bar comparisons"). It works in the background, one request at
// a time; a message only reads what is already here, so an alert never waits for it.
export const BAR_SAMPLE = "rest1m";
export const BAR_MIN_DAYS = 20;            // fewer stored sessions: nothing is compared
export const BAR_DAYS = 50;
export const BAR_SETTLE_MS = 3000;         // a closed minute's bar was final 2 s after it in the checks of #507
const BAR_MAX_BEHIND = 2;                  // minutes the latest bars may lag the minute asked for
const EDGE_MINUTES = 15;                   // a stored session has bars this close to its open and its close
const HISTORY_PAGES = 320;
const RETRY_MS = 60_000;
export const PACE_MS = 500;                // at most two requests a second

const compact = date => date.replaceAll("-", "");
const median = values => {
  const sorted = [...values].sort((left, right) => left - right), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// Cache rows live beside the live-feed rows of the same asset under their own id, so neither overwrites the other.
export const cacheId = assetId => assetId + "/R1M";

// Minute index of a bar: labels are the start of the minute in New York time, 09:30 = 0.
const barIndex = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(2, 4)) - 570;
const stamp = row => row.xymd + row.xhms;

function cumulative(bars, length) {
  let total = 0;
  return Array.from({ length }, (_, index) => Math.round(total += bars.get(index) ?? 0));
}

// One minute before a YYYYMMDDHHMMSS local stamp (the cursor of the next older page).
function before(value) {
  const [, y, mo, d, h, mi] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(value).map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi - 1)).toISOString().replace(/\D/g, "").slice(0, 14);
}

export class MinuteVolume {
  // fetchPage({ exchange, symbol, key }) -> bar rows, newest first; call: the Site's pivot-alert API.
  constructor({ session, call, fetchPage, warn = () => {} }) {
    this.session = session;
    this.call = call;
    this.fetchPage = fetchPage;
    this.warn = warn;
    this.length = Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000);
    this.sessions = (session.previous ?? []).filter(day => !day.early).slice(0, BAR_DAYS).map(day => day.date);
    this.states = new Map();
    this.requests = 0;
    this.failures = 0;
    this.resume = 0;
    this.busy = null;
  }

  track(assets) {
    const next = new Map();
    for (const { id, exchange, symbol } of assets) {
      next.set(id, this.states.get(id) ?? { id, exchange, symbol,
        today: { bars: new Map(), through: 0, cursor: "", seen: new Set() },
        history: { days: new Map(), loaded: false, done: false, want: null, key: "", rows: new Map(), pages: 0 },
        after: 0 });
    }
    this.states = next;
  }

  // Closed, settled minutes of today's session at `now`.
  closed(now) {
    return Math.max(0, Math.min(this.length, Math.floor((now - BAR_SETTLE_MS - Date.parse(this.session.open)) / 60_000)));
  }

  // Runs up to `count` requests in the background; a second call while one runs does nothing.
  pump(count = 2) {
    this.busy ??= (async () => {
      for (let done = 0; done < count; done++) {
        if (done) await new Promise(resolve => setTimeout(resolve, PACE_MS));
        if (!(await this.step())) return;
      }
    })().finally(() => { this.busy = null; });
    return this.busy;
  }

  // One unit of work: today's bars come first, then the missing earlier sessions. False when nothing is due.
  async step() {
    const now = Date.now(), target = this.closed(now);
    if (now < this.resume) return false;
    const ready = [...this.states.values()].filter(state => now >= state.after);
    const stale = ready.filter(state => state.today.through < target && now < Date.parse(this.session.close) + 120_000)
      .sort((left, right) => left.today.through - right.today.through)[0];
    const state = stale ?? ready.find(item => !item.history.done);
    if (!state) return false;
    try {
      if (stale) await this.today(state, now, target);
      else await this.history(state);
      this.failures = 0;
    } catch {
      // Counts only: the public log never names the asset.
      state.after = now + RETRY_MS;
      if (++this.failures >= 3) this.resume = now + RETRY_MS;
      this.warn("A minute-bar volume request failed; alerts continue without it.");
    }
    return true;
  }

  async request(state, key) {
    this.requests++;
    return this.fetchPage({ exchange: state.exchange, symbol: state.symbol, key });
  }

  async today(state, now, target) {
    const today = state.today, date = compact(this.session.date);
    const rows = await this.request(state, today.cursor);
    let joined = !rows.length, oldest = null;
    for (const row of rows) {
      const index = barIndex(row.xhms);
      if (oldest === null || stamp(row) < oldest) oldest = stamp(row);
      if (row.xymd !== date || index < 0) { joined = true; continue; }     // reaches the start of today's session
      if (index < today.through) joined = true;                            // reaches what an earlier pass covered
      if (index < this.length) today.bars.set(index, Number(row.eamt) || 0);
    }
    if (!joined && oldest) {
      if (!today.cursor) today.pending = target;
      today.cursor = before(oldest);
      return;
    }
    today.through = today.cursor ? today.pending : target;
    today.cursor = "";
  }

  async history(state) {
    const history = state.history;
    if (!history.loaded) {
      const from = this.session.previous.at(-1)?.date ?? this.session.date;
      const days = await this.call("GET", "turnover?ids=" + encodeURIComponent(cacheId(state.id)) + "&from=" + from);
      for (const day of days) {
        if (day.complete && day.base?.sample === BAR_SAMPLE && day.minutes?.length === 390 && day.us_date < this.session.date) {
          history.days.set(day.us_date, day.minutes);
        }
      }
      const newest = [...history.days.keys()].sort().at(-1) ?? "";
      history.want = this.sessions.filter(date => date > newest);          // newest first
      history.key = history.want.length ? compact(history.want[0]) + "155900" : "";
      history.done = !history.want.length;
      history.loaded = true;
      return;
    }
    const rows = await this.request(state, history.key);
    let oldest = null, added = 0;
    for (const row of rows) {
      if (!history.rows.has(stamp(row))) added++;
      history.rows.set(stamp(row), row);
      if (oldest === null || stamp(row) < oldest) oldest = stamp(row);
    }
    history.pages++;
    const enough = added && oldest < compact(history.want.at(-1)) + "093000";
    if (!enough && added && history.pages < HISTORY_PAGES) {
      history.key = before(oldest);
      return;
    }
    await this.store(state);
  }

  // Keeps the sessions the pages cover from before their open to their close, oldest first, so that an
  // interrupted save leaves only newer sessions to ask for again.
  async store(state) {
    const history = state.history;
    const oldest = [...history.rows.keys()].sort()[0];
    const byDate = new Map();
    for (const row of history.rows.values()) {
      const index = barIndex(row.xhms), value = Number(row.eamt);
      if (index < 0 || index >= 390 || !(value >= 0)) continue;
      if (!byDate.has(row.xymd)) byDate.set(row.xymd, new Map());
      byDate.get(row.xymd).set(index, value);
    }
    let saving = true;
    for (const date of [...history.want].reverse()) {
      const bars = byDate.get(compact(date));
      if (!bars || !(oldest < compact(date) + "093000")) continue;
      const indexes = [...bars.keys()];
      if (Math.min(...indexes) >= EDGE_MINUTES || Math.max(...indexes) < 390 - EDGE_MINUTES) continue;
      const minutes = cumulative(bars, 390);
      if (!(minutes.at(-1) > 0)) continue;
      history.days.set(date, minutes);
      if (!saving) continue;
      // After a failed save nothing newer is written, so the next run reads from here again.
      await this.call("PUT", "turnover", { asset_id: cacheId(state.id), us_date: date, source: "provider",
        complete: true, minutes, base: { sample: BAR_SAMPLE } })
        .catch(() => { saving = false; this.warn("A minute-bar history day could not be saved."); });
    }
    history.rows.clear();
    history.done = true;
  }

  // Today's turnover up to minute `minutes` (or the latest one fetched, at most two minutes behind) against the
  // latest stored full-length sessions. Null when today's bars are not here.
  compare(assetId, minutes) {
    const state = this.states.get(assetId);
    if (!state) return null;
    const at = Math.min(minutes, state.today.through, this.length);
    if (at < 1 || minutes - at > BAR_MAX_BEHIND) return null;
    const usd = cumulative(state.today.bars, at).at(-1);
    if (!(usd > 0)) return null;
    const days = this.sessions.map(date => state.history.days.get(date)).filter(Boolean);
    const result = { usd, minutes: at, days: days.length, sameTime: null, daily: null, projection: null };
    if (days.length < BAR_MIN_DAYS) return result;
    const mean = values => values.reduce((total, value) => total + value, 0) / values.length;
    const total = mean(days.map(day => day.at(-1)));
    const same = mean(days.map(day => day[at - 1]));
    if (same > 0) result.sameTime = usd / same;
    result.daily = usd / total * 100;
    if (this.length !== 390 || at < 5 || at >= 390) return result;
    const shares = days.map(day => day[at - 1] / day.at(-1));
    const share = median(shares);
    if (!(share > 0)) return result;
    // Cross-check: each stored session projected from the others at the same minute.
    const errors = shares.map((own, index) => Math.abs(own / median(shares.filter((_, other) => other !== index)) - 1));
    result.projection = { usd: usd / share, pct: usd / share / total * 100, error: median(errors) * 100 };
    return result;
  }
}
