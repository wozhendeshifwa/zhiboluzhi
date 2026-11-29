import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { readConfig } from "./config.mjs";

export const DEFAULT_LOG_RETENTION_DAYS = 30;
export const DEFAULT_LOG_MAX_BYTES = 200 * 1024 * 1024;

function localDateStamp(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function renderFields(fields = {}) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${JSON.stringify(String(value))}`)
    .join(" ");
}

export async function writeLog(paths, level, event, fields = {}, now = new Date()) {
  try {
    await mkdir(paths.logDir, { recursive: true });
    const filename = path.join(paths.logDir, `recorder-${localDateStamp(now)}.log`);
    const suffix = renderFields(fields);
    const line = `${now.toISOString()} ${String(level).toUpperCase()} ${event}${suffix ? ` ${suffix}` : ""}\n`;
    await appendFile(filename, line, "utf8");
    const policy = await logPolicy(paths);
    const pruned = await pruneLogs(paths.logDir, { ...policy, now });
    return { ok: true, filename, pruned };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function logPolicy(paths) {
  let retentionDays = DEFAULT_LOG_RETENTION_DAYS;
  try {
    const config = await readConfig(paths);
    retentionDays = config.logging.retentionDays;
  } catch {
    // Logging remains available while configuration is being repaired.
  }
  const maxBytes = Number(
    process.env.BILI_REC_LOG_MAX_BYTES || DEFAULT_LOG_MAX_BYTES
  );
  return {
    retentionDays,
    maxBytes: Number.isFinite(maxBytes) && maxBytes > 0
      ? maxBytes
      : DEFAULT_LOG_MAX_BYTES
  };
}

function logDate(name) {
  const match = name.match(/^recorder-(\d{4}-\d{2}-\d{2})\.log$/);
  return match ? new Date(`${match[1]}T00:00:00`) : null;
}

export async function pruneLogs(
  logDir,
  {
    now = new Date(),
    retentionDays = DEFAULT_LOG_RETENTION_DAYS,
    maxBytes = DEFAULT_LOG_MAX_BYTES
  } = {}
) {
  const cutoff = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - retentionDays + 1
  );
  const files = [];
  for (const name of await readdir(logDir).catch(() => [])) {
    const date = logDate(name);
    if (!date) {
      continue;
    }
    const filename = path.join(logDir, name);
    const info = await stat(filename);
    files.push({ name, filename, date, size: info.size });
  }
  files.sort((left, right) => right.name.localeCompare(left.name));

  const retained = [];
  let totalBytes = 0;
  for (const file of files) {
    if (file.date < cutoff) {
      await rm(file.filename, { force: true });
      continue;
    }
    if (totalBytes + file.size > maxBytes) {
      if (retained.length === 0) {
        const content = await readFile(file.filename);
        await writeFile(
          file.filename,
          content.subarray(Math.max(0, content.length - maxBytes))
        );
        retained.push({ name: file.name, size: maxBytes });
        totalBytes = maxBytes;
      } else {
        await rm(file.filename, { force: true });
      }
      continue;
    }
    retained.push({ name: file.name, size: file.size });
    totalBytes += file.size;
  }
  return { files: retained, totalBytes };
}

async function latestLogFile(logDir) {
  try {
    const files = (await readdir(logDir))
      .filter(name => /^recorder-\d{4}-\d{2}-\d{2}\.log$/.test(name))
      .sort()
      .reverse();
    return files.length > 0 ? path.join(logDir, files[0]) : null;
  } catch {
    return null;
  }
}

export async function tailLog(paths, lines = 50, level = null) {
  const filename = await latestLogFile(paths.logDir);
  if (!filename) {
    return { filename: null, lines: [] };
  }
  const all = (await readFile(filename, "utf8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .filter(line => !level || line.includes(` ${String(level).toUpperCase()} `));
  return { filename, lines: all.slice(-Math.max(1, lines)) };
}
