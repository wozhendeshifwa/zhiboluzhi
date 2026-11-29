import { writeJsonAtomic } from "./config.mjs";
import { getRoomPlayInfo, getRoomStatus } from "./bilibili.mjs";
import { writeLog } from "./logger.mjs";
import { recordOneFragment } from "./recorder.mjs";
import {
  ensureSession,
  findActiveSession,
  handleOfflineSession,
  saveSession
} from "./session.mjs";

function nowFromEnvironment(env) {
  return env.BILI_REC_NOW ? new Date(env.BILI_REC_NOW) : new Date();
}

function abortError() {
  const error = new Error("监听已取消");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw abortError();
  }
}

function targetState(target, phase, room, extra = {}) {
  return {
    roomId: target.roomId,
    canonicalRoomId: target.canonicalRoomId,
    name: target.name,
    phase,
    liveStatus: Number(room?.live_status ?? 0),
    liveTime: room?.live_time || null,
    title: room?.title || null,
    lastPollAt: extra.now.toISOString(),
    lastError: null,
    ...extra
  };
}

async function processTarget({
  target,
  paths,
  env,
  now,
  signal,
  onLiveDetected
}) {
  let logFailure = null;
  try {
    throwIfAborted(signal);
    const room = await getRoomStatus(target, env);
    const liveStatus = Number(room.live_status);
    if (liveStatus !== 1) {
      const active = await findActiveSession(
        paths.outputRoot,
        target.canonicalRoomId
      );
      if (active) {
        const manifest = await handleOfflineSession(active, now);
        return {
          state: targetState(target, manifest.state, room, {
            now,
            sessionId: manifest.sessionId,
            sessionState: manifest.state,
            fragmentCount: manifest.fragments.length
          }),
          logFailure
        };
      }
      const logResult = await writeLog(
        paths,
        "info",
        "room_offline",
        {
          roomId: target.roomId,
          canonicalRoomId: target.canonicalRoomId
        },
        now
      );
      if (!logResult.ok) {
        logFailure = logResult.error;
      }
      return {
        state: targetState(target, "offline", room, { now }),
        logFailure
      };
    }

    const session = await ensureSession({
      outputRoot: paths.outputRoot,
      target,
      room,
      now
    });
    await onLiveDetected?.({ target, room, session, now });
    throwIfAborted(signal);
    const playInfo = await getRoomPlayInfo(target, env);
    const recording = await recordOneFragment({
      session,
      playInfo,
      env,
      now,
      signal
    });
    const failed = recording.fragment.state !== "captured";
    const interrupted = recording.fragment.state === "interrupted";
    const logResult = await writeLog(
      paths,
      failed ? "error" : "info",
      failed ? "fragment_failed" : "fragment_captured",
      {
        roomId: target.roomId,
        canonicalRoomId: target.canonicalRoomId,
        sessionId: session.manifest.sessionId,
        fragment: recording.fragment.index,
        codec: recording.selected.codec,
        quality: recording.selected.quality,
        protocol: recording.selected.protocol,
        bytes: recording.fragment.bytes,
        exitCode: recording.fragment.exitCode
      },
      now
    );
    if (!logResult.ok) {
      logFailure = logResult.error;
    }
    return {
      state: targetState(
        target,
        interrupted ? "stopping" : failed ? "error" : "reconnecting",
        room,
        {
          now,
          sessionId: session.manifest.sessionId,
          sessionState: session.manifest.state,
          fragmentCount: session.manifest.fragments.length,
          lastError: failed && !interrupted ? session.manifest.lastError : null,
          currentFragment: {
            index: recording.fragment.index,
            path: recording.fragment.path,
            state: recording.fragment.state,
            bytes: recording.fragment.bytes,
            codec: recording.selected.codec,
            quality: recording.selected.quality,
            protocol: recording.selected.protocol
          }
        }
      ),
      logFailure
    };
  } catch (error) {
    const active = await findActiveSession(
      paths.outputRoot,
      target.canonicalRoomId
    );
    if (active) {
      active.manifest.state =
        error.name === "AbortError" ? "interrupted" : "reconnecting";
      active.manifest.lastError =
        error.name === "AbortError" ? null : error.message;
      await saveSession(active.manifest, active.paths);
    }
    const logResult = await writeLog(
      paths,
      error.name === "AbortError" ? "info" : "error",
      error.name === "AbortError" ? "room_poll_cancelled" : "room_poll_failed",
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
    return {
      state: targetState(
        target,
        error.name === "AbortError" ? "stopping" : "error",
        null,
        {
        now,
        sessionId: active?.manifest.sessionId || null,
        sessionState: active?.manifest.state || null,
        fragmentCount: active?.manifest.fragments.length || 0,
        lastError: error.name === "AbortError" ? null : error.message
        }
      ),
      logFailure
    };
  }
}

export async function pollOnce({
  config,
  paths,
  env = process.env,
  now = nowFromEnvironment(env),
  signal,
  onLiveDetected
}) {
  const processed = await Promise.all(
    config.targets.map(target =>
      processTarget({
        target,
        paths,
        env,
        now,
        signal,
        onLiveDetected
      })
    )
  );
  const logFailure = processed.find(item => item.logFailure)?.logFailure;
  const state = {
    version: 1,
    updatedAt: now.toISOString(),
    worker: {
      running: false,
      pid: process.pid,
      startedAt: now.toISOString()
    },
    targets: processed.map(item => item.state),
    lastError: logFailure ? `log_write_failed: ${logFailure}` : null
  };
  await writeJsonAtomic(paths.statePath, state);
  return state;
}
