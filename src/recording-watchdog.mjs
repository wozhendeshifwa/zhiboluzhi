import { getRoomStatus } from "./bilibili.mjs";
import {
  availableDiskBytes,
  recordingStopLine,
  sessionBytes
} from "./disk.mjs";
import { listSessions, normalizeLiveTime, saveSession } from "./session.mjs";

function abortWith(controller, code, message, detail = {}) {
  if (controller.signal.aborted) {
    return;
  }
  const reason = new Error(message);
  reason.code = code;
  Object.assign(reason, detail);
  controller.abort(reason);
}

export function startRecordingWatchdog({
  target,
  session,
  paths,
  env,
  externalSignal
}) {
  const controller = new AbortController();
  const result = {
    diskStop: null,
    roomChange: null,
    roomChecks: 0,
    signal: externalSignal
      ? AbortSignal.any([externalSignal, controller.signal])
      : controller.signal
  };
  let previousAvailable = null;
  let previousCheckAt = Date.now();
  let diskCheckRunning = false;
  let roomCheckRunning = false;

  const diskIntervalMs = Math.max(
    25,
    Number(env.BILI_REC_DISK_CHECK_INTERVAL_MS || 30000)
  );
  const roomIntervalMs = Math.max(
    25,
    Number(env.BILI_REC_ROOM_CHECK_INTERVAL_MS || 15000)
  );

  const diskTimer = setInterval(async () => {
    if (diskCheckRunning || controller.signal.aborted) {
      return;
    }
    diskCheckRunning = true;
    try {
      const checkedAt = Date.now();
      const available = await availableDiskBytes(paths.outputRoot, env);
      previousAvailable ??= available;
      const sessions = await listSessions(paths.outputRoot);
      let largestBytes = await sessionBytes(session.manifest);
      for (const candidate of sessions) {
        largestBytes = Math.max(
          largestBytes,
          await sessionBytes(candidate.manifest)
        );
      }
      const elapsedSeconds = Math.max(
        0.001,
        (checkedAt - previousCheckAt) / 1000
      );
      const recentBytesPerSecond = Math.max(
        0,
        (previousAvailable - available) / elapsedSeconds
      );
      const stopLine = recordingStopLine({
        largestSessionBytes: largestBytes,
        recentBytesPerSecond
      });
      previousAvailable = available;
      previousCheckAt = checkedAt;
      if (available <= stopLine) {
        result.diskStop = { available, stopLine, largestBytes };
        abortWith(
          controller,
          "DISK_LOW",
          "recording_stopped_due_to_space",
          { detail: result.diskStop }
        );
      }
    } finally {
      diskCheckRunning = false;
    }
  }, diskIntervalMs);

  const roomTimer = setInterval(async () => {
    if (roomCheckRunning || controller.signal.aborted) {
      return;
    }
    roomCheckRunning = true;
    try {
      const room = await getRoomStatus(target, env);
      result.roomChecks += 1;
      if (Number(room.live_status) !== 1) {
        result.roomChange = { type: "offline", room };
        abortWith(controller, "ROOM_OFFLINE", "room_went_offline", {
          detail: result.roomChange
        });
        return;
      }
      const liveTime = normalizeLiveTime(room.live_time, new Date());
      if (liveTime !== session.manifest.sourceLiveTime) {
        result.roomChange = { type: "new_session", room };
        abortWith(controller, "NEW_SESSION", "new_live_time_detected", {
          detail: result.roomChange
        });
      }
    } catch {
      // A transient room-status error is retried on the next interval.
    } finally {
      roomCheckRunning = false;
    }
  }, roomIntervalMs);

  diskTimer.unref?.();
  roomTimer.unref?.();

  return {
    ...result,
    async close() {
      clearInterval(diskTimer);
      clearInterval(roomTimer);
      while (diskCheckRunning || roomCheckRunning) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      if (result.roomChange?.type === "offline") {
        session.manifest.lastOfflineObservedAt ||= new Date().toISOString();
        session.manifest.state = "awaiting_reconnect";
      } else if (result.roomChange?.type === "new_session") {
        session.manifest.lastOfflineObservedAt ||= new Date().toISOString();
        session.manifest.state = "finalizing";
      }
      if (result.diskStop) {
        session.manifest.state = "disk_paused";
      }
      if (result.roomChange || result.diskStop) {
        await saveSession(session.manifest, session.paths);
      }
    }
  };
}
