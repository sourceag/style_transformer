#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────────────────────
// HOW TO RUN:
//   1. Generate normalized coordinate JSONs:
//      node transform.mjs --input <raw_coord_dir> --output <normalized_coord_dir>
//
//   2. Run this script (creates .corr.json first):
//      node draw_correspondence.mjs --config .corr.json
// ──────────────────────────────────────────────────────────────────────────────
//
// Input JSON format (output of transform.mjs, array of coordinate objects):
// [
//   {
//     "2d": [0.12345, 0.67890],   // normalized pixel coords, each value in [0, 1]
//                                 // maps to the 400x225 image window
//     "3d": [1.2, -0.5, 3.4],     // world-space 3D point (typically meters, no fixed range)
//     "name": "frame_000001.jpg", // source image filename
//     "id": 1                      // 1-based index
//   },
//   ...
// ]
//
// Draw correspondence lines between two registration images (batch mode, 1:1:1 matching)
// Usage: node draw_correspondence.mjs --config .corr.json
//
// Config file (.corr.json):
// {
//   "match":     "frame_(?<id>\\d{6})",     // regex with named group "id"
//   "leftDir":   "./left_images",
//   "rightDir":  "./right_images",
//   "coordsDir": "./coords_dir",
//   "outputDir": "./correspondence_output"
// }

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import minimist from "minimist";

// ── CLI ──────────────────────────────────────────────────────────────────────
const args = minimist(process.argv.slice(2));
const configPath = resolve(args.config || ".corr.json");

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf-8"));
} catch {
  console.error(`[ERROR] Cannot read config: ${configPath}`);
  process.exit(1);
}

const { match, leftDir, rightDir, coordsDir, outputDir: outputDirArg } = config;

if (!match || !leftDir || !rightDir || !coordsDir) {
  console.error(
    "[ERROR] Config must contain: match, leftDir, rightDir, coordsDir\n\n" +
      "Example .corr.json:\n" +
      '{\n' +
      '  "match": "frame_(?<id>\\\\d{6}")', "\n" +
      '  "leftDir": "./left_images",\n' +
      '  "rightDir": "./right_images",\n' +
      '  "coordsDir": "./coords_dir",\n' +
      '  "outputDir": "./correspondence_output"\n' +
      "}"
  );
  process.exit(1);
}

const leftRoot = resolve(leftDir);
const rightRoot = resolve(rightDir);
const coordsRoot = resolve(coordsDir);
const outRoot = resolve(outputDirArg || "correspondence_output");

// ── Coordinate helpers ───────────────────────────────────────────────────────
const BASE_W = 400;
const BASE_H = 225;

function toPixel(norm2d, imgW, imgH) {
  return {
    x: norm2d[0] * imgW,
    y: norm2d[1] * imgH,
  };
}

function sortByY(coords, imgW, imgH) {
  return coords.slice().sort(
    (a, b) => toPixel(a["2d"], imgW, imgH).y - toPixel(b["2d"], imgW, imgH).y
  );
}

// Build regex from config pattern — requires named capture group (?<id>...)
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
const coordsMap = await buildLookup(coordsRoot);

// JSON files as source of truth
const allIds = [...coordsMap.keys()].sort();

if (allIds.length === 0) {
  console.error(`[ERROR] No files matched in ${coordsRoot} (pattern: ${match})`);
  process.exit(1);
}

console.log(`Found ${allIds.length} source(s) to process.`);

// ── Draw correspondence per triple ───────────────────────────────────────────
mkdirSync(outRoot, { recursive: true });
let success = 0;
let skipped = 0;

for (const imageId of allIds) {
  const leftFile = leftMap.get(imageId);
  const rightFile = rightMap.get(imageId);

  if (!leftFile) {
    console.warn(`[SKIP] ${imageId}: left image not found`);
    skipped++;
    continue;
  }
  if (!rightFile) {
    console.warn(`[SKIP] ${imageId}: right image not found`);
    skipped++;
    continue;
  }

  // Load this triple
  const leftImg = await loadImage(readFileSync(join(leftRoot, leftFile)));
  const rightImg = await loadImage(readFileSync(join(rightRoot, rightFile)));
  const coords = JSON.parse(
    readFileSync(join(coordsRoot, coordsMap.get(imageId)), "utf-8")
  );

  const lW = leftImg.naturalWidth;
  const lH = leftImg.naturalHeight;
  const rW = rightImg.naturalWidth;
  const rH = rightImg.naturalHeight;

  // Canvas: side-by-side, right scaled to left dimensions
  const canvas = createCanvas(lW * 2, lH);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(leftImg, 0, 0, lW, lH, 0, 0, lW, lH);
  ctx.drawImage(rightImg, 0, 0, rW, rH, lW, 0, lW, lH);

  // Draw correspondence lines
  const sorted = sortByY(coords, lW, lH);
  const total = sorted.length;

  sorted.forEach((item, i) => {
    const lp = toPixel(item["2d"], lW, lH);
    const rp = toPixel(item["2d"], lW, lH);

    const hue = (i / Math.max(total - 1, 1)) * 240;
    const color = `hsla(${hue}, 85%, 55%, 0.7)`;
    const dotColor = `hsl(${hue}, 90%, 55%)`;

    ctx.beginPath();
    ctx.moveTo(lp.x, lp.y);
    ctx.lineTo(lW + rp.x, rp.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(lp.x, lp.y, 3, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(lW + rp.x, rp.y, 3, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.fill();
  });

  const output = join(outRoot, `correspondence_${imageId}.png`);
  writeFileSync(output, canvas.toBuffer("image/png"));
  success++;
  console.log(
    `[OK] ${imageId}: ${leftFile} + ${rightFile} → correspondence_${imageId}.png (${total} lines)`
  );
}

console.log(`\nDone. ${success} succeeded, ${skipped} skipped. Output: ${outRoot}`);