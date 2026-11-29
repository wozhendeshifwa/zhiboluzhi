import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  initializeConfig,
  readConfig,
  resolveRuntimePaths,
  saveConfig
} from "../src/config.mjs";
import { writeLog } from "../src/logger.mjs";

test("logs prune by retention and enforce a total byte cap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-log-test-"));
  const env = {
    BILI_REC_DATA_DIR: path.join(root, "data"),
    BILI_REC_OUTPUT_ROOT: path.join(root, "output"),
    BILI_REC_LOG_MAX_BYTES: "80"
  };
  const paths = resolveRuntimePaths(env);
  await initializeConfig(paths);
  const config = await readConfig(paths);
  config.logging.retentionDays = 2;
  await saveConfig(paths, config);
  await mkdir(paths.logDir, { recursive: true });
  await writeFile(path.join(paths.logDir, "recorder-2026-11-20.log"), "old\n");
  await writeFile(
    path.join(paths.logDir, "recorder-2026-11-28.log"),
    "x".repeat(24)
  );
  await writeFile(path.join(paths.logDir, "unrelated.log"), "keep\n");

  const previous = process.env.BILI_REC_LOG_MAX_BYTES;
  process.env.BILI_REC_LOG_MAX_BYTES = "80";
  try {
    const result = await writeLog(
      paths,
      "info",
      "retention_test",
      {},
      new Date("2026-11-29T20:00:00+08:00")
    );
    assert.equal(result.ok, true);
  } finally {
    if (previous === undefined) {
      delete process.env.BILI_REC_LOG_MAX_BYTES;
    } else {
      process.env.BILI_REC_LOG_MAX_BYTES = previous;
    }
  }

  const files = await readdir(paths.logDir);
  assert.ok(!files.includes("recorder-2026-11-20.log"));
  assert.ok(files.includes("recorder-2026-11-28.log"));
  assert.ok(files.includes("recorder-2026-11-29.log"));
  assert.ok(files.includes("unrelated.log"));
  const total = (
    await Promise.all(
      files
        .filter(name => name.startsWith("recorder-"))
        .map(name => stat(path.join(paths.logDir, name)))
    )
  ).reduce((sum, info) => sum + info.size, 0);
  assert.ok(total <= 80, `expected <= 80 bytes, received ${total}`);
});
