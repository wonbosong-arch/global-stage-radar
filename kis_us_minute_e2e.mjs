// Temporary (#507): the watcher's minute-bar module on real KIS bars of public samples; memory store, no send.
import { execFileSync } from "node:child_process";
import { MinuteVolume, PACE_MS } from "./automation/pivot-minute-volume.mjs";
import { minuteBarReader } from "./automation/kis-minute-bars.mjs";

const session = JSON.parse(execFileSync("python3", ["automation/us_session.py"], { encoding: "utf8" }));
const rows = [];
const call = async (method, path, body) => {
  if (method === "PUT") { rows.push(body); return {}; }
  return rows.filter(row => path.includes(encodeURIComponent(row.asset_id)));
};
const token = async () => execFileSync("python3", ["-c",
  "import sys; from kis_provider import KISOverseasPrices; sys.stdout.write(KISOverseasPrices()._get_token())"], { encoding: "utf8" });
const fetchPage = minuteBarReader({ appKey: process.env.KIS_APP_KEY, appSecret: process.env.KIS_APP_SECRET, token });
const assets = [["NAS", "AAPL"], ["NAS", "MSFT"], ["NAS", "NVDA"], ["NYS", "JPM"]]
  .map(([exchange, symbol]) => ({ id: "us-research/" + exchange + ":" + symbol, exchange, symbol }));
let warnings = 0;
const run = async () => {
  const volume = new MinuteVolume({ session, call, fetchPage, warn: () => warnings++ });
  volume.track(assets);
  const started = Date.now();
  while (await volume.step() && Date.now() - started < 900_000) await new Promise(resolve => setTimeout(resolve, PACE_MS));
  return { volume, seconds: Math.round((Date.now() - started) / 1000) };
};
const first = await run();
for (const { id, symbol } of assets) {
  const result = first.volume.compare(id, first.volume.closed(Date.now()));
  if (result) delete result.usd;
  console.log(symbol, JSON.stringify(result));
}
console.log("first", first.volume.requests, "requests", first.seconds, "s", rows.length, "days stored, warnings", warnings,
  "largest body", Math.max(0, ...rows.map(row => JSON.stringify(row).length)));
const again = await run();
console.log("second run (history cached)", again.volume.requests, "requests", again.seconds, "s");
