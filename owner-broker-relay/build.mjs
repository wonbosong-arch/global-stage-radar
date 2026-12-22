// Builds the Meritz relay into owner-broker-relay/dist/worker.js (one ES module) and checks its syntax.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("./", import.meta.url);
const read = file => readFile(new URL("src/" + file, root), "utf8");
const source = await read("meritz.mjs") + "\n" + await read("worker.mjs");
if (/\/trading\/v1\/(overseas\/)?orders\/(buy|sell|modify|cancel)|\/forex\/v1\/exchanges"/.test(source)) throw new Error("order or FX route in the relay");
await mkdir(new URL("dist/", root), { recursive: true });
await writeFile(new URL("dist/worker.js", root), source);
execFileSync(process.execPath, ["--check", fileURLToPath(new URL("dist/worker.js", root))], { stdio: "inherit" });
