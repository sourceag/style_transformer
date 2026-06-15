#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────────────────────
// HOW TO RUN:
//   1. Generate normalized coordinate JSONs:
//      node transform.mjs --input <raw_coord_dir> --output <normalized_coord_dir>
//
//   2. Run this script (creates .pnp.json first):
//      node draw_pnp_reprojection.mjs --config .pnp.json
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
// Draw PnP reprojection error visualization
// Usage: node draw_pnp_reprojection.mjs --config .pnp.json
//
// For each matched triple (left, right, coords):
//   1. Run PnP (EPnP) to solve camera pose from 3D→2D correspondences
//   2. Reproject 3D points using the solved pose
//   3. Draw left panel (reprojected points · red) and right panel (detected 2D points · blue)
//      with gradient correspondence lines between them

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import minimist from "minimist";

// ── Load config ──────────────────────────────────────────────────────────────
const args = minimist(process.argv.slice(2));
const configPath = resolve(args.config || ".pnp.json");

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf-8"));
} catch {
  console.error(`[ERROR] Cannot read config: ${configPath}`);
  process.exit(1);
}

const { match, leftDir, rightDir, coordsDir, outputDir: outDirArg, camera } = config;

if (!match || !leftDir || !rightDir || !coordsDir || !camera) {
  console.error(
    "[ERROR] Config must contain: match, leftDir, rightDir, coordsDir, camera\n\n" +
      "Example .pnp.json:\n" +
      '{\n' +
      '  "match": "frame_(?<id>\\\\d{4}")', "\n" +
      '  "leftDir": "./left_images",\n' +
      '  "rightDir": "./right_images",\n' +
      '  "coordsDir": "./coords_dir",\n' +
      '  "outputDir": "./pnp_output",\n' +
      '  "camera": {\n' +
      '    "fx": 821.9, "fy": 821.4, "cx": 200, "cy": 112.5,\n' +
      '    "distortion": [0, 0, 0, 0, 0]\n' +
      "  }\n" +
      "}"
  );
  process.exit(1);
}

const leftRoot = resolve(leftDir);
const rightRoot = resolve(rightDir);
const coordsRoot = resolve(coordsDir);
const outRoot = resolve(outDirArg || "pnp_output");

// ── Camera intrinsics ───────────────────────────────────────────────────────
// Window size: 400×225 (same normalization base as JSON 2D coordinates)
const BASE_W = 400;
const BASE_H = 225;

// Normalize 2D to pixel coordinates in the 400×225 window
function normToPixel(norm2d) {
  return { x: norm2d[0] * BASE_W, y: norm2d[1] * BASE_H };
}

// Scale pixel coordinates from 400×225 window to actual image size
function scaleToImage(px, py, imgW, imgH) {
  return {
    x: px * (imgW / BASE_W),
    y: py * (imgH / BASE_H),
  };
}

// ── Sort by y so gradient flows top→bottom ───────────────────────────────────
function sortByY(coords) {
  return coords.slice().sort((a, b) => a["2d"][1] - b["2d"][1]);
}

// ── Regex from config ────────────────────────────────────────────────────────
const idRegex = new RegExp(match);

function extractId(filename) {
  const m = filename.match(idRegex);
  return m?.groups?.id ?? null;
}

// ── Build file lookup maps ───────────────────────────────────────────────────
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

const allIds = [...coordsMap.keys()].sort();

if (allIds.length === 0) {
  console.error(`[ERROR] No files matched in ${coordsRoot} (pattern: ${match})`);
  process.exit(1);
}

console.log(`Found ${allIds.length} source(s) to process.`);

// ── OpenCV.js init (WASM must load async) ────────────────────────────────────
import cvModule from "@techstark/opencv-js";

let cv;
if (cvModule instanceof Promise) {
  cv = await cvModule;
} else {
  await new Promise((resolve) => {
    cvModule.onRuntimeInitialized = () => resolve();
  });
  cv = cvModule;
}

// Build camera calibration matrix K
const K = cv.matFromArray(3, 3, cv.CV_64FC1, [
  camera.fx, 0, camera.cx,
  0, camera.fy, camera.cy,
  0, 0, 1,
]);
const distCoeffs = cv.matFromArray(1, 5, cv.CV_64FC1, camera.distortion || [0, 0, 0, 0, 0]);

// ── Process each triple ─────────────────────────────────────────────────────
mkdirSync(outRoot, { recursive: true });
let success = 0;
let failed = 0;

for (const imageId of allIds) {
  const leftFile = leftMap.get(imageId);
  const rightFile = rightMap.get(imageId);

  if (!leftFile || !rightFile) {
    console.warn(`[SKIP] ${imageId}: missing left or right image`);
    continue;
  }

  try {
    // Load images and coordinates
    const leftImg = await loadImage(readFileSync(join(leftRoot, leftFile)));
    const rightImg = await loadImage(readFileSync(join(rightRoot, rightFile)));
    const coords = JSON.parse(readFileSync(join(coordsRoot, coordsMap.get(imageId)), "utf-8"));

    const lW = leftImg.naturalWidth;
    const lH = leftImg.naturalHeight;
    const rW = rightImg.naturalWidth;
    const rH = rightImg.naturalHeight;

    // Prepare OpenCV matrices for PnP
    const N = coords.length;
    const objPts = new Float64Array(N * 3);
    const imgPts = new Float64Array(N * 2);

    coords.forEach((item, i) => {
      objPts[i * 3] = item["3d"][0];
      objPts[i * 3 + 1] = item["3d"][1];
      objPts[i * 3 + 2] = item["3d"][2];

      const px = normToPixel(item["2d"]);
      imgPts[i * 2] = px.x;
      imgPts[i * 2 + 1] = px.y;
    });

    const objMat = cv.matFromArray(N, 3, cv.CV_64FC1, objPts);
    const imgMat = cv.matFromArray(N, 2, cv.CV_64FC1, imgPts);

    // Solve PnP using EPnP
    const rvec = cv.matFromArray(3, 1, cv.CV_64FC1, new Float64Array(3));
    const tvec = cv.matFromArray(3, 1, cv.CV_64FC1, new Float64Array(3));

    const pnpSuccess = cv.solvePnP(
      objMat, imgMat, K, distCoeffs, rvec, tvec, false, cv.SOLVEPNP_EPNP
    );

    if (!pnpSuccess) {
      console.error(`[FAIL] ${imageId}: PnP failed (need ≥ 6 points for EPnP)`);
      objMat.delete(); imgMat.delete(); rvec.delete(); tvec.delete();
      failed++;
      continue;
    }

    // Reproject 3D points to 2D using solved pose
    const projectedMat = cv.matFromArray(N, 2, cv.CV_64FC1, new Float64Array(N * 2));
    cv.projectPoints(objMat, rvec, tvec, K, distCoeffs, projectedMat);

    // Prepare canvas: left(reprojected) + right(detected)
    const canvas = createCanvas(lW * 2, lH);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(leftImg, 0, 0, lW, lH, 0, 0, lW, lH);
    ctx.drawImage(rightImg, 0, 0, rW, rH, lW, 0, lW, lH);

    // Draw correspondence lines and dots
    const sorted = sortByY(coords);
    const total = sorted.length;

    sorted.forEach((item, i) => {
      const idx = i * 2;
      const projPx = projectedMat.data64F[idx];
      const projPy = projectedMat.data64F[idx + 1];

      // Scale to actual image dimensions (same as correspondence script: right panel scaled to left canvas size)
      const leftPt = scaleToImage(projPx, projPy, lW, lH);
      const rightPxn = normToPixel(item["2d"]);
      const rightPt = scaleToImage(rightPxn.x, rightPxn.y, lW, lH);

      const hue = (i / Math.max(total - 1, 1)) * 240;
      const color = `hsla(${hue}, 85%, 55%, 0.7)`;
      const redDot = "hsl(0, 90%, 55%)";
      const blueDot = "hsl(220, 90%, 55%)";

      // Line
      ctx.beginPath();
      ctx.moveTo(leftPt.x, leftPt.y);
      ctx.lineTo(lW + rightPt.x, rightPt.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // Left dot (reprojected · red)
      ctx.beginPath();
      ctx.arc(leftPt.x, leftPt.y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = redDot;
      ctx.fill();

      // Right dot (detected · blue)
      ctx.beginPath();
      ctx.arc(lW + rightPt.x, rightPt.y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = blueDot;
      ctx.fill();
    });

    // Save
    const output = join(outRoot, `pnp_${imageId}.png`);
    writeFileSync(output, canvas.toBuffer("image/png"));
    success++;

    // Compute average reprojection error for logging
    let totalErr = 0;
    coords.forEach((item, i) => {
      const idx = i * 2;
      const projPx = projectedMat.data64F[idx];
      const projPy = projectedMat.data64F[idx + 1];
      const detPx = item["2d"][0] * BASE_W;
      const detPy = item["2d"][1] * BASE_H;
      const err = Math.sqrt((projPx - detPx) ** 2 + (projPy - detPy) ** 2);
      totalErr += err;
    });
    const avgErr = totalErr / total;
    console.log(
      `[OK] ${imageId}: ${leftFile} + ${rightFile} → pnp_${imageId}.png (${total} pts, avg reprojection: ${avgErr.toFixed(3)}px)`
    );

    // Cleanup OpenCV matrices
    objMat.delete(); imgMat.delete(); rvec.delete(); tvec.delete();
    projectedMat.delete();
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${imageId}: ${err.message}`);
  }
}

// Cleanup shared OpenCV matrices
K.delete(); distCoeffs.delete();

console.log(`\nDone. ${success} succeeded, ${failed} failed. Output: ${outRoot}`);