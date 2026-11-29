import { writeJsonAtomic } from "./config.mjs";
import { getRoomStatus } from "./bilibili.mjs";
import { writeLog } from "./logger.mjs";

export async function pollOnce({ config, paths, env = process.env, now = new Date() }) {
  const targets = [];
  let logFailure = null;

  for (const target of config.targets) {
    try {
      const room = await getRoomStatus(target, env);
      const liveStatus = Number(room.live_status);
      const phase = liveStatus === 1 ? "live_detected" : "offline";
      targets.push({
        roomId: target.roomId,
        canonicalRoomId: target.canonicalRoomId,
        name: target.name,
        phase,
        liveStatus,
        liveTime: liveStatus === 1 ? room.live_time || null : null,
        title: room.title || null,
        lastPollAt: now.toISOString(),
        lastError: null
      });
      const logResult = await writeLog(
        paths,
        "info",
        liveStatus === 1 ? "room_live_detected" : "room_offline",
        {
          roomId: target.roomId,
          canonicalRoomId: target.canonicalRoomId
        },
        now
      );
      if (!logResult.ok) {
        logFailure = logResult.error;
      }
    } catch (error) {
      targets.push({
        roomId: target.roomId,
        canonicalRoomId: target.canonicalRoomId,
        name: target.name,
        phase: "error",
        liveStatus: null,
        liveTime: null,
        title: null,
        lastPollAt: now.toISOString(),
        lastError: error.message
      });
      const logResult = await writeLog(
        paths,
        "error",
        "room_poll_failed",
        {
          roomId: target.roomId,
          canonicalRoomId: target.canonicalRoomId,
          error: error.message
        },
        now
      );
      if (!logResult.ok) {
        logFailure = logResult.error;
      }
    }
  }

  const state = {
    version: 1,
    updatedAt: now.toISOString(),
    worker: {
      running: false,
      pid: process.pid,
      startedAt: now.toISOString()
    },
    targets,
    lastError: logFailure ? `log_write_failed: ${logFailure}` : null
  };
  await writeJsonAtomic(paths.statePath, state);
  return state;
}
