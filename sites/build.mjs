import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("./", import.meta.url);
const files = ["index.html", "app.js", "app.css"];
const names = ["page", "script", "styles"];
const assets = await Promise.all(files.map(file => readFile(new URL("worker/" + file, root), "utf8")));
// The Sites source repository mirrors this directory and carries the shared artwork alongside it.
const standaloneBranding = new URL("briefing_assets/", root);
const branding = existsSync(standaloneBranding) ? standaloneBranding : new URL("../briefing_assets/", root);
const references = [...new Set(assets[2].match(/radar-asset:[A-Za-z-]+\.(?:png|svg)/g))];
const artwork = await Promise.all(references.map(async ref => {
  const filename = ref.slice("radar-asset:".length);
  const type = filename.endsWith(".png") ? "image/png" : "image/svg+xml";
  const bytes = await readFile(new URL(filename, branding));
  return [ref, "data:" + type + ";base64," + bytes.toString("base64")];
}));
for (const [ref, url] of artwork) assets[2] = assets[2].replaceAll(ref, url);
const manifest = JSON.parse(await readFile(new URL(".openai/hosting.json", root), "utf8"));
const api = (await readFile(new URL("worker/api.mjs", root), "utf8"))
  .replace('import { page, script, styles } from "./assets.mjs";', "");
const worker = assets.map((value, index) => "const " + names[index] + " = " + JSON.stringify(value) + ";").join("\n") + "\n" + api;
const target = new URL("dist/", root);
await rm(target, { recursive: true, force: true });
await Promise.all([".openai", "server", "drizzle/meta"].map(path => mkdir(new URL(path, target), { recursive: true })));
const workerPath = new URL("server/index.js", target);
await Promise.all([
  writeFile(workerPath, worker),
  writeFile(new URL(".openai/hosting.json", target), JSON.stringify(manifest)),
  copyFile(new URL("drizzle/0000_favorites.sql", root), new URL("drizzle/0000_favorites.sql", target)),
  copyFile(new URL("drizzle/meta/_journal.json", root), new URL("drizzle/meta/_journal.json", target)),
]);
execFileSync(process.execPath, ["--check", fileURLToPath(workerPath)], { stdio: "inherit" });
execFileSync(process.execPath, ["--check", fileURLToPath(new URL("worker/app.js", root))], { stdio: "inherit" });
