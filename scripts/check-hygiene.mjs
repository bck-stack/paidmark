#!/usr/bin/env node
/**
 * Repository hygiene gate. Scans every file that would be committed and
 * fails on:
 * - Stellar secret seeds (S... with a valid checksum) or private key blocks,
 * - local machine paths,
 * - em dash or en dash characters,
 * - mentions of AI tools or model vendors,
 * - leftover task markers,
 * - a recovery/waybill-refund-exit.html that loads anything from the network.
 *
 * Patterns are assembled from fragments so this file does not match itself.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RECOVERY_FILE, StrKey, auditRecoveryHtml } from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", "_local_only", "test_snapshots", ".pnpm-store", ".turbo"]);
const SKIP_FILES = new Set([".env"]);
const BINARY = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".wasm", ".pdf", ".zip"]);

const join2 = (...parts) => parts.join("");
const DASHES = new RegExp(`[${String.fromCharCode(0x2014)}${String.fromCharCode(0x2013)}]`);
const AI_WORDS = [
  join2("cla", "ude"),
  join2("anthr", "opic"),
  join2("ki", "ro"),
  join2("open", "ai"),
  join2("chat", "gpt"),
  join2("g", "pt-", "\\d"),
  join2("co", "pilot"),
  join2("gem", "ini"),
  join2("cur", "sor ai"),
];
const AI = new RegExp(`\\b(${AI_WORDS.join("|")})\\b`, "i");
const MARKERS = new RegExp(`\\b(${join2("TO", "DO")}|${join2("FIX", "ME")}|${join2("HA", "CK")})\\b`);
const LOCAL_PATHS = new RegExp(
  [join2("[A-Za-z]:", "\\\\", "Users", "\\\\"), join2("/", "Users", "/[a-z]"), join2("/", "home", "/[a-z]"), join2("App", "Data", "\\\\")].join("|"),
);
const SECRET_CANDIDATE = /\bS[A-Z2-7]{55}\b/g;
const PEM = new RegExp(join2("-----BEGIN ", "(EC |RSA |)PRIVATE KEY-----"));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(full, out);
    } else if (!SKIP_FILES.has(name) && !BINARY.has(extname(name).toLowerCase())) {
      out.push({ file: full });
    }
  }
  return out;
}

const problems = [];
const entries = walk(ROOT);
let scanned = 0;
for (const e of entries) {
  if (e.gitDir) {
    problems.push(`${relative(ROOT, e.gitDir)}: .git directory present`);
    continue;
  }
  const rel = relative(ROOT, e.file).replace(/\\/g, "/");
  const text = readFileSync(e.file, "utf8");
  scanned++;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const at = `${rel}:${i + 1}`;
    if (DASHES.test(line)) problems.push(`${at}: em or en dash`);
    if (AI.test(line)) problems.push(`${at}: AI tool or vendor mention`);
    if (MARKERS.test(line)) problems.push(`${at}: leftover task marker`);
    if (LOCAL_PATHS.test(line)) problems.push(`${at}: local machine path`);
    if (PEM.test(line)) problems.push(`${at}: private key block`);
    for (const m of line.matchAll(SECRET_CANDIDATE)) {
      if (StrKey.isValidEd25519SecretSeed(m[0])) problems.push(`${at}: Stellar secret seed`);
    }
  });
}

const gitignore = existsSync(join(ROOT, ".gitignore")) ? readFileSync(join(ROOT, ".gitignore"), "utf8") : "";
for (const required of [".env", "node_modules/", "target/", "_local_only/"]) {
  if (!gitignore.split(/\r?\n/).includes(required)) problems.push(`.gitignore: missing ${required}`);
}

// The offline refund exit page must load nothing from the network.
const recoveryPath = join(ROOT, RECOVERY_FILE);
let recoveryNote = "recovery HTML missing";
if (!existsSync(recoveryPath)) {
  problems.push(`${RECOVERY_FILE}: missing, run pnpm build`);
} else {
  const audit = auditRecoveryHtml(readFileSync(recoveryPath, "utf8"));
  if (audit.externalScripts) problems.push(`${RECOVERY_FILE}: ${audit.externalScripts} external <script src=...>`);
  if (audit.externalStyles) problems.push(`${RECOVERY_FILE}: ${audit.externalStyles} external stylesheets or @import`);
  for (const r of audit.externalResources) problems.push(`${RECOVERY_FILE}: external resource ${r}`);
  for (const u of audit.cdnUrls) problems.push(`${RECOVERY_FILE}: CDN URL ${u}`);
  for (const n of audit.networkApis) problems.push(`${RECOVERY_FILE}: network API ${n}`);
  if (!audit.hasLockdownCsp) problems.push(`${RECOVERY_FILE}: missing default-src 'none' CSP`);
  recoveryNote = `${RECOVERY_FILE}: ${audit.externalScripts} external scripts, ${audit.cdnUrls.length} CDN URLs, ${audit.networkApis.length} network APIs`;
}

if (problems.length) {
  console.error(`hygiene: ${problems.length} problem(s) in ${scanned} files`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`hygiene: OK (${scanned} files scanned: 0 secrets, 0 local paths, 0 em/en dashes, 0 AI mentions, 0 task markers; ${recoveryNote})`);
