import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";

export async function resolveExecutable(explicitPath, command) {
  if (explicitPath) {
    await access(explicitPath, fsConstants.X_OK);
    return explicitPath;
  }

  return new Promise((resolve, reject) => {
    const locator = spawn("where.exe", [command], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    locator.stdout.on("data", chunk => {
      stdout += chunk;
    });
    locator.stderr.on("data", chunk => {
      stderr += chunk;
    });
    locator.on("error", reject);
    locator.on("exit", code => {
      if (code !== 0) {
        reject(new Error(`无法找到 ${command}: ${stderr.trim()}`));
        return;
      }
      resolve(stdout.split(/\r?\n/).find(Boolean));
    });
  });
}

export function runProcess(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env || {}) },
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
    child.on("exit", code => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export async function writeJsonAtomic(filename, value) {
  await mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rm(filename, { force: true });
  await rename(temporary, filename);
}

export async function recordHttpStream({
  ffmpegPath,
  url,
  output,
  referer = url,
  timeoutMs = 30000,
  reconnectAtEof = true
}) {
  await mkdir(path.dirname(output), { recursive: true });
  const args = [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "warning",
    "-rw_timeout",
    String(timeoutMs * 1000),
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_at_eof",
    reconnectAtEof ? "1" : "0",
    "-reconnect_delay_max",
    "5",
    "-headers",
    `Referer: ${referer}\r\n`,
    "-i",
    url,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c",
    "copy",
    "-f",
    "mpegts",
    "-y",
    output
  ];
  const result = await runProcess(ffmpegPath, args);
  const outputStat = await stat(output).catch(() => null);
  if (result.code !== 0 || !outputStat || outputStat.size === 0) {
    throw new Error(`录制片段失败 (${result.code}): ${result.stderr.trim()}`);
  }
  return { output, bytes: outputStat.size, stderr: result.stderr };
}

function concatEscape(filename) {
  return filename.replaceAll("\\", "/").replaceAll("'", "'\\''");
}

export async function probeMedia(ffprobePath, filename) {
  const result = await runProcess(ffprobePath, [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    filename
  ]);
  if (result.code !== 0) {
    throw new Error(`ffprobe 失败: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout);
}

export async function remuxSegments({
  ffmpegPath,
  fragments,
  output,
  workDir
}) {
  if (fragments.length === 0) {
    throw new Error("没有可转封装片段");
  }
  await mkdir(workDir, { recursive: true });
  const concatFile = path.join(workDir, "concat.txt");
  const manifest = fragments
    .map(filename => `file '${concatEscape(path.resolve(filename))}'`)
    .join("\n");
  await writeFile(concatFile, `${manifest}\n`, "utf8");

  const args = [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "warning",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatFile,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    "-y",
    output
  ];
  const result = await runProcess(ffmpegPath, args);
  if (result.code !== 0) {
    throw new Error(`无损转封装失败 (${result.code}): ${result.stderr.trim()}`);
  }
  return { output, concatFile, stderr: result.stderr };
}

export async function validateMp4({
  ffmpegPath,
  ffprobePath,
  input,
  expectedAudio
}) {
  const media = await probeMedia(ffprobePath, input);
  const formatName = String(media.format?.format_name || "");
  if (!formatName.split(",").includes("mp4")) {
    throw new Error(`成品容器不是 MP4: ${formatName}`);
  }

  const streams = media.streams || [];
  if (!streams.some(stream => stream.codec_type === "video")) {
    throw new Error("成品没有视频流");
  }
  if (expectedAudio && !streams.some(stream => stream.codec_type === "audio")) {
    throw new Error("源有音轨，但成品没有音轨");
  }
  const duration = Number(media.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`成品时长无效: ${media.format?.duration}`);
  }

  const decode = await runProcess(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-i",
    input,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-f",
    "framecrc",
    "-"
  ]);
  if (decode.code !== 0 || decode.stderr.trim() || !decode.stdout.trim()) {
    throw new Error(`完整解码校验失败 (${decode.code}): ${decode.stderr.trim()}`);
  }

  return {
    duration,
    size: Number(media.format.size),
    streamTypes: streams.map(stream => stream.codec_type)
  };
}

export async function finalizeSession({
  ffmpegPath,
  ffprobePath,
  fragments,
  expectedAudio,
  workDir,
  finalPath
}) {
  const statePath = path.join(workDir, "state.json");
  const candidate = path.join(workDir, "output.validating.mp4");
  const state = {
    phase: "recording",
    fragments,
    attempts: 0,
    updatedAt: new Date().toISOString()
  };
  await writeJsonAtomic(statePath, state);

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    state.phase = "remuxing";
    state.attempts = attempt;
    state.updatedAt = new Date().toISOString();
    await writeJsonAtomic(statePath, state);

    try {
      await remuxSegments({
        ffmpegPath,
        fragments,
        output: candidate,
        workDir
      });

      state.phase = "validating";
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(statePath, state);
      const evidence = await validateMp4({
        ffmpegPath,
        ffprobePath,
        input: candidate,
        expectedAudio
      });

      await mkdir(path.dirname(finalPath), { recursive: true });
      await rename(candidate, finalPath);
      state.phase = "completed";
      state.finalPath = finalPath;
      state.evidence = evidence;
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(statePath, state);
      await rm(workDir, { recursive: true, force: true });
      return { state, evidence, finalPath };
    } catch (error) {
      state.phase = attempt === 2 ? "finalize_failed" : "retryable_failed";
      state.lastError = error.message;
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(statePath, state);
    }
  }

  throw new Error(`场次最终失败；工作区保留在 ${workDir}`);
}

export async function readJson(filename) {
  return JSON.parse(await readFile(filename, "utf8"));
}
