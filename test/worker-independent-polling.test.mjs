import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDefaultConfig } from "../src/config.mjs";

const cliPath = path.resolve("src/cli.mjs");
const slowFfmpegPath = path.resolve("test-support/fake-ffmpeg-slow.mjs");

function runCli(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, command], {
      env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", code => resolve({ code, stderr }));
  });
}

async function waitUntil(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error("target was not polled while the other target recorded");
}

test("one long recording does not stop polling another target", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bili-rec-independent-"));
  const dataDir = path.join(root, "data");
  const outputRoot = path.join(root, "output");
  await mkdir(dataDir, { recursive: true });
  const rooms = new Map([
    ["10001", { live: true, name: "first" }],
    ["10002", { live: false, name: "second" }]
  ]);
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const roomId = url.searchParams.get("room_id");
    const room = rooms.get(roomId);
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/room/v1/Room/get_info") {
      response.end(JSON.stringify({
        code: 0,
        data: {
          room_id: Number(roomId), uid: Number(roomId), title: room.name,
          live_status: room.live ? 1 : 0,
          live_time: room.live ? "2026-12-09 19:00:00" : "0000-00-00 00:00:00"
        }
      }));
      return;
    }
    if (url.pathname === "/xlive/web-room/v2/index/getRoomPlayInfo") {
      response.end(JSON.stringify({
        code: 0,
        data: { playurl_info: { playurl: { stream: [{
          protocol_name: "http_stream",
          format: [{ format_name: "flv", codec: [{
            codec_name: "avc", current_qn: 250,
            base_url: `/stream/${roomId}.flv`,
            url_info: [{ host: `http://127.0.0.1:${server.address().port}`, extra: "" }]
          }] }]
        }] } } }
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ code: 404, message: "not found" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = createDefaultConfig(outputRoot);
  config.targets = [...rooms].map(([id, room]) => ({
    roomId: id, canonicalRoomId: id, uid: id, name: room.name,
    url: `https://live.bilibili.com/${id}`, enabled: true
  }));
  await writeFile(path.join(dataDir, "config.json"), JSON.stringify(config));
  const env = {
    ...process.env,
    BILI_REC_DATA_DIR: dataDir,
    BILI_REC_OUTPUT_ROOT: outputRoot,
    BILI_REC_API_BASE: `http://127.0.0.1:${server.address().port}`,
    BILI_REC_DISK_FIXTURE_BYTES: String(200 * 1024 ** 3),
    BILI_REC_FFMPEG_COMMAND: JSON.stringify([process.execPath, slowFfmpegPath]),
    BILI_REC_NOTIFICATION_BACKEND: "fixture",
    BILI_REC_NOTIFICATION_FIXTURE_PATH: path.join(root, "notifications.log"),
    BILI_REC_WORKER_INTERVAL_MS: "100"
  };
  const worker = spawn(process.execPath, [cliPath, "__worker"], {
    env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"]
  });
  try {
    const manifestFor = async id => {
      const names = await readdir(path.join(outputRoot, ".work")).catch(() => []);
      for (const name of names) {
        const filename = path.join(outputRoot, ".work", name, "manifest.json");
        const contents = await readFile(filename, "utf8").catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!contents) continue;
        const manifest = JSON.parse(contents);
        if (manifest.canonicalRoomId === id) return manifest;
      }
      return null;
    };
    await waitUntil(() => manifestFor("10001"));
    rooms.get("10002").live = true;
    const second = await waitUntil(() => manifestFor("10002"));
    assert.equal(second.canonicalRoomId, "10002");
  } finally {
    await runCli("stop", env).catch(() => undefined);
    if (worker.exitCode === null) worker.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
