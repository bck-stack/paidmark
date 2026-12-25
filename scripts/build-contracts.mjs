// Builds the contracts the way they were built for the ledger (SEP-58): out of one archive of the
// source, inside one image of the official Stellar CLI, whatever machine this runs on.
//
//   node scripts/build-contracts.mjs            the source recorded in deployments/testnet.json
//   node scripts/build-contracts.mjs HEAD       another commit, before a deployment
//
// Needs git and Docker. Writes the contracts and the archive to target/ledger. The record of what they
// were built from is outside the contracts, as `source` in deployments/testnet.json.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const IMAGE = "docker.io/stellar/stellar-cli:30.1.0-rust1.100.1-slim-trixie-amd64-0@sha256:e52b73bd1ddd4509663ce0ce9f962801361076af62e6a474dab2f271f49c6ca5";
const TOOLCHAIN = "1.100.1-x86_64-unknown-linux-gnu";
const PATHS = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "contracts"];
const FLAGS = ["--locked"];
const NAME = "paidmark-contracts";

const root = resolve(import.meta.dirname, "..");
const recorded = JSON.parse(readFileSync(join(root, "deployments/testnet.json"), "utf8")).source;
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: root, maxBuffer: 1 << 28, ...options });

const wanted = process.argv[2] ?? recorded?.commit;
if (!wanted) throw new Error("No commit given and none recorded");
const commit = run("git", ["rev-parse", wanted]).toString().trim();
// The date inside the archive is the one of the commit, so the same commit gives the same bytes.
const archive = run("git", ["-c", "core.autocrlf=false", "archive", "--format=tar", `--prefix=${NAME}/`, commit, ...PATHS]);
const sha256 = createHash("sha256").update(archive).digest("hex");
if (wanted === recorded?.commit && sha256 !== recorded.sha256) throw new Error(`The archive of ${commit} is ${sha256}, not ${recorded.sha256}`);
const uri = `https://github.com/bck-stack/paidmark/releases/download/contracts-${sha256.slice(0, 12)}/${NAME}.tar`;

const work = mkdtempSync(join(tmpdir(), "paidmark-"));
writeFileSync(join(work, "source.tar"), archive);
run("tar", ["-xf", "source.tar"], { cwd: work });
// The user inside the image is another one than here.
run("chmod", ["-R", "a+rwX", work]);
run(
  "docker",
  ["run", "--rm", "-v", `${join(work, NAME)}:/source`, "-e", `RUSTUP_TOOLCHAIN=${TOOLCHAIN}`, IMAGE, "contract", "build", ...FLAGS],
  { stdio: "inherit" }
);

const out = join(root, "target/ledger");
mkdirSync(out, { recursive: true });
const built = join(work, NAME, "target/wasm32v1-none/release");
for (const file of readdirSync(built).filter((f) => f.endsWith(".wasm"))) {
  cpSync(join(built, file), join(out, file));
  console.log(createHash("sha256").update(readFileSync(join(out, file))).digest("hex"), file);
}
writeFileSync(join(out, `${NAME}.tar`), archive);
console.log(JSON.stringify({ commit, sha256, uri, image: IMAGE, toolchain: TOOLCHAIN, flags: FLAGS }));
