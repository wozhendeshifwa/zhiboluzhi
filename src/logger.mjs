import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";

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
    return { ok: true, filename };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function latestLogFile(logDir) {
  try {
    const files = (await readdir(logDir))
      .filter(name => name.endsWith(".log"))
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
