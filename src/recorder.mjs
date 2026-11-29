import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  commandFromValue,
  resolveExecutable,
  runProcess
} from "./process-runner.mjs";
import { addFragment, saveSession } from "./session.mjs";

export const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];

export function retryDelayMs(attempt) {
  return RETRY_DELAYS_MS[
    Math.min(Math.max(0, attempt - 1), RETRY_DELAYS_MS.length - 1)
  ];
}

export function redactSensitiveText(value) {
  return String(value || "")
    .replace(/https?:\/\/[^\s"'<>]+/g, raw => {
      try {
        const url = new URL(raw);
        return `${url.origin}${url.pathname}?[redacted]`;
      } catch {
        return "[redacted-url]";
      }
    })
    .replace(
      /\b(cookie|authorization|token|sessdata)\b\s*[:=]\s*[^\s,;]+/gi,
      (_, key) => `${key.toLowerCase()}=[redacted]`
    );
}

async function commandFromEnvironment(env) {
  if (env.BILI_REC_FFMPEG_COMMAND) {
    return commandFromValue(env.BILI_REC_FFMPEG_COMMAND);
  }
  const executable = await resolveExecutable(
    env.BILI_REC_FFMPEG_PATH || "ffmpeg.exe",
    env
  );
  return [executable || env.BILI_REC_FFMPEG_PATH || "ffmpeg"];
}

function selectPlayInfo(data) {
  const streams = data?.playurl_info?.playurl?.stream || [];
  const candidates = [];
  for (const stream of streams) {
    for (const format of stream.format || []) {
      for (const codec of format.codec || []) {
        for (const urlInfo of codec.url_info || []) {
          const url = `${urlInfo.host}${codec.base_url}${urlInfo.extra || ""}`;
          if (!/^https?:\/\//i.test(url)) {
            continue;
          }
          const protocol = String(stream.protocol_name || "");
          const formatName = String(format.format_name || "");
          const codecName = String(codec.codec_name || "").toLowerCase();
          const protocolRank =
            protocol === "http_stream" ? 3 : protocol === "http_hls" ? 2 : 1;
          const codecRank = codecName === "avc" ? 2 : codecName === "hevc" ? 1 : 0;
          const formatRank =
            formatName === "flv" ? 3 : ["ts", "fmp4"].includes(formatName) ? 2 : 1;
          const quality = Number(codec.current_qn || 0);
          candidates.push({
            url,
            protocol,
            format: formatName,
            codec: codecName,
            quality,
            score:
              codecRank * 1_000_000_000 +
              protocolRank * 10_000_000 +
              formatRank * 100_000 +
              quality
          });
        }
      }
    }
  }
  candidates.sort((left, right) => right.score - left.score);
  return candidates[0] || null;
}

export async function choosePlayInfo(playInfo) {
  const selected = selectPlayInfo(playInfo);
  if (!selected) {
    throw new Error("直播播放信息没有可用的 HTTP 流");
  }
  return selected;
}

export async function recordOneFragment({
  session,
  playInfo,
  env = process.env,
  now = new Date(),
  signal
}) {
  const selected = await choosePlayInfo(playInfo);
  const command = await commandFromEnvironment(env);
  const fragment = await addFragment(session, now);
  Object.assign(fragment, {
    codec: selected.codec,
    quality: selected.quality,
    protocol: selected.protocol,
    format: selected.format
  });
  await mkdir(path.dirname(fragment.path), { recursive: true });
  await saveSession(session.manifest, session.paths);

  const args = [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "warning",
    "-rw_timeout",
    String(Number(env.BILI_REC_HTTP_TIMEOUT_MS || 10000) * 1000),
    "-reconnect",
    "0",
    "-reconnect_streamed",
    "0",
    "-reconnect_at_eof",
    "0",
    "-user_agent",
    "Mozilla/5.0 BiliRecorder/0.1",
    "-headers",
    "Referer: https://live.bilibili.com/\r\n",
    "-i",
    selected.url,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c",
    "copy",
    "-f",
    "mpegts",
    "-y",
    fragment.path
  ];
  const logPath = fragment.path.replace(/\.ts$/i, ".ffmpeg.log");
  let result;
  try {
    result = await runProcess(command, args, { signal });
  } catch (error) {
    result = { code: -1, stderr: error.message };
  }
  const safeStderr = redactSensitiveText(result.stderr);
  await writeFile(logPath, safeStderr, "utf8");
  const info = await stat(fragment.path).catch(() => null);
  fragment.exitCode = result.code;
  fragment.bytes = info?.size || 0;
  const endedAt = env.BILI_REC_NOW ? now : new Date();
  fragment.endedAt = endedAt.toISOString();
  const diskLow = result.abortReason?.code === "DISK_LOW";
  fragment.state = diskLow
    ? "interrupted_disk"
    : result.aborted
      ? "interrupted"
      : result.code === 0 && fragment.bytes > 0
        ? "captured"
        : "failed";
  session.manifest.lastLiveObservedAt = fragment.endedAt;
  session.manifest.state = diskLow
    ? "disk_paused"
    : result.aborted
      ? "interrupted"
      : "reconnecting";
  session.manifest.lastError =
    diskLow
      ? "recording_stopped_due_to_space"
      : fragment.state === "failed"
      ? `ffmpeg_exit_${result.code}: ${safeStderr.trim().slice(0, 500)}`
      : null;
  await saveSession(session.manifest, session.paths);
  return { fragment, selected, result };
}
