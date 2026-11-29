import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_TARGETS = 2;
export const MAX_BACKUPS = 5;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export function resolveRuntimePaths(env = process.env) {
  const localAppData =
    env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dataDir =
    env.BILI_REC_DATA_DIR || path.join(localAppData, "BiliRecorder");
  return {
    dataDir,
    configPath: path.join(dataDir, "config.json"),
    statePath: path.join(dataDir, "state.json"),
    backupDir: path.join(dataDir, "config-backups"),
    logDir: path.join(dataDir, "logs"),
    notificationStatePath: path.join(dataDir, "notifications.json"),
    outputRoot: env.BILI_REC_OUTPUT_ROOT || "D:\\直播录制"
  };
}

export function createDefaultConfig(outputRoot) {
  return {
    version: 1,
    outputRoot,
    targets: [],
    logging: {
      level: "info",
      retentionDays: 30
    },
    notification: {
      onLive: "windows-toast"
    }
  };
}

export async function fileExists(filename) {
  return access(filename, fsConstants.F_OK).then(
    () => true,
    () => false
  );
}

export async function writeJsonAtomic(filename, value) {
  await mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    await rename(temporary, filename);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function pruneBackups(backupDir) {
  const files = (await readdir(backupDir))
    .filter(name => name.endsWith(".json"))
    .sort()
    .reverse();
  await Promise.all(
    files.slice(MAX_BACKUPS).map(name => rm(path.join(backupDir, name)))
  );
}

export async function backupConfig(paths) {
  if (!(await fileExists(paths.configPath))) {
    return null;
  }
  await mkdir(paths.backupDir, { recursive: true });
  const stamp = new Date()
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replaceAll(".", "");
  let destination = path.join(paths.backupDir, `config-${stamp}.json`);
  let suffix = 1;
  while (await fileExists(destination)) {
    destination = path.join(
      paths.backupDir,
      `config-${stamp}-${suffix}.json`
    );
    suffix += 1;
  }
  await copyFile(paths.configPath, destination);
  await pruneBackups(paths.backupDir);
  return destination;
}

export async function readConfig(paths) {
  let config;
  try {
    config = JSON.parse(await readFile(paths.configPath, "utf8"));
  } catch (error) {
    throw new ConfigError(`配置文件无效：${error.message}`);
  }
  validateConfig(config);
  return config;
}

export async function saveConfig(paths, config) {
  validateConfig(config);
  const backupPath = await backupConfig(paths);
  await writeJsonAtomic(paths.configPath, config);
  return backupPath;
}

export async function initializeConfig(paths) {
  if (await fileExists(paths.configPath)) {
    return { created: false, config: await readConfig(paths) };
  }
  const config = createDefaultConfig(paths.outputRoot);
  await writeJsonAtomic(paths.configPath, config);
  return { created: true, config };
}

function assertNonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`配置字段 ${field} 必须是非空字符串`);
  }
}

function assertNoSensitiveKeys(value, location = "") {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertNoSensitiveKeys(item, `${location}[${index}]`)
    );
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (/^(cookie|token|password|authorization)$/i.test(key)) {
      throw new ConfigError(
        `配置不允许保存敏感字段 ${location ? `${location}.` : ""}${key}`
      );
    }
    assertNoSensitiveKeys(child, location ? `${location}.${key}` : key);
  }
}

export function validateConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new ConfigError("配置根节点必须是对象");
  }
  if (config.version !== 1) {
    throw new ConfigError("配置 version 必须为 1");
  }
  assertNonEmptyString(config.outputRoot, "outputRoot");
  if (!Array.isArray(config.targets)) {
    throw new ConfigError("配置 targets 必须是数组");
  }
  if (config.targets.length > MAX_TARGETS) {
    throw new ConfigError(`直播目标最多 ${MAX_TARGETS} 个`);
  }
  const seen = new Set();
  for (const [index, target] of config.targets.entries()) {
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      throw new ConfigError(`targets[${index}] 必须是对象`);
    }
    assertNonEmptyString(target.roomId, `targets[${index}].roomId`);
    assertNonEmptyString(
      target.canonicalRoomId,
      `targets[${index}].canonicalRoomId`
    );
    assertNonEmptyString(target.name, `targets[${index}].name`);
    assertNonEmptyString(target.url, `targets[${index}].url`);
    if (seen.has(target.canonicalRoomId)) {
      throw new ConfigError(`重复的 canonical room id: ${target.canonicalRoomId}`);
    }
    seen.add(target.canonicalRoomId);
  }
  if (
    !config.logging ||
    !["debug", "info", "warn", "error"].includes(config.logging.level) ||
    !Number.isInteger(config.logging.retentionDays) ||
    config.logging.retentionDays <= 0
  ) {
    throw new ConfigError("配置 logging 无效");
  }
  if (
    !config.notification ||
    !["windows-toast", "none"].includes(config.notification.onLive)
  ) {
    throw new ConfigError("配置 notification.onLive 无效");
  }
  assertNoSensitiveKeys(config);
  return config;
}
