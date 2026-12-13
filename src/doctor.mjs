import { getRoomStatus } from "./bilibili.mjs";
import { readConfig } from "./config.mjs";
import { getWorkerStatus } from "./control.mjs";
import { checkNewRecordingAdmission } from "./disk.mjs";
import {
  missingToolTargets,
  resolveFfmpegCommand,
  resolveFfprobeCommand
} from "./toolchain.mjs";
import { getStartupStatus } from "./windows.mjs";

function check(name, ok, detail) {
  return { name, ok, detail };
}

async function toolCheck(name, argv, env) {
  const missing = await missingToolTargets(argv, env);
  const detail = argv.join(" ");
  return check(
    name,
    missing.length === 0,
    missing.length === 0 ? detail : `找不到：${missing.join(", ")}`
  );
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

  const ffmpegArgv = await resolveFfmpegCommand(env);
  const ffprobeArgv = await resolveFfprobeCommand(env);
  checks.push(await toolCheck("ffmpeg", ffmpegArgv, env));
  checks.push(await toolCheck("ffprobe", ffprobeArgv, env));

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
