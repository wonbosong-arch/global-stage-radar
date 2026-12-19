import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("./", import.meta.url);
const files = ["index.html", "app.js", "app.css"];
const names = ["page", "script", "styles", "fonts", "privateScript", "privateStyles"];
const assets = await Promise.all(files.map(file => readFile(new URL("worker/" + file, root), "utf8")));
// The watchlist level calculations (also run by sites/levels-check.mjs) precede the page script.
assets[1] = await readFile(new URL("worker/levels.js", root), "utf8") + "\n" + assets[1];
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
const fontDirectory = new URL("fonts/", branding);
const fontIndex = JSON.parse(await readFile(new URL("index.json", fontDirectory), "utf8"));
const fontFaces = fontIndex.map(({ file, weight, unicode }) => [
  "@font-face {",
  '  font-family: "Radar Noto Sans KR";',
  '  src: url("/fonts/' + file + '") format("woff2");',
  "  font-weight: " + weight + ";",
  "  font-display: swap;",
  "  unicode-range: " + unicode + ";",
  "}",
].join("\n"));
assets[2] += "\n" + fontFaces.join("\n") + "\n" + await readFile(new URL("worker/stage2.css", root), "utf8")
  + "\n" + await readFile(new URL("worker/dashboard.css", root), "utf8");
assets.push(Object.fromEntries(await Promise.all(fontIndex.map(async ({ file }) =>
  [file, (await readFile(new URL(file, fontDirectory))).toString("base64")]))));
// Owner-only portfolio menu: served only to the verified owner (worker/api.mjs), never part of the shared script.
const portfolioCoreSource = await readFile(new URL("worker/portfolio-core.js", root), "utf8");
assets.push(portfolioCoreSource + "\n" + await readFile(new URL("worker/portfolio.js", root), "utf8"));
assets.push(await readFile(new URL("worker/portfolio.css", root), "utf8"));
const manifest = JSON.parse(await readFile(new URL(".openai/hosting.json", root), "utf8"));
const api = (await readFile(new URL("worker/api.mjs", root), "utf8"))
  .replace('import { page, script, styles, fonts, privateScript, privateStyles } from "./assets.mjs";', "");
const worker = assets.map((value, index) => "const " + names[index] + " = " + JSON.stringify(value) + ";").join("\n") + "\n"
  + portfolioCoreSource.replace('if (typeof module !== "undefined") module.exports = portfolioCore;', "") + "\n" + api;
const target = new URL("dist/", root);
await rm(target, { recursive: true, force: true });
await Promise.all([".openai", "server", "drizzle/meta"].map(path => mkdir(new URL(path, target), { recursive: true })));
const workerPath = new URL("server/index.js", target);
await Promise.all([
  writeFile(workerPath, worker),
  writeFile(new URL(".openai/hosting.json", target), JSON.stringify(manifest)),
  ...["0000_favorites.sql", "0001_favorite_levels.sql", "0002_pivot_alerts.sql", "0003_owner_portfolio.sql"].map(file =>
    copyFile(new URL("drizzle/" + file, root), new URL("drizzle/" + file, target))),
  copyFile(new URL("drizzle/meta/_journal.json", root), new URL("drizzle/meta/_journal.json", target)),
]);
execFileSync(process.execPath, ["--check", fileURLToPath(workerPath)], { stdio: "inherit" });
execFileSync(process.execPath, ["--check", fileURLToPath(new URL("worker/app.js", root))], { stdio: "inherit" });
execFileSync(process.execPath, ["--check", fileURLToPath(new URL("worker/levels.js", root))], { stdio: "inherit" });
execFileSync(process.execPath, ["--check", fileURLToPath(new URL("worker/portfolio.js", root))], { stdio: "inherit" });
// The shared page script must never carry the owner-only menu.
if (/portfolio|포트폴리오|주문 관리/.test(assets[1] + assets[0] + assets[2])) throw new Error("owner-only menu text in the shared page");
