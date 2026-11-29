#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  BilibiliApiError,
  normalizeRoomId,
  resolveRoom
} from "./bilibili.mjs";
import {
  ConfigError,
  fileExists,
  initializeConfig,
  readConfig,
  resolveRuntimePaths,
  saveConfig,
  validateConfig,
  MAX_TARGETS
} from "./config.mjs";
import { tailLog } from "./logger.mjs";
import { pollOnce } from "./monitor.mjs";
import { retryDelayMs } from "./recorder.mjs";

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, subcommand, actionArg] = argv;
  const paths = resolveRuntimePaths(env);

  if (command === "init") {
    const result = await initializeConfig(paths);
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          created: result.created,
          configPath: paths.configPath
        },
        null,
        2
      ) + "\n"
    );
    return 0;
  }

  if (command === "config" && argv[1] === "validate") {
    await readConfig(paths);
    process.stdout.write("配置有效\n");
    return 0;
  }

  if (command === "target" && subcommand === "add") {
    if (!actionArg) {
      throw new CliError("用法: bili-rec target add <room-id-or-url>");
    }
    const config = await readConfig(paths);
    if (config.targets.length >= MAX_TARGETS) {
      throw new CliError(`直播目标最多 ${MAX_TARGETS} 个`);
    }
    const providedName = optionValue(argv, "--name");
    if (providedName !== undefined) {
      if (!providedName.trim() || providedName.startsWith("--")) {
        throw new CliError("--name 必须提供非空名称");
      }
    }
    const resolved = await resolveRoom(actionArg, env, {
      fallbackName: providedName
    });
    if (
      config.targets.some(
        target => target.canonicalRoomId === resolved.canonicalRoomId
      )
    ) {
      throw new CliError(
        `直播目标已存在（canonical room ${resolved.canonicalRoomId}）`
      );
    }
    config.targets.push(resolved);
    validateConfig(config);
    const backupPath = await saveConfig(paths, config);
    process.stdout.write(
      JSON.stringify({ ok: true, target: resolved, backupPath }, null, 2) + "\n"
    );
    return 0;
  }

  if (command === "target" && subcommand === "list") {
    const config = await readConfig(paths);
    if (argv.includes("--json")) {
      process.stdout.write(
        JSON.stringify({ targets: config.targets }, null, 2) + "\n"
      );
    } else if (config.targets.length === 0) {
      process.stdout.write("没有直播目标\n");
    } else {
      for (const target of config.targets) {
        process.stdout.write(
          `${target.roomId}\t${target.canonicalRoomId}\t${target.name}\t${target.url}\n`
        );
      }
    }
    return 0;
  }

  if (command === "target" && subcommand === "remove") {
    if (!actionArg) {
      throw new CliError("用法: bili-rec target remove <room-id-or-url>");
    }
    const config = await readConfig(paths);
    const roomId = normalizeRoomId(actionArg);
    const index = config.targets.findIndex(
      target =>
        target.roomId === roomId || target.canonicalRoomId === roomId
    );
    if (index < 0) {
      throw new CliError(`未找到直播目标 ${roomId}`);
    }
    const [removed] = config.targets.splice(index, 1);
    const backupPath = await saveConfig(paths, config);
    process.stdout.write(
      JSON.stringify({ ok: true, removed, backupPath }, null, 2) + "\n"
    );
    return 0;
  }

  if (command === "run") {
    const config = await readConfig(paths);
    if (!config.targets.length) {
      throw new CliError("没有直播目标；请先运行 target add");
    }
    if (argv.includes("--once")) {
      const state = await pollOnce({ config, paths, env });
      process.stdout.write(JSON.stringify(state, null, 2) + "\n");
      return state.targets.some(target => target.phase === "error") ? 1 : 0;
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
      const state = await pollOnce({ config, paths, env });
      if (process.stdout.isTTY) {
        process.stdout.write(
          state.targets
            .map(target => `${target.roomId}\t${target.phase}`)
            .join("\n") + "\n"
        );
      }
      if (!stopped) {
        let delay = intervalMs;
        for (const target of state.targets) {
          if (target.phase === "error" || target.phase === "reconnecting") {
            const attempt = (retryAttempts.get(target.canonicalRoomId) || 0) + 1;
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

  if (command === "status") {
    const config = await readConfig(paths);
    const state = (await fileExists(paths.statePath))
      ? JSON.parse(await readFile(paths.statePath, "utf8"))
      : {
          version: 1,
          updatedAt: null,
          worker: { running: false },
          targets: config.targets.map(target => ({
            roomId: target.roomId,
            canonicalRoomId: target.canonicalRoomId,
            name: target.name,
            phase: "not_polled",
            liveStatus: null,
            lastError: null
          })),
          lastError: null
        };
    if (argv.includes("--json")) {
      process.stdout.write(JSON.stringify(state, null, 2) + "\n");
    } else {
      for (const target of state.targets) {
        process.stdout.write(
          `${target.roomId}\t${target.name}\t${target.phase}\t${target.lastError || ""}\n`
        );
      }
      if (state.lastError) {
        process.stdout.write(`lastError\t${state.lastError}\n`);
      }
    }
    return 0;
  }

  if (command === "logs" && subcommand === "tail") {
    const lines = Number(optionValue(argv, "--lines") || 50);
    const level = optionValue(argv, "--level");
    const result = await tailLog(paths, lines, level);
    process.stdout.write(result.lines.join("\n"));
    if (result.lines.length) {
      process.stdout.write("\n");
    }
    return 0;
  }

  if (command === "logs" && subcommand === "path") {
    process.stdout.write(`${paths.logDir}\n`);
    return 0;
  }

  process.stderr.write("用法: bili-rec <command>\n");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    code => {
      process.exitCode = code;
    },
    error => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode =
        error instanceof ConfigError || error instanceof CliError
          ? error.exitCode || 2
          : error instanceof BilibiliApiError
            ? 1
            : 1;
    }
  );
}
