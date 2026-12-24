#!/usr/bin/env node
/**
 * Cuts the demo studio's two finished pictures into squares, the way a
 * studio's browser does it, and writes them next to the pictures. The result
 * is committed: every copy of the server must give the same delivery.
 * Usage: node scripts/cut-demo-work.mjs   (needs pnpm install and pnpm build)
 */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { squareBox } from "../packages/sdk/dist/index.js";
import { ROOT } from "./live-api.mjs";

const sharp = createRequire(join(ROOT, "apps", "api", "package.json"))("sharp");
const DIR = join(ROOT, "apps", "api", "assets", "demo-work");
const GRID = { cols: 8, rows: 5 };

for (const n of [0, 1]) {
  const picture = readFileSync(join(DIR, `work-${n}.png`));
  const { width, height } = await sharp(picture).metadata();
  const grid = { ...GRID, width, height };
  const squares = [];
  for (let i = 0; i < grid.cols * grid.rows; i++) {
    const { x, y, w, h } = squareBox(grid, i);
    squares.push(await sharp(picture).extract({ left: x, top: y, width: w, height: h }).webp({ quality: 92 }).toBuffer());
  }
  // Fewer pixels than the page shows: colours and masses, no detail.
  const dim = await sharp(picture).resize(40).toBuffer();
  const preview = await sharp(dim).resize(800, null, { kernel: "cubic" }).blur(9).webp({ quality: 60 }).toBuffer();
  writeFileSync(join(DIR, `work-${n}.json`), JSON.stringify({ ...grid, type: "image/webp", preview: preview.toString("base64"), squares: squares.map((s) => s.toString("base64")) }));
  console.log(`work-${n}: ${squares.length} squares, ${squares.reduce((a, s) => a + s.length, 0)} bytes, preview ${preview.length} bytes`);
}
