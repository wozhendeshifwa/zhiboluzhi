import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  readFile,
  readdir
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const cliPath = path.resolve("src/cli.mjs");
const fakeFfmpegPath = path.resolve("test-support/fake-ffmpeg.mjs");

async function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, ...env },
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

function stream(origin, { protocol, format, codec, pathname, token }) {
  return {
    protocol_name: protocol,
    format: [
      {
        format_name: format,
        codec: [
          {
            codec_name: codec,
            current_qn: 250,
            base_url: pathname,
            url_info: [{ host: origin, extra: `?token=${token}` }]
          }
        ]
      }
    ]
  };
}

async function startTwoRoomFixture() {
  const rooms = new Map([
    [
      "59907",
      {
        canonical: "4817762",
        uid: "10850097",
        name: "独夫之心",
        token: "one"
      }
    ],
    [
      "60000",
      {
        canonical: "4860000",
        uid: "90060000",
        name: "第二目标",
        token: "fail"
      }
    ]
  ]);
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/room/v1/Room/room_init") {
      const room = rooms.get(url.searchParams.get("id"));
      response.end(
        JSON.stringify({
          code: 0,
          data: { room_id: Number(room.canonical), short_id: Number(url.searchParams.get("id")) }
        })
      );
      return;
    }
    if (url.pathname === "/room/v1/Room/get_info") {
      const room = [...rooms.values()].find(
        candidate => candidate.canonical === url.searchParams.get("room_id")
      );
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            room_id: Number(room.canonical),
            uid: Number(room.uid),
            title: `直播-${room.token}`,
            live_status: 1,
            live_time: "2026-11-29 20:00:00"
          }
        })
      );
      return;
    }
    if (url.pathname === "/live_user/v1/Master/info") {
      const room = [...rooms.values()].find(
        candidate => candidate.uid === url.searchParams.get("uid")
      );
      response.end(
        JSON.stringify({
          code: 0,
          data: { info: { uid: Number(room.uid), uname: room.name } }
        })
      );
      return;
    }
    if (
      url.pathname ===
      "/xlive/web-room/v2/index/getRoomPlayInfo"
    ) {
      const room = [...rooms.values()].find(
        candidate => candidate.canonical === url.searchParams.get("room_id")
      );
      const origin = `http://127.0.0.1:${server.address().port}`;
      const pathname =
        room.token === "fail" ? "/fail/stream.flv" : "/one.flv";
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            playurl_info: {
              playurl: {
                stream: [
                  stream(origin, {
                    protocol: "http_hls",
                    format: "fmp4",
                    codec: "hevc",
                    pathname: "/low-priority.m4s",
                    token: room.token
                  }),
                  stream(origin, {
                    protocol: "http_hls",
                    format: "ts",
                    codec: "avc",
                    pathname: "/hls.m3u8",
                    token: room.token
                  }),
                  stream(origin, {
                    protocol: "http_stream",
                    format: "flv",
                    codec: "avc",
                    pathname,
                    token: room.token
                  })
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
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

test("two live targets record concurrently and one failure does not stop the other", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-two-room-"));
  const env = {
    BILI_REC_DATA_DIR: path.join(root, "data"),
    BILI_REC_OUTPUT_ROOT: path.join(root, "output"),
    BILI_REC_DISK_FIXTURE_BYTES: String(200 * 1024 ** 3),
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([
      process.execPath,
      fakeFfmpegPath
    ]),
    BILI_REC_FFMPEG_LOG: path.join(root, "ffmpeg.log"),
    FAKE_FFMPEG_LOG: path.join(root, "ffmpeg.log"),
    FAKE_FFMPEG_FAIL_SUBSTRING: "/fail/"
  };
  const fixture = await startTwoRoomFixture();
  env.BILI_REC_API_BASE = fixture.baseUrl;
  try {
    assert.equal((await runCli(["init"], env)).code, 0);
    assert.equal(
      (await runCli(["target", "add", "59907"], env)).code,
      0
    );
    assert.equal(
      (await runCli(["target", "add", "60000"], env)).code,
      0
    );

    const run = await runCli(["run", "--once"], env);
    assert.equal(run.code, 1);
    const status = JSON.parse(
      await readFile(path.join(env.BILI_REC_DATA_DIR, "state.json"), "utf8")
    );
    assert.deepEqual(
      status.targets.map(target => target.phase).sort(),
      ["error", "reconnecting"]
    );

    const workRoot = path.join(env.BILI_REC_OUTPUT_ROOT, ".work");
    const manifests = [];
    for (const name of await readdir(workRoot)) {
      manifests.push(
        JSON.parse(
          await readFile(path.join(workRoot, name, "manifest.json"), "utf8")
        )
      );
    }
    assert.equal(manifests.length, 2);
    const successful = manifests.find(
      manifest => manifest.canonicalRoomId === "4817762"
    );
    const failed = manifests.find(
      manifest => manifest.canonicalRoomId === "4860000"
    );
    assert.equal(successful.fragments[0].state, "captured");
    assert.equal(successful.fragments[0].protocol, "http_stream");
    assert.equal(successful.fragments[0].codec, "avc");
    assert.equal(failed.fragments[0].state, "failed");

    const invocations = (await readFile(env.FAKE_FFMPEG_LOG, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.equal(invocations.length, 1);
    assert.ok(
      invocations[0].args.some(arg => String(arg).includes("/one.flv"))
    );
    assert.ok(
      !invocations[0].args.some(arg => String(arg).includes("/hls.m3u8"))
    );
  } finally {
    await fixture.close();
  }
});
