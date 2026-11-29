import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  resolveExecutable,
  runProcess
} from "../src/process-runner.mjs";

test("resolveExecutable finds WinGet-installed tools outside the stale PATH", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-tool-test-"));
  const executable = path.join(
    root,
    "Microsoft",
    "WinGet",
    "Packages",
    "Gyan.FFmpeg_fixture",
    "ffmpeg-test",
    "bin",
    "ffmpeg-fixture.exe"
  );
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, "");
  assert.equal(
    await resolveExecutable("ffmpeg-fixture.exe", { LOCALAPPDATA: root }),
    executable
  );
});

test("runProcess asks a cooperative child to quit before reporting abort", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-abort-test-"));
  const output = path.join(root, "output.ts");
  const marker = path.join(root, "quit.txt");
  const controller = new AbortController();
  const running = runProcess(
    process.execPath,
    [
      path.resolve("test-support/fake-ffmpeg-slow.mjs"),
      "-y",
      output,
      "--q-marker",
      marker
    ],
    { signal: controller.signal }
  );

  await delay(200);
  controller.abort();
  const result = await running;

  assert.equal(result.aborted, true);
  assert.equal(result.code, 0);
  assert.equal(await readFile(marker, "utf8"), "quit\n");
});

test("an aborted FFmpeg recording leaves a fully decodable tail", async () => {
  const ffmpeg = await resolveExecutable("ffmpeg.exe");
  assert.ok(ffmpeg, "FFmpeg is required for the recording regression test");
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-q-test-"));
  const output = path.join(root, "recording.ts");
  const controller = new AbortController();
  const running = runProcess(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-re",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "10",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-f",
      "mpegts",
      "-y",
      output
    ],
    { signal: controller.signal }
  );

  await delay(500);
  controller.abort();
  const result = await running;

  assert.equal(result.aborted, true);
  assert.equal(result.code, 0, result.stderr);
  await access(output, fsConstants.R_OK);
  assert.ok((await stat(output)).size > 0);
  const decoded = await runProcess(ffmpeg, [
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-i",
    output,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-f",
    "null",
    "-"
  ]);
  assert.equal(decoded.code, 0, decoded.stderr);
  assert.equal(decoded.stderr.trim(), "");
});
