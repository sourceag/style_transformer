#!/usr/bin/env node
// Transform coordinate JSON: original format → target format
// Usage: node transform.mjs --input <input_dir> --output <output_dir>

import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, basename, extname } from "node:path";

const IMG_WIDTH = 400;
const IMG_HEIGHT = 225;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith("--") && argv[i + 1]) {
      args[argv[i].slice(2)] = argv[++i];
    }
  }
  if (!args.input || !args.output) {
    console.error("Usage: node transform.mjs --input <dir> --output <dir>");
    process.exit(1);
  }
  return args;
}

function transform(data, imageName) {
  const coords = data.coordinates;
  if (!coords || !Array.isArray(coords)) {
    console.warn(`[WARN] Missing or invalid "coordinates" in ${imageName}, skipping`);
    return null;
  }
  return coords.map((item, index) => ({
    "2d": [
      parseFloat((item["2d"][0] / IMG_WIDTH).toFixed(5)),
      parseFloat((item["2d"][1] / IMG_HEIGHT).toFixed(5)),
    ],
    "3d": item["3d"],
    name: imageName,
    id: index + 1,
  }));
}

async function main() {
  const { input, output } = parseArgs(process.argv);

  // Ensure output directory exists
  await mkdir(output, { recursive: true });

  // Scan input directory for JSON files
  const entries = await readdir(input, { withFileTypes: true });
  const jsonFiles = entries
    .filter((e) => !e.isDirectory() && extname(e.name) === ".json")
    .map((e) => e.name)
    .sort();

  if (jsonFiles.length === 0) {
    console.log(`[SKIP] No JSON files found in ${input}`);
    return;
  }

  console.log(`Found ${jsonFiles.length} JSON file(s) in ${input}`);

  let success = 0;
  let failed = 0;

  for (const fileName of jsonFiles) {
    const inputPath = join(input, fileName);
    const baseName = fileName.replace(/\.json$/, "");
    const imageName = `${baseName}.jpg`;
    const outputPath = join(output, fileName);

    try {
      const raw = await readFile(inputPath, "utf-8");
      const data = JSON.parse(raw);
      const result = transform(data, imageName);

      if (result === null) {
        failed++;
        continue;
      }

      await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n");
      success++;
      console.log(`[OK] ${fileName} → ${result.length} coordinates`);
    } catch (err) {
      failed++;
      console.error(`[FAIL] ${fileName}: ${err.message}`);
    }
  }

  console.log(
    `\nDone. ${success} succeeded, ${failed} failed. Output: ${output}`
  );
}

main();