import { spawn } from "node:child_process";
import { stat, statfs } from "node:fs/promises";
import path from "node:path";
import { getRoomStatus } from "./bilibili.mjs";
import { fileExists, readConfig } from "./config.mjs";
import { getWorkerStatus } from "./control.mjs";
import { getStartupStatus } from "./windows.mjs";

async function commandExists(command) {
  if (await fileExists(command)) {
    return true;
  }
  if (path.isAbsolute(command)) {
    return false;
  }
  const result = await new Promise((resolve, reject) => {
    const child = spawn("where.exe", [command], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"]
    });
    child.on("error", reject);
    child.on("exit", code => resolve(code === 0));
  }).catch(() => false);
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

  const ffmpegPath = env.BILI_REC_FFMPEG_PATH || "ffmpeg.exe";
  checks.push(
    check(
      "ffmpeg",
      await commandExists(ffmpegPath),
      ffmpegPath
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

  const root = path.parse(paths.outputRoot).root;
  const diskTarget = (await fileExists(paths.outputRoot))
    ? paths.outputRoot
    : root;
  try {
    const info = await stat(diskTarget);
    const filesystem = await statfs(diskTarget);
    const availableBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
    const availableGiB = availableBytes / 1024 ** 3;
    checks.push(
      check(
        "disk",
        info.isDirectory() && availableGiB >= 10,
        `输出根可用：${paths.outputRoot}，剩余 ${availableGiB.toFixed(1)} GiB`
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
