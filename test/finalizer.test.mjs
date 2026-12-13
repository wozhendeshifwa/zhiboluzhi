import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { finalizePendingSessions, finalizeSession } from "../src/finalizer.mjs";
import { resolveExecutable } from "../src/process-runner.mjs";

const cliPath = path.resolve("src/cli.mjs");
const ffmpegPath =
  process.env.FFMPEG_PATH ||
  (await resolveExecutable("ffmpeg.exe")) ||
  "ffmpeg";
const ffprobePath =
  process.env.FFPROBE_PATH ||
  (await resolveExecutable("ffprobe.exe")) ||
  "ffprobe";
const slowFfmpegPath = path.resolve("test-support/fake-ffmpeg-slow.mjs");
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

async function runCli(args, environment, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        BILI_REC_DATA_DIR: environment.dataDir,
        BILI_REC_OUTPUT_ROOT: environment.outputDir,
        BILI_REC_FFMPEG_COMMAND: JSON.stringify([ffmpegPath]),
        BILI_REC_FFPROBE_PATH: ffprobePath,
        BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB),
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
  const child = spawn(process.execPath, [cliPath, ...args], {
    env: {
      ...process.env,
      BILI_REC_DATA_DIR: environment.dataDir,
      BILI_REC_OUTPUT_ROOT: environment.outputDir,
      BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB),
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
  const result = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", code => resolve({ code, stdout, stderr }));
  });
  return { child, result };
}

async function waitUntil(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) {
      return value;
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
}

async function isolatedEnvironment() {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-finalize-"));
  return {
    root,
    dataDir: path.join(root, "data"),
    outputDir: path.join(root, "output"),
    sourcePath: path.join(root, "source.flv")
  };
}

async function generateSource(filename) {
  const result = await run(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "2",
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
    "flv",
    "-y",
    filename
  ]);
  assert.equal(result.code, 0, result.stderr);
}

async function generateIncompatibleTs(filename) {
  const result = await run(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=25",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:sample_rate=48000",
    "-t",
    "1",
    "-c:v",
    "mpeg2video",
    "-c:a",
    "mp2",
    "-f",
    "mpegts",
    "-y",
    filename
  ]);
  assert.equal(result.code, 0, result.stderr);
}

async function generateVideoOnlyTs(filename) {
  const result = await run(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-f",
    "mpegts",
    "-y",
    filename
  ]);
  assert.equal(result.code, 0, result.stderr);
}

async function generateDamagedTs(filename) {
  const result = await run(ffmpegPath, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "6", "-c:v", "libx264", "-preset", "ultrafast",
    "-g", "60", "-pix_fmt", "yuv420p", "-c:a", "aac",
    "-f", "mpegts", "-y", filename
  ]);
  assert.equal(result.code, 0, result.stderr);
  const bytes = await readFile(filename);
  const packetStart = Math.floor(bytes.length * 0.45 / 188) * 188;
  bytes.fill(0, packetStart + 4, packetStart + 124);
  await writeFile(filename, bytes);
}

async function startFixture(sourcePath) {
  const state = {
    liveStatus: 1,
    liveTime: "2026-11-29 20:00:00",
    title: "最终幻想场次"
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/stream.flv") {
      const info = createReadStream(sourcePath);
      response.writeHead(200, { "Content-Type": "video/x-flv" });
      info.pipe(response);
      info.on("error", error => response.destroy(error));
      return;
    }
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
                            base_url: "/stream.flv",
                            url_info: [
                              { host: origin, extra: "?token=source" }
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
  const added = await runCli(
    ["target", "add", "59907"],
    environment,
    apiEnv
  );
  assert.equal(added.code, 0, added.stderr);
}

async function readProbe(filename) {
  const result = await run(ffprobePath, [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    filename
  ]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function sessionWorkspace(environment) {
  const workRoot = path.join(environment.outputDir, ".work");
  const names = await readdir(workRoot);
  assert.equal(names.length, 1);
  const workDir = path.join(workRoot, names[0]);
  const manifestPath = path.join(workDir, "manifest.json");
  return {
    workDir,
    manifestPath,
    manifest: JSON.parse(await readFile(manifestPath, "utf8"))
  };
}

test("a finalizing session publishes one validated MP4 and removes its workspace", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const apiEnv = { BILI_REC_API_BASE: fixture.baseUrl };
  try {
    await addTarget(environment, apiEnv);
    const recorded = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
    });
    assert.equal(recorded.code, 0, recorded.stderr);

    fixture.state.liveStatus = 0;
    const finalized = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:40:00+08:00"
    });
    assert.equal(finalized.code, 0, finalized.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "published");
    const finalPath = status.targets[0].finalPath;
    assert.ok(finalPath);
    await access(finalPath, fsConstants.R_OK);

    const probe = await readProbe(finalPath);
    const streamTypes = probe.streams.map(stream => stream.codec_type);
    assert.ok(streamTypes.includes("video"));
    assert.ok(streamTypes.includes("audio"));
    assert.ok(Number(probe.format.duration) >= 1.5);
    assert.ok((await stat(finalPath)).size > 0);

    assert.deepEqual(
      await readdir(path.join(environment.outputDir, ".work")),
      []
    );
  } finally {
    await fixture.close();
  }
});

test("a video-only source publishes without inventing an audio stream", async () => {
  const environment = await isolatedEnvironment();
  const workDir = path.join(environment.outputDir, ".work", "video-only");
  const fragmentsDir = path.join(workDir, "fragments");
  const fragment = path.join(fragmentsDir, "000001.ts");
  const reservedOutputPath = path.join(
    environment.outputDir,
    "独夫之心",
    "2026-11-29",
    "20-00_video-only.mp4"
  );
  await mkdir(fragmentsDir, { recursive: true });
  await generateVideoOnlyTs(fragment);
  const manifest = {
    version: 1,
    sessionId: "video-only",
    canonicalRoomId: "4817762",
    sourceLiveTime: "2026-11-29T20:00:00+08:00",
    reservedOutputPath,
    state: "finalizing",
    finalizeAttempts: 0,
    fragments: [{ path: fragment, state: "captured", bytes: 1 }]
  };
  const result = await finalizeSession({
    manifest,
    paths: {
      workDir,
      manifestPath: path.join(workDir, "manifest.json"),
      statePath: path.join(workDir, "state.json"),
      fragmentsDir
    },
    env: {
      ...process.env,
      BILI_REC_FFMPEG_COMMAND: JSON.stringify([ffmpegPath]),
      BILI_REC_FFPROBE_PATH: ffprobePath,
      BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB)
    }
  });
  assert.equal(result.state, "published");
  const probe = await readProbe(reservedOutputPath);
  const streamTypes = probe.streams.map(stream => stream.codec_type);
  assert.ok(streamTypes.includes("video"));
  assert.ok(!streamTypes.includes("audio"));
});

test("a damaged video frame is reencoded and published automatically", async () => {
  const environment = await isolatedEnvironment();
  const workDir = path.join(environment.outputDir, ".work", "damaged-frame");
  const fragmentsDir = path.join(workDir, "fragments");
  const fragment = path.join(fragmentsDir, "000001.ts");
  const reservedOutputPath = path.join(
    environment.outputDir, "面试鸭", "2026-12-09", "19-26_damaged.mp4"
  );
  await mkdir(fragmentsDir, { recursive: true });
  await generateDamagedTs(fragment);
  const manifest = {
    version: 1,
    sessionId: "damaged-frame",
    canonicalRoomId: "1989946165",
    sourceLiveTime: "2026-12-09T19:26:25+08:00",
    reservedOutputPath,
    state: "finalizing",
    finalizeAttempts: 0,
    fragments: [{ path: fragment, state: "captured", bytes: (await stat(fragment)).size }]
  };
  const result = await finalizeSession({
    manifest,
    paths: {
      workDir,
      manifestPath: path.join(workDir, "manifest.json"),
      statePath: path.join(workDir, "state.json"),
      fragmentsDir
    },
    env: {
      ...process.env,
      BILI_REC_FFMPEG_COMMAND: JSON.stringify([ffmpegPath]),
      BILI_REC_FFPROBE_PATH: ffprobePath,
      BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB)
    }
  });
  assert.equal(result.state, "published", result.error);
  assert.equal(result.evidence.recoveryMode, "reencoded_after_decode_error");
  await access(reservedOutputPath, fsConstants.R_OK);
});

test("an active repair is not started again by another worker poll", async () => {
  const environment = await isolatedEnvironment();
  const workDir = path.join(environment.outputDir, ".work", "active-repair");
  await mkdir(workDir, { recursive: true });
  const manifest = {
    version: 1,
    sessionId: "active-repair",
    canonicalRoomId: "1989946165",
    sourceLiveTime: "2026-12-09T19:26:25+08:00",
    state: "repairing",
    updatedAt: "2026-12-10T12:00:00+08:00",
    fragments: []
  };
  await writeFile(path.join(workDir, "manifest.json"), JSON.stringify(manifest));
  const results = await finalizePendingSessions({
    outputRoot: environment.outputDir,
    now: new Date("2026-12-10T12:30:00+08:00")
  });
  assert.deepEqual(results, []);
  assert.equal(
    JSON.parse(await readFile(path.join(workDir, "manifest.json"), "utf8")).state,
    "repairing"
  );
});

for (const recoveryState of ["finalize_failed", "repairing"]) {
test(`${recoveryState} decode session can resume the repair fallback`, async () => {
  const environment = await isolatedEnvironment();
  const workDir = path.join(environment.outputDir, ".work", "previously-failed");
  const fragmentsDir = path.join(workDir, "fragments");
  const fragment = path.join(fragmentsDir, "000001.ts");
  const candidate = path.join(workDir, "output.partial.mp4");
  const reservedOutputPath = path.join(
    environment.outputDir, "面试鸭", "2026-12-09", "19-26_recovered.mp4"
  );
  await mkdir(fragmentsDir, { recursive: true });
  await generateDamagedTs(fragment);
  const remuxed = await run(ffmpegPath, [
    "-hide_banner", "-loglevel", "error", "-i", fragment,
    "-c", "copy", "-y", candidate
  ]);
  assert.equal(remuxed.code, 0, remuxed.stderr);
  const manifest = {
    version: 1,
    sessionId: "previously-failed",
    canonicalRoomId: "1989946165",
    sourceLiveTime: "2026-12-09T19:26:25+08:00",
    reservedOutputPath,
    state: recoveryState,
    finalizeAttempts: 2,
    reencodeAttempts: recoveryState === "repairing" ? 1 : 0,
    lastError: "完整解码校验失败: damaged H.264 frame",
    fragments: [{ path: fragment, state: "interrupted", bytes: (await stat(fragment)).size }]
  };
  const result = await finalizeSession({
    manifest,
    paths: {
      workDir,
      manifestPath: path.join(workDir, "manifest.json"),
      statePath: path.join(workDir, "state.json"),
      fragmentsDir
    },
    env: {
      ...process.env,
      BILI_REC_FFMPEG_COMMAND: JSON.stringify([ffmpegPath]),
      BILI_REC_FFPROBE_PATH: ffprobePath,
      BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB)
    }
  });
  assert.equal(result.state, "published", result.error);
  assert.equal(result.evidence.recoveryMode, "reencoded_after_decode_error");
  await access(reservedOutputPath, fsConstants.R_OK);
});
}

test("final publication never overwrites an occupied reserved path", async () => {
  const environment = await isolatedEnvironment();
  const workDir = path.join(environment.outputDir, ".work", "occupied");
  const fragmentsDir = path.join(workDir, "fragments");
  const fragment = path.join(fragmentsDir, "000001.ts");
  const reservedOutputPath = path.join(
    environment.outputDir,
    "独夫之心",
    "2026-11-29",
    "20-00_occupied.mp4"
  );
  await mkdir(fragmentsDir, { recursive: true });
  await mkdir(path.dirname(reservedOutputPath), { recursive: true });
  await writeFile(reservedOutputPath, "existing user file", "utf8");
  await generateSource(fragment);
  const manifest = {
    version: 1,
    sessionId: "occupied",
    canonicalRoomId: "4817762",
    sourceLiveTime: "2026-11-29T20:00:00+08:00",
    reservedOutputPath,
    state: "finalizing",
    finalizeAttempts: 0,
    fragments: [{ path: fragment, state: "captured", bytes: 1 }]
  };
  const result = await finalizeSession({
    manifest,
    paths: {
      workDir,
      manifestPath: path.join(workDir, "manifest.json"),
      statePath: path.join(workDir, "state.json"),
      fragmentsDir
    },
    env: {
      ...process.env,
      BILI_REC_FFMPEG_COMMAND: JSON.stringify([ffmpegPath]),
      BILI_REC_FFPROBE_PATH: ffprobePath,
      BILI_REC_DISK_FIXTURE_BYTES: String(200 * GIB)
    }
  });
  assert.equal(result.state, "finalize_failed");
  assert.match(result.error, /name_conflict/);
  assert.equal(await readFile(reservedOutputPath, "utf8"), "existing user file");
  await access(fragment, fsConstants.R_OK);
  await access(path.join(workDir, "output.partial.mp4"), fsConstants.R_OK);
});

test("a corrupt fragment fails twice and retains all recovery material", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const apiEnv = { BILI_REC_API_BASE: fixture.baseUrl };
  try {
    await addTarget(environment, apiEnv);
    const recorded = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
    });
    assert.equal(recorded.code, 0, recorded.stderr);

    const workspace = await sessionWorkspace(environment);
    const fragment = workspace.manifest.fragments[0];
    await writeFile(fragment.path, "not an mpeg-ts file", "utf8");

    fixture.state.liveStatus = 0;
    const finalized = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:40:00+08:00"
    });
    assert.equal(finalized.code, 1, finalized.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "finalize_failed");
    const manifest = JSON.parse(
      await readFile(workspace.manifestPath, "utf8")
    );
    assert.equal(manifest.state, "finalize_failed");
    assert.equal(manifest.finalizeAttempts, 2);
    assert.equal(await readFile(fragment.path, "utf8"), "not an mpeg-ts file");
    assert.ok(manifest.lastError);
    await access(workspace.workDir, fsConstants.F_OK);
    await assert.rejects(access(manifest.reservedOutputPath));

    const observedAgain = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:41:00+08:00"
    });
    assert.equal(observedAgain.code, 1, observedAgain.stderr);
    const repeatedStatus = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(repeatedStatus.targets[0].phase, "finalize_failed");
    assert.equal(
      JSON.parse(await readFile(workspace.manifestPath, "utf8"))
        .finalizeAttempts,
      2
    );
  } finally {
    await fixture.close();
  }
});

test("insufficient disk space blocks a new session before any recording exists", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_DISK_FIXTURE_BYTES: String(20 * GIB)
  };
  try {
    await addTarget(environment, apiEnv);
    const recorded = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
    });
    assert.equal(recorded.code, 0, recorded.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "blocked_no_space");
    assert.deepEqual(
      await readdir(path.join(environment.outputDir, ".work")).catch(() => []),
      []
    );
  } finally {
    await fixture.close();
  }
});

test("falling disk space aborts an active recording without deleting its fragment", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const diskFixture = path.join(environment.root, "disk-bytes.txt");
  const ffmpegPidPath = path.join(environment.root, "ffmpeg-pid.txt");
  await writeFile(diskFixture, String(200 * GIB), "utf8");
  const apiEnv = {
    BILI_REC_API_BASE: fixture.baseUrl,
    BILI_REC_DISK_FIXTURE_PATH: diskFixture,
    BILI_REC_DISK_CHECK_INTERVAL_MS: "50",
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([
      process.execPath,
      slowFfmpegPath
    ]),
    FAKE_FFMPEG_PID_PATH: ffmpegPidPath
  };
  let running;
  try {
    await addTarget(environment, apiEnv);
    running = spawnCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
    });
    await waitUntil(async () =>
      access(ffmpegPidPath, fsConstants.F_OK).then(
        () => true,
        () => false
      )
    );
    await writeFile(diskFixture, String(8 * GIB), "utf8");

    const result = await Promise.race([
      running.result,
      delay(5000).then(() => ({ timedOut: true }))
    ]);
    if (result.timedOut) {
      await killProcessTree(running.child);
      assert.fail("低空间没有中止正在运行的录制");
    }
    assert.equal(result.code, 0, result.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "disk_paused");
    const workspace = await sessionWorkspace(environment);
    assert.equal(workspace.manifest.state, "disk_paused");
    assert.equal(
      workspace.manifest.fragments[0].state,
      "interrupted_disk"
    );
    assert.ok(workspace.manifest.fragments[0].bytes > 0);

    const pid = Number((await readFile(ffmpegPidPath, "utf8")).trim());
    assert.throws(() => process.kill(pid, 0));
  } finally {
    if (running) {
      await killProcessTree(running.child);
    }
    await fixture.close();
  }
});

test("insufficient space before finalization preserves fragments without publishing", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const sourceEnv = { BILI_REC_API_BASE: fixture.baseUrl };
  try {
    await addTarget(environment, sourceEnv);
    const recorded = await runCli(["run", "--once"], environment, {
      ...sourceEnv,
      BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
    });
    assert.equal(recorded.code, 0, recorded.stderr);

    fixture.state.liveStatus = 0;
    const finalized = await runCli(["run", "--once"], environment, {
      ...sourceEnv,
      BILI_REC_NOW: "2026-11-29T20:40:00+08:00",
      BILI_REC_DISK_FIXTURE_BYTES: String(10 * GIB)
    });
    assert.equal(finalized.code, 0, finalized.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "preserved_no_space");
    const workspace = await sessionWorkspace(environment);
    assert.equal(workspace.manifest.state, "preserved_no_space");
    assert.equal(workspace.manifest.finalizeAttempts || 0, 0);
    await assert.rejects(access(workspace.manifest.reservedOutputPath));
  } finally {
    await fixture.close();
  }
});

test("incompatible fragments use one encode fallback and publish a playable MP4", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const apiEnv = { BILI_REC_API_BASE: fixture.baseUrl };
  try {
    await addTarget(environment, apiEnv);
    for (const now of ["2026-11-29T20:01:00+08:00", "2026-11-29T20:02:00+08:00"]) {
      const recorded = await runCli(["run", "--once"], environment, {
        ...apiEnv,
        BILI_REC_NOW: now
      });
      assert.equal(recorded.code, 0, recorded.stderr);
    }

    const workspace = await sessionWorkspace(environment);
    assert.equal(workspace.manifest.fragments.length, 2);
    await generateIncompatibleTs(
      workspace.manifest.fragments[1].path
    );

    fixture.state.liveStatus = 0;
    const finalized = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:40:00+08:00"
    });
    assert.equal(finalized.code, 0, finalized.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "published");
    const probe = await readProbe(status.targets[0].finalPath);
    assert.equal(
      probe.streams.find(stream => stream.codec_type === "video").codec_name,
      "h264"
    );
    assert.equal(
      probe.streams.find(stream => stream.codec_type === "audio").codec_name,
      "aac"
    );
  } finally {
    await fixture.close();
  }
});

test("a verified candidate resumes publication after a pre-publish crash", async () => {
  const environment = await isolatedEnvironment();
  await generateSource(environment.sourcePath);
  const fixture = await startFixture(environment.sourcePath);
  const apiEnv = { BILI_REC_API_BASE: fixture.baseUrl };
  try {
    await addTarget(environment, apiEnv);
    const recorded = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:01:00+08:00"
    });
    assert.equal(recorded.code, 0, recorded.stderr);

    const workspace = await sessionWorkspace(environment);
    const candidate = path.join(workspace.workDir, "output.partial.mp4");
    const prepared = await run(ffmpegPath, [
      "-hide_banner",
      "-loglevel",
      "warning",
      "-i",
      workspace.manifest.fragments[0].path,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      "-y",
      candidate
    ]);
    assert.equal(prepared.code, 0, prepared.stderr);
    workspace.manifest.state = "verified";
    workspace.manifest.finalizeAttempts = 1;
    await writeFile(
      workspace.manifestPath,
      `${JSON.stringify(workspace.manifest, null, 2)}\n`,
      "utf8"
    );

    fixture.state.liveStatus = 0;
    const finalized = await runCli(["run", "--once"], environment, {
      ...apiEnv,
      BILI_REC_NOW: "2026-11-29T20:40:00+08:00"
    });
    assert.equal(finalized.code, 0, finalized.stderr);

    const status = JSON.parse(
      await readFile(path.join(environment.dataDir, "state.json"), "utf8")
    );
    assert.equal(status.targets[0].phase, "published");
    await access(status.targets[0].finalPath, fsConstants.R_OK);
    assert.deepEqual(
      await readdir(path.join(environment.outputDir, ".work")),
      []
    );
  } finally {
    await fixture.close();
  }
});
