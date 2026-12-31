// US pivot-proximity Telegram alerts during the regular session (docs/us-pivot-alerts.md).
//   node automation/us-pivot-alerts.mjs watch <session.json>   unattended watcher (GitHub Actions)
//   node automation/us-pivot-alerts.mjs check <session.json>   KIS reception and Telegram connection check
// Logs carry counts only: the repository and its Actions logs are public.
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  CHECKPOINT_WINDOW_MS, Diagnostics, FOLLOW_UP_MINUTES, MAX_TICK_AGE_MS, OPENING_MS, PRE_MARKET, SUBSCRIPTION_LIMIT, TurnoverTracker, addToTape,
  tapeReport, alertKey, chartLink, compactDate, followKey, formatAlert, inBand, inFollowBand, minuteIndex, openingKey, parseFrame,
  pivotVersion, previousSessionClose, selectWatch, sessionMinutes, splitSuspect, tickIssues, tickTime, trKey, turnoverComparisons,
  turnoverUse, worseSource,
} from "./pivot-alerts-core.mjs";
import { MinuteVolume } from "./pivot-minute-volume.mjs";
import { minuteBarReader } from "./kis-minute-bars.mjs";

// Minute bars are read ahead of the alert band (pivot × 0.99), so that they are there when a price reaches it.
const BAR_NEAR = 0.97, BAR_ABOVE = 1.01;
const KIS_REST = "https://openapi.koreainvestment.com:9443";
const KIS_WS = "ws://ops.koreainvestment.com:21000/tryitout/HDFSCNT0";
const MAX_RUN_MS = 345 * 60_000;          // under the 360-minute job limit; the next queued run continues
const PRE_OPEN_MS = 30 * 60_000;
const REFRESH_MS = 2 * 60_000;
const SAVE_MS = 5 * 60_000;
const SILENCE_MS = 120_000;               // also how long a turnover value stays current without a fresh trade
// Past the Worker's 120-second claim lease: an unsent claim can be taken over by then, a sent key never.
const PROOF_MS = 122_000;
const PROBE_MS = 90_000;
// A run that cannot start, or receives no valid regular-session trade of any watched asset, for this long ends as
// failed so the workflow hands the rest of the session to a new runner. It is also the longest quiet stretch after
// which one watched asset still counts as covered.
export const START_LIMIT_MS = 10 * 60_000;
export const STALL_MS = 10 * 60_000;
// Turnover stored before this session date read MTYP the wrong way round; it is kept but never compared against.
export const TURNOVER_SINCE = "2026-12-24";
// One volume sample rule for today and for history: the cumulative value of the trades stamped before an elapsed
// minute closed and received within this time after it. Stored days carry the rule's name; others are not compared.
export const SAMPLE_GRACE_MS = 5_000;
export const SAMPLE_RULE = "close+5s";
// Public large caps, subscribed only while the watch list leaves room: a reception sample that reveals no favorite.
export const SAMPLE_KEYS = ["DNASAAPL", "DNASMSFT", "DNASNVDA"];
const REPORT_MINUTES = [1, 3, 5, 15, 30, 60, 120];   // GitHub keeps ten notices per step
const env = process.env;
const notice = text => console.log("::notice::" + text);
const warning = text => console.log("::warning::" + text);
const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

// Provider answer text can echo a subscription key, so the public log keeps only its short answer code.
const answerCode = message => /^[A-Z]{4}\d{4}$/.test(message.body?.msg_cd ?? "") ? message.body.msg_cd : "unknown code";

// Public-log description of a failure: the operation and an HTTP status or network cause code, never a message,
// URL or body (they can carry tokens, symbols or private values).
export function failure(error) {
  const code = [error?.cause?.code, error?.cause?.errors?.[0]?.code, error?.code]
    .find(value => typeof value === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(value));
  const name = /^[A-Za-z]{1,30}$/.test(error?.name ?? "") ? error.name : "unknown";
  return (error?.step ?? "internal") + ": " + (Number.isInteger(error?.status) ? "HTTP " + error.status : code ?? name);
}

const failedStep = (error, step) => Object.assign(error, { step: error.step ?? step });

async function approvalKey() {
  try {
    return await requestApproval();
  } catch (error) {
    throw failedStep(error, "KIS approval (openapi.koreainvestment.com)");
  }
}

async function requestApproval() {
  const response = await fetch(KIS_REST + "/oauth2/Approval", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: env.KIS_APP_KEY, secretkey: env.KIS_APP_SECRET }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.approval_key !== "string" || !body.approval_key) {
    throw Object.assign(new Error("KIS real-time approval failed (HTTP " + response.status + ")"), { status: response.status });
  }
  return body.approval_key;
}

function subscription(key, type, symbolKey) {
  return JSON.stringify({ header: { approval_key: key, custtype: "P", tr_type: type, "content-type": "utf-8" },
    body: { input: { tr_id: "HDFSCNT0", tr_key: symbolKey } } });
}

// A function payload is rebuilt before every attempt, so a retry never sends what no longer holds; null stops.
async function telegram(method, payload, until = Infinity) {
  for (let attempt = 0; attempt < 3 && Date.now() < until; attempt++) {
    const content = typeof payload === "function" ? await payload() : payload;
    if (content === null || Date.now() >= until) break;
    let response;
    try {
      response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(content),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.ok) return body.result;
    if (response.status !== 429 && response.status < 500) return null;
    await sleep(1000 * Math.min(30, Number(body.parameters?.retry_after) || 2 * (attempt + 1)));
  }
  return null;
}

// text: a string, or an async function that composes it anew for each attempt (null: do not send).
export function sendText(text, until) {
  const body = value => value === null ? null
    : { chat_id: env.TELEGRAM_CHAT_ID, text: value, parse_mode: "HTML", disable_web_page_preview: true };
  return telegram("sendMessage", typeof text === "function" ? async () => body(await text()) : body(text), until);
}

function site() {
  const base = (env.RADAR_SITE_URL ?? "").replace(/\/$/, "");
  const headers = { "OAI-Sites-Authorization": "Bearer " + env.RADAR_SITE_SERVICE_TOKEN,
    Authorization: "Bearer " + env.RADAR_INGEST_SECRET, "Content-Type": "application/json" };
  return async (method, path, body) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(base + "/api/ingest/pivot-alerts/" + path, { method, headers,
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
        if (response.ok) return await response.json();
        if (response.status < 500 || attempt >= 2) {
          throw Object.assign(new Error("Site request " + path.split("?")[0] + " failed: " + response.status), { status: response.status });
        }
      } catch (error) {
        if (attempt >= 2 || /failed: 4/.test(error.message)) throw failedStep(error, "Site " + method + " " + path.split("?")[0]);
      }
      await sleep(3000 * (attempt + 1));
    }
  };
}

// Short listen on the public sample outside the watcher's hours, reporting aggregates only.
function probe(key, session) {
  return new Promise(resolve => {
    const socket = new WebSocket(KIS_WS), stats = new Diagnostics(session);
    const answers = { ok: 0, refused: [] };
    const done = () => {
      clearTimeout(timer);
      socket.close();
      resolve({ ...answers, stats: stats.summary() });
    };
    const timer = setTimeout(done, PROBE_MS);
    socket.addEventListener("open", () => SAMPLE_KEYS.forEach(item => socket.send(subscription(key, "1", item))));
    socket.addEventListener("message", event => {
      const text = String(event.data), now = Date.now();
      if (text[0] === "{") {
        const message = JSON.parse(text);
        if (message.header?.tr_id === "PINGPONG") socket.send(text);
        else if (message.body?.rt_cd === "0") answers.ok++;
        else if (message.body?.rt_cd) answers.refused.push(answerCode(message));
        return;
      }
      for (const tick of parseFrame(text)) stats.add(tick, tickIssues(tick, session, now), now);
    });
    socket.addEventListener("error", done);
  });
}

// The watcher owns the real-time connection from 30 minutes before the open until a minute after the close.
export function probeAllowed(session, now) {
  return Boolean(session?.open) && (now < Date.parse(session.open) - PRE_OPEN_MS - PROBE_MS || now > Date.parse(session.close) + 60_000);
}

// Connection check without sending a message: KIS real-time reception and the bot's access to the chat.
async function check(sessionPath) {
  const session = sessionPath ? JSON.parse(await readFile(sessionPath, "utf8")) : null;
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET) warning("KIS credentials are not available to this run.");
  else if (!probeAllowed(session, Date.now())) notice("KIS reception check skipped: the watcher may be connected, or there is no session.");
  else {
    const { ok, refused, stats } = await probe(await approvalKey(), session);
    (ok && !refused.length ? notice : warning)("KIS US real-time subscriptions: " + ok + " accepted, " + refused.length
      + " refused " + refused.join("; "));
    notice("KIS sample reception " + JSON.stringify(stats));
  }
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    warning("Telegram bot token or chat ID is not configured.");
    return;
  }
  const bot = await telegram("getMe", {});
  const chat = bot && await telegram("getChat", { chat_id: env.TELEGRAM_CHAT_ID });
  (bot && chat ? notice : warning)("Telegram bot " + (bot ? "valid" : "invalid") + ", chat " + (chat ? (chat.type ?? "reachable") : "unreachable"));
}

export class Watcher {
  constructor(session, call, send = sendText) {
    this.session = session;
    this.call = call;
    this.send = send;
    this.assets = new Map();        // tr key -> watched asset
    this.trackers = new Map();      // asset id -> TurnoverTracker
    this.minutes = new Map();       // asset id -> { values, source, frozen }
    this.history = new Map();       // asset id -> stored previous days
    this.done = new Set();          // asset ids alerted (or claimed elsewhere) today
    this.blocked = new Set();       // asset ids on another price basis today
    this.pending = new Set();
    this.subscribed = new Set();
    this.latest = new Map();        // asset id -> { price, at } of its latest accepted trade
    this.armed = new Set();         // tr keys subscribed before the open on the current connection
    this.opened = new Set();        // asset ids whose first regular-session record has passed
    this.gaps = new Map();          // asset id -> last time its gap-up alert may still be sent
    this.follow = new Map();        // asset id -> { version, done } for volume updates
    this.restored = new Set();      // asset ids looked up for an alert at the open of an earlier run
    this.proofs = new Map();        // asset id -> when an unreadable opening marker is looked at again
    this.marks = new Map();         // asset id -> cumulative volume by the elapsed minute of its trades
    this.nextMinute = 0;            // the first elapsed minute not yet stored
    this.link = 0;                  // counts connections: a sample never bridges a reconnect
    this.refreshing = Promise.resolve();
    this.openings = {};             // counts of how the first regular-session record of each asset was judged
    this.reading = null;            // the watch list request in flight
    this.checkpoint = null;         // the checkpoint whose watch list has been re-read
    this.counts = { ticks: 0, valid: 0, sent: 0, omitted: 0, excluded: 0, watched: 0, reconnects: 0 };
    this.stats = new Diagnostics(session);    // watched assets
    this.sample = new Diagnostics(session);   // public sample symbols
    this.tape = {};                           // public sample symbol -> regular-session totals
    this.preTvol = {};                        // public sample symbol -> last pre-market cumulative volume
    this.feed = { frames: 0, records: 0, unmatched: 0, accepted: 0, refused: 0 };
    this.connectedBeforeOpen = Date.now() < Date.parse(session.open);
    this.socket = null;
    this.lastMessage = Date.now();
    this.lastValid = 0;             // last valid regular trade of a watched asset (never a sample, empty or rejected one)
    this.watchingSince = 0;         // when the watch list last went from empty to not empty
    this.coverage = new Map();      // asset id -> { since, last, hole } of its valid trades in this run
    this.started = null;            // when start-up succeeded
    this.startFailures = 0;
    this.startCause = null;
    this.stalled = false;
    this.maxWatched = 0;
    this.outcomes = new Map();      // "<asset id>:gap|near|<minutes>" -> how that send ended (counts only are logged)
  }

  // One at a time: two overlapping marker lookups would read each other's claim as a sent alert.
  refresh() {
    this.refreshing = this.refreshing.catch(() => {}).then(() => this.reload());
    return this.refreshing;
  }

  async reload() {
    const { assets } = await this.call("GET", "watch");
    const { watch, omitted, excluded } = selectWatch(assets, this.session);
    const next = new Map(watch.map(asset => [trKey(asset.exchange, asset.symbol), asset]));
    const fresh = watch.filter(asset => !this.history.has(asset.id));
    if (fresh.length) await this.loadTurnover(fresh);
    if (!this.assets.size && next.size) this.watchingSince = Date.now();
    this.assets = next;
    for (const id of this.coverage.keys()) if (!watch.some(asset => asset.id === id)) this.coverage.delete(id);
    for (const { id } of watch) if (!this.coverage.has(id)) this.coverage.set(id, { since: Date.now(), last: 0, hole: false });
    const current = new Map(watch.map(asset => [asset.id, asset]));
    // A changed, removed or excluded pivot ends the updates of the alert it belonged to.
    for (const [id, state] of this.follow) {
      if (!current.has(id) || pivotVersion(current.get(id)) !== state.version) this.follow.delete(id);
    }
    this.volume?.track(watch);
    await this.restore(watch);
    Object.assign(this.counts, { watched: watch.length, omitted: omitted.length, excluded: excluded.length });
    this.maxWatched = Math.max(this.maxWatched, watch.length);
    if (omitted.length) await this.noticeOnce("notice:omitted:" + this.session.date,
      "[GSR 피벗 알림] 실시간 구독 한도(" + SUBSCRIPTION_LIMIT + "종목) 초과로 오늘 감시하지 못하는 종목: "
        + omitted.map(asset => asset.symbol).join(", "));
    this.sync();
  }

  // A run started after the open picks up the volume updates of an alert an earlier run sent at the open. The
  // marker can only be read by claiming it: a successful claim means there was none, and is released at once.
  // A refused claim is not yet proof of a sent alert (it may be an abandoned, unsent claim): only a key that is
  // still refused after the claim lease was marked sent.
  async restore(assets) {
    const open = Date.parse(this.session.open), now = Date.now();
    // Only a run that started late: the run that was there at the open writes the markers itself.
    if (this.connectedBeforeOpen || now < open || now >= open + FOLLOW_UP_MINUTES.at(-1) * 60_000 + CHECKPOINT_WINDOW_MS) {
      this.proofs.clear();
      return;
    }
    // A lookup whose asset left the watch list, or has updates again, is over.
    const watched = new Set(assets.map(asset => asset.id));
    for (const id of this.proofs.keys()) if (!watched.has(id) || this.follow.has(id)) this.proofs.delete(id);
    for (const asset of assets) {
      if (this.restored.has(asset.id) || this.follow.has(asset.id)) continue;
      const key = openingKey(asset, this.session.date);
      const proof = this.proofs.get(asset.id);
      if (proof?.key === key && Date.now() < proof.due) continue;
      const { claimed } = await this.call("POST", "claim", { key });
      if (claimed) {
        // An unreleased claim stays unsent, so it expires and is never read as proof.
        await this.call("POST", "release", { key }).catch(() => warning("An opening marker lookup was not released."));
      } else if (proof?.key !== key) {
        this.proofs.set(asset.id, { key, due: Date.now() + PROOF_MS });
        continue;
      } else this.follow.set(asset.id, { version: pivotVersion(asset), done: new Set() });
      this.proofs.delete(asset.id);
      this.restored.add(asset.id);
    }
  }

  proofDue(now) {
    return [...this.proofs.values()].some(proof => now >= proof.due);
  }

  // The confirmed pivot read again just before a send attempt: null when it was changed, removed or excluded,
  // which also drops whatever was still pending for the old one.
  async confirmed(id, version) {
    this.reading ??= this.call("GET", "watch").finally(() => { this.reading = null; });
    const { assets } = await this.reading;
    const found = selectWatch(assets, this.session).watch.find(asset => asset.id === id);
    if (found && pivotVersion(found) === version) return found;
    for (const [key, asset] of this.assets) {
      if (asset.id !== id) continue;
      if (found) this.assets.set(key, found);
      else this.assets.delete(key);
    }
    this.gaps.delete(id);
    this.follow.delete(id);
    this.sync();
    return null;
  }

  // The latest accepted trade, only while it is current and the regular session and the send window are open.
  currentTrade(id, until) {
    const trade = this.latest.get(id), now = Date.now();
    return trade && !this.blocked.has(id) && now < until && now < Date.parse(this.session.close)
      && now - trade.at <= MAX_TICK_AGE_MS ? trade : null;
  }

  async loadTurnover(assets) {
    const from = this.session.previous.at(-1)?.date ?? this.session.date;
    for (let index = 0; index < assets.length; index += 50) {
      const chunk = assets.slice(index, index + 50);
      const days = await this.call("GET", "turnover?ids=" + chunk.map(asset => encodeURIComponent(asset.id)).join(",") + "&from=" + from);
      for (const asset of chunk) {
        const own = days.filter(day => day.asset_id === asset.id);
        const today = own.find(day => day.us_date === this.session.date);
        // A day whose opening volume is uncertain (base.partial) is never compared against.
        this.history.set(asset.id, own.filter(day => day.base?.sample === SAMPLE_RULE && !day.base.partial
          && day.us_date >= TURNOVER_SINCE && day.us_date < this.session.date));
        if (!this.trackers.has(asset.id)) {
          this.trackers.set(asset.id, new TurnoverTracker({ connectedBeforeOpen: this.connectedBeforeOpen, saved: today }));
          const length = sessionMinutes(this.session);
          // A day already stored under another sample rule is kept as it is, never mixed or overwritten.
          const frozen = Boolean(today) && today.base?.sample !== SAMPLE_RULE;
          const values = !frozen && today?.minutes?.length === length ? today.minutes : Array(length).fill(null);
          this.minutes.set(asset.id, { values, source: frozen ? null : today?.source ?? null, frozen, dirty: false });
        }
      }
    }
  }

  wanted() {
    const keys = [...this.assets.keys()];
    const sample = SAMPLE_KEYS.filter(key => !this.assets.has(key)).slice(0, Math.max(0, SUBSCRIPTION_LIMIT - keys.length));
    return new Set([...keys, ...sample]);
  }

  sync() {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const wanted = this.wanted();
    for (const key of this.subscribed) {
      if (!wanted.has(key)) {
        this.socket.send(subscription(this.approval, "2", key));
        this.subscribed.delete(key);
        this.armed.delete(key);
      }
    }
    for (const key of wanted) {
      if (!this.subscribed.has(key)) {
        this.socket.send(subscription(this.approval, "1", key));
        this.subscribed.add(key);
        if (Date.now() < Date.parse(this.session.open)) this.armed.add(key);
      }
    }
  }

  connect() {
    this.subscribed.clear();
    this.armed.clear();             // trades may have been missed: only a new pre-open subscription counts
    this.link++;
    const socket = new WebSocket(KIS_WS);
    this.socket = socket;
    this.lastMessage = Date.now();
    socket.addEventListener("open", () => this.sync());
    socket.addEventListener("message", event => this.receive(String(event.data)));
    socket.addEventListener("close", () => { if (this.socket === socket) this.socket = null; });
    socket.addEventListener("error", () => {});
  }

  receive(text) {
    this.lastMessage = Date.now();
    if (text[0] === "{") {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message.header?.tr_id === "PINGPONG") this.socket?.send(text);
      else if (message.body?.rt_cd === "0") this.feed.accepted++;
      else if (message.body?.rt_cd) {
        this.feed.refused++;
        warning("KIS subscription refused: " + answerCode(message));
      }
      return;
    }
    const now = Date.now();
    this.feed.frames++;
    for (const tick of parseFrame(text)) {
      this.feed.records++;
      const asset = this.assets.get(tick.key);
      const issues = tickIssues(tick, this.session, now);
      if (SAMPLE_KEYS.includes(tick.key)) {
        this.sample.add(tick, issues, now);
        const name = tick.key.slice(4);
        if (turnoverUse(tick, issues, this.session) === "add" && issues.length) this.preTvol[name] = tick.tvol;
        const tape = addToTape(this.tape[name], tick, issues, this.session, this.preTvol[name]);
        if (tape) this.tape[name] = tape;
      }
      if (!asset) {
        if (!SAMPLE_KEYS.includes(tick.key)) this.feed.unmatched++;
        continue;
      }
      this.stats.add(tick, issues, now);
      if (tick.xymd !== compactDate(this.session.date)) continue;
      this.counts.ticks++;
      const use = turnoverUse(tick, issues, this.session);
      const tracker = this.trackers.get(asset.id);
      const unstarted = tracker && !tracker.seenRegular;
      // A pre-market-coded record stamped just after the open that continues the cumulative volume hides no trade:
      // it moves the pre-market baseline instead of breaking the proof of the first regular trade.
      const straggler = use === "gap" && issues.length === 1 && issues[0] === "not_regular" && tick.mtyp === PRE_MARKET
        && this.armed.has(tick.key) && tickTime(tick) < Date.parse(this.session.open) + OPENING_MS
        && Boolean(tracker?.straggler(tick));
      if (use === "add") {
        tracker?.update(tick);
        this.mark(asset.id, tickTime(tick));
      } else if (use === "gap" && !straggler) tracker?.gap();
      // The first record inside regular hours decides whether this is the opening trade: later ones never are.
      const inHours = tickTime(tick) >= Date.parse(this.session.open);
      const first = !this.opened.has(asset.id) && !straggler && (use === "gap" || (use === "add" && inHours));
      if (first) {
        this.opened.add(asset.id);
        const judged = use === "gap" ? (tick.mtyp === PRE_MARKET ? "pre_market_code" : "rejected")
          : !this.armed.has(tick.key) ? "late_subscription" : !(unstarted && tracker.sumValid) ? "unproven_volume"
          : tracker.stragglerLow === null ? "proven" : "proven_after_pre_market_code";
        this.openings[judged] = (this.openings[judged] ?? 0) + 1;
      }
      if (issues.length) continue;
      this.counts.valid++;
      this.cover(asset.id, now);
      const at = tickTime(tick);
      if (!(this.latest.get(asset.id)?.at > at)) this.latest.set(asset.id, { price: tick.last, at });
      if (this.done.has(asset.id) || this.blocked.has(asset.id) || this.pending.has(asset.id)) continue;
      if (splitSuspect(tick.last, asset.previousClose)) {
        this.blocked.add(asset.id);
        continue;
      }
      // Gap up: subscribed before the open, the cumulative volume proves this is the first regular trade, the
      // previous session closed below the pivot and this trade is at or above it.
      const close = previousSessionClose(asset, this.session);
      if (first && unstarted && tracker.sumValid && this.armed.has(tick.key) && close !== null && close < asset.pivot
          && tick.last >= asset.pivot && (tracker.stragglerLow === null || tracker.stragglerLow >= asset.pivot)) {
        this.gaps.set(asset.id, at + OPENING_MS);
        this.outcomes.set(asset.id + ":gap", "unsent");
      }
      const gap = tick.last >= asset.pivot && now < this.gaps.get(asset.id);
      if (gap || inBand(tick.last, asset.pivot)) {
        this.alert(asset, tick, now, gap ? "gap" : "near").catch(() => warning("An alert could not be completed."));
      }
    }
  }

  // Where the quiet time of an asset (or of the whole list) is counted from.
  quietFrom(since) {
    return Math.max(since, this.started ?? 0, Date.parse(this.session.open));
  }

  cover(id, now) {
    this.lastValid = now;
    const seen = this.coverage.get(id);
    if (!seen) return;
    if (now - this.quietFrom(seen.last || seen.since) > STALL_MS) seen.hole = true;
    seen.last = now;
  }

  // No watched asset at all has had a valid trade for STALL_MS up to `end`. One quiet or halted asset among
  // others that trade never counts.
  silent(end) {
    return this.assets.size > 0 && end - this.quietFrom(Math.max(this.lastValid, this.watchingSince)) > STALL_MS;
  }

  // Watched assets whose valid trades never left a stretch longer than STALL_MS; the others are unconfirmed
  // (quiet, halted, not subscribed: the feed does not tell which).
  coverageSummary(now = Date.now()) {
    const end = Math.min(now, Date.parse(this.session.close));
    const watched = [...this.assets.values()];
    const confirmed = watched.filter(({ id }) => {
      const seen = this.coverage.get(id);
      return seen?.last > 0 && !seen.hole && end - seen.last <= STALL_MS;
    }).length;
    return { confirmed, unconfirmed: watched.length - confirmed };
  }

  // Keeps the cumulative volume by the elapsed minute of the trade, however late in the grace time it arrives.
  mark(id, at) {
    const index = minuteIndex(this.session, at), tracker = this.trackers.get(id);
    if (index === null || !tracker?.seenRegular) return;
    if (Date.now() >= Date.parse(this.session.open) + (index + 1) * 60_000 + SAMPLE_GRACE_MS) return;
    const marks = this.marks.get(id) ?? [];
    this.marks.set(id, marks);
    // After a trade of a later minute the running total no longer describes this one.
    if (index < marks.length - 1) marks[index] = { incomplete: true };
    else if (!(marks[index]?.tvol > tracker.tvol)) {
      marks[index] = { current: tracker.current(), shares: tracker.shares(), tvol: tracker.tvol, at, link: this.link };
    }
  }

  // The volume at the close of elapsed minute index + 1, for today's message and the stored history alike:
  // null before its grace time has passed, without a trade in its last two minutes, or when the connection
  // was replaced or not heard from since the close.
  minuteSample(id, index, now) {
    const end = Date.parse(this.session.open) + (index + 1) * 60_000;
    if (now < end + SAMPLE_GRACE_MS || this.lastMessage < end) return null;
    const mark = this.marks.get(id)?.slice(0, index + 1).findLast(Boolean);
    return mark?.current && mark.link === this.link && end - mark.at <= SILENCE_MS ? mark : null;
  }

  // An update compares its checkpoint minute. A first alert shows the volume up to now, and compares the same
  // time of earlier days only at the last closed minute.
  message(asset, price, at, now, extra) {
    const update = extra.kind === "update";
    const tracker = this.trackers.get(asset.id);
    const minutes = update ? extra.minutes
      : Math.floor((now - SAMPLE_GRACE_MS - Date.parse(this.session.open)) / 60_000);
    const closed = minutes >= 1 ? this.minuteSample(asset.id, minutes - 1, now) : null;
    const compare = (volume, index) => turnoverComparisons({ current: volume?.current, shares: volume?.shares ?? null,
      index, session: this.session, history: this.history.get(asset.id) });
    let turnover = compare(closed, minutes - 1);
    if (!update) {
      const sameTime = turnover.sameTime && { ...turnover.sameTime, minutes };
      turnover = { ...compare({ current: tracker?.current(), shares: tracker?.shares() }, null), sameTime };
    }
    // Read from memory only: a message never waits for a minute-bar request.
    const bars = this.volume?.compare(asset.id, update ? extra.minutes : this.volume.closed(now));
    if (bars) turnover = { ...turnover, bars };
    return formatAlert({ symbol: asset.symbol, price, pivot: asset.pivot, atr: asset.atr, turnover, at,
      chartUrl: chartLink(env.RADAR_SITE_URL, asset.id), ...extra });
  }

  async alert(asset, tick, now, kind = "near") {
    this.pending.add(asset.id);
    const open = Date.parse(this.session.open), at = tickTime(tick);
    const atOpen = this.armed.has(tick.key) && at < open + OPENING_MS && now < open + OPENING_MS;
    const key = alertKey(asset.id, this.session.date);
    try {
      const { claimed } = await this.call("POST", "claim", { key });
      if (!claimed) {
        this.done.add(asset.id);
        return;
      }
      const until = kind === "gap" ? this.gaps.get(asset.id) : Date.parse(this.session.close);
      const version = pivotVersion(asset);
      let sentAsset = asset, composed = false;
      const compose = async () => {
        const current = await this.confirmed(asset.id, version).catch(() => null);
        const trade = current && this.currentTrade(asset.id, until);
        if (!trade || !(kind === "gap" ? trade.price >= current.pivot : inBand(trade.price, current.pivot))) return null;
        sentAsset = current;
        composed = true;
        return this.message(current, trade.price, trade.at, Date.now(),
          kind === "gap" ? { kind, minutes: Math.floor((trade.at - open) / 60_000) } : { kind });
      };
      if (await this.send(compose, until)) {
        this.done.add(asset.id);
        this.counts.sent++;
        this.outcomes.set(asset.id + ":" + kind, "sent");
        await this.call("POST", "sent", { key }).catch(() => warning("An alert was sent but not marked."));
        if (atOpen) await this.followFrom(sentAsset);
      } else {
        this.outcomes.set(asset.id + ":" + kind, composed ? "failed" : "withdrawn");
        await this.call("POST", "release", { key }).catch(() => {});
        warning("An alert was not sent; the next valid trade that still qualifies retries it.");
      }
    } finally {
      this.pending.delete(asset.id);
    }
  }

  async followFrom(asset) {
    this.follow.set(asset.id, { version: pivotVersion(asset), done: new Set() });
    const key = openingKey(asset, this.session.date);
    try {
      if ((await this.call("POST", "claim", { key })).claimed) await this.call("POST", "sent", { key });
    } catch {
      warning("An alert at the open was not marked; a restart would not continue its updates.");
    }
  }

  // Assets whose minute bars can be needed soon: those owed a volume update first, then those near their pivot.
  barFocus(now = Date.now()) {
    const open = Date.parse(this.session.open), last = FOLLOW_UP_MINUTES.at(-1);
    const updating = now < open + last * 60_000 + CHECKPOINT_WINDOW_MS
      ? [...this.follow].filter(([, state]) => !state.done.has(last)).map(([id]) => id) : [];
    const near = [...this.assets.values()].filter(asset => {
      const price = this.latest.get(asset.id)?.price;
      return !this.done.has(asset.id) && price >= asset.pivot * BAR_NEAR && price <= asset.pivot * BAR_ABOVE;
    }).sort((left, right) => this.latest.get(right.id).price / right.pivot - this.latest.get(left.id).price / left.pivot);
    return [...new Set([...updating, ...near.map(asset => asset.id)])];
  }

  // Volume updates 5, 15, 30 and 60 minutes after the open, once the checkpoint minute's sample is complete
  // (SAMPLE_GRACE_MS later). Each is decided once, on a trade no older than
  // 30 seconds, after re-reading the confirmed pivots; a missed or out-of-band one is never sent later.
  async followUps() {
    const open = Date.parse(this.session.open), close = Date.parse(this.session.close);
    const minutes = FOLLOW_UP_MINUTES.find(value => {
      const since = Date.now() - open - value * 60_000;
      return since >= SAMPLE_GRACE_MS && since < CHECKPOINT_WINDOW_MS;
    });
    if (!minutes || Date.now() >= close || ![...this.follow.values()].some(state => !state.done.has(minutes))) return;
    const until = Math.min(open + minutes * 60_000 + CHECKPOINT_WINDOW_MS, close);
    if (this.checkpoint !== minutes) {
      await this.refresh();
      this.checkpoint = minutes;
    }
    const assets = new Map([...this.assets.values()].map(asset => [asset.id, asset]));
    await Promise.all([...this.follow].map(async ([id, state]) => {
      const asset = assets.get(id), trade = this.latest.get(id), now = Date.now();
      if (state.done.has(minutes) || !asset || this.blocked.has(id) || now >= until) return;
      const result = id + ":" + minutes;
      if (!trade || now - trade.at > MAX_TICK_AGE_MS) {                 // wait for a current price
        if (!this.outcomes.has(result)) this.outcomes.set(result, "no_quote");
        return;
      }
      state.done.add(minutes);
      const key = followKey(id, this.session.date, minutes);
      // A skipped checkpoint keeps its unsent claim, which outlives the window: no later run can send it.
      let skipped = !inFollowBand(trade.price, asset.pivot);
      let history = false;
      if (skipped) this.outcomes.set(result, "price_out");
      try {
        if (!(await this.call("POST", "claim", { key })).claimed || skipped) return;
        const compose = async () => {
          const current = await this.confirmed(id, state.version).catch(() => null);
          const latest = current && this.currentTrade(id, until);
          if (!latest) return null;
          skipped = !inFollowBand(latest.price, current.pivot);
          if (skipped) return null;
          const text = this.message(current, latest.price, latest.at, Date.now(), { kind: "update", minutes });
          history = /(50일|최근 \d+일) (같은 시점|하루 평균)/.test(text);
          return text;
        };
        if (await this.send(compose, until)) {
          this.counts.sent++;
          this.outcomes.set(result, history ? "sent" : "sent_history_short");
          await this.call("POST", "sent", { key }).catch(() => warning("An update was sent but not marked."));
          return;
        }
        this.outcomes.set(result, skipped ? "price_out" : "failed");
        if (skipped) return;
        await this.call("POST", "release", { key });
        warning("An update was not sent; it is retried while its time and price still hold.");
      } catch {
        warning("A volume update could not be completed.");
        if (!skipped) this.outcomes.set(result, "failed");
        if (skipped) return;
      }
      state.done.delete(minutes);
      this.checkpoint = null;
    }));
  }

  async noticeOnce(key, text) {
    const { claimed } = await this.call("POST", "claim", { key });
    if (!claimed) return;
    if (await this.send(text)) await this.call("POST", "sent", { key });
    else await this.call("POST", "release", { key });
  }

  // Stores each closed minute once, from the same samples the messages use.
  record(now) {
    const open = Date.parse(this.session.open);
    for (; this.nextMinute < sessionMinutes(this.session); this.nextMinute++) {
      const end = open + (this.nextMinute + 1) * 60_000;
      // Waits to hear from the connection again: silence alone must not pass as a quiet minute.
      if (now < end + SAMPLE_GRACE_MS || this.lastMessage < end) return;
      for (const asset of this.assets.values()) {
        const sample = this.minuteSample(asset.id, this.nextMinute, now);
        const day = this.minutes.get(asset.id);
        if (!sample || !day || day.frozen) continue;
        day.values[this.nextMinute] = sample.current.usd;
        day.source = worseSource(day.source, sample.current.source);
        day.dirty = true;
      }
    }
  }

  async save() {
    for (const asset of this.assets.values()) {
      const day = this.minutes.get(asset.id);
      if (!day?.dirty || !day.source) continue;
      const tracker = this.trackers.get(asset.id);
      await this.call("PUT", "turnover", { asset_id: asset.id, us_date: this.session.date, source: day.source,
        complete: !tracker?.base?.partial && day.values.every(value => value !== null), minutes: day.values,
        base: tracker?.base ? { ...tracker.base, sample: SAMPLE_RULE } : null })
        .then(() => { day.dirty = false; }, () => warning("Turnover progress could not be saved."));
    }
  }

  // At least half of the regular-session records of the watched assets passed every check.
  reliable() {
    const regular = this.stats.summary().regular;
    return Boolean(regular) && regular.valid * 2 >= regular.records;
  }

  // Counts of gap alerts, first proximity alerts and each volume checkpoint by how they ended, this run only.
  alertSummary() {
    const summary = {};
    for (const [key, outcome] of this.outcomes) {
      const group = summary[key.slice(key.lastIndexOf(":") + 1)] ??= {};
      group[outcome] = (group[outcome] ?? 0) + 1;
    }
    return summary;
  }

  // failed: monitoring was owed and did not happen. partial: only part of the session, or an interruption.
  // no_targets: nothing to watch. complete: one run from before the open to the close without interruption.
  outcome(now = Date.now()) {
    const open = Date.parse(this.session.open), close = Date.parse(this.session.close);
    if (this.started === null) return { status: "failed", reasons: ["not_started"] };
    if (!this.maxWatched) return { status: "no_targets", reasons: [] };
    const regular = Math.min(now, close) - Math.max(this.started, open);
    if (this.stalled) return { status: "failed", reasons: ["no_reception"] };
    if (regular >= SILENCE_MS && !this.stats.summary().regular?.valid) {
      return { status: "failed", reasons: [this.feed.accepted ? "no_reception" : "no_subscription"] };
    }
    if (this.silent(Math.min(now, close))) return { status: "failed", reasons: ["no_reception"] };
    const reasons = [];
    if (!this.connectedBeforeOpen) reasons.push("started_after_open");
    if (now < close) reasons.push("ended_before_close");
    if (this.startFailures) reasons.push("start_retries");
    if (this.counts.reconnects) reasons.push("reconnected");
    if (this.feed.refused) reasons.push("subscriptions_refused");
    if (this.coverageSummary(now).unconfirmed) reasons.push("assets_unconfirmed");
    return { status: reasons.length ? "partial" : "complete", reasons };
  }

  report() {
    return "Reception " + JSON.stringify({ kst: new Date(Date.now() + 9 * 3_600_000).toISOString().slice(11, 19),
      minuteBars: this.volume?.summary() ?? { enabled: false, reason: "KIS_TOKEN_STORE_CONFIG not set" },
      ...this.feed, openings: this.openings, coverage: this.coverageSummary(), alerts: this.alertSummary(), watched: this.stats.summary(), sample: this.sample.summary(),
      tape: Object.fromEntries(Object.entries(this.tape).map(([name, tape]) => [name, tapeReport(tape, this.session)])) });
  }

  async run(deadline) {
    // Start-up retries with backoff, up to START_LIMIT_MS; then this run fails and a new runner takes over.
    const limit = Math.min(deadline, Date.now() + START_LIMIT_MS);
    for (let wait = 10_000; ; wait = Math.min(wait * 2, 120_000)) {
      try {
        this.approval ??= await approvalKey();
        await this.refresh();
        break;
      } catch (error) {
        this.startFailures++;
        this.startCause = failure(failedStep(error, "watch list start-up"));
        warning("Start-up failed (attempt " + this.startFailures + "): " + this.startCause);
        if (Date.now() + wait >= limit) return;
        await sleep(wait);
      }
    }
    this.started = Date.now();
    this.connect();
    const reportFrom = Math.max(Date.now(), Date.parse(this.session.open));
    const reports = REPORT_MINUTES.map(minutes => reportFrom + minutes * 60_000);
    let nextRefresh = Date.now() + REFRESH_MS, nextSave = Date.now() + SAVE_MS, backoff = 5000;
    let updating = false;
    while (Date.now() < deadline) {
      await sleep(1000);
      const now = Date.now();
      this.record(now);
      this.volume?.focus(this.barFocus(now));
      this.volume?.pump().catch(() => warning("Minute-bar volume could not be updated."));
      if (now < Date.parse(this.session.close) && this.silent(now)) {
        this.stalled = true;
        break;
      }
      // Not awaited: a slow send must not stop the minute records.
      if (!updating) {
        updating = true;
        this.followUps().catch(() => warning("Volume updates could not be checked."))
          .finally(() => { updating = false; });
      }
      if (reports.length && now >= reports[0]) {
        reports.shift();
        notice(this.report());
      }
      if (!this.socket || now - this.lastMessage > SILENCE_MS) {
        this.socket?.close();
        this.socket = null;
        this.counts.reconnects++;
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
        this.connect();
      } else if (this.socket.readyState === WebSocket.OPEN) backoff = 5000;
      if (now >= nextRefresh || this.proofDue(now)) {
        nextRefresh = now + REFRESH_MS;
        await this.refresh().catch(error => {
          for (const proof of this.proofs.values()) if (now >= proof.due) proof.due = now + 5000;
          warning("The watch list could not be refreshed; the previous list stays. " + failure(error));
        });
      }
      if (now >= nextSave) {
        nextSave = now + SAVE_MS;
        await this.save();
      }
    }
    this.record(Date.now());
    await this.save();
    this.socket?.close();
  }
}

// The queued or next dispatched run continues the watch when this one stops before the close.
async function requestContinuation() {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, "continue=true\n");
}

async function watch(sessionPath) {
  const session = JSON.parse(await readFile(sessionPath, "utf8"));
  const started = Date.now();
  if (!session.open) return notice("No US regular session today (" + session.date + ").");
  const close = Date.parse(session.close);
  if (started >= close) return notice("The US regular session has already closed.");
  const missing = ["KIS_APP_KEY", "KIS_APP_SECRET", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "RADAR_SITE_URL",
    "RADAR_SITE_SERVICE_TOKEN", "RADAR_INGEST_SECRET"].filter(name => !env[name]);
  if (missing.length) {
    console.log("::error::Pivot alerts are not running; missing settings: " + missing.join(", "));
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, "retry=false\n");   // another runner cannot help
    process.exitCode = 1;
    return;
  }
  const deadline = Math.min(close + 60_000, started + MAX_RUN_MS);
  const call = site();
  const watcher = new Watcher(session, call);
  // Volume comparisons need the shared token store; without it alerts are sent as before.
  if (env.KIS_TOKEN_STORE_CONFIG) {
    watcher.volume = new MinuteVolume({ session, call, warn: warning,
      fetchPage: minuteBarReader({ appKey: env.KIS_APP_KEY, appSecret: env.KIS_APP_SECRET }) });
  }
  console.log("Minute-bar comparisons: " + (watcher.volume ? "enabled (KIS_TOKEN_STORE_CONFIG set)"
    : "disabled (KIS_TOKEN_STORE_CONFIG not set)"));
  await watcher.noticeOnce("notice:connected:v1", "[GSR 피벗 알림] 연결 확인: 미국 정규장 피벗 임박 알림이 이 채팅으로 발송됩니다.")
    .catch(error => warning("The connection message could not be sent yet. " + failure(error)));
  const preOpen = Date.parse(session.open) - PRE_OPEN_MS;
  if (preOpen >= deadline) {
    await sleep(deadline - Date.now());
    notice("Waited for the session; the next run continues.");
    return requestContinuation();
  }
  await sleep(preOpen - Date.now());
  watcher.connectedBeforeOpen = Date.now() < Date.parse(session.open);
  await watcher.run(deadline);
  const { watched, omitted, excluded, ticks, valid, sent, reconnects } = watcher.counts;
  const closed = Date.now() >= close;
  notice(watcher.report());
  if (!watcher.reliable()) warning("US real-time reception is not verified: most regular-session records were rejected or none arrived.");
  notice(`Session ${session.date}: watched ${watched}, over limit ${omitted}, excluded ${excluded}, `
    + `trades ${ticks} (valid ${valid}), alerts ${sent}, reconnects ${reconnects}, `
    + (closed ? "session closed." : "the next run continues."));
  const { status, reasons } = watcher.outcome();
  const line = "Watch outcome: " + status + (reasons.length ? " (" + reasons.join(", ") + ")" : "")
    + (watcher.startCause ? "; last start-up failure " + watcher.startCause : "");
  if (status === "failed") {
    console.log("::error::" + line);          // errors keep their own annotation limit, past the warnings
    process.exitCode = 1;
  } else notice(line);
  if (!closed) await requestContinuation();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, argument] = process.argv.slice(2);
  try {
    if (mode === "check") await check(argument);
    else if (mode === "open") {
      // Exit status 0 while today's regular session has more than a minute left.
      const session = JSON.parse(await readFile(argument, "utf8"));
      process.exitCode = session.open && Date.now() < Date.parse(session.close) - 60_000 ? 0 : 1;
    }
    else if (mode === "watch") await watch(argument);
    else throw new Error("Usage: us-pivot-alerts.mjs watch|open <session.json> | check");
  } catch (error) {
    console.log("::error::" + String(error.message).replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, "bot***"));
    process.exitCode = 1;
  }
}
