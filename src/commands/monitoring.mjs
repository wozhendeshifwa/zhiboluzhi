import { readConfig } from "../config.mjs";
import { tailLog } from "../logger.mjs";
import { pollWithNotifications } from "../notifications.mjs";
import { retryDelayMs } from "../recorder.mjs";
import { collectStatus } from "../status.mjs";
import { CliError, optionValue } from "./common.mjs";

export async function runCommand({ argv, env, paths }) {
  const config = await readConfig(paths);
  if (!config.targets.length) {
    throw new CliError("没有直播目标；请先运行 target add");
  }
  if (argv.includes("--once")) {
    const state = await pollWithNotifications({ config, paths, env });
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    return state.targets.some(
      target =>
        ["error", "finalize_failed"].includes(target.phase) ||
        target.lastFinalization?.state === "finalize_failed"
    )
      ? 1
      : 0;
  }

  process.stdout.write("监听已启动（Ctrl+C 停止）\n");
  let stopped = false;
  const intervalMs = Math.max(
    1000,
    Number(optionValue(argv, "--interval-ms") || 15000)
  );
  const retryAttempts = new Map();
  const stop = () => {
    stopped = true;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  while (!stopped) {
    const state = await pollWithNotifications({ config, paths, env });
    if (process.stdout.isTTY) {
      process.stdout.write(
        `${state.targets
          .map(target => `${target.roomId}\t${target.phase}`)
          .join("\n")}\n`
      );
    }
    if (!stopped) {
      let delay = intervalMs;
      for (const target of state.targets) {
        if (["error", "reconnecting"].includes(target.phase)) {
          const attempt =
            (retryAttempts.get(target.canonicalRoomId) || 0) + 1;
          retryAttempts.set(target.canonicalRoomId, attempt);
          delay = Math.min(delay, retryDelayMs(attempt));
        } else {
          retryAttempts.delete(target.canonicalRoomId);
        }
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  return 0;
}

export async function statusCommand({ argv, env, paths }) {
  const state = await collectStatus({ env, paths });
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
  } else {
    for (const target of state.targets) {
      process.stdout.write(
        `${target.roomId}\t${target.name}\t${target.phase}\t${
          target.lastError || ""
        }\n`
      );
    }
    if (state.disk?.availableGiB != null) {
      process.stdout.write(
        `disk\t${state.disk.availableGiB.toFixed(1)} GiB free\t${state.disk.outputRoot}\n`
      );
    }
    if (state.lastError) {
      process.stdout.write(`lastError\t${state.lastError}\n`);
    }
  }
  return 0;
}

export async function logsTailCommand({ argv, paths }) {
  const lines = Number(optionValue(argv, "--lines") || 50);
  const level = optionValue(argv, "--level");
  const result = await tailLog(paths, lines, level);
  process.stdout.write(result.lines.join("\n"));
  if (result.lines.length) {
    process.stdout.write("\n");
  }
  return 0;
}

export async function logsPathCommand({ paths }) {
  process.stdout.write(`${paths.logDir}\n`);
  return 0;
}
