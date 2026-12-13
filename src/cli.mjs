#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { BilibiliApiError } from "./bilibili.mjs";
import { CliError } from "./commands/common.mjs";
import {
  initCommand,
  targetAddCommand,
  targetListCommand,
  targetRemoveCommand,
  validateConfigCommand
} from "./commands/configuration.mjs";
import {
  logsPathCommand,
  logsTailCommand,
  runCommand,
  statusCommand
} from "./commands/monitoring.mjs";
import {
  doctorCommand,
  ensureCommand,
  installStartupCommand,
  notifyTestCommand,
  reloadCommand,
  restartCommand,
  startCommand,
  startupStatusCommand,
  stopCommand,
  uninstallStartupCommand,
  workerCommand
} from "./commands/worker.mjs";
import {
  ConfigError,
  resolveRuntimePaths
} from "./config.mjs";
import { ControlError } from "./control.mjs";
import { WindowsIntegrationError } from "./windows.mjs";

const handlers = {
  "__worker": workerCommand,
  start: startCommand,
  ensure: ensureCommand,
  stop: stopCommand,
  restart: restartCommand,
  reload: reloadCommand,
  "install-startup": installStartupCommand,
  "startup-status": startupStatusCommand,
  "uninstall-startup": uninstallStartupCommand,
  "notify:test": notifyTestCommand,
  doctor: doctorCommand,
  init: initCommand,
  "config:validate": validateConfigCommand,
  "target:add": targetAddCommand,
  "target:list": targetListCommand,
  "target:remove": targetRemoveCommand,
  run: runCommand,
  status: statusCommand,
  "logs:tail": logsTailCommand,
  "logs:path": logsPathCommand
};

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, subcommand] = argv;
  const runtime = { env, paths: resolveRuntimePaths(env) };
  const route =
    ["target", "logs", "notify", "config"].includes(command)
      ? `${command}:${subcommand}`
      : command;
  const handler = handlers[route];
  if (handler) {
    return handler({ argv, ...runtime });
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
          : error instanceof WindowsIntegrationError
            ? error.exitCode || 5
            : error instanceof ControlError
              ? error.exitCode
              : error instanceof BilibiliApiError
                ? 1
                : 1;
    }
  );
}
