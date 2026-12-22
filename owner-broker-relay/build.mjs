// Builds the Meritz relay into owner-broker-relay/dist/worker.js (one ES module) and checks its syntax.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("./", import.meta.url);
const read = file => readFile(new URL("src/" + file, root), "utf8");
// PR #438's order adapter is included as is (wrapped so its names stay private).
const adapter = (await readFile(new URL("../owner-portfolio-site/order-development/meritz-order-adapter.mjs", root), "utf8")).replace(/^export /gm, "");
const source = await read("meritz.mjs") + "\nconst { prepareMeritzOrder, prepareMeritzChange } = (() => {\n" + adapter
  + "\nreturn { prepareMeritzOrder, prepareMeritzChange };\n})();\n" + await read("orders.mjs") + "\n" + await read("worker.mjs");
if (/\/forex\/v1\/exchanges"|reserved-orders/.test(source)) throw new Error("FX or reserved-order route in the relay");
if (!source.includes('env.ORDER_MODE === "live"')) throw new Error("order lock missing");
await mkdir(new URL("dist/", root), { recursive: true });
await writeFile(new URL("dist/worker.js", root), source);
execFileSync(process.execPath, ["--check", fileURLToPath(new URL("dist/worker.js", root))], { stdio: "inherit" });
