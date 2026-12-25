import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const PROVER_FILES = ["income.wasm", "income.zkey"];

/**
 * The files of the prover. Their address carries their hash, so a browser
 * keeps them for good, and the build puts a compressed copy beside each one
 * (`.br`), half the size, which the API serves.
 */
function prover(): Plugin {
  const source = (f: string) => readFileSync(fileURLToPath(new URL(`public/zk/${f}`, import.meta.url)));
  return {
    name: "prover-files",
    config: () => ({
      define: {
        __PROVER_FILES__: JSON.stringify(PROVER_FILES.map((f) => ({ url: `/zk/${f}?v=${createHash("sha256").update(source(f)).digest("hex").slice(0, 12)}`, size: source(f).length }))),
      },
    }),
    writeBundle: ({ dir }) => {
      for (const f of PROVER_FILES) {
        const raw = source(f);
        writeFileSync(`${dir}/zk/${f}.br`, brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }));
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), prover()],
  server: {
    port: 5173,
    proxy: { "/api": "http://127.0.0.1:8788", "/recovery": "http://127.0.0.1:8788" },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 800,
  },
});
