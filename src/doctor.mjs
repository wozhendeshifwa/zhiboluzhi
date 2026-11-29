import path from "node:path";
import { getRoomStatus } from "./bilibili.mjs";
import { fileExists, readConfig } from "./config.mjs";
import { getWorkerStatus } from "./control.mjs";
import { checkNewRecordingAdmission } from "./disk.mjs";
import { commandFromValue } from "./process-runner.mjs";
import { getStartupStatus } from "./windows.mjs";
import { runProcess } from "./process-runner.mjs";

async function commandExists(command) {
  if (await fileExists(command)) {
    return true;
  }
  if (path.isAbsolute(command)) {
    return false;
  }
  const result = await runProcess("where.exe", [command], {
    captureStdout: false
  })
    .then(child => child.code === 0)
    .catch(() => false);
  return result;
}

function check(name, ok, detail) {
  return { name, ok, detail };
}

export async function runDoctor({ env, paths }) {
  const checks = [];
  let config = null;
  try {
    config = await readConfig(paths);
    checks.push(
      check(
        "config",
        config.targets.length > 0 && config.targets.length <= 2,
        config.targets.length
          ? `${config.targets.length} 个直播目标`
          : "没有直播目标"
      )
    );
  } catch (error) {
    checks.push(check("config", false, error.message));
  }

  checks.push(
    check(
      "node",
      Number(process.versions.node.split(".")[0]) >= 22,
      process.versions.node
    )
  );

  const ffmpegCommand = commandFromValue(
    env.BILI_REC_FFMPEG_COMMAND,
    env.BILI_REC_FFMPEG_PATH || "ffmpeg.exe"
  )[0];
  const ffprobePath = env.BILI_REC_FFPROBE_PATH || "ffprobe.exe";
  checks.push(
    check(
      "ffmpeg",
      await commandExists(ffmpegCommand),
      ffmpegCommand
    )
  );
  checks.push(
    check(
      "ffprobe",
      await commandExists(ffprobePath),
      ffprobePath
    )
  );

  if (config?.targets?.[0]) {
    try {
      const room = await getRoomStatus(config.targets[0], env);
      checks.push(
        check(
          "network",
          Number.isInteger(Number(room.live_status)),
          `${config.targets[0].roomId} live_status=${room.live_status}`
        )
      );
    } catch (error) {
      checks.push(check("network", false, error.message));
    }
  } else {
    checks.push(check("network", false, "没有目标可检查"));
  }

  try {
    const admission = await checkNewRecordingAdmission({
      outputRoot: paths.outputRoot,
      newSessionCount: config?.targets?.length || 1,
      env
    });
    const availableGiB = admission.availableBytes / 1024 ** 3;
    const requiredGiB = admission.requiredBytes / 1024 ** 3;
    checks.push(
      check(
        "disk",
        admission.allowed,
        `输出根：${paths.outputRoot}，剩余 ${availableGiB.toFixed(1)} GiB，需 ${requiredGiB.toFixed(1)} GiB`
      )
    );
  } catch (error) {
    checks.push(check("disk", false, error.message));
  }

  const worker = await getWorkerStatus({ env, paths });
  checks.push(
    check(
      "worker",
      worker.available,
      worker.available ? "控制管道可读" : "worker 未运行"
    )
  );

  const startup = await getStartupStatus({ env, paths });
  checks.push(
    check(
      "startup",
      startup.mechanism !== "none",
      startup.mechanism
    )
  );

  return {
    ok: checks.every(item => item.ok),
    checks
  };
}
