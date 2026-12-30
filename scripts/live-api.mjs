/**
 * Helpers for the live Testnet proof scripts: start the built apps/api on an
 * ephemeral port (it reads .env itself) and call it with JSON. Secrets are
 * never printed; only public keys, contract ids and tx hashes are logged.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEPLOYMENT_PATH = join(ROOT, "deployments", "testnet.json");

export const readDeployment = () => JSON.parse(readFileSync(DEPLOYMENT_PATH, "utf8"));
export const writeDeployment = (d) => writeFileSync(DEPLOYMENT_PATH, JSON.stringify(d, null, 2) + "\n", "utf8");

/** Starts `node apps/api/dist/index.js` with PORT=0 and resolves once /api/health answers. */
export async function startApi() {
  const child = spawn(process.execPath, [join(ROOT, "apps", "api", "dist", "index.js")], {
    cwd: ROOT,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const port = /Paidmark on http:\/\/localhost:(\d+)/.exec(output)?.[1];
    const url = port && `http://127.0.0.1:${port}`;
    if (url) {
      try {
        if ((await fetch(`${url}/api/health`)).ok) return { base: url, stop: () => child.kill() };
      } catch {
        /* not up yet */
      }
    }
    if (child.exitCode !== null) break;
  }
  child.kill();
  throw new Error(`API did not start:\n${output}`);
}

/** JSON call that throws with the API's error text on any non-2xx answer. */
export async function call(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}
