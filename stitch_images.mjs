#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────────────────────
// HOW TO RUN:
//   node stitch_images.mjs --config .stitch.json
// ──────────────────────────────────────────────────────────────────────────────
//
// Stitch (concatenate side-by-side) images from two directories by matching
// numeric IDs extracted via regex. For each matched ID found in BOTH leftDir
// and rightDir, the right image is scaled to the left image's dimensions and
// placed to the right of the left image in a single output PNG.
//
// Config file (.stitch.json):
// {
//   "match":     "(?<id>\\d{4})",     // regex with named group "id"
//   "leftDir":   "./left_photo",
//   "rightDir":  "./right_photo",
//   "outputDir": "./stitched_output"
// }

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import minimist from "minimist";

// ── CLI & config ─────────────────────────────────────────────────────────────
const args = minimist(process.argv.slice(2));
const configPath = resolve(args.config || ".stitch.json");

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf-8"));
} catch {
  console.error(`[ERROR] Cannot read config: ${configPath}`);
  process.exit(1);
}

const { match, leftDir, rightDir, outputDir: outputDirArg } = config;

if (!match || !leftDir || !rightDir) {
  console.error(
    "[ERROR] Config must contain: match, leftDir, rightDir\n\n" +
      "Example .stitch.json:\n" +
      "{\n" +
      '  "match": "(?<id>\\\\d{4})",\n' +
      '  "leftDir": "./left_photo",\n' +
      '  "rightDir": "./right_photo",\n' +
      '  "outputDir": "./stitched_output"\n' +
      "}"
  );
  process.exit(1);
}

const leftRoot = resolve(leftDir);
const rightRoot = resolve(rightDir);
const outRoot = resolve(outputDirArg || "stitched_output");

// ── Regex ────────────────────────────────────────────────────────────────────
const idRegex = new RegExp(match);

function extractId(filename) {
  const m = filename.match(idRegex);
  return m?.groups?.id ?? null;
}

// ── Build file lookup maps (ID → filename) ───────────────────────────────────
async function buildLookup(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries.filter((e) => !e.isDirectory());
  const map = new Map();
  for (const f of files) {
    const id = extractId(f.name);
    if (id) map.set(id, f.name);
  }
  return map;
}

const leftMap = await buildLookup(leftRoot);
const rightMap = await buildLookup(rightRoot);

// ── Find intersecting IDs (must exist in both directories) ───────────────────
const commonIds = [...leftMap.keys()]
  .filter((id) => rightMap.has(id))
  .sort();

if (commonIds.length === 0) {
  console.error(
    `[ERROR] No matching image pairs found.\n` +
      `  Left  (${leftRoot}): ${leftMap.size} image(s) matched\n` +
      `  Right (${rightRoot}): ${rightMap.size} image(s) matched\n` +
      `  Pattern: ${match}`
  );
  process.exit(1);
}

// Report unmatched files
const leftOnly = [...leftMap.keys()].filter((id) => !rightMap.has(id));
const rightOnly = [...rightMap.keys()].filter((id) => !leftMap.has(id));
if (leftOnly.length > 0) {
  console.warn(
    `[WARN] ${leftOnly.length} file(s) only in left directory (no right match): ${leftOnly.join(", ")}`
  );
}
if (rightOnly.length > 0) {
  console.warn(
    `[WARN] ${rightOnly.length} file(s) only in right directory (no left match): ${rightOnly.join(", ")}`
  );
}

console.log(
  `Found ${commonIds.length} image pair(s) to stitch.\n` +
  `  Left  (${leftRoot}): ${leftMap.size} image(s)\n` +
  `  Right (${rightRoot}): ${rightMap.size} image(s)\n` +
  `  Pattern: ${match}`
);

// ── Stitch each matched pair ─────────────────────────────────────────────────
mkdirSync(outRoot, { recursive: true });
let success = 0;
let skipped = 0;

for (const imageId of commonIds) {
  const leftFile = leftMap.get(imageId);
  const rightFile = rightMap.get(imageId);

  try {
    const leftImg = await loadImage(readFileSync(join(leftRoot, leftFile)));
    const rightImg = await loadImage(readFileSync(join(rightRoot, rightFile)));

    const lW = leftImg.naturalWidth;
    const lH = leftImg.naturalHeight;
    const rW = rightImg.naturalWidth;
    const rH = rightImg.naturalHeight;

    // Canvas: side-by-side, right scaled to left dimensions
    const canvas = createCanvas(lW * 2, lH);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(leftImg, 0, 0, lW, lH, 0, 0, lW, lH);
    ctx.drawImage(rightImg, 0, 0, rW, rH, lW, 0, lW, lH);

    const output = join(outRoot, `stitched_${imageId}.png`);
    writeFileSync(output, canvas.toBuffer("image/png"));
    success++;
    console.log(
      `[OK] ${imageId}: ${leftFile} + ${rightFile} → stitched_${imageId}.png`
    );
  } catch (err) {
    skipped++;
    console.error(`[FAIL] ${imageId}: ${err.message}`);
  }
}

console.log(
  `\nDone. ${success} succeeded, ${skipped} skipped/failed. Output: ${outRoot}`
);