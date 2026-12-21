#!/usr/bin/env node
/**
 * Generate ThumbHash placeholders for images under assets/images/.
 *
 * Scans assets/images/ recursively (sorted deterministically), computes a
 * 100px-max ThumbHash for each supported image, and writes the result to
 * data/thumbhashes.json keyed by the asset path relative to the assets root
 * (using forward slashes), e.g.:
 *
 *   "images/portrait_202612.jpg": { "hash": "<base64>" }
 *
 * Paths are resolved from this file's location so the script works regardless
 * of the current working directory.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { rgbaToThumbHash } from "thumbhash";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Repo root is the parent of this scripts/ directory.
const repoRoot = path.resolve(__dirname, "..");
const assetsRoot = path.join(repoRoot, "assets");
const imagesDir = path.join(assetsRoot, "images");
const outputPath = path.join(repoRoot, "data", "thumbhashes.json");

const IMAGE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".avif",
  ".gif",
  ".tif",
  ".tiff",
]);

/** Recursively collect supported image files under `dir`. */
async function collectImages(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }

  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectImages(fullPath)));
    } else if (entry.isFile()) {
      if (IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

/** Compute the base64 ThumbHash for a single image file. */
async function thumbHashFor(filePath) {
  let data;
  let info;
  try {
    const result = await sharp(filePath)
      .rotate() // apply EXIF orientation
      .resize(100, 100, { fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    data = result.data;
    info = result.info;
  } catch (err) {
    throw new Error(`Failed to read image "${filePath}": ${err.message}`, {
      cause: err,
    });
  }

  const hash = rgbaToThumbHash(info.width, info.height, data);
  return Buffer.from(hash).toString("base64");
}

async function main() {
  const imageFiles = (await collectImages(imagesDir)).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  // Build the output object with deterministic key order.
  const entries = [];
  for (const filePath of imageFiles) {
    const relative = path
      .relative(assetsRoot, filePath)
      .split(path.sep)
      .join("/");
    entries.push([relative, { hash: await thumbHashFor(filePath) }]);
  }

  const sortedEntries = entries.sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const output = Object.fromEntries(sortedEntries);

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");

  const count = sortedEntries.length;
  console.log(
    `Wrote ${count} ThumbHash${count === 1 ? "" : "es"} to ${path.relative(repoRoot, outputPath)}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
