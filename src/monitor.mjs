import { writeJsonAtomic } from "./json-store.mjs";
import { getRoomPlayInfo, getRoomStatus } from "./bilibili.mjs";
import { writeLog } from "./logger.mjs";
import { recordOneFragment } from "./recorder.mjs";
import { startRecordingWatchdog } from "./recording-watchdog.mjs";
import {
  finalizePendingSessions,
  finalizeSession
} from "./finalizer.mjs";
import {
  checkNewRecordingAdmission,
  withAdmissionLock
} from "./disk.mjs";
import {
  ensureSession,
  findActiveSession,
  findAttentionSession,
  handleOfflineSession,
  normalizeLiveTime,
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
        if (manifest.state === "finalizing") {
          const finalized = await finalizeSession({
            manifest,
            paths: active.paths,
            env
          });
          return {
            state: targetState(target, finalized.state, room, {
              now,
              sessionId: finalized.sessionId,
              sessionState: finalized.state,
              finalPath: finalized.finalPath,
              fragmentCount: manifest.fragments.length,
              lastError: finalized.error || null
            }),
            logFailure
          };
        }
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
      const attention = await findAttentionSession(
        paths.outputRoot,
        target.canonicalRoomId
      );
      if (attention) {
        return {
          state: targetState(
            target,
            attention.manifest.state,
            room,
            {
              now,
              sessionId: attention.manifest.sessionId,
              sessionState: attention.manifest.state,
              fragmentCount: attention.manifest.fragments.length,
              lastError: attention.manifest.lastError || null
            }
          ),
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

    const activeBefore = await findActiveSession(
      paths.outputRoot,
      target.canonicalRoomId
    );
    const incomingLiveTime = normalizeLiveTime(room.live_time, now);
    const startsNewSession =
      !activeBefore ||
      activeBefore.manifest.sourceLiveTime !== incomingLiveTime;
    const admitted = await withAdmissionLock(async () => {
      const admission = await checkNewRecordingAdmission({
        outputRoot: paths.outputRoot,
        includeNewSession: startsNewSession,
        env
      });
      if (!admission.allowed) {
        return { admission, session: null };
      }
      return {
        admission,
        session: await ensureSession({
          outputRoot: paths.outputRoot,
          target,
          room,
          now
        })
      };
    });
    if (!admitted.session) {
      await writeLog(
        paths,
        "warn",
        "blocked_no_space",
        {
          roomId: target.roomId,
          canonicalRoomId: target.canonicalRoomId,
          availableBytes: admitted.admission.availableBytes,
          requiredBytes: admitted.admission.requiredBytes
        },
        now
      );
      return {
        state: targetState(target, "blocked_no_space", room, {
          now,
          lastError: "blocked_no_space"
        }),
        logFailure
      };
    }
    const session = admitted.session;
    await onLiveDetected?.({ target, room, session, now });
    throwIfAborted(signal);
    const playInfo = await getRoomPlayInfo(target, env);
    const watchdog = startRecordingWatchdog({
      target,
      session,
      paths,
      env,
      externalSignal: signal
    });
    let recording;
    try {
      recording = await recordOneFragment({
        session,
        playInfo,
        env,
        now,
        signal: watchdog.signal
      });
    } finally {
      await watchdog.close();
    }
    const diskPaused = recording.fragment.state === "interrupted_disk";
    const failed =
      recording.fragment.state !== "captured" && !diskPaused;
    const interrupted = recording.fragment.state === "interrupted";
    const roomOffline = watchdog.roomChange?.type === "offline";
    const newSession = watchdog.roomChange?.type === "new_session";
    if (diskPaused) {
      await writeLog(
        paths,
        "warn",
        "recording_stopped_due_to_space",
        {
          roomId: target.roomId,
          canonicalRoomId: target.canonicalRoomId,
          availableBytes: watchdog.diskStop?.available,
          stopLineBytes: watchdog.diskStop?.stopLine
        },
        now
      );
    }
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
        roomOffline
          ? "awaiting_reconnect"
          : newSession
            ? "finalizing"
            : interrupted
          ? "stopping"
          : diskPaused
            ? "disk_paused"
            : failed
              ? "error"
              : "reconnecting",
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
  onLiveDetected,
  persistState = true,
  finalizationTargetId = null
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
  const finalizations = await finalizePendingSessions({
    outputRoot: paths.outputRoot,
    env,
    now,
    canonicalRoomId: finalizationTargetId
  });
  const latestFinalization = new Map();
  for (const result of finalizations) {
    latestFinalization.set(result.canonicalRoomId, result);
  }
  for (const targetOutcome of processed) {
    const finalizationResult = latestFinalization.get(
      targetOutcome.state.canonicalRoomId
    );
    if (!finalizationResult) {
      continue;
    }
    targetOutcome.state.lastFinalization = {
      state: finalizationResult.state,
      sessionId: finalizationResult.sessionId,
      finalPath: finalizationResult.finalPath,
      error: finalizationResult.error || null
    };
    if (
      ["offline", "awaiting_reconnect", "finalizing"].includes(
        targetOutcome.state.phase
      )
    ) {
      targetOutcome.state.phase = finalizationResult.state;
      targetOutcome.state.sessionId = finalizationResult.sessionId;
      targetOutcome.state.sessionState = finalizationResult.state;
      targetOutcome.state.finalPath = finalizationResult.finalPath;
      targetOutcome.state.lastError = finalizationResult.error || null;
    }
  }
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
  if (persistState) {
    await writeJsonAtomic(paths.statePath, state);
  }
  return state;
}
