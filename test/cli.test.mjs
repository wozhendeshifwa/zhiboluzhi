import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const cliPath = path.resolve("src/cli.mjs");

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
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-test-"));
  return {
    root,
    dataDir: path.join(root, "data"),
    outputDir: path.join(root, "output")
  };
}

async function startBilibiliFixture() {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/room/v1/Room/getRoomInfoOld") {
      const uid = url.searchParams.get("mid");
      const roomId = uid === "3546383483144655" ? "1989946165" : null;
      response.end(
        JSON.stringify(
          roomId
            ? {
                code: 0,
                data: {
                  uid: Number(uid),
                  roomid: Number(roomId),
                  url: `https://live.bilibili.com/${roomId}`
                }
              }
            : { code: 0, data: null }
        )
      );
      return;
    }
    if (url.pathname === "/room/v1/Room/room_init") {
      const input = url.searchParams.get("id");
      const canonical = new Map([
        ["59907", "4817762"],
        ["60000", "4860000"],
        ["60001", "4860001"]
      ]).get(input) || input;
      response.end(
        JSON.stringify({
          code: 0,
          data: { room_id: Number(canonical), short_id: Number(input) }
        })
      );
      return;
    }
    if (url.pathname === "/room/v1/Room/get_info") {
      const roomId = url.searchParams.get("room_id");
      const uid =
        roomId === "4817762"
          ? "10850097"
          : roomId === "1989946165"
            ? "3546383483144655"
            : `9${roomId}`;
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            room_id: Number(roomId),
            uid: Number(uid),
            title: `fixture-${roomId}`,
            live_status: 0
          }
        })
      );
      return;
    }
    if (url.pathname === "/live_user/v1/Master/info") {
      const uid = url.searchParams.get("uid");
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            info: {
              uid: Number(uid),
              uname: uid === "10850097" ? "独夫之心" : `fixture-${uid}`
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
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

test("init creates a valid configuration and does not overwrite it", async () => {
  const env = await isolatedEnvironment();
  const first = await runCli(["init"], env);
  assert.equal(first.code, 0, first.stderr);

  const configPath = path.join(env.dataDir, "config.json");
  const original = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(original.version, 1);
  assert.equal(original.outputRoot, env.outputDir);
  assert.deepEqual(original.targets, []);

  await writeFile(
    configPath,
    `${JSON.stringify({ ...original, marker: "keep-me" }, null, 2)}\n`,
    "utf8"
  );
  const second = await runCli(["init"], env);
  assert.equal(second.code, 0, second.stderr);
  const after = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(after.marker, "keep-me");
});

test("config validate accepts a valid config and rejects malformed JSON", async () => {
  const env = await isolatedEnvironment();
  assert.equal((await runCli(["init"], env)).code, 0);

  const valid = await runCli(["config", "validate"], env);
  assert.equal(valid.code, 0, valid.stderr);

  await writeFile(path.join(env.dataDir, "config.json"), "{broken", "utf8");
  const invalid = await runCli(["config", "validate"], env);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /配置|JSON/i);
});

test("target add resolves canonical room, rejects duplicates, and enforces two targets", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: { BILI_REC_API_BASE: fixture.baseUrl }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);

    const added = await runCli(["target", "add", "59907"], fixtureEnv);
    assert.equal(added.code, 0, added.stderr);

    const listed = await runCli(["target", "list", "--json"], fixtureEnv);
    assert.equal(listed.code, 0, listed.stderr);
    const payload = JSON.parse(listed.stdout);
    assert.equal(payload.targets.length, 1);
    assert.equal(payload.targets[0].canonicalRoomId, "4817762");
    assert.equal(payload.targets[0].name, "独夫之心");

    const duplicate = await runCli(
      ["target", "add", "4817762"],
      fixtureEnv
    );
    assert.equal(duplicate.code, 2);

    assert.equal(
      (await runCli(["target", "add", "60000"], fixtureEnv)).code,
      0
    );
    const third = await runCli(["target", "add", "60001"], fixtureEnv);
    assert.equal(third.code, 2);
    assert.match(third.stderr, /最多|两个/);
  } finally {
    await fixture.close();
  }
});

test("target add resolves a Bilibili space homepage", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: { BILI_REC_API_BASE: fixture.baseUrl }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    const added = await runCli(
      [
        "target",
        "add",
        "https://space.bilibili.com/3546383483144655?spm_id_from=333.337.0.0"
      ],
      fixtureEnv
    );
    assert.equal(added.code, 0, added.stderr);
    const target = JSON.parse(added.stdout).target;
    assert.equal(target.uid, "3546383483144655");
    assert.equal(target.roomId, "1989946165");
    assert.equal(target.canonicalRoomId, "1989946165");
    assert.equal(target.name, "fixture-3546383483144655");
  } finally {
    await fixture.close();
  }
});

test("target remove leaves recordings untouched and keeps only five config backups", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: { BILI_REC_API_BASE: fixture.baseUrl }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    for (let index = 0; index < 4; index += 1) {
      assert.equal(
        (await runCli(["target", "add", "59907"], fixtureEnv)).code,
        0
      );
      assert.equal(
        (await runCli(["target", "remove", "59907"], fixtureEnv)).code,
        0
      );
    }

    const recording = path.join(env.outputDir, "独夫之心", "keep.mp4");
    await mkdir(path.dirname(recording), { recursive: true });
    await writeFile(recording, "existing recording", "utf8");
    assert.equal(
      (await runCli(["target", "add", "59907"], fixtureEnv)).code,
      0
    );
    assert.equal(
      (await runCli(["target", "remove", "4817762"], fixtureEnv)).code,
      0
    );
    assert.equal(await readFile(recording, "utf8"), "existing recording");

    const backups = await readdir(path.join(env.dataDir, "config-backups"));
    assert.equal(backups.length, 5);
    const listed = await runCli(["target", "list", "--json"], env);
    assert.deepEqual(JSON.parse(listed.stdout).targets, []);
  } finally {
    await fixture.close();
  }
});

test("run --once observes 59907 as offline without creating recording files", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: { BILI_REC_API_BASE: fixture.baseUrl }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (await runCli(["target", "add", "59907"], fixtureEnv)).code,
      0
    );

    const run = await runCli(["run", "--once"], fixtureEnv);
    assert.equal(run.code, 0, run.stderr);

    const status = await runCli(["status", "--json"], env);
    assert.equal(status.code, 0, status.stderr);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.targets.length, 1);
    assert.equal(payload.targets[0].canonicalRoomId, "4817762");
    assert.equal(payload.targets[0].phase, "offline");
    assert.equal(payload.targets[0].liveStatus, 0);

    const logs = await runCli(["logs", "tail", "--lines", "20"], env);
    assert.equal(logs.code, 0, logs.stderr);
    assert.match(logs.stdout, /room_offline/);

    const outputEntries = await readdir(env.outputDir).catch(() => []);
    assert.deepEqual(outputEntries, []);
  } finally {
    await fixture.close();
  }
});

test("log write failure is visible in status and does not block monitoring", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: { BILI_REC_API_BASE: fixture.baseUrl }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (await runCli(["target", "add", "59907"], fixtureEnv)).code,
      0
    );
    await writeFile(path.join(env.dataDir, "logs"), "not a directory", "utf8");

    const run = await runCli(["run", "--once"], fixtureEnv);
    assert.equal(run.code, 0, run.stderr);
    const status = await runCli(["status", "--json"], env);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.targets[0].phase, "offline");
    assert.match(payload.lastError, /log_write_failed/);
  } finally {
    await fixture.close();
  }
});

test("config validate rejects secrets", async () => {
  const env = await isolatedEnvironment();
  assert.equal((await runCli(["init"], env)).code, 0);
  const configPath = path.join(env.dataDir, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.cookie = "SESSDATA=secret";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

  const result = await runCli(["config", "validate"], env);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /敏感字段|Cookie/i);
});

test("status reports output volume capacity without a running worker", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: {
      BILI_REC_API_BASE: fixture.baseUrl,
      BILI_REC_DISK_FIXTURE_BYTES: String(120 * 1024 ** 3)
    }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (await runCli(["target", "add", "59907"], fixtureEnv)).code,
      0
    );
    const status = await runCli(["status", "--json"], {
      ...env,
      env: { BILI_REC_DISK_FIXTURE_BYTES: String(120 * 1024 ** 3) }
    });
    assert.equal(status.code, 0, status.stderr);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.stale, true);
    assert.equal(payload.disk.outputRoot, env.outputDir);
    assert.equal(payload.disk.availableBytes, 120 * 1024 ** 3);
    assert.equal(payload.disk.availableGiB, 120);
    assert.equal(payload.disk.safetyReserveBytes, 10 * 1024 ** 3);
  } finally {
    await fixture.close();
  }
});

test("status overlays an active persisted recording while worker state is stale", async () => {
  const env = await isolatedEnvironment();
  const fixture = await startBilibiliFixture();
  const fixtureEnv = {
    ...env,
    env: { BILI_REC_API_BASE: fixture.baseUrl }
  };
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (await runCli(["target", "add", "59907"], fixtureEnv)).code,
      0
    );
    const sessionId = "active-session";
    const workDir = path.join(env.outputDir, ".work", sessionId);
    await mkdir(path.join(workDir, "fragments"), { recursive: true });
    await writeFile(
      path.join(workDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        sessionId,
        canonicalRoomId: "4817762",
        sourceLiveTime: "2026-11-29T22:20:43+08:00",
        state: "recording",
        fragments: [
          {
            index: 1,
            path: path.join(workDir, "fragments", "000001.ts"),
            state: "recording",
            bytes: 1234,
            codec: "avc",
            quality: 250,
            protocol: "http_stream"
          }
        ],
        lastError: null
      }),
      "utf8"
    );
    const status = await runCli(["status", "--json"], {
      ...env,
      env: { BILI_REC_DISK_FIXTURE_BYTES: String(120 * 1024 ** 3) }
    });
    assert.equal(status.code, 0, status.stderr);
    const target = JSON.parse(status.stdout).targets[0];
    assert.equal(target.phase, "recording");
    assert.equal(target.sessionId, sessionId);
    assert.equal(target.fragmentCount, 1);
    assert.equal(target.currentFragment.bytes, 1234);
  } finally {
    await fixture.close();
  }
});
