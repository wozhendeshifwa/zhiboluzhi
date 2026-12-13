import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { finalizeSession } from "../src/finalizer.mjs";
import { resolveExecutable } from "../src/process-runner.mjs";

/**
 * Finalization execution tests that only the real media pipeline can answer.
 *
 * Decision-level facts live in finalize-decision.test.mjs. What remains here is
 * behaviour you cannot observe without probing real media: that the fallback
 * encode budget is on disk *before* the encode that spends it, so a crash
 * mid-encode does not quietly hand the attempt back.
 */

const ffmpegPath =
  process.env.FFMPEG_PATH ||
  (await resolveExecutable("ffmpeg.exe")) ||
  "ffmpeg";
const ffprobePath =
  process.env.FFPROBE_PATH ||
  (await resolveExecutable("ffprobe.exe")) ||
  "ffprobe";
const observerPath = path.resolve("test-support/fake-ffmpeg-observer.mjs");
const GIB = 1024 ** 3;

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", code => resolve({ code, stdout, stderr }));
  });
}

async function generateSource(filename, size) {
  await mkdir(path.dirname(filename), { recursive: true });
  const result = await run(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}:rate=25:duration=2`,
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-f",
    "mpegts",
    "-y",
    filename
  ]);
  assert.equal(result.code, 0, result.stderr);
}

/** Two fragments with different media signatures, forcing the encode fallback. */
async function incompatiblePair(root) {
  const first = path.join(root, "a.ts");
  const second = path.join(root, "b.ts");
  await generateSource(first, "320x240");
  await generateSource(second, "640x360");
  return [first, second];
}

async function workspaceWith(pieces, extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-spend-"));
  const workDir = path.join(root, ".work", "spend");
  const fragmentsDir = path.join(workDir, "fragments");
  await mkdir(fragmentsDir, { recursive: true });
  const fragments = [];
  for (const [index, source] of pieces.entries()) {
    const destination = path.join(fragmentsDir, `00000${index + 1}.ts`);
    await writeFile(destination, await readFile(source));
    fragments.push({
      index: index + 1,
      path: destination,
      state: "captured",
      bytes: (await stat(destination)).size
    });
  }
  const manifest = {
    version: 1,
    sessionId: "spend",
    canonicalRoomId: "4817762",
    sourceLiveTime: "2026-11-29T20:00:00+08:00",
    reservedOutputPath: path.join(root, "成品", "2026-11-29", "20-00_测试.mp4"),
    state: "finalizing",
    finalizeAttempts: 0,
    fragments,
    ...extra
  };
  const paths = {
    workDir,
    manifestPath: path.join(workDir, "manifest.json"),
    statePath: path.join(workDir, "state.json"),
    fragmentsDir
  };
  await writeFile(paths.manifestPath, JSON.stringify(manifest), "utf8");
  return { root, workDir, paths, manifest };
}

/** Environment where probing is real but the encode is observed-and-stubbed. */
function observingEnv() {
  return {
    ...process.env,
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([process.execPath, observerPath]),
    BILI_REC_FFPROBE_PATH: ffprobePath,
    BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB)
  };
}

async function readObservations(workDir) {
  const text = await readFile(
    path.join(workDir, "encode-observed.log"),
    "utf8"
  ).catch(() => "");
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

test("the fallback encode budget is on disk before the encode runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-spend-src-"));
  const pieces = await incompatiblePair(root);
  const { paths, manifest, workDir } = await workspaceWith(pieces, {
    state: "validating",
    finalizeAttempts: 1
  });

  await finalizeSession({
    manifest,
    paths,
    env: observingEnv(),
    now: new Date()
  }).catch(() => undefined);

  const observed = await readObservations(workDir);
  assert.ok(observed.length >= 1, "the encode fallback must run");
  // At the instant the first encode started, both counters were already on
  // disk: the attempt was advanced, and the fallback budget was spent. The
  // ordering is the point — previously the main loop spent the budget only
  // after the encode returned.
  assert.equal(observed[0].state, "remuxing");
  assert.equal(observed[0].finalizeAttempts, 2, "the attempt is advanced first");
  assert.equal(
    observed[0].reencodeAttempts,
    1,
    "the budget must be spent on disk before the encode that spends it"
  );
  // The stubbed encode produces no real media, so validation fails and the
  // repair path takes over. Its re-encode must see the already-spent budget.
  for (const entry of observed) {
    assert.ok(
      entry.reencodeAttempts >= 1,
      "no encode may start with an unspent budget"
    );
  }
});

test("a spent fallback budget is not offered a second time", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-spend-src-"));
  const pieces = await incompatiblePair(root);
  const { paths, manifest, workDir } = await workspaceWith(pieces, {
    reencodeAttempts: 1
  });

  const result = await finalizeSession({
    manifest,
    paths,
    env: observingEnv(),
    now: new Date()
  });

  assert.equal(result.state, "finalize_failed", result.error);
  assert.match(result.error, /编码后备机会已用尽/);
  assert.equal(
    (await readObservations(workDir)).length,
    0,
    "no encode may run once the budget is spent"
  );
});

test("a decode repair whose candidate is missing still settles", async () => {
  // The candidate the repair would re-encode is gone. This must resolve to a
  // state rather than throwing out of finalization, because a throw here aborts
  // the periodic sweep for every other session.
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-spend-"));
  const workDir = path.join(root, ".work", "damaged");
  const fragmentsDir = path.join(workDir, "fragments");
  await mkdir(fragmentsDir, { recursive: true });
  const manifest = {
    version: 1,
    sessionId: "damaged",
    canonicalRoomId: "4817762",
    sourceLiveTime: "2026-11-29T20:00:00+08:00",
    reservedOutputPath: path.join(root, "成品", "2026-11-29", "20-00_测试.mp4"),
    state: "reencode_required",
    pendingDecodeRepair: true,
    fragments: []
  };
  const paths = {
    workDir,
    manifestPath: path.join(workDir, "manifest.json"),
    statePath: path.join(workDir, "state.json"),
    fragmentsDir
  };
  await writeFile(paths.manifestPath, JSON.stringify(manifest), "utf8");

  const result = await finalizeSession({
    manifest,
    paths,
    env: observingEnv(),
    now: new Date()
  });

  assert.equal(result.state, "finalize_failed", result.error);
  assert.ok(result.error, "a settled failure must carry a reason");
});
