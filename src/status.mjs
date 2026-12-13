import { readFile, stat } from "node:fs/promises";
import { fileExists, readConfig } from "./config.mjs";
import { getWorkerStatus } from "./control.mjs";
import {
  availableDiskBytes,
  SAFETY_RESERVE_BYTES
} from "./disk.mjs";
import { listSessions } from "./session.mjs";

function fallbackState(config) {
  return {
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
}

function overlaySession(target, session) {
  if (!session) {
    return;
  }
  const current = session.manifest.fragments.at(-1) || null;
  target.phase =
    current?.state === "recording" ? "recording" : session.manifest.state;
  target.sessionId = session.manifest.sessionId;
  target.sessionState = session.manifest.state;
  target.fragmentCount = session.manifest.fragments.length;
  if (current) {
    target.currentFragment = {
      index: current.index,
      path: current.path,
      state: current.state,
      bytes: session.currentBytes ?? current.bytes,
      codec: current.codec,
      quality: current.quality,
      protocol: current.protocol
    };
  }
  target.lastError = session.manifest.lastError || null;
}

function buildDisk(disk, outputRoot) {
  if (disk?.error) {
    return {
      outputRoot,
      availableBytes: null,
      safetyReserveBytes: SAFETY_RESERVE_BYTES,
      error: disk.error
    };
  }
  const availableBytes =
    typeof disk?.availableBytes === "number" ? disk.availableBytes : null;
  return {
    outputRoot,
    availableBytes,
    availableGiB: availableBytes === null ? null : availableBytes / 1024 ** 3,
    safetyReserveBytes: SAFETY_RESERVE_BYTES
  };
}

/**
 * Merges the three sources of truth about a target into one reported phase.
 *
 * A reachable worker is authoritative. Once it is not, the last persisted
 * state stands in, and `stale` is set so the caller never has to guess which
 * of the two it is reading. Either way the workspace on disk may still know
 * more about an actively recording target than the worker does, so the active
 * session is overlaid last.
 *
 * Pure: no I/O, no environment, and the inputs are never mutated.
 */
export function buildStatus({
  config,
  outputRoot = config.outputRoot,
  persistedState = null,
  persistedError = null,
  workerState = null,
  sessionsByRoom = new Map(),
  disk = null
}) {
  const base = workerState
    ? { ...workerState }
    : persistedState
      ? { ...persistedState }
      : fallbackState(config);

  const state = workerState
    ? { ...base, stale: false }
    : {
        ...base,
        stale: true,
        worker: { ...(base.worker || {}), running: false }
      };

  state.targets = (state.targets || []).map(target => ({ ...target }));
  for (const target of state.targets) {
    overlaySession(
      target,
      sessionsByRoom.get(target.canonicalRoomId) || null
    );
  }
  state.disk = buildDisk(disk, outputRoot);

  if (persistedError) {
    state.lastError = `state_read_failed: ${persistedError}`;
  }
  return state;
}

async function readPersistedState(paths) {
  if (!(await fileExists(paths.statePath))) {
    return { state: null, error: null };
  }
  try {
    return {
      state: JSON.parse(await readFile(paths.statePath, "utf8")),
      error: null
    };
  } catch (error) {
    // A damaged state file must not take the diagnostic command down with it.
    return { state: null, error: error.message };
  }
}

function currentBytes(manifest) {
  const current = manifest.fragments.at(-1) || null;
  if (!current) {
    return Promise.resolve(null);
  }
  return stat(current.path).catch(() => null);
}

export async function collectStatus({ env, paths }) {
  const config = await readConfig(paths);
  const [workerStatus, persisted, sessions] = await Promise.all([
    getWorkerStatus({ env, paths }),
    readPersistedState(paths),
    listSessions(paths.outputRoot, { role: "active" })
  ]);

  const sessionsByRoom = new Map();
  for (const session of sessions) {
    // listSessions is sorted newest first, and findActiveSession used the first
    // match per room, so later entries for the same room must not overwrite it.
    if (sessionsByRoom.has(session.manifest.canonicalRoomId)) {
      continue;
    }
    sessionsByRoom.set(session.manifest.canonicalRoomId, {
      ...session,
      currentBytes: (await currentBytes(session.manifest))?.size ?? undefined
    });
  }

  let disk;
  try {
    disk = {
      availableBytes: await availableDiskBytes(paths.outputRoot, env)
    };
  } catch (error) {
    disk = { error: error.message };
  }

  return buildStatus({
    config,
    outputRoot: paths.outputRoot,
    persistedState: persisted.state,
    persistedError: persisted.error,
    workerState: workerStatus.available ? workerStatus.response.state : null,
    sessionsByRoom,
    disk
  });
}
