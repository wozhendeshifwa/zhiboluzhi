/**
 * A recording stand-in for FFmpeg, used to prove ordering.
 *
 * When the 收尾 executor runs its fallback encode, the spent budget must
 * already be on disk. This fake records what the manifest looked like at the
 * instant it was invoked, so a test can assert that ordering directly instead
 * of inferring it.
 *
 * Paths are derived from argv rather than the environment on purpose: the
 * process runner spawns children without forwarding an injected env, so a
 * fixture switch passed that way would silently never arrive.
 */
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const output = args[args.length - 1] || "";
const workDir = path.dirname(output);
const manifestPath = path.join(workDir, "manifest.json");
const logPath = path.join(workDir, "encode-observed.log");

// The full-decode validation step also runs FFmpeg, but it never asks for a
// codec. Only the encode fallback does.
const isEncode = args.includes("libx264") || args.includes("-c:v");

if (!isEncode) {
  process.exit(0);
}

let observed;
try {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  observed = {
    state: manifest.state,
    finalizeAttempts: manifest.finalizeAttempts ?? 0,
    reencodeAttempts: manifest.reencodeAttempts ?? 0
  };
} catch (error) {
  observed = { error: error.message };
}

await appendFile(logPath, `${JSON.stringify(observed)}\n`, "utf8");
process.exit(0);
