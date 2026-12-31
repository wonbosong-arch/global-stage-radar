// KIS read access for the minute-bar volume comparisons. The REST token is the one the collections share
// (kis_rest_token.py); this process only reads it, never issues, refreshes or stores one, and never logs it.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const REST = "https://openapi.koreainvestment.com:9443";
const PATH = "/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice";
const TOKEN_SCRIPT = fileURLToPath(new URL("../kis_rest_token.py", import.meta.url));
const REJECTED = new Set(["EGW00121", "EGW00123"]);
const TOKEN_RETRY_MS = 10 * 60_000;
const RATE_LIMITED = "EGW00201";

// Exit codes of kis_rest_token.py. Only these names reach the public log.
const TOKEN_FAILURES = { 10: "not_configured", 11: "invalid_config", 12: "store_unavailable", 13: "no_token",
  14: "expired", 15: "rejected" };

const unavailable = reason => Object.assign(new Error("shared KIS token unavailable"), { unavailable: true, reason });

export function sharedToken() {
  return new Promise((resolve, reject) => {
    execFile("python3", [TOKEN_SCRIPT], { timeout: 90_000 }, (error, stdout) => {
      const token = stdout.trim();
      if (error || !token) reject(unavailable(TOKEN_FAILURES[error?.code] ?? "reader_failed"));
      else resolve(token);
    });
  });
}

export function minuteBarReader({ appKey, appSecret, token = sharedToken }) {
  let held = null, retryAt = 0, reason = "reader_failed";
  return async ({ exchange, symbol, key }) => {
    if (!held) {
      if (Date.now() < retryAt) throw unavailable(reason);
      retryAt = Date.now() + TOKEN_RETRY_MS;
      try {
        held = await token();
      } catch (error) {
        reason = error?.reason ?? "reader_failed";
        throw error;
      }
    }
    const query = new URLSearchParams({ AUTH: "", EXCD: exchange, SYMB: symbol, NMIN: "1", PINC: "1",
      NEXT: key ? "1" : "", NREC: "120", FILL: "", KEYB: key });
    const response = await fetch(REST + PATH + "?" + query, {
      headers: { authorization: "Bearer " + held, appkey: appKey, appsecret: appSecret, tr_id: "HHDFS76950200",
        custtype: "P", ...(key ? { tr_cont: "N" } : {}) },
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json().catch(() => ({}));
    // A rejected token is left to the collections' shared refresh; it is read again later.
    if (REJECTED.has(body.msg_cd)) {
      held = null;
      reason = "rejected_by_kis";
    }
    if (response.status === 429 || body.msg_cd === RATE_LIMITED) {
      throw Object.assign(new Error("minute bars rate limited"), { rateLimited: true });
    }
    if (!response.ok || body.rt_cd !== "0" || !Array.isArray(body.output2)) throw new Error("minute bars unavailable");
    return body.output2;
  };
}
