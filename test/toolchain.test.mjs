import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  missingToolTargets,
  resolveFfmpegCommand,
  resolveFfprobeCommand
} from "../src/toolchain.mjs";

async function temporaryRoot() {
  return mkdtemp(path.join(os.tmpdir(), "bili-rec-toolchain-test-"));
}

test("an injected command array is used verbatim", async () => {
  const command = ["/interpreter/node.exe", "/scripts/ffmpeg.mjs"];
  assert.deepEqual(
    await resolveFfmpegCommand({ BILI_REC_FFMPEG_COMMAND: JSON.stringify(command) }),
    command
  );
});

test("a configured path is probed and returned as an argv prefix", async () => {
  const root = await temporaryRoot();
  const executable = path.join(root, "bin", "ffmpeg.exe");
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, "");

  assert.deepEqual(
    await resolveFfmpegCommand({ BILI_REC_FFMPEG_PATH: executable }),
    [executable]
  );
  assert.deepEqual(
    await resolveFfprobeCommand({ BILI_REC_FFPROBE_PATH: executable }),
    [executable]
  );
});

test("an undiscoverable configured path falls back to the configured value", async () => {
  const root = await temporaryRoot();
  const missing = path.join(root, "missing-ffmpeg.exe");
  assert.deepEqual(await resolveFfmpegCommand({ BILI_REC_FFMPEG_PATH: missing }), [
    missing
  ]);
  assert.deepEqual(await resolveFfprobeCommand({ BILI_REC_FFPROBE_PATH: missing }), [
    missing
  ]);
});

test("with no configuration the bare tool name is returned", async () => {
  const ffmpeg = await resolveFfmpegCommand({});
  const ffprobe = await resolveFfprobeCommand({});
  assert.equal(ffmpeg.length, 1);
  assert.equal(ffprobe.length, 1);
  assert.ok(ffmpeg[0]);
  assert.ok(ffprobe[0]);
});

test("the FFmpeg command override never affects ffprobe", async () => {
  const command = ["/interpreter/node.exe", "/scripts/ffmpeg.mjs"];
  const ffprobe = await resolveFfprobeCommand({
    BILI_REC_FFMPEG_COMMAND: JSON.stringify(command)
  });
  assert.notDeepEqual(ffprobe, command);
  assert.equal(ffprobe.length, 1);
});

test("a malformed command override is rejected", async () => {
  await assert.rejects(
    resolveFfmpegCommand({ BILI_REC_FFMPEG_COMMAND: "{broken" }),
    /JSON|命令/
  );
  await assert.rejects(
    resolveFfmpegCommand({ BILI_REC_FFMPEG_COMMAND: "[]" }),
    /命令/
  );
});

test("every argv entry of a command is checked, not just the executable", async () => {
  const root = await temporaryRoot();
  const interpreter = path.join(root, "node.exe");
  const script = path.join(root, "ffmpeg.mjs");
  await writeFile(interpreter, "");
  await writeFile(script, "");

  assert.deepEqual(await missingToolTargets([interpreter, script], {}), []);

  const missingScript = path.join(root, "absent.mjs");
  assert.deepEqual(
    await missingToolTargets([interpreter, missingScript], {}),
    [missingScript]
  );
});
