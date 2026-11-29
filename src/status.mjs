import { readFile } from "node:fs/promises";
import { fileExists, readConfig } from "./config.mjs";
import { getWorkerStatus } from "./control.mjs";
import {
  availableDiskBytes,
  SAFETY_RESERVE_BYTES
} from "./disk.mjs";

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
