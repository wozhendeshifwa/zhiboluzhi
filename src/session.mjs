import { createHash, randomBytes } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./json-store.mjs";

const ACTIVE_STATES = new Set([
  "recording",
  "reconnecting",
  "awaiting_reconnect",
  "interrupted",
  "disk_paused"
]);
const ATTENTION_STATES = new Set([
  "finalize_failed",
  "preserved_no_space",
  "reencode_required",
  "cleanup_pending"
]);
const DEGRADED_RECOVERY_MS = 5 * 60 * 1000;
const OFFLINE_WINDOW_MS = 30 * 60 * 1000;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

async function exists(filename) {
  return access(filename, fsConstants.F_OK).then(
    () => true,
    () => false
  );
}

function shanghaiParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  return Object.fromEntries(
    parts.filter(part => part.type !== "literal").map(part => [
      part.type,
      part.value
    ])
  );
}

export function normalizeLiveTime(value, now = new Date()) {
  const text = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) {
    return `${text.replace(" ", "T")}+08:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(text)) {
    return text;
  }
  if (text) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.valueOf())) {
      return `${parsed.toISOString().replace(/Z$/, "+00:00")}`;
    }
  }
  const parts = shanghaiParts(now);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+08:00`;
}

export function sanitizeName(value, fallback = "直播", limit = 80) {
  let result = String(value || "")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/[ .]+$/g, "")
    .trim();
  if (!result) {
    result = fallback;
  }
  if (WINDOWS_RESERVED.test(result)) {
    result = `_${result}`;
  }
  return Array.from(result).slice(0, limit).join("") || fallback;
}

function dateTimeParts(sourceLiveTime) {
  const match = String(sourceLiveTime).match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})/
  );
  if (!match) {
    throw new Error(`无效的场次开播时间: ${sourceLiveTime}`);
  }
  return {
    date: match[1],
    time: `${match[2]}-${match[3]}`,
    compact: `${match[1].replaceAll("-", "")}T${match[2]}${match[3]}${match[4]}`
  };
}

async function reserveOutputPath({
  outputRoot,
  anchorName,
  sourceLiveTime,
  title
}) {
  const { date, time } = dateTimeParts(sourceLiveTime);
  const directory = path.join(
    outputRoot,
    sanitizeName(anchorName, "主播"),
    date
  );
  const base = `${time}_${sanitizeName(title, "直播")}`;
  const reserved = new Set();
  const workRoot = path.join(outputRoot, ".work");
  for (const sessionName of await readdir(workRoot).catch(() => [])) {
    try {
      const manifest = JSON.parse(
        await readFile(path.join(workRoot, sessionName, "manifest.json"), "utf8")
      );
      if (manifest.reservedOutputPath) {
        reserved.add(path.resolve(manifest.reservedOutputPath).toLowerCase());
      }
    } catch {
      // An incomplete workspace cannot reserve a path reliably.
    }
  }
  for (let suffix = 1; ; suffix += 1) {
    const name = suffix === 1 ? `${base}.mp4` : `${base}_${suffix}.mp4`;
    const candidate = path.join(directory, name);
    if (
      !reserved.has(path.resolve(candidate).toLowerCase()) &&
      !(await exists(candidate))
    ) {
      return candidate;
    }
  }
}

function sessionIdFor(canonicalRoomId, sourceLiveTime) {
  const { compact } = dateTimeParts(sourceLiveTime);
  const digest = createHash("sha256")
    .update(`${canonicalRoomId}\0${sourceLiveTime}\0${randomBytes(4).toString("hex")}`)
    .digest("hex")
    .slice(0, 12);
  return `${compact}-${canonicalRoomId}-${digest}`;
}

export async function sessionPaths(outputRoot, sessionId) {
  const workDir = path.join(outputRoot, ".work", sessionId);
  return {
    workDir,
    manifestPath: path.join(workDir, "manifest.json"),
    statePath: path.join(workDir, "state.json"),
    fragmentsDir: path.join(workDir, "fragments")
  };
}

export async function saveSession(manifest, paths = null) {
  if (!paths) {
    throw new Error("保存场次时必须提供工作区路径");
  }
  manifest.updatedAt = new Date().toISOString();
  await writeJsonAtomic(paths.manifestPath, manifest);
  await writeJsonAtomic(paths.statePath, {
    sessionId: manifest.sessionId,
    state: manifest.state,
    updatedAt: manifest.updatedAt,
    lastOfflineObservedAt: manifest.lastOfflineObservedAt,
    lastError: manifest.lastError || null
  });
  return manifest;
}

async function activeSessions(outputRoot, canonicalRoomId) {
  const workRoot = path.join(outputRoot, ".work");
  let names;
  try {
    names = await readdir(workRoot);
  } catch {
    return [];
  }
  const sessions = [];
  for (const name of names) {
    const paths = await sessionPaths(outputRoot, name);
    try {
      const manifest = JSON.parse(await readFile(paths.manifestPath, "utf8"));
      if (
        manifest.canonicalRoomId === canonicalRoomId &&
        ACTIVE_STATES.has(manifest.state)
      ) {
        sessions.push({ manifest, paths });
      }
    } catch {
      // An incomplete unrelated workspace is left untouched for diagnosis.
    }
  }
  return sessions.sort(
    (left, right) =>
      Date.parse(right.manifest.sourceLiveTime) -
      Date.parse(left.manifest.sourceLiveTime)
  );
}

export async function findActiveSession(outputRoot, canonicalRoomId) {
  return (await activeSessions(outputRoot, canonicalRoomId))[0] || null;
}

export function isActiveState(state) {
  return ACTIVE_STATES.has(state);
}

export async function listSessions(outputRoot) {
  const workRoot = path.join(outputRoot, ".work");
  let names;
  try {
    names = await readdir(workRoot);
  } catch {
    return [];
  }
  const sessions = [];
  for (const name of names) {
    const paths = await sessionPaths(outputRoot, name);
    try {
      const manifest = JSON.parse(await readFile(paths.manifestPath, "utf8"));
      sessions.push({ manifest, paths });
    } catch {
      // Incomplete workspaces remain untouched for diagnosis.
    }
  }
  return sessions.sort(
    (left, right) =>
      Date.parse(right.manifest.sourceLiveTime) -
      Date.parse(left.manifest.sourceLiveTime)
  );
}

export async function findAttentionSession(outputRoot, canonicalRoomId) {
  return (
    (await listSessions(outputRoot)).find(
      session =>
        session.manifest.canonicalRoomId === canonicalRoomId &&
        ATTENTION_STATES.has(session.manifest.state)
    ) || null
  );
}

function canRecoverDegraded(manifest, now) {
  if (!manifest.identityDegraded) {
    return false;
  }
  const lastSeen = Date.parse(
    manifest.lastLiveObservedAt || manifest.firstObservedLiveAt
  );
  return Number.isFinite(lastSeen) && now.valueOf() - lastSeen <= DEGRADED_RECOVERY_MS;
}

export async function ensureSession({ outputRoot, target, room, now = new Date() }) {
  const incomingLiveTime = String(room.live_time || "").trim();
  const sourceLiveTime = normalizeLiveTime(incomingLiveTime, now);
  const identityDegraded = !incomingLiveTime;
  const active = await findActiveSession(outputRoot, target.canonicalRoomId);

  if (
    active &&
    (active.manifest.sourceLiveTime === sourceLiveTime ||
      (identityDegraded && canRecoverDegraded(active.manifest, now)))
  ) {
    for (const fragment of active.manifest.fragments) {
      if (fragment.state === "recording") {
        const info = await stat(fragment.path).catch(() => null);
        fragment.bytes = info?.size || 0;
        fragment.endedAt = now.toISOString();
        fragment.state = "interrupted";
      }
    }
    active.manifest.lastLiveObservedAt = now.toISOString();
    active.manifest.lastOfflineObservedAt = null;
    active.manifest.lastError = null;
    active.manifest.state = "recording";
    active.manifest.title = room.title || active.manifest.initialTitle;
    await saveSession(active.manifest, active.paths);
    return { ...active, created: false };
  }

  if (active) {
    active.manifest.state = "finalizing";
    active.manifest.lastOfflineObservedAt = now.toISOString();
    await saveSession(active.manifest, active.paths);
  }

  const sessionId = sessionIdFor(target.canonicalRoomId, sourceLiveTime);
  const paths = await sessionPaths(outputRoot, sessionId);
  const initialTitle = room.title || "直播";
  const manifest = {
    version: 1,
    targetId: `bilibili:${target.canonicalRoomId}`,
    canonicalRoomId: target.canonicalRoomId,
    inputRoomId: target.roomId,
    anchorName: target.name,
    sourceLiveTime,
    identityDegraded,
    sessionId,
    initialTitle,
    reservedOutputPath: await reserveOutputPath({
      outputRoot,
      anchorName: target.name,
      sourceLiveTime,
      title: initialTitle
    }),
    firstObservedLiveAt: now.toISOString(),
    lastLiveObservedAt: now.toISOString(),
    lastOfflineObservedAt: null,
    fragments: [],
    state: "recording",
    updatedAt: now.toISOString(),
    lastError: null
  };
  await mkdir(paths.fragmentsDir, { recursive: true });
  await saveSession(manifest, paths);
  return { manifest, paths, created: true };
}

export async function handleOfflineSession(session, now = new Date()) {
  const manifest = session.manifest;
  const reference = Date.parse(
    manifest.lastLiveObservedAt || manifest.firstObservedLiveAt
  );
  const elapsed = now.valueOf() - reference;
  manifest.lastOfflineObservedAt ||= now.toISOString();
  manifest.state =
    elapsed > OFFLINE_WINDOW_MS ? "finalizing" : "awaiting_reconnect";
  await saveSession(manifest, session.paths);
  return manifest;
}

export async function addFragment(session, now = new Date()) {
  const index = session.manifest.fragments.length + 1;
  const filename = `${String(index).padStart(6, "0")}.ts`;
  const fragment = {
    index,
    path: path.join(session.paths.fragmentsDir, filename),
    state: "recording",
    startedAt: now.toISOString(),
    endedAt: null,
    bytes: 0,
    exitCode: null,
    codec: null,
    quality: null,
    protocol: null
  };
  session.manifest.fragments.push(fragment);
  session.manifest.state = "recording";
  await saveSession(session.manifest, session.paths);
  return fragment;
}
