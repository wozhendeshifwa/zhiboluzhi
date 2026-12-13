import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { access, mkdtemp, readFile, readdir } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  controlPipePath
} from "../src/control.mjs";
import { resolveRuntimePaths } from "../src/config.mjs";

const cliPath = path.resolve("src/cli.mjs");
const fakeFfmpegPath = path.resolve("test-support/fake-ffmpeg.mjs");
const slowFfmpegPath = path.resolve("test-support/fake-ffmpeg-slow.mjs");

async function runCli(args, { dataDir, outputDir, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        BILI_REC_DATA_DIR: dataDir,
        BILI_REC_OUTPUT_ROOT: outputDir,
        BILI_REC_DISK_FIXTURE_BYTES: String(200 * 1024 ** 3),
        ...env
      },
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

async function isolatedEnvironment() {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-win-test-"));
  return {
    root,
    dataDir: path.join(root, "data"),
    outputDir: path.join(root, "output"),
    pipeKey: `test-${process.pid}-${Date.now()}`
  };
}

async function startOfflineFixture() {
  const state = {
    liveStatus: 0,
    liveTime: "0000-00-00 00:00:00",
    title: "离线测试"
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/room/v1/Room/room_init") {
      response.end(
        JSON.stringify({
          code: 0,
          data: { room_id: 4817762, short_id: 59907 }
        })
      );
      return;
    }
    if (url.pathname === "/room/v1/Room/get_info") {
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            room_id: 4817762,
            uid: 10850097,
            title: state.title,
            live_status: state.liveStatus,
            live_time: state.liveTime
          }
        })
      );
      return;
    }
    if (url.pathname === "/live_user/v1/Master/info") {
      response.end(
        JSON.stringify({
          code: 0,
          data: { info: { uid: 10850097, uname: "独夫之心" } }
        })
      );
      return;
    }
    if (
      url.pathname ===
      "/xlive/web-room/v2/index/getRoomPlayInfo"
    ) {
      const origin = `http://127.0.0.1:${server.address().port}`;
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            playurl_info: {
              playurl: {
                stream: [
                  {
                    protocol_name: "http_stream",
                    format: [
                      {
                        format_name: "flv",
                        codec: [
                          {
                            codec_name: "avc",
                            current_qn: 250,
                            base_url: "/slow.flv",
                            url_info: [
                              { host: origin, extra: "?token=test" }
                            ]
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            }
          }
        })
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ code: 404, message: "not found" }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    state,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

async function waitUntil(check, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) {
      return result;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("等待条件超时");
}

async function fileExists(filename) {
  return access(filename, fsConstants.F_OK).then(
    () => true,
    () => false
  );
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function workerEnv(env, fixture) {
  return {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_PIPE_KEY: env.pipeKey,
    BILI_REC_WORKER_INTERVAL_MS: "100"
  };
}

test("start is single-instance through a named pipe and stop leaves stale state", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  const extraEnv = workerEnv(env, fixture);
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (
        await runCli(["target", "add", "59907"], {
          ...env,
          env: extraEnv
        })
      ).code,
      0
    );

    const first = await runCli(["start"], { ...env, env: extraEnv });
    assert.equal(first.code, 0, first.stderr);
    const firstResult = JSON.parse(first.stdout);
    assert.equal(firstResult.running, true);

    const liveStatus = await runCli(["status", "--json"], {
      ...env,
      env: extraEnv
    });
    assert.equal(liveStatus.code, 0, liveStatus.stderr);
    const liveState = JSON.parse(liveStatus.stdout);
    assert.equal(liveState.worker.running, true);
    assert.equal(liveState.worker.pid, firstResult.pid);
    assert.equal(liveState.stale, false);

    const second = await runCli(["start"], { ...env, env: extraEnv });
    assert.equal(second.code, 0, second.stderr);
    const secondResult = JSON.parse(second.stdout);
    assert.equal(secondResult.alreadyRunning, true);
    assert.equal(secondResult.pid, firstResult.pid);

    const reloaded = await runCli(["reload"], { ...env, env: extraEnv });
    assert.equal(reloaded.code, 0, reloaded.stderr);
    assert.equal(JSON.parse(reloaded.stdout).targets, 1);

    const restarted = await runCli(["restart"], { ...env, env: extraEnv });
    assert.equal(restarted.code, 0, restarted.stderr);
    const restartResult = JSON.parse(restarted.stdout);
    assert.equal(restartResult.running, true);
    assert.notEqual(restartResult.pid, firstResult.pid);

    const stopped = await runCli(["stop"], { ...env, env: extraEnv });
    assert.equal(stopped.code, 0, stopped.stderr);
    const stateText = await readFile(path.join(env.dataDir, "state.json"), "utf8");
    const diskState = JSON.parse(stateText);
    assert.equal(diskState.worker.running, false);

    const stale = await runCli(["status", "--json"], {
      ...env,
      env: extraEnv
    });
    assert.equal(stale.code, 0, stale.stderr);
    const staleState = JSON.parse(stale.stdout);
    assert.equal(staleState.worker.running, false);
    assert.equal(staleState.stale, true);
  } finally {
    await runCli(["stop"], { ...env, env: extraEnv }).catch(() => {});
    await fixture.close();
  }
});

test("ensure restores a crashed worker but respects an explicit stop", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  const extraEnv = workerEnv(env, fixture);
  const context = { ...env, env: extraEnv };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal((await runCli(["target", "add", "59907"], context)).code, 0);
    const started = await runCli(["start"], context);
    assert.equal(started.code, 0, started.stderr);
    const oldPid = JSON.parse(started.stdout).pid;
    process.kill(oldPid, "SIGKILL");
    await waitUntil(async () => {
      const status = await runCli(["status", "--json"], context);
      return !JSON.parse(status.stdout).worker.running;
    });

    const restored = await runCli(["ensure"], context);
    assert.equal(restored.code, 0, restored.stderr);
    const newPid = JSON.parse(restored.stdout).pid;
    assert.notEqual(newPid, oldPid);
    assert.equal(JSON.parse((await runCli(["status", "--json"], context)).stdout).worker.running, true);

    assert.equal((await runCli(["stop"], context)).code, 0);
    const skipped = await runCli(["ensure"], context);
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.equal(JSON.parse(skipped.stdout).skipped, "manual_stop");
    assert.equal(JSON.parse((await runCli(["status", "--json"], context)).stdout).worker.running, false);
  } finally {
    await runCli(["stop"], context).catch(() => undefined);
    await fixture.close();
  }
});

test("live notifications are deduplicated by room and liveTime and failures do not block", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  const notificationPath = path.join(env.root, "notifications.ndjson");
  const extraEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([
      process.execPath,
      fakeFfmpegPath
    ]),
    BILI_REC_NOTIFICATION_BACKEND: "fixture",
    BILI_REC_NOTIFICATION_FIXTURE_PATH: notificationPath
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (
        await runCli(["target", "add", "59907"], {
          ...env,
          env: extraEnv
        })
      ).code,
      0
    );

    fixture.state.liveStatus = 1;
    fixture.state.liveTime = "2026-11-29 20:00:00";
    fixture.state.title = "第一场";
    assert.equal(
      (await runCli(["run", "--once"], { ...env, env: extraEnv })).code,
      0
    );
    assert.equal(
      (await runCli(["run", "--once"], { ...env, env: extraEnv })).code,
      0
    );
    let notifications = (await readFile(notificationPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].canonicalRoomId, "4817762");
    assert.equal(notifications[0].liveTime, "2026-11-29 20:00:00");

    fixture.state.liveTime = "2026-11-29 21:00:00";
    fixture.state.title = "第二场";
    const failedEnv = {
      ...extraEnv,
      BILI_REC_NOTIFICATION_FAIL: "1"
    };
    assert.equal(
      (await runCli(["run", "--once"], { ...env, env: failedEnv })).code,
      1
    );
    const status = await runCli(["status", "--json"], {
      ...env,
      env: failedEnv
    });
    const statusPayload = JSON.parse(status.stdout);
    assert.match(statusPayload.lastError, /notification_failed/);

    assert.equal(
      (await runCli(["run", "--once"], { ...env, env: extraEnv })).code,
      0
    );
    notifications = (await readFile(notificationPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].liveTime, "2026-11-29 21:00:00");
  } finally {
    await fixture.close();
  }
});

test("notify test is distinct from live events and doctor reports actionable health", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  const startupFixturePath = path.join(env.root, "startup-fixture.json");
  const notificationPath = path.join(env.root, "notifications.ndjson");
  const healthyEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_PIPE_KEY: env.pipeKey,
    BILI_REC_WORKER_INTERVAL_MS: "100",
    BILI_REC_FFMPEG_PATH: process.execPath,
    BILI_REC_FFPROBE_PATH: process.execPath,
    BILI_REC_WINDOWS_BACKEND: "fixture",
    BILI_REC_WINDOWS_FIXTURE_PATH: startupFixturePath,
    BILI_REC_WINDOWS_TASK_MODE: "scheduled-task",
    BILI_REC_NOTIFICATION_BACKEND: "fixture",
    BILI_REC_NOTIFICATION_FIXTURE_PATH: notificationPath
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (
        await runCli(["target", "add", "59907"], {
          ...env,
          env: healthyEnv
        })
      ).code,
      0
    );

    const testNotification = await runCli(["notify", "test"], {
      ...env,
      env: healthyEnv
    });
    assert.equal(testNotification.code, 0, testNotification.stderr);
    const notification = JSON.parse(
      (await readFile(notificationPath, "utf8")).trim()
    );
    assert.equal(notification.event, "notification_test");

    const unhealthy = await runCli(["doctor", "--json"], {
      ...env,
      env: {
        ...healthyEnv,
        BILI_REC_FFMPEG_PATH: path.join(env.root, "missing-ffmpeg.exe")
      }
    });
    assert.equal(unhealthy.code, 4, unhealthy.stderr);
    const unhealthyJson = JSON.parse(unhealthy.stdout);
    assert.equal(unhealthyJson.ok, false);
    assert.equal(
      unhealthyJson.checks.find(check => check.name === "ffmpeg").ok,
      false
    );
    assert.equal(
      unhealthyJson.checks.find(check => check.name === "ffprobe").ok,
      true
    );
    assert.equal(
      unhealthyJson.checks.find(check => check.name === "worker").ok,
      false
    );
    assert.equal(
      unhealthyJson.checks.find(check => check.name === "startup").ok,
      false
    );

    const missingProbe = await runCli(["doctor", "--json"], {
      ...env,
      env: {
        ...healthyEnv,
        BILI_REC_FFPROBE_PATH: path.join(env.root, "missing-ffprobe.exe")
      }
    });
    assert.equal(missingProbe.code, 4, missingProbe.stderr);
    assert.equal(
      JSON.parse(missingProbe.stdout).checks.find(
        check => check.name === "ffprobe"
      ).ok,
      false
    );

    assert.equal(
      (
        await runCli(["install-startup"], {
          ...env,
          env: healthyEnv
        })
      ).code,
      0
    );
    assert.equal(
      (await runCli(["start"], { ...env, env: healthyEnv })).code,
      0
    );
    const healthy = await runCli(["doctor", "--json"], {
      ...env,
      env: healthyEnv
    });
    assert.equal(healthy.code, 0, healthy.stdout + healthy.stderr);
    const healthyJson = JSON.parse(healthy.stdout);
    assert.equal(healthyJson.ok, true);
    assert.ok(healthyJson.checks.every(check => check.ok));
  } finally {
    await runCli(["stop"], { ...env, env: healthyEnv }).catch(() => {});
    await fixture.close();
  }
});

test("startup installs through the Windows adapter, reports fallback, and fails loudly", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  const fixturePath = path.join(env.root, "startup-fixture.json");
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    const scheduledEnv = {
      BILI_REC_API_BASE: fixture.baseUrl,
      BILI_REC_WINDOWS_BACKEND: "fixture",
      BILI_REC_WINDOWS_FIXTURE_PATH: fixturePath,
      BILI_REC_WINDOWS_TASK_MODE: "scheduled-task"
    };
    assert.equal(
      (
        await runCli(["target", "add", "59907"], {
          ...env,
          env: scheduledEnv
        })
      ).code,
      0
    );

    const installed = await runCli(["install-startup"], {
      ...env,
      env: scheduledEnv
    });
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(JSON.parse(installed.stdout).mechanism, "scheduled-task");
    assert.match(JSON.parse(installed.stdout).command, / ensure$/);

    const scheduledStatus = await runCli(["startup-status", "--json"], {
      ...env,
      env: scheduledEnv
    });
    assert.equal(scheduledStatus.code, 0, scheduledStatus.stderr);
    assert.equal(
      JSON.parse(scheduledStatus.stdout).mechanism,
      "scheduled-task"
    );

    const fallbackEnv = {
      ...scheduledEnv,
      BILI_REC_WINDOWS_TASK_MODE: "fallback"
    };
    const fallback = await runCli(["install-startup"], {
      ...env,
      env: fallbackEnv
    });
    assert.equal(fallback.code, 0, fallback.stderr);
    assert.equal(
      JSON.parse(fallback.stdout).mechanism,
      "startup-folder-fallback"
    );
    const fallbackStatus = await runCli(["startup-status", "--json"], {
      ...env,
      env: fallbackEnv
    });
    assert.equal(
      JSON.parse(fallbackStatus.stdout).mechanism,
      "startup-folder-fallback"
    );

    const failedEnv = {
      ...scheduledEnv,
      BILI_REC_WINDOWS_TASK_MODE: "denied"
    };
    const failed = await runCli(["install-startup"], {
      ...env,
      env: failedEnv
    });
    assert.equal(failed.code, 5);
    const none = await runCli(["startup-status", "--json"], {
      ...env,
      env: failedEnv
    });
    assert.equal(JSON.parse(none.stdout).mechanism, "none");

    const removed = await runCli(["uninstall-startup"], {
      ...env,
      env: fallbackEnv
    });
    assert.equal(removed.code, 0, removed.stderr);
    const afterRemove = await runCli(["startup-status", "--json"], {
      ...env,
      env: fallbackEnv
    });
    assert.equal(JSON.parse(afterRemove.stdout).mechanism, "none");
  } finally {
    await fixture.close();
  }
});

test("live notification is emitted before a slow recording ends and stop cancels it", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  fixture.state.liveStatus = 1;
  fixture.state.liveTime = "2026-11-29 20:00:00";
  fixture.state.title = "慢速直播";
  const notificationPath = path.join(env.root, "notifications.ndjson");
  const ffmpegPidPath = path.join(env.root, "ffmpeg.pid");
  const extraEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_PIPE_KEY: env.pipeKey,
    BILI_REC_WORKER_INTERVAL_MS: "50",
    BILI_REC_NOTIFICATION_BACKEND: "fixture",
    BILI_REC_NOTIFICATION_FIXTURE_PATH: notificationPath,
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([
      process.execPath,
      slowFfmpegPath
    ]),
    FAKE_FFMPEG_PID_PATH: ffmpegPidPath
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (
        await runCli(["target", "add", "59907"], {
          ...env,
          env: extraEnv
        })
      ).code,
      0
    );
    assert.equal(
      (await runCli(["start"], { ...env, env: extraEnv })).code,
      0
    );

    const notification = await waitUntil(async () => {
      if (!(await fileExists(notificationPath))) {
        return null;
      }
      return JSON.parse((await readFile(notificationPath, "utf8")).trim());
    });
    assert.equal(notification.event, "live_started");
    assert.equal(notification.liveTime, "2026-11-29 20:00:00");

    const ffmpegPid = await waitUntil(async () => {
      if (!(await fileExists(ffmpegPidPath))) {
        return null;
      }
      return Number((await readFile(ffmpegPidPath, "utf8")).trim());
    });
    const workRoot = path.join(env.outputDir, ".work");
    const manifestPath = await waitUntil(async () => {
      const names = await readdir(workRoot).catch(() => []);
      for (const name of names) {
        const filename = path.join(workRoot, name, "manifest.json");
        if (!(await fileExists(filename))) {
          continue;
        }
        const manifest = JSON.parse(await readFile(filename, "utf8"));
        if (manifest.fragments[0]?.state === "recording") {
          return filename;
        }
      }
      return null;
    });
    assert.equal(processExists(ffmpegPid), true);

    const stopped = await runCli(["stop"], { ...env, env: extraEnv });
    assert.equal(stopped.code, 0, stopped.stderr);
    await waitUntil(() => !processExists(ffmpegPid));

    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.state, "interrupted");
    assert.equal(manifest.fragments[0].state, "interrupted");
    const diskState = JSON.parse(
      await readFile(path.join(env.dataDir, "state.json"), "utf8")
    );
    assert.equal(diskState.worker.running, false);
  } finally {
    await runCli(["stop"], { ...env, env: extraEnv }).catch(() => {});
    await fixture.close();
  }
});

test("control operations use unavailable and timeout exit codes", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startOfflineFixture();
  const baseEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_PIPE_KEY: env.pipeKey
  };
  let hangingServer = null;
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (
        await runCli(["target", "add", "59907"], {
          ...env,
          env: baseEnv
        })
      ).code,
      0
    );

    const unavailable = await runCli(["reload"], {
      ...env,
      env: baseEnv
    });
    assert.equal(unavailable.code, 3);

    const controls = resolveRuntimePaths({
      ...process.env,
      BILI_REC_DATA_DIR: env.dataDir
    });
    hangingServer = net.createServer(socket => {
      socket.on("data", () => {});
    });
    await new Promise((resolve, reject) => {
      hangingServer.once("error", reject);
      hangingServer.listen(controlPipePath(baseEnv, controls), resolve);
    });
    const timeoutEnv = {
      ...baseEnv,
      BILI_REC_CONTROL_TIMEOUT_MS: "100"
    };
    assert.equal((await runCli(["reload"], { ...env, env: timeoutEnv })).code, 6);
    assert.equal((await runCli(["stop"], { ...env, env: timeoutEnv })).code, 6);
    assert.equal((await runCli(["start"], { ...env, env: timeoutEnv })).code, 6);
  } finally {
    if (hangingServer) {
      await new Promise(resolve => hangingServer.close(resolve));
    }
    await fixture.close();
  }
});
