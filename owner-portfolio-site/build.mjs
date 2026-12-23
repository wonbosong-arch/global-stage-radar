// Builds the private portfolio Site into owner-portfolio-site/dist (manifest, one Worker file, D1 migration).
import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("./", import.meta.url);
const read = file => readFile(new URL("src/" + file, root), "utf8");
const core = await read("portfolio-core.js");
const page = await read("index.html");
const script = core + "\n" + await read("portfolio.js") + "\n" + await read("orders-ui.js") + "\n" + await read("shell.js");
const styles = await read("app.css") + "\n" + await read("portfolio.css");
// PR #438 modules, included as they are; each is wrapped so its names stay private.
const orderModule = async (file, names) => "const { " + names + " } = (() => {\n" + (await readFile(new URL("order-development/" + file, root), "utf8"))
  .replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\nreturn { " + names + " };\n})();";
const broker = [await read("meritz.mjs"), await orderModule("meritz-order-adapter.mjs", "prepareMeritzOrder, prepareMeritzChange, decodeMeritzOrderReply"),
  await orderModule("order-execution-plan.mjs", "equalSlicePlan"), await orderModule("order-submit-service.mjs", "createOrderSubmitService"),
  await read("orders.mjs")].join("\n");
const api = (await read("worker.mjs")).replace('import { page, script, styles } from "./assets.mjs";', "");
const worker = [["page", page], ["script", script], ["styles", styles]].map(([name, value]) => "const " + name + " = " + JSON.stringify(value) + ";").join("\n")
  + "\n" + core.replace('if (typeof module !== "undefined") module.exports = portfolioCore;', "") + "\n" + broker + "\n" + api;
const target = new URL("dist/", root);
await rm(target, { recursive: true, force: true });
await Promise.all([".openai", "server", "drizzle/meta"].map(path => mkdir(new URL(path, target), { recursive: true })));
await Promise.all([
  writeFile(new URL("server/index.js", target), worker),
  copyFile(new URL(".openai/hosting.json", root), new URL(".openai/hosting.json", target)),
  copyFile(new URL("drizzle/0000_owner_portfolio.sql", root), new URL("drizzle/0000_owner_portfolio.sql", target)),
  copyFile(new URL("drizzle/0001_meritz_fx.sql", root), new URL("drizzle/0001_meritz_fx.sql", target)),
  copyFile(new URL("drizzle/0002_meritz_orders.sql", root), new URL("drizzle/0002_meritz_orders.sql", target)),
  copyFile(new URL("drizzle/meta/_journal.json", root), new URL("drizzle/meta/_journal.json", target)),
]);
for (const file of ["dist/server/index.js", "src/portfolio.js", "src/orders-ui.js", "src/shell.js"]) {
  execFileSync(process.execPath, ["--check", fileURLToPath(new URL(file, root))], { stdio: "inherit" });
}
if (/RADAR_WATCHLIST_READ_SECRET|BYPASS_TOKEN|MERITZ_APP_KEY|MERITZ_APP_SECRET|MERITZ_DEVICE_MAC|MERITZ_RELAY_TOKEN|MERITZ_ORDER_TOKEN/.test(script)) throw new Error("credential names in the page script");
