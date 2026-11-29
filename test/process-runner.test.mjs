import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveExecutable } from "../src/process-runner.mjs";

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
