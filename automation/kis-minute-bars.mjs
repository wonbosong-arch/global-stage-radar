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

const unavailable = () => Object.assign(new Error("shared KIS token unavailable"), { unavailable: true });

export function sharedToken() {
  return new Promise((resolve, reject) => {
    execFile("python3", [TOKEN_SCRIPT], { timeout: 90_000 }, (error, stdout) => {
      const token = stdout.trim();
      if (error || !token) reject(unavailable());
      else resolve(token);
    });
  });
}

export function minuteBarReader({ appKey, appSecret, token = sharedToken }) {
  let held = null, retryAt = 0;
  return async ({ exchange, symbol, key }) => {
    if (!held) {
      if (Date.now() < retryAt) throw unavailable();
      retryAt = Date.now() + TOKEN_RETRY_MS;
      held = await token();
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
    if (REJECTED.has(body.msg_cd)) held = null;
    if (response.status === 429 || body.msg_cd === RATE_LIMITED) {
      throw Object.assign(new Error("minute bars rate limited"), { rateLimited: true });
    }
    if (!response.ok || body.rt_cd !== "0" || !Array.isArray(body.output2)) throw new Error("minute bars unavailable");
    return body.output2;
  };
}
