// Turnover comparisons of the pivot alerts from KIS 1-minute bars (HHDFS76950200), for today and for earlier
// sessions alike (docs/us-pivot-alerts.md, "Minute-bar comparisons"). It works in the background, one request at
// a time; a message only reads what is already here, so an alert never waits for it.
export const BAR_SAMPLE = "rest1m";
export const BAR_MIN_DAYS = 20;            // fewer stored sessions: nothing is compared
export const BAR_DAYS = 50;
export const BAR_SETTLE_MS = 3000;         // a closed minute's bar was final 2 s after it in the checks of #507
const BAR_MAX_BEHIND = 2;                  // minutes the latest confirmed bar may lag the minute asked for
const TEST_MIN_PAST = 10;                  // earlier sessions behind each day of the past-to-next-day check
// Request limits of one run, over the pace below (docs/us-pivot-alerts.md, "Minute-bar comparisons").
export const HISTORY_BUDGET = 4000;
export const TODAY_BUDGET = 6000;
const INCOMPLETE_TRIES = 3;                // runs that read a session with missing minutes before it is left alone
const RETRY_MS = 60_000;
const STUCK_MS = 30_000;                   // today's bars did not advance
const STUCK_LONG_MS = 5 * 60_000;          // ... three times in a row
const RATE_PAUSE_MS = 5 * 60_000;          // KIS refused for its rate limit: doubled up to RATE_PAUSE_MAX_MS
const RATE_PAUSE_MAX_MS = 30 * 60_000;
const TOKEN_PAUSE_MS = 10 * 60_000;
export const PACE_MS = 500;                // at most two requests a second

const compact = date => date.replaceAll("-", "");
const median = values => {
  const sorted = [...values].sort((left, right) => left - right), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// Cache rows live beside the live-feed rows of the same asset under their own id, so neither overwrites the other.
export const cacheId = assetId => assetId + "/R1M";

// One minute before a YYYYMMDDHHMMSS local stamp (the cursor of the next older page).
function before(value) {
  const [, y, mo, d, h, mi] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(value).map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi - 1)).toISOString().replace(/\D/g, "").slice(0, 14);
}

const amount = value => /^\d+(\.\d+)?$/.test(String(value ?? "")) ? Number(value) : NaN;

// One page, newest first. A page whose stamps are malformed, unordered or repeated is refused as a whole. A bar
// whose amount is missing, not a number, negative or not in the unit of its volume and price has `usd: null`:
// that minute stays unconfirmed. An explicit zero with zero volume is a minute without a trade.
// Labels are the start of the minute in New York time, 09:30 = index 0.
export function parseBars(rows) {
  if (!Array.isArray(rows)) throw new Error("minute bars malformed");
  let previous = null;
  return rows.map(row => {
    const date = String(row?.xymd ?? ""), time = String(row?.xhms ?? "");
    if (!/^\d{8}$/.test(date) || !/^([01]\d|2[0-3])[0-5]\d00$/.test(time)) throw new Error("minute bars malformed");
    const stamp = date + time;
    if (previous !== null && stamp >= previous) throw new Error("minute bars out of order");
    previous = stamp;
    const usd = amount(row.eamt), shares = amount(row.evol), last = amount(row.last);
    const unit = usd / (shares * last);
    const valid = shares === 0 ? usd === 0 : unit > 0.5 && unit < 2;
    return { date, stamp, index: Number(time.slice(0, 2)) * 60 + Number(time.slice(2, 4)) - 570, usd: valid ? usd : null };
  });
}

// Confirmed minutes from the open: a minute that no bar confirms ends it, it is never counted as zero.
function confirmed(bars) {
  let length = 0;
  while (bars.has(length)) length++;
  return length;
}

function cumulative(bars, length) {
  let total = 0;
  return Array.from({ length }, (_, index) => Math.round(total += bars.get(index)));
}

const validDay = minutes => Array.isArray(minutes) && minutes.length === 390 && minutes.at(-1) > 0
  && minutes.every((value, index) => Number.isFinite(value) && value >= (index ? minutes[index - 1] : 0));

export class MinuteVolume {
  // fetchPage({ exchange, symbol, key }) -> bar rows, newest first; call: the Site's pivot-alert API.
  constructor({ session, call, fetchPage, warn = () => {}, limits = {} }) {
    this.session = session;
    this.call = call;
    this.fetchPage = fetchPage;
    this.warn = warn;
    this.limits = { history: HISTORY_BUDGET, today: TODAY_BUDGET, ...limits };
    this.length = Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000);
    // Completed full-length sessions before today, newest first.
    this.sessions = (session.previous ?? []).filter(day => !day.early && day.date < session.date)
      .slice(0, BAR_DAYS).map(day => day.date);
    this.states = new Map();
    this.focused = null;
    this.used = { history: 0, today: 0 };
    // Counts for the public log only (summary).
    this.token = "not_read";
    this.tally = { answered: 0, failed: 0, rateLimited: 0, tokenUnavailable: 0,
      cacheRead: 0, cacheReadFailed: 0, daysSaved: 0, checkpointsSaved: 0, saveFailed: 0 };
    this.failures = 0;
    this.resume = 0;
    this.ratePause = RATE_PAUSE_MS;
    this.busy = null;
  }

  get requests() {
    return this.used.history + this.used.today;
  }

  track(assets) {
    const next = new Map();
    for (const { id, exchange, symbol } of assets) {
      next.set(id, this.states.get(id) ?? { id, exchange, symbol,
        today: { bars: new Map(), through: 0, cursor: "", stuck: 0, next: 0 },
        history: { days: new Map(), tries: new Map(), loaded: false, done: false, want: [], key: "", pending: new Map() },
        after: 0 });
    }
    this.states = next;
  }

  // The assets that can be in a message soon, most urgent first. Only their bars of today are read, and their
  // history before the others'.
  focus(ids) {
    this.focused = [...ids];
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

  // One unit of work: today's bars of the focused assets come first, then the missing earlier sessions. False
  // when nothing is due.
  async step() {
    const now = Date.now(), target = this.closed(now);
    if (now < this.resume) return false;
    const urgent = (this.focused ?? [...this.states.keys()]).map(id => this.states.get(id)).filter(Boolean);
    const due = state => now >= state.after;
    const stale = this.used.today < this.limits.today && now < Date.parse(this.session.close) + 120_000
      && urgent.filter(state => due(state) && now >= state.today.next && state.today.through < target)
        .sort((left, right) => left.today.through - right.today.through)[0];
    const waiting = state => due(state) && !state.history.done;
    // What is already stored is loaded for every asset, also when no history request is left.
    const everyone = [...urgent, ...this.states.values()];
    const state = stale || everyone.find(item => due(item) && !item.history.loaded)
      || (this.used.history < this.limits.history && everyone.find(waiting));
    if (!state) return false;
    try {
      if (stale) await this.today(state, now, target);
      else await this.history(state);
      this.failures = 0;
    } catch (error) {
      // Counts only: the public log never names the asset.
      state.after = now + RETRY_MS;
      if (error?.unavailable) {
        this.tally.tokenUnavailable++;
        this.token = error.reason ?? "unavailable";
      }
      if (error?.rateLimited) {
        this.tally.rateLimited++;
        this.resume = now + this.ratePause;
        this.ratePause = Math.min(this.ratePause * 2, RATE_PAUSE_MAX_MS);
      } else if (error?.unavailable) this.resume = now + TOKEN_PAUSE_MS;
      else if (++this.failures >= 3) this.resume = now + RETRY_MS;
      this.warn("A minute-bar volume request failed; alerts continue without it.");
    }
    return true;
  }

  async request(state, key, kind) {
    this.used[kind]++;
    let rows;
    try {
      rows = parseBars(await this.fetchPage({ exchange: state.exchange, symbol: state.symbol, key }));
    } catch (error) {
      if (!error?.unavailable) this.tally.failed++;
      throw error;
    }
    this.tally.answered++;
    this.token = "ok";
    this.ratePause = RATE_PAUSE_MS;
    return rows;
  }

  // Reads back from the newest bar to the confirmed minutes already held. Bars read again replace what was held.
  // Only bars that really arrived move the confirmed time: an empty, old or delayed answer leaves it where it was.
  async today(state, now, target) {
    const today = state.today, date = compact(this.session.date), held = today.through, key = today.cursor;
    today.cursor = "";                                                   // a failed or useless page starts over
    const rows = await this.request(state, key, "today");
    for (const row of rows) {
      if (row.date !== date || row.index < 0 || row.index >= target) continue;    // other days, pre-market, forming
      if (row.usd === null) today.bars.delete(row.index);
      else today.bars.set(row.index, row.usd);
    }
    today.through = confirmed(today.bars);
    const oldest = rows.at(-1);
    if (oldest?.date === date && oldest.index > held && (!key || before(oldest.stamp) < key)) {
      today.cursor = before(oldest.stamp);
      return;
    }
    today.stuck = today.through > held ? 0 : today.stuck + 1;
    today.next = today.through < target ? now + (today.stuck >= 3 ? STUCK_LONG_MS : STUCK_MS) : 0;
  }

  async history(state) {
    const history = state.history;
    if (!history.loaded) return this.load(state);
    const key = history.key;
    const rows = await this.request(state, key, "history");
    const wanted = new Set(history.want.map(compact));
    for (const row of rows) {
      if (!wanted.has(row.date) || row.index < 0 || row.index >= 390) continue;
      if (!history.pending.has(row.date)) history.pending.set(row.date, new Map());
      const bars = history.pending.get(row.date);
      // The same minute sent twice with another amount is not trusted either way.
      bars.set(row.index, bars.has(row.index) && bars.get(row.index) !== row.usd ? null : row.usd);
    }
    const oldest = rows.at(-1)?.stamp;
    // A session is judged once the pages have gone back to its open.
    while (history.want.length && oldest <= compact(history.want[0]) + "093000") await this.store(state, history.want.shift());
    let next = oldest && before(oldest);
    if (next && history.want.length) {
      const jump = compact(history.want[0]) + "155900";                  // past sessions already stored
      if (jump < next) next = jump;
    }
    // No older answer: the provider's depth ends here for this run.
    if (!history.want.length || !next || next >= key) {
      history.pending.clear();
      history.done = true;
    } else history.key = next;
  }

  async load(state) {
    const history = state.history;
    const from = this.sessions.at(-1) ?? this.session.date;
    const days = await this.call("GET", "turnover?ids=" + encodeURIComponent(cacheId(state.id)) + "&from=" + from)
      .catch(error => {
        this.tally.cacheReadFailed++;
        throw error;
      });
    this.tally.cacheRead++;
    for (const day of days) {
      if (day.base?.sample !== BAR_SAMPLE || !this.sessions.includes(day.us_date)) continue;
      if (day.complete && validDay(day.minutes)) history.days.set(day.us_date, day.minutes);
      else if (!day.complete) history.tries.set(day.us_date, day.base.tries ?? 0);
    }
    history.want = this.sessions.filter(date => !history.days.has(date)          // newest first, holes included
      && (history.tries.get(date) ?? 0) < INCOMPLETE_TRIES);
    history.key = history.want.length ? compact(history.want[0]) + "155900" : "";
    history.done = !history.want.length;
    history.loaded = true;
  }

  // A session is stored complete only with all 390 minutes confirmed by a bar. Otherwise a checkpoint counts the
  // read, so that it is asked for again in a later run, at most INCOMPLETE_TRIES times.
  async store(state, date) {
    const history = state.history, bars = history.pending.get(compact(date)) ?? new Map();
    history.pending.delete(compact(date));
    const present = [...bars.values()].filter(value => value !== null).length;
    const minutes = present === 390 ? cumulative(bars, 390) : null;
    const complete = validDay(minutes);
    if (complete) history.days.set(date, minutes);
    await this.call("PUT", "turnover", { asset_id: cacheId(state.id), us_date: date, source: "provider", complete,
      minutes: complete ? minutes : [null],
      base: complete ? { sample: BAR_SAMPLE }
        : { sample: BAR_SAMPLE, tries: (history.tries.get(date) ?? 0) + 1, missing: 390 - present } })
      .then(() => { this.tally[complete ? "daysSaved" : "checkpointsSaved"]++; }, () => {
        this.tally.saveFailed++;
        this.warn("A minute-bar history day could not be saved.");
      });
  }

  // Aggregates of this run for the public log: no asset, price or amount. `eligible` counts the assets by what a
  // message sent now could say.
  summary(now = Date.now()) {
    const states = [...this.states.values()], closed = this.closed(now);
    const range = values => values.length ? { min: Math.min(...values), max: Math.max(...values) } : null;
    const days = states.map(state => state.history.days.size);
    const eligible = { compared: 0, shortHistory: 0, todayNotConfirmed: 0 };
    for (const state of states) {
      const bars = this.compare(state.id, closed);
      eligible[!bars ? "todayNotConfirmed" : bars.days < BAR_MIN_DAYS ? "shortHistory" : "compared"]++;
    }
    return { enabled: true, token: this.token, attempts: { ...this.used }, ...this.tally, assets: states.length,
      historyLoaded: states.filter(state => state.history.loaded).length, fullDays: range(days),
      assetsWith20Days: days.filter(count => count >= BAR_MIN_DAYS).length,
      assetsWith50Days: days.filter(count => count >= BAR_DAYS).length,
      sessionMinutes: closed, todayMinutes: range(states.map(state => state.today.through)), eligible };
  }

  // Today's turnover up to minute `minutes`, or up to the latest confirmed one if that is at most two behind,
  // against the stored sessions. Null when today's bars are not confirmed that far.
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
    const shares = [...days].reverse().map(day => day[at - 1] / day.at(-1));       // oldest first
    const share = median(shares);
    if (!(share > 0)) return result;
    // Past to next day: each later session projected from the sessions before it only.
    const errors = shares.slice(TEST_MIN_PAST)
      .map((own, index) => Math.abs(own / median(shares.slice(0, index + TEST_MIN_PAST)) - 1));
    result.projection = { usd: usd / share, pct: usd / share / total * 100, error: median(errors) * 100,
      samples: errors.length };
    return result;
  }
}
