import { readFile, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { isActiveState, listSessions } from "./session.mjs";

export const GIB = 1024 ** 3;
export const SAFETY_RESERVE_BYTES = 10 * GIB;
export const SESSION_RESERVATION_BYTES = 44 * GIB;
export const STOP_WINDOW_BYTES = 1 * GIB;

let admissionQueue = Promise.resolve();

export async function withAdmissionLock(work) {
  const previous = admissionQueue;
  let release;
  admissionQueue = new Promise(resolve => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

export async function availableDiskBytes(outputRoot, env = process.env) {
  if (env.BILI_REC_DISK_FIXTURE_PATH) {
    return Number((await readFile(env.BILI_REC_DISK_FIXTURE_PATH, "utf8")).trim());
  }
  if (env.BILI_REC_DISK_FIXTURE_BYTES) {
    return Number(env.BILI_REC_DISK_FIXTURE_BYTES);
  }
  const filesystemRoot = path.parse(path.resolve(outputRoot)).root;
  const filesystem = await statfs(filesystemRoot);
  return Number(filesystem.bavail) * Number(filesystem.bsize);
}

export async function sessionBytes(manifest) {
  let total = 0;
  for (const fragment of manifest.fragments || []) {
    const info = await stat(fragment.path).catch(() => null);
    total += info?.size || 0;
  }
  return total;
}

export async function checkNewRecordingAdmission({
  outputRoot,
  includeNewSession = false,
  newSessionCount,
  env = process.env
}) {
  const availableBytes = await availableDiskBytes(outputRoot, env);
  const sessions = await listSessions(outputRoot);
  const requestedSessions =
    newSessionCount ?? (includeNewSession ? 1 : 0);
  let reservations = requestedSessions * SESSION_RESERVATION_BYTES;
  for (const session of sessions) {
    if (!isActiveState(session.manifest.state)) {
      continue;
    }
    const written = await sessionBytes(session.manifest);
    reservations += Math.max(0, SESSION_RESERVATION_BYTES - written);
  }
  const requiredBytes = SAFETY_RESERVE_BYTES + reservations;
  return {
    allowed: availableBytes >= requiredBytes,
    availableBytes,
    requiredBytes,
    reservations
  };
}

export function recordingStopLine({
  largestSessionBytes,
  recentBytesPerSecond = 0
}) {
  return (
    SAFETY_RESERVE_BYTES +
    1.1 * largestSessionBytes +
    Math.max(STOP_WINDOW_BYTES, recentBytesPerSecond * 15 * 60)
  );
}

export function reencodeRequiredBytes(totalSessionBytes) {
  return SAFETY_RESERVE_BYTES + 1.5 * totalSessionBytes;
}
