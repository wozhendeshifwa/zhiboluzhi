import { normalizeRoomId, resolveRoom } from "../bilibili.mjs";
import {
  initializeConfig,
  MAX_TARGETS,
  readConfig,
  saveConfig,
  validateConfig
} from "../config.mjs";
import { CliError, optionValue } from "./common.mjs";

export async function initCommand({ paths }) {
  const result = await initializeConfig(paths);
  process.stdout.write(
    `${JSON.stringify(
      { ok: true, created: result.created, configPath: paths.configPath },
      null,
      2
    )}\n`
  );
  return 0;
}

export async function validateConfigCommand({ paths }) {
  await readConfig(paths);
  process.stdout.write("配置有效\n");
  return 0;
}

export async function targetAddCommand({ argv, env, paths }) {
  const targetInput = argv[2];
  if (!targetInput) {
    throw new CliError("用法: bili-rec target add <room-id-or-url>");
  }
  const config = await readConfig(paths);
  if (config.targets.length >= MAX_TARGETS) {
    throw new CliError(`直播目标最多 ${MAX_TARGETS} 个`);
  }
  const providedName = optionValue(argv, "--name");
  if (
    providedName !== undefined &&
    (!providedName.trim() || providedName.startsWith("--"))
  ) {
    throw new CliError("--name 必须提供非空名称");
  }
  const resolved = await resolveRoom(targetInput, env, {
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
    `${JSON.stringify({ ok: true, target: resolved, backupPath }, null, 2)}\n`
  );
  return 0;
}

export async function targetListCommand({ argv, paths }) {
  const config = await readConfig(paths);
  if (argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ targets: config.targets }, null, 2)}\n`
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

export async function targetRemoveCommand({ argv, paths }) {
  const targetInput = argv[2];
  if (!targetInput) {
    throw new CliError("用法: bili-rec target remove <room-id-or-url>");
  }
  const config = await readConfig(paths);
  const roomId = normalizeRoomId(targetInput);
  const index = config.targets.findIndex(
    target => target.roomId === roomId || target.canonicalRoomId === roomId
  );
  if (index < 0) {
    throw new CliError(`未找到直播目标 ${roomId}`);
  }
  const [removed] = config.targets.splice(index, 1);
  const backupPath = await saveConfig(paths, config);
  process.stdout.write(
    `${JSON.stringify({ ok: true, removed, backupPath }, null, 2)}\n`
  );
  return 0;
}

