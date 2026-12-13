import { commandFromValue, resolveExecutable } from "./process-runner.mjs";

const FFMPEG_OBSERVED_ENV = "BILI_REC_FFMPEG_COMMAND";

/**
 * The single place that knows how an FFmpeg-family external tool is located.
 *
 * Resolution order is the whole contract:
 *   1. `BILI_REC_FFMPEG_COMMAND` (FFmpeg only) - a JSON array used verbatim,
 *      which is how tests and wrappers inject `[interpreter, script]`.
 *   2. `<tool>_PATH` - probed with `resolveExecutable` (PATH, then WinGet).
 *   3. The bare tool name, so the failure surfaces at the real execution point.
 *
 * Returns a non-empty argv prefix of non-empty strings. It never throws except
 * for a malformed `BILI_REC_FFMPEG_COMMAND`, and never mutates its input.
 */
async function resolveTool({ overrideValue, configuredPath, fallback }) {
  if (overrideValue) {
    return commandFromValue(overrideValue);
  }
  const executable = await resolveExecutable(configuredPath || `${fallback}.exe`);
  if (executable) {
    return [executable];
  }
  return [configuredPath || fallback];
}

export async function resolveFfmpegCommand(env = process.env) {
  return resolveTool({
    overrideValue: env[FFMPEG_OBSERVED_ENV],
    configuredPath: env.BILI_REC_FFMPEG_PATH,
    fallback: "ffmpeg"
  });
}

export async function resolveFfprobeCommand(env = process.env) {
  return resolveTool({
    configuredPath: env.BILI_REC_FFPROBE_PATH,
    fallback: "ffprobe"
  });
}

/**
 * Reports which argv entries of a resolved command cannot actually be found.
 *
 * Every entry matters: `[interpreter, script]` is only usable when both halves
 * exist, so a health check that inspects `argv[0]` alone reports success for a
 * command that cannot run.
 */
export async function missingToolTargets(argv, env = process.env) {
  const missing = [];
  for (const entry of argv) {
    if (!(await resolveExecutable(entry, env))) {
      missing.push(entry);
    }
  }
  return missing;
}
