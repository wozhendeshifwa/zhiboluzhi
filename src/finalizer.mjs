import { spawn } from "node:child_process";
import {
  mkdir,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import {
  availableDiskBytes,
  reencodeRequiredBytes,
  recordingStopLine,
  sessionBytes
} from "./disk.mjs";
import { listSessions, saveSession } from "./session.mjs";

const FINALIZE_ATTEMPTS = 2;
const RECOVERABLE_STATES = new Set([
  "finalizing",
  "remuxing",
  "validating",
  "verified",
  "published",
  "cleanup_pending",
  "preserved_no_space",
  "reencode_required"
]);

function run(command, args, { captureStdout = true } = {}) {
  return new Promise((resolve, reject) => {
    const [executable, ...prefix] = Array.isArray(command)
      ? command
      : [command];
    const child = spawn(executable, [...prefix, ...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      if (captureStdout) {
        stdout += chunk;
      }
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", code => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function ffmpegCommand(env) {
  if (env.BILI_REC_FFMPEG_COMMAND) {
    return JSON.parse(env.BILI_REC_FFMPEG_COMMAND).map(String);
  }
  return [env.BILI_REC_FFMPEG_PATH || "ffmpeg"];
}

function ffprobeCommand(env) {
  return env.BILI_REC_FFPROBE_PATH || "ffprobe";
}

function concatEscape(filename) {
  return filename.replaceAll("\\", "/").replaceAll("'", "'\\''");
}

async function probe(env, filename) {
  const result = await run(ffprobeCommand(env), [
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

async function remux(env, concatFile, candidate) {
  const result = await run(ffmpegCommand(env), [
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
    candidate
  ]);
  if (result.code !== 0) {
    throw new Error(`MP4 转封装失败: ${result.stderr.trim()}`);
  }
}

async function reencode(env, concatFile, candidate) {
  const result = await run(ffmpegCommand(env), [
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
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    "-y",
    candidate
  ]);
  if (result.code !== 0) {
    throw new Error(`MP4 编码后备失败: ${result.stderr.trim()}`);
  }
}

function mediaSignature(probe) {
  const video = (probe.streams || []).find(
    stream => stream.codec_type === "video"
  );
  const audio = (probe.streams || []).find(
    stream => stream.codec_type === "audio"
  );
  if (!video) {
    throw new Error("片段没有视频流");
  }
  return JSON.stringify({
    video: [
      video.codec_name,
      video.width,
      video.height,
      video.pix_fmt
    ],
    audio: audio
      ? [audio.codec_name, audio.sample_rate, audio.channels]
      : null
  });
}

async function validate(env, filename, requireAudio = true) {
  const media = await probe(env, filename);
  const formatName = String(media.format?.format_name || "");
  if (!formatName.split(",").includes("mp4")) {
    throw new Error(`成品容器不是 MP4: ${formatName}`);
  }
  const streams = media.streams || [];
  if (!streams.some(stream => stream.codec_type === "video")) {
    throw new Error("成品没有视频流");
  }
  if (requireAudio && !streams.some(stream => stream.codec_type === "audio")) {
    throw new Error("成品没有音频流");
  }
  const duration = Number(media.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`成品时长无效: ${media.format?.duration}`);
  }
  const decode = await run(
    ffmpegCommand(env),
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-i",
      filename,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-f",
      "framecrc",
      "-"
    ],
    { captureStdout: false }
  );
  if (decode.code !== 0 || decode.stderr.trim()) {
    throw new Error(`完整解码校验失败: ${decode.stderr.trim()}`);
  }
  return {
    duration,
    size: Number(media.format.size),
    streamTypes: streams.map(stream => stream.codec_type)
  };
}

async function publishValidatedCandidate({
  manifest,
  paths,
  candidate,
  evidence,
  now
}) {
  manifest.state = "verified";
  manifest.validation = evidence;
  await saveSession(manifest, paths);

  await mkdir(path.dirname(manifest.reservedOutputPath), {
    recursive: true
  });
  const occupied = await stat(manifest.reservedOutputPath).catch(() => null);
  if (occupied) {
    throw new Error(`name_conflict: ${manifest.reservedOutputPath}`);
  }
  await rename(candidate, manifest.reservedOutputPath);
  manifest.state = "published";
  manifest.finalPath = manifest.reservedOutputPath;
  manifest.publishedAt = now.toISOString();
  await saveSession(manifest, paths);
  try {
    await rm(paths.workDir, { recursive: true, force: true });
    return {
      state: "published",
      sessionId: manifest.sessionId,
      canonicalRoomId: manifest.canonicalRoomId,
      finalPath: manifest.finalPath,
      evidence
    };
  } catch (error) {
    manifest.state = "cleanup_pending";
    manifest.lastError = error.message;
    await saveSession(manifest, paths);
    return {
      state: "cleanup_pending",
      sessionId: manifest.sessionId,
      canonicalRoomId: manifest.canonicalRoomId,
      finalPath: manifest.finalPath,
      evidence,
      error: error.message
    };
  }
}

async function cleanupPublishedSession(manifest, paths, env, now) {
  const finalInfo = await stat(manifest.reservedOutputPath).catch(() => null);
  if (!finalInfo?.size) {
    manifest.state = "cleanup_pending";
    manifest.lastError = "published_file_missing";
    await saveSession(manifest, paths);
    return {
      state: "cleanup_pending",
      sessionId: manifest.sessionId,
      canonicalRoomId: manifest.canonicalRoomId,
      finalPath: manifest.reservedOutputPath,
      error: manifest.lastError
    };
  }
  const requireAudio = Boolean(
    manifest.validation?.streamTypes?.includes("audio")
  );
  const evidence = await validate(
    env,
    manifest.reservedOutputPath,
    requireAudio
  );
  manifest.state = "published";
  manifest.finalPath = manifest.reservedOutputPath;
  manifest.publishedAt ||= now.toISOString();
  manifest.validation = evidence;
  await saveSession(manifest, paths);
  try {
    await rm(paths.workDir, { recursive: true, force: true });
    return {
      state: "published",
      sessionId: manifest.sessionId,
      canonicalRoomId: manifest.canonicalRoomId,
      finalPath: manifest.finalPath,
      evidence
    };
  } catch (error) {
    manifest.state = "cleanup_pending";
    manifest.lastError = error.message;
    await saveSession(manifest, paths);
    return {
      state: "cleanup_pending",
      sessionId: manifest.sessionId,
      canonicalRoomId: manifest.canonicalRoomId,
      finalPath: manifest.finalPath,
      evidence,
      error: error.message
    };
  }
}

export async function finalizeSession({
  manifest,
  paths,
  env = process.env,
  now = new Date()
}) {
  const candidate = path.join(paths.workDir, "output.validating.mp4");
  const concatFile = path.join(paths.workDir, "concat.txt");
  const alreadyPublished = await stat(manifest.reservedOutputPath).catch(
    () => null
  );
  if (
    ["published", "cleanup_pending"].includes(manifest.state) ||
    (manifest.state === "verified" && alreadyPublished?.size)
  ) {
    return cleanupPublishedSession(manifest, paths, env, now);
  }
  const totalBytes = await sessionBytes(manifest);
  const availableBytes = await availableDiskBytes(path.dirname(paths.workDir), env);
  const stopLine = recordingStopLine({
    largestSessionBytes: totalBytes
  });
  if (availableBytes <= stopLine) {
    manifest.state = "preserved_no_space";
    manifest.lastError = `preserved_no_space: available=${availableBytes}, required=${stopLine}`;
    await saveSession(manifest, paths);
    return {
      state: "preserved_no_space",
      sessionId: manifest.sessionId,
      canonicalRoomId: manifest.canonicalRoomId,
      finalPath: null,
      error: manifest.lastError
    };
  }
  if (manifest.state === "verified") {
    const candidateInfo = await stat(candidate).catch(() => null);
    if (candidateInfo?.size) {
      const evidence = await validate(
        env,
        candidate,
        Boolean(manifest.validation?.streamTypes?.includes("audio"))
      );
      return await publishValidatedCandidate({
        manifest,
        paths,
        candidate,
        evidence,
        now
      });
    }
  }
  manifest.finalizeAttempts ||= 0;
  while (manifest.finalizeAttempts < FINALIZE_ATTEMPTS) {
    manifest.finalizeAttempts += 1;
    manifest.state = "remuxing";
    manifest.lastError = null;
    await saveSession(manifest, paths);
    try {
      const fragments = [];
      for (const fragment of manifest.fragments) {
        const info = await stat(fragment.path).catch(() => null);
        if (info?.size > 0) {
          fragments.push(fragment.path);
        } else {
          fragment.state = "bad";
        }
      }
      if (fragments.length === 0) {
        throw new Error("没有可收尾的录像片段");
      }
      const probes = [];
      for (const filename of fragments) {
        probes.push(await probe(env, filename));
      }
      const signatures = new Set(probes.map(mediaSignature));
      const requireAudio = probes.some(media =>
        (media.streams || []).some(stream => stream.codec_type === "audio")
      );
      const requiresEncoding = signatures.size > 1;
      if (requiresEncoding) {
        const requiredBytes = reencodeRequiredBytes(totalBytes);
        if (availableBytes < requiredBytes) {
          manifest.state = "reencode_required";
          manifest.lastError = `reencode_required: available=${availableBytes}, required=${requiredBytes}`;
          await saveSession(manifest, paths);
          return {
            state: "reencode_required",
            sessionId: manifest.sessionId,
            canonicalRoomId: manifest.canonicalRoomId,
            finalPath: null,
            error: manifest.lastError
          };
        }
        if ((manifest.reencodeAttempts || 0) >= 1) {
          throw new Error("编码后备机会已用尽");
        }
        manifest.reencodeAttempts = (manifest.reencodeAttempts || 0) + 1;
      }
      await writeFile(
        concatFile,
        `${fragments
          .map(filename => `file '${concatEscape(path.resolve(filename))}'`)
          .join("\n")}\n`,
        "utf8"
      );
      if (requiresEncoding) {
        await reencode(env, concatFile, candidate);
      } else {
        await remux(env, concatFile, candidate);
      }

      manifest.state = "validating";
      await saveSession(manifest, paths);
      const evidence = await validate(env, candidate, requireAudio);
      return await publishValidatedCandidate({
        manifest,
        paths,
        candidate,
        evidence,
        now
      });
    } catch (error) {
      manifest.lastError = error.message;
      await writeFile(
        path.join(paths.workDir, `finalize-${manifest.finalizeAttempts}.log`),
        `${error.stack || error.message}\n`,
        "utf8"
      );
      manifest.state = "finalizing";
      await saveSession(manifest, paths);
    }
  }

  manifest.state = "finalize_failed";
  await saveSession(manifest, paths);
  return {
    state: "finalize_failed",
    sessionId: manifest.sessionId,
    canonicalRoomId: manifest.canonicalRoomId,
    finalPath: null,
    error: manifest.lastError
  };
}

export async function finalizePendingSessions({
  outputRoot,
  env = process.env,
  now = new Date()
}) {
  const sessions = await listSessions(outputRoot);
  const results = [];
  for (const session of sessions) {
    if (!RECOVERABLE_STATES.has(session.manifest.state)) {
      continue;
    }
    results.push(
      await finalizeSession({
        manifest: session.manifest,
        paths: session.paths,
        env,
        now
      })
    );
  }
  return results;
}
