import { writeJsonAtomic } from "./config.mjs";
import { getRoomPlayInfo, getRoomStatus } from "./bilibili.mjs";
import { writeLog } from "./logger.mjs";
import { recordOneFragment } from "./recorder.mjs";
import {
  finalizePendingSessions,
  finalizeSession
} from "./finalizer.mjs";
import {
  checkNewRecordingAdmission,
  availableDiskBytes,
  recordingStopLine,
  sessionBytes,
  withAdmissionLock
} from "./disk.mjs";
import {
  ensureSession,
  findActiveSession,
  handleOfflineSession,
  listSessions,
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
    const diskController = new AbortController();
    let diskStop = null;
    let diskCheckRunning = false;
    let previousAvailable = await availableDiskBytes(paths.outputRoot, env);
    let previousCheckAt = Date.now();
    const diskIntervalMs = Math.max(
      25,
      Number(env.BILI_REC_DISK_CHECK_INTERVAL_MS || 30000)
    );
    const diskTimer = setInterval(async () => {
      if (diskCheckRunning) {
        return;
      }
      diskCheckRunning = true;
      try {
        const checkedAt = Date.now();
        const available = await availableDiskBytes(paths.outputRoot, env);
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
          diskStop = { available, stopLine, largestBytes };
          const reason = new Error("recording_stopped_due_to_space");
          reason.code = "DISK_LOW";
          diskController.abort(reason);
        }
      } finally {
        diskCheckRunning = false;
      }
    }, diskIntervalMs);
    diskTimer.unref?.();
    const signals = [signal, diskController.signal].filter(Boolean);
    const recordingSignal =
      signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const recording = await recordOneFragment({
      session,
      playInfo,
      env,
      now,
      signal: recordingSignal
    }).finally(() => {
      clearInterval(diskTimer);
    });
    const diskPaused = recording.fragment.state === "interrupted_disk";
    const failed =
      recording.fragment.state !== "captured" && !diskPaused;
    const interrupted = recording.fragment.state === "interrupted";
    if (diskPaused) {
      await writeLog(
        paths,
        "warn",
        "recording_stopped_due_to_space",
        {
          roomId: target.roomId,
          canonicalRoomId: target.canonicalRoomId,
          availableBytes: diskStop?.available,
          stopLineBytes: diskStop?.stopLine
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
        interrupted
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
  const finalizations = await finalizePendingSessions({
    outputRoot: paths.outputRoot,
    env,
    now
  });
  const latestFinalization = new Map();
  for (const result of finalizations) {
    latestFinalization.set(result.canonicalRoomId, result);
  }
  for (const item of processed) {
    const result = latestFinalization.get(item.state.canonicalRoomId);
    if (!result) {
      continue;
    }
    item.state.lastFinalization = {
      state: result.state,
      sessionId: result.sessionId,
      finalPath: result.finalPath,
      error: result.error || null
    };
    if (
      ["offline", "awaiting_reconnect", "finalizing"].includes(item.state.phase)
    ) {
      item.state.phase = result.state;
      item.state.sessionId = result.sessionId;
      item.state.sessionState = result.state;
      item.state.finalPath = result.finalPath;
      item.state.lastError = result.error || null;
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
  await writeJsonAtomic(paths.statePath, state);
  return state;
}
