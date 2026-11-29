import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  readFile,
  readdir,
  stat
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const cliPath = path.resolve("src/cli.mjs");
const fakeFfmpegPath = path.resolve("test-support/fake-ffmpeg.mjs");
const slowFfmpegPath = path.resolve("test-support/fake-ffmpeg-slow.mjs");

async function isolatedEnvironment() {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-live-test-"));
  return {
    root,
    dataDir: path.join(root, "data"),
    outputDir: path.join(root, "output"),
    ffmpegLog: path.join(root, "ffmpeg.log")
  };
}

async function runCli(args, environment, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        BILI_REC_DATA_DIR: environment.dataDir,
        BILI_REC_OUTPUT_ROOT: environment.outputDir,
        BILI_REC_DISK_FIXTURE_BYTES: String(200 * 1024 ** 3),
        BILI_REC_FFMPEG_COMMAND: JSON.stringify([
          process.execPath,
          fakeFfmpegPath
        ]),
        FAKE_FFMPEG_LOG: environment.ffmpegLog,
        ...extraEnv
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

function spawnCli(args, environment, extraEnv = {}) {
  return spawn(process.execPath, [cliPath, ...args], {
    env: {
      ...process.env,
      BILI_REC_DATA_DIR: environment.dataDir,
      BILI_REC_OUTPUT_ROOT: environment.outputDir,
      BILI_REC_DISK_FIXTURE_BYTES: String(200 * 1024 ** 3),
      ...extraEnv
    },
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"]
  });
}

async function waitUntil(check, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) {
      return result;
    }
    await delay(50);
  }
  throw new Error("等待条件超时");
}

async function killProcessTree(child) {
  if (!child.pid || child.exitCode !== null) {
    return;
  }
  await new Promise(resolve => {
    const killer = spawn(
      "taskkill.exe",
      ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" }
    );
    killer.once("exit", resolve);
    killer.once("error", resolve);
  });
  await new Promise(resolve => {
    if (child.exitCode !== null) {
      resolve();
    } else {
      child.once("exit", resolve);
      setTimeout(resolve, 3000);
    }
  });
}

async function startLiveFixture(initialState = {}) {
  const state = {
    liveStatus: 1,
    liveTime: "2026-11-29 20:00:00",
    playToken: "fresh-1",
    infoCalls: 0,
    offlineAfterInfoCalls: null,
    ...initialState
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
      state.infoCalls += 1;
      if (
        state.offlineAfterInfoCalls &&
        state.infoCalls >= state.offlineAfterInfoCalls
      ) {
        state.liveStatus = 0;
      }
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            room_id: 4817762,
            uid: 10850097,
            title: "测试直播",
            live_status: state.liveStatus,
            live_time:
              state.liveStatus === 1
                ? state.liveTime
                : "0000-00-00 00:00:00"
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
                            base_url: "/live/stream.flv",
                            url_info: [
                              {
                                host: origin,
                                extra: `?token=${state.playToken}`
                              }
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

async function addTarget(environment, apiEnv) {
  assert.equal((await runCli(["init"], environment)).code, 0);
  assert.equal(
    (await runCli(["target", "add", "59907"], environment, apiEnv)).code,
    0
  );
}

async function readManifests(environment) {
  const workRoot = path.join(environment.outputDir, ".work");
  const manifests = [];
  for (const name of await readdir(workRoot)) {
    manifests.push(
      JSON.parse(
        await readFile(path.join(workRoot, name, "manifest.json"), "utf8")
      )
    );
  }
  return manifests.sort((left, right) =>
    left.sourceLiveTime.localeCompare(right.sourceLiveTime)
  );
}

test("live room creates a persisted session and first MPEG-TS fragment", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture();
  const apiEnv = { BILI_REC_API_BASE: fixture.baseUrl };
  try {
    await addTarget(environment, apiEnv);
    const run = await runCli(["run", "--once"], environment, apiEnv);
    assert.equal(run.code, 0, run.stderr);

    const manifests = await readManifests(environment);
    assert.equal(manifests.length, 1);
    const manifest = manifests[0];
    assert.equal(manifest.canonicalRoomId, "4817762");
    assert.equal(manifest.sourceLiveTime, "2026-11-29T20:00:00+08:00");
    assert.equal(manifest.fragments.length, 1);
    assert.equal(manifest.fragments[0].index, 1);
    assert.equal(
      await readFile(manifest.fragments[0].path, "utf8"),
      "FAKE_MPEG_TS\n"
    );

    const invocations = (await readFile(environment.ffmpegLog, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.equal(invocations.length, 1);
    assert.ok(invocations[0].args.includes("-f"));
    assert.ok(invocations[0].args.includes("mpegts"));
    assert.ok(
      invocations[0].args.some(arg =>
        String(arg).includes("/live/stream.flv")
      )
    );
  } finally {
    await fixture.close();
  }
});

test("room status is checked while a long recording connection stays open", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture({ offlineAfterInfoCalls: 3 });
  const ffmpegPidPath = path.join(environment.root, "ffmpeg-pid.txt");
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([
      process.execPath,
      slowFfmpegPath
    ]),
    BILI_REC_ROOM_CHECK_INTERVAL_MS: "50",
    FAKE_FFMPEG_PID_PATH: ffmpegPidPath
  };
  try {
    await addTarget(environment, apiEnv);
    const result = await Promise.race([
      runCli(["run", "--once"], environment, {
        ...apiEnv,
        BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
      }),
      delay(5000).then(() => ({ timedOut: true }))
    ]);
    assert.ok(!result.timedOut, "room polling did not interrupt recording");
    assert.equal(result.code, 0, result.stderr);
    assert.ok(fixture.state.infoCalls >= 3);
    const manifests = await readManifests(environment);
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].state, "awaiting_reconnect");
    assert.equal(manifests[0].fragments[0].state, "interrupted");
  } finally {
    await fixture.close();
  }
});

test("cross-midnight live time reserves the opening date and time", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture({
    liveTime: "2026-11-29 23:55:00"
  });
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_NOW: "2026-11-29T23:56:00+08:00"
  };
  try {
    await addTarget(environment, apiEnv);
    assert.equal(
      (await runCli(["run", "--once"], environment, apiEnv)).code,
      0
    );
    const manifests = await readManifests(environment);
    assert.equal(manifests.length, 1);
    assert.equal(
      manifests[0].reservedOutputPath,
      path.join(
        environment.outputDir,
        "独夫之心",
        "2026-11-29",
        "23-55_测试直播.mp4"
      )
    );
  } finally {
    await fixture.close();
  }
});

test("same live time appends to one session and a new live time starts another", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture();
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
  };
  try {
    await addTarget(environment, apiEnv);
    assert.equal(
      (await runCli(["run", "--once"], environment, apiEnv)).code,
      0
    );

    fixture.state.playToken = "fresh-2";
    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T20:10:00+08:00"
        })
      ).code,
      0
    );

    let manifests = await readManifests(environment);
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].sourceLiveTime, "2026-11-29T20:00:00+08:00");
    assert.deepEqual(
      manifests[0].fragments.map(fragment => fragment.index),
      [1, 2]
    );
    assert.equal(manifests[0].state, "reconnecting");

    const invocations = (await readFile(environment.ffmpegLog, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.equal(invocations.length, 2);
    assert.ok(
      invocations[0].args.some(arg => String(arg).includes("token=fresh-1"))
    );
    assert.ok(
      invocations[1].args.some(arg => String(arg).includes("token=fresh-2"))
    );

    fixture.state.liveTime = "2026-11-29 21:00:00";
    fixture.state.playToken = "fresh-3";
    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T21:01:00+08:00"
        })
      ).code,
      1
    );
    manifests = await readManifests(environment);
    assert.equal(manifests.length, 2);
    assert.equal(manifests[0].state, "finalize_failed");
    assert.equal(manifests[1].sourceLiveTime, "2026-11-29T21:00:00+08:00");
    assert.equal(manifests[1].fragments.length, 1);
    assert.notEqual(
      manifests[0].reservedOutputPath,
      manifests[1].reservedOutputPath
    );
  } finally {
    await fixture.close();
  }
});

test("offline room keeps the session for 30 minutes then finalizes it", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture();
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
  };
  try {
    await addTarget(environment, apiEnv);
    assert.equal(
      (await runCli(["run", "--once"], environment, apiEnv)).code,
      0
    );
    fixture.state.liveStatus = 0;
    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T20:10:00+08:00"
        })
      ).code,
      0
    );
    let status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "awaiting_reconnect");

    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T20:40:00+08:00"
        })
      ).code,
      1
    );
    status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "finalize_failed");
  } finally {
    await fixture.close();
  }
});

test("missing live time only resumes within five minutes and records degraded identity", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture({ liveTime: "" });
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_NOW: "2026-11-29T22:00:00+08:00"
  };
  try {
    await addTarget(environment, apiEnv);
    assert.equal(
      (await runCli(["run", "--once"], environment, apiEnv)).code,
      0
    );
    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T22:04:00+08:00"
        })
      ).code,
      0
    );
    let manifests = await readManifests(environment);
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].identityDegraded, true);
    assert.equal(manifests[0].fragments.length, 2);

    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T22:10:00+08:00"
        })
      ).code,
      1
    );
    manifests = await readManifests(environment);
    assert.equal(manifests.length, 2);
    assert.equal(manifests[0].state, "finalize_failed");
    assert.equal(manifests[1].identityDegraded, true);
  } finally {
    await fixture.close();
  }
});

test("two sessions in the same minute reserve distinct output paths", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture({
    liveTime: "2026-11-29 20:00:10"
  });
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
  };
  try {
    await addTarget(environment, apiEnv);
    assert.equal(
      (await runCli(["run", "--once"], environment, apiEnv)).code,
      0
    );
    fixture.state.liveTime = "2026-11-29 20:00:40";
    assert.equal(
      (
        await runCli(["run", "--once"], environment, {
          ...apiEnv,
          BILI_REC_NOW: "2026-11-29T20:02:00+08:00"
        })
      ).code,
      1
    );

    const manifests = await readManifests(environment);
    assert.equal(manifests.length, 2);
    assert.equal(
      path.basename(manifests[0].reservedOutputPath),
      "20-00_测试直播.mp4"
    );
    assert.equal(
      path.basename(manifests[1].reservedOutputPath),
      "20-00_测试直播_2.mp4"
    );
  } finally {
    await fixture.close();
  }
});

test("a killed worker preserves its partial fragment and resumes the same session", async () => {
  const environment = await isolatedEnvironment();
  const fixture = await startLiveFixture();
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_NOW: "2026-11-29T20:05:00+08:00"
  };
  try {
    await addTarget(environment, apiEnv);
    const child = spawnCli(["run"], environment, {
      ...apiEnv,
      BILI_REC_FFMPEG_COMMAND: JSON.stringify([
        process.execPath,
        slowFfmpegPath
      ])
    });
    let interruptedManifest;
    try {
      interruptedManifest = await waitUntil(async () => {
        const workRoot = path.join(environment.outputDir, ".work");
        const names = await readdir(workRoot).catch(() => []);
        if (names.length !== 1) {
          return null;
        }
        const manifest = JSON.parse(
          await readFile(
            path.join(workRoot, names[0], "manifest.json"),
            "utf8"
          )
        );
        if (manifest.fragments[0]?.state !== "recording") {
          return null;
        }
        const info = await stat(manifest.fragments[0].path).catch(() => null);
        return info?.size ? manifest : null;
      });
    } finally {
      await killProcessTree(child);
    }

    const resumed = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:10:00+08:00"
    });
    assert.equal(resumed.code, 0, resumed.stderr);
    const manifests = await readManifests(environment);
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].sessionId, interruptedManifest.sessionId);
    assert.deepEqual(
      manifests[0].fragments.map(fragment => fragment.state),
      ["interrupted", "captured"]
    );
    assert.ok(manifests[0].fragments[0].bytes > 0);
  } finally {
    await fixture.close();
  }
});
