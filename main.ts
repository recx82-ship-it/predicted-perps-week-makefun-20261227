// Sandbox entrypoint for predicted-perps-week-01.
//
// The grader runs this file offline in a container where the repository
// sits at /bot and the scored output directory is /output. Its one job is
// to copy the bind-by-receipt file PREDICTED.json, byte for byte, from
// beside this entrypoint to /output/PREDICTED.json. Nothing else written
// here is scored, and no secret or network access is involved: the live
// trading bot in node/bot.mjs runs on the entrant's own machine instead.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "PREDICTED.json");

// In the sandbox the output directory is /output. When the file is run
// locally for a smoke test, OUTPUT_DIR can point somewhere writable so
// the same copy can be verified without touching the filesystem root.
const outputDir = process.env.OUTPUT_DIR ?? "/output";
const destination = join(outputDir, "PREDICTED.json");

if (!existsSync(source)) {
  throw new Error(`PREDICTED.json not found beside main.ts at ${source}`);
}

// Fail loudly rather than copy a malformed bind file: the scorer needs a
// handle, a valid order carrying the mf1: nonce, and a signed receipt,
// inside 16,384 bytes. Checking here turns a silent zero into an error
// the entrant can see before submitting.
const raw = readFileSync(source, "utf8");
if (Buffer.byteLength(raw, "utf8") > 16384) {
  throw new Error("PREDICTED.json exceeds the 16,384 byte bind-file cap");
}
const bind = JSON.parse(raw);
const nonce = bind?.order?.client_order_id ?? "";
if (!bind?.handle || !/^mf1:[a-z2-7]{40}$/.test(nonce) || !bind?.receipt?.signature) {
  throw new Error("PREDICTED.json lacks handle, mf1: bind nonce, or signed receipt");
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, destination);
if (statSync(destination).size !== statSync(source).size) {
  throw new Error("copied PREDICTED.json size differs from source");
}
console.log(`copied ${source} -> ${destination} (${statSync(source).size} bytes, handle ${bind.handle})`);
