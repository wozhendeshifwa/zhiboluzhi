import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  finalizeSession,
  recordHttpStream,
  remuxSegments,
  resolveExecutable,
  runProcess,
  validateMp4
} from "./pipeline.mjs";

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function generateFlv(ffmpegPath, output, { pattern, frequency, color }) {
  const result = await runProcess(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-f",
    "lavfi",
    "-i",
    `${pattern}=size=640x360:rate=30`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${frequency}:sample_rate=48000`,
    "-t",
    "3",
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
    "-metadata",
    `title=pipeline-${color}`,
    "-f",
    "flv",
    "-y",
    output
  ]);
  if (result.code !== 0) {
    throw new Error(`生成测试流失败: ${result.stderr.trim()}`);
  }
}

function throttledFileServer(files) {
  const server = createServer((request, response) => {
    const filename = files.get(new URL(request.url, "http://127.0.0.1").pathname);
    if (!filename) {
      response.writeHead(404).end();
      return;
    }
    stat(filename).then(info => {
      response.writeHead(200, {
        "Content-Type": "video/x-flv",
        "Content-Length": info.size
      });
      const reader = createReadStream(filename, { highWaterMark: 16 * 1024 });
      let paused = false;
      reader.on("data", chunk => {
        paused = !response.write(chunk);
        if (paused) {
          reader.pause();
          response.once("drain", () => {
            paused = false;
            reader.resume();
          });
        }
        reader.pause();
        setTimeout(() => reader.resume(), 12);
      });
      reader.on("end", () => response.end());
      reader.on("error", error => response.destroy(error));
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        origin: `http://127.0.0.1:${server.address().port}`
      });
    });
  });
}

async function main() {
  const ffmpegPath =
    process.env.FFMPEG_PATH ||
    (await resolveExecutable(undefined, "ffmpeg.exe"));
  const ffprobePath =
    process.env.FFPROBE_PATH ||
    (await resolveExecutable(undefined, "ffprobe.exe"));
  const root = path.join(
    os.tmpdir(),
    `bili-rec-pipeline-${Date.now()}-${process.pid}`
  );
  const fixtures = path.join(root, "fixtures");
  const sessions = path.join(root, "sessions");
  const output = path.join(root, "output");
  await mkdir(fixtures, { recursive: true });
  await mkdir(sessions, { recursive: true });
  await mkdir(output, { recursive: true });

  const a1 = path.join(fixtures, "a1.flv");
  const a2 = path.join(fixtures, "a2.flv");
  const b1 = path.join(fixtures, "b1.flv");
  const b2 = path.join(fixtures, "b2.flv");
  await Promise.all([
    generateFlv(ffmpegPath, a1, {
      pattern: "testsrc2",
      frequency: 440,
      color: "a1"
    }),
    generateFlv(ffmpegPath, a2, {
      pattern: "testsrc2",
      frequency: 660,
      color: "a2"
    }),
    generateFlv(ffmpegPath, b1, {
      pattern: "smptebars",
      frequency: 880,
      color: "b1"
    }),
    generateFlv(ffmpegPath, b2, {
      pattern: "smptebars",
      frequency: 1100,
      color: "b2"
    })
  ]);

  const routes = new Map([
    ["/a1.flv", a1],
    ["/a2.flv", a2],
    ["/b1.flv", b1],
    ["/b2.flv", b2]
  ]);
  const { server, origin } = await throttledFileServer(routes);

  try {
    const sessionA = path.join(sessions, "room-a");
    const sessionB = path.join(sessions, "room-b");
    const fragmentsA = [
      path.join(sessionA, "fragments", "000001.ts"),
      path.join(sessionA, "fragments", "000002.ts")
    ];
    const fragmentsB = [
      path.join(sessionB, "fragments", "000001.ts"),
      path.join(sessionB, "fragments", "000002.ts")
    ];

    await Promise.all([
      recordHttpStream({
        ffmpegPath,
        url: `${origin}/a1.flv`,
        output: fragmentsA[0],
        reconnectAtEof: false
      }),
      recordHttpStream({
        ffmpegPath,
        url: `${origin}/b1.flv`,
        output: fragmentsB[0],
        reconnectAtEof: false
      })
    ]);
    await Promise.all([
      recordHttpStream({
        ffmpegPath,
        url: `${origin}/a2.flv`,
        output: fragmentsA[1],
        reconnectAtEof: false
      }),
      recordHttpStream({
        ffmpegPath,
        url: `${origin}/b2.flv`,
        output: fragmentsB[1],
        reconnectAtEof: false
      })
    ]);

    const finalA = path.join(output, "room-a", "2026-11-29", "test-a.mp4");
    const finalB = path.join(output, "room-b", "2026-11-29", "test-b.mp4");
    const [resultA, resultB] = await Promise.all([
      finalizeSession({
        ffmpegPath,
        ffprobePath,
        fragments: fragmentsA,
        expectedAudio: true,
        workDir: sessionA,
        finalPath: finalA
      }),
      finalizeSession({
        ffmpegPath,
        ffprobePath,
        fragments: fragmentsB,
        expectedAudio: true,
        workDir: sessionB,
        finalPath: finalB
      })
    ]);

    for (const [name, result] of [
      ["A", resultA],
      ["B", resultB]
    ]) {
      assert(result.evidence.duration >= 5, `${name} 合并时长不足`);
      assert(result.evidence.streamTypes.includes("video"), `${name} 缺少视频`);
      assert(result.evidence.streamTypes.includes("audio"), `${name} 缺少音频`);
      await access(result.finalPath, fsConstants.R_OK);
    }
    await assert(
      !(await access(sessionA).then(
        () => true,
        () => false
      )),
      "成功场次 A 的工作区未清理"
    );
    await assert(
      !(await access(sessionB).then(
        () => true,
        () => false
      )),
      "成功场次 B 的工作区未清理"
    );

    const corruptDir = path.join(sessions, "corrupt");
    const corruptFragment = path.join(corruptDir, "fragments", "000001.ts");
    await mkdir(path.dirname(corruptFragment), { recursive: true });
    await writeFile(corruptFragment, Buffer.from("not an flv"));
    let failedAsExpected = false;
    try {
      await finalizeSession({
        ffmpegPath,
        ffprobePath,
        fragments: [corruptFragment],
        expectedAudio: true,
        workDir: corruptDir,
        finalPath: path.join(output, "corrupt.mp4")
      });
    } catch {
      failedAsExpected = true;
    }
    assert(failedAsExpected, "损坏片段没有失败");
    await access(corruptFragment, fsConstants.R_OK);
    const corruptState = JSON.parse(
      await readFile(path.join(corruptDir, "state.json"), "utf8")
    );
    assert(corruptState.phase === "finalize_failed", "失败状态未保留");
    assert(corruptState.attempts === 2, "失败重试次数不是 2");

    const report = {
      ok: true,
      root,
      concurrentSessions: 2,
      fragmentsPerSession: 2,
      durationA: resultA.evidence.duration,
      durationB: resultB.evidence.duration,
      outputA: resultA.finalPath,
      outputB: resultB.finalPath,
      failureRetained: corruptDir
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
