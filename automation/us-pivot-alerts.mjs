// US pivot-proximity Telegram alerts during the regular session (docs/us-pivot-alerts.md).
//   node automation/us-pivot-alerts.mjs watch <session.json>   unattended watcher (GitHub Actions)
//   node automation/us-pivot-alerts.mjs check                  KIS real-time and Telegram connection check
// Logs carry counts only: the repository and its Actions logs are public.
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  SUBSCRIPTION_LIMIT, TurnoverTracker, alertKey, chartLink, compactDate, formatAlert, inBand, minuteIndex,
  parseFrame, selectWatch, sessionMinutes, splitSuspect, tickTime, trKey, turnoverComparisons, validTick, worseSource,
} from "./pivot-alerts-core.mjs";

const KIS_REST = "https://openapi.koreainvestment.com:9443";
const KIS_WS = "ws://ops.koreainvestment.com:21000/tryitout/HDFSCNT0";
const MAX_RUN_MS = 345 * 60_000;          // under the 360-minute job limit; the next queued run continues
const PRE_OPEN_MS = 30 * 60_000;
const REFRESH_MS = 2 * 60_000;
const SAVE_MS = 5 * 60_000;
const SILENCE_MS = 120_000;
const env = process.env;
const notice = text => console.log("::notice::" + text);
const warning = text => console.log("::warning::" + text);
const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

async function approvalKey() {
  const response = await fetch(KIS_REST + "/oauth2/Approval", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: env.KIS_APP_KEY, secretkey: env.KIS_APP_SECRET }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.approval_key !== "string" || !body.approval_key) {
    throw new Error("KIS real-time approval failed (HTTP " + response.status + ")");
  }
  return body.approval_key;
}

function subscription(key, type, symbolKey) {
  return JSON.stringify({ header: { approval_key: key, custtype: "P", tr_type: type, "content-type": "utf-8" },
    body: { input: { tr_id: "HDFSCNT0", tr_key: symbolKey } } });
}

async function telegram(method, payload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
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

const sendText = text => telegram("sendMessage", { chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "HTML",
  disable_web_page_preview: true });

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
        if (response.status < 500 || attempt >= 2) throw new Error("Site request " + path.split("?")[0] + " failed: " + response.status);
      } catch (error) {
        if (attempt >= 2 || /failed: 4/.test(error.message)) throw error;
      }
      await sleep(3000 * (attempt + 1));
    }
  };
}

// Connection check without sending a message: KIS real-time subscription answer and the bot's access to the chat.
async function check() {
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET) warning("KIS credentials are not available to this run.");
  else {
    const key = await approvalKey();
    const answer = await new Promise(resolve => {
      const socket = new WebSocket(KIS_WS);
      const timer = setTimeout(() => { socket.close(); resolve("timeout"); }, 20_000);
      socket.addEventListener("open", () => socket.send(subscription(key, "1", "DNASAAPL")));
      socket.addEventListener("message", event => {
        const text = String(event.data);
        if (text[0] === "{") {
          const message = JSON.parse(text);
          if (message.header?.tr_id === "PINGPONG") return socket.send(text);
          clearTimeout(timer);
          socket.send(subscription(key, "2", "DNASAAPL"));
          setTimeout(() => socket.close(), 500);
          resolve((message.body?.rt_cd === "0" ? "ok " : "refused ") + (message.body?.msg1 ?? "").trim());
        }
      });
      socket.addEventListener("error", () => { clearTimeout(timer); resolve("socket error"); });
    });
    (answer.startsWith("ok") ? notice : warning)("KIS US real-time subscription: " + answer);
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
    this.minutes = new Map();       // asset id -> { values, source }
    this.history = new Map();       // asset id -> stored previous days
    this.done = new Set();          // asset ids alerted (or claimed elsewhere) today
    this.blocked = new Set();       // asset ids on another price basis today
    this.pending = new Set();
    this.subscribed = new Set();
    this.counts = { ticks: 0, valid: 0, sent: 0, omitted: 0, excluded: 0, watched: 0, reconnects: 0 };
    this.connectedBeforeOpen = Date.now() < Date.parse(session.open);
    this.socket = null;
    this.lastMessage = Date.now();
  }

  async refresh() {
    const { assets } = await this.call("GET", "watch");
    const { watch, omitted, excluded } = selectWatch(assets, this.session);
    const next = new Map(watch.map(asset => [trKey(asset.exchange, asset.symbol), asset]));
    const fresh = watch.filter(asset => !this.history.has(asset.id));
    if (fresh.length) await this.loadTurnover(fresh);
    this.assets = next;
    Object.assign(this.counts, { watched: watch.length, omitted: omitted.length, excluded: excluded.length });
    if (omitted.length) await this.noticeOnce("notice:omitted:" + this.session.date,
      "[GSR 피벗 알림] 실시간 구독 한도(" + SUBSCRIPTION_LIMIT + "종목) 초과로 오늘 감시하지 못하는 종목: "
        + omitted.map(asset => asset.symbol).join(", "));
    this.sync();
  }

  async loadTurnover(assets) {
    const from = this.session.previous.at(-1)?.date ?? this.session.date;
    for (let index = 0; index < assets.length; index += 50) {
      const chunk = assets.slice(index, index + 50);
      const days = await this.call("GET", "turnover?ids=" + chunk.map(asset => encodeURIComponent(asset.id)).join(",") + "&from=" + from);
      for (const asset of chunk) {
        const own = days.filter(day => day.asset_id === asset.id);
        const today = own.find(day => day.us_date === this.session.date);
        this.history.set(asset.id, own.filter(day => day.us_date < this.session.date));
        if (!this.trackers.has(asset.id)) {
          this.trackers.set(asset.id, new TurnoverTracker({ connectedBeforeOpen: this.connectedBeforeOpen, saved: today }));
          const length = sessionMinutes(this.session);
          const values = today?.minutes?.length === length ? today.minutes : Array(length).fill(null);
          this.minutes.set(asset.id, { values, source: today?.source ?? null, dirty: false });
        }
      }
    }
  }

  sync() {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    for (const key of this.subscribed) {
      if (!this.assets.has(key)) {
        this.socket.send(subscription(this.approval, "2", key));
        this.subscribed.delete(key);
      }
    }
    for (const key of this.assets.keys()) {
      if (!this.subscribed.has(key)) {
        this.socket.send(subscription(this.approval, "1", key));
        this.subscribed.add(key);
      }
    }
  }

  connect() {
    this.subscribed.clear();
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
      else if (message.body?.rt_cd && message.body.rt_cd !== "0") warning("KIS subscription answer: " + String(message.body.msg1 ?? "").trim());
      return;
    }
    const now = Date.now();
    for (const tick of parseFrame(text)) {
      const asset = this.assets.get(tick.key);
      if (!asset || tick.xymd !== compactDate(this.session.date)) continue;
      this.counts.ticks++;
      this.trackers.get(asset.id)?.update(tick);
      if (!validTick(tick, this.session, now)) continue;
      this.counts.valid++;
      if (this.done.has(asset.id) || this.blocked.has(asset.id) || this.pending.has(asset.id)) continue;
      if (splitSuspect(tick.last, asset.previousClose)) {
        this.blocked.add(asset.id);
        continue;
      }
      if (inBand(tick.last, asset.pivot)) this.alert(asset, tick, now).catch(() => warning("An alert could not be completed."));
    }
  }

  async alert(asset, tick, now) {
    this.pending.add(asset.id);
    const key = alertKey(asset.id, this.session.date);
    try {
      const { claimed } = await this.call("POST", "claim", { key });
      if (!claimed) {
        this.done.add(asset.id);
        return;
      }
      const tracker = this.trackers.get(asset.id);
      const turnover = turnoverComparisons({ current: tracker?.current(), index: minuteIndex(this.session, now),
        session: this.session, history: this.history.get(asset.id), bars: asset.bars });
      const text = formatAlert({ symbol: asset.symbol, price: tick.last, pivot: asset.pivot, atr: asset.atr, turnover,
        at: tickTime(tick), chartUrl: chartLink(env.RADAR_SITE_URL, asset.id) });
      if (await this.send(text)) {
        this.done.add(asset.id);
        this.counts.sent++;
        await this.call("POST", "sent", { key }).catch(() => warning("An alert was sent but not marked."));
      } else {
        await this.call("POST", "release", { key }).catch(() => {});
        warning("Telegram did not accept an alert; the next valid trade in the band retries it.");
      }
    } finally {
      this.pending.delete(asset.id);
    }
  }

  async noticeOnce(key, text) {
    const { claimed } = await this.call("POST", "claim", { key });
    if (!claimed) return;
    if (await this.send(text)) await this.call("POST", "sent", { key });
    else await this.call("POST", "release", { key });
  }

  record(now) {
    const index = minuteIndex(this.session, now);
    if (index === null) return;
    for (const asset of this.assets.values()) {
      const value = this.trackers.get(asset.id)?.current();
      const day = this.minutes.get(asset.id);
      if (!value || !day) continue;
      day.values[index] = value.usd;
      day.source = worseSource(day.source, value.source);
      day.dirty = true;
    }
  }

  async save() {
    for (const asset of this.assets.values()) {
      const day = this.minutes.get(asset.id);
      if (!day?.dirty || !day.source) continue;
      const tracker = this.trackers.get(asset.id);
      await this.call("PUT", "turnover", { asset_id: asset.id, us_date: this.session.date, source: day.source,
        complete: day.values.every(value => value !== null), minutes: day.values, base: tracker?.base ?? null })
        .then(() => { day.dirty = false; }, () => warning("Turnover progress could not be saved."));
    }
  }

  async run(deadline) {
    // Start-up retries until the deadline: a passing KIS or Site failure must not end the day's watch.
    for (let wait = 10_000; ; wait = Math.min(wait * 2, 120_000)) {
      try {
        this.approval = await approvalKey();
        await this.refresh();
        break;
      } catch (error) {
        warning("Start-up failed, retrying: " + error.message);
        if (Date.now() + wait >= deadline) return;
        await sleep(wait);
      }
    }
    this.connect();
    let nextRefresh = Date.now() + REFRESH_MS, nextSave = Date.now() + SAVE_MS, backoff = 5000;
    while (Date.now() < deadline) {
      await sleep(1000);
      const now = Date.now();
      this.record(now);
      if (!this.socket || now - this.lastMessage > SILENCE_MS) {
        this.socket?.close();
        this.socket = null;
        this.counts.reconnects++;
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
        this.connect();
      } else if (this.socket.readyState === WebSocket.OPEN) backoff = 5000;
      if (now >= nextRefresh) {
        nextRefresh = now + REFRESH_MS;
        await this.refresh().catch(() => warning("The watch list could not be refreshed; the previous list stays."));
      }
      if (now >= nextSave) {
        nextSave = now + SAVE_MS;
        await this.save();
      }
    }
    this.record(Math.min(Date.now(), Date.parse(this.session.close) - 1));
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
  if (missing.length) return warning("Pivot alerts are not running; missing settings: " + missing.join(", "));
  const deadline = Math.min(close + 60_000, started + MAX_RUN_MS);
  const call = site();
  const watcher = new Watcher(session, call);
  await watcher.noticeOnce("notice:connected:v1", "[GSR 피벗 알림] 연결 확인: 미국 정규장 피벗 임박 알림이 이 채팅으로 발송됩니다.")
    .catch(() => warning("The connection message could not be sent yet."));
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
  notice(`Session ${session.date}: watched ${watched}, over limit ${omitted}, excluded ${excluded}, `
    + `trades ${ticks} (valid ${valid}), alerts ${sent}, reconnects ${reconnects}, `
    + (closed ? "session closed." : "the next run continues."));
  if (!closed) await requestContinuation();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, argument] = process.argv.slice(2);
  try {
    if (mode === "check") await check();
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
