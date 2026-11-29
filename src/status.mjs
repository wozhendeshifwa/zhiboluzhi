import { readFile, stat } from "node:fs/promises";
import { fileExists, readConfig } from "./config.mjs";
import { getWorkerStatus } from "./control.mjs";
import {
  availableDiskBytes,
  SAFETY_RESERVE_BYTES
} from "./disk.mjs";
import { findActiveSession } from "./session.mjs";

export async function collectStatus({ env, paths }) {
  const config = await readConfig(paths);
  const workerStatus = await getWorkerStatus({ env, paths });
  const diskState = (await fileExists(paths.statePath))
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
  const state = workerStatus.available
    ? { ...workerStatus.response.state, stale: false }
    : {
        ...diskState,
        stale: true,
        worker: { ...(diskState.worker || {}), running: false }
      };
  for (const target of state.targets || []) {
    const active = await findActiveSession(
      paths.outputRoot,
      target.canonicalRoomId
    );
    if (!active) {
      continue;
    }
    const current = active.manifest.fragments.at(-1) || null;
    target.phase =
      current?.state === "recording" ? "recording" : active.manifest.state;
    target.sessionId = active.manifest.sessionId;
    target.sessionState = active.manifest.state;
    target.fragmentCount = active.manifest.fragments.length;
    if (current) {
      const currentInfo = await stat(current.path).catch(() => null);
      target.currentFragment = {
        index: current.index,
        path: current.path,
        state: current.state,
        bytes: currentInfo?.size ?? current.bytes,
        codec: current.codec,
        quality: current.quality,
        protocol: current.protocol
      };
    }
    target.lastError = active.manifest.lastError || null;
  }
  try {
    const availableBytes = await availableDiskBytes(paths.outputRoot, env);
    state.disk = {
      outputRoot: paths.outputRoot,
      availableBytes,
      availableGiB: availableBytes / 1024 ** 3,
      safetyReserveBytes: SAFETY_RESERVE_BYTES
    };
  } catch (error) {
    state.disk = {
      outputRoot: paths.outputRoot,
      availableBytes: null,
      safetyReserveBytes: SAFETY_RESERVE_BYTES,
      error: error.message
    };
  }
  return state;
}
