import {
  mkdir,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import {
  availableDiskBytes,
  reencodeRequiredBytes,
  recordingStopLine,
  sessionBytes
} from "./disk.mjs";
import { runProcess } from "./process-runner.mjs";
import { listSessions, saveSession } from "./session.mjs";
import {
  resolveFfmpegCommand,
  resolveFfprobeCommand
} from "./toolchain.mjs";

const FINALIZE_ATTEMPTS = 2;
const REPAIR_STALE_MS = 2 * 60 * 60 * 1000;

// Fallback-encode budgets. The two finalization paths differ on purpose:
//   - a fresh build may fall back to encoding once, on top of its two attempts;
//   - a decode repair that is resuming an interrupted encode may spend a second
//     attempt, while a repair starting fresh may not.
const MAIN_RENCODE_ATTEMPTS = 1;
const REPAIR_RENCODE_ATTEMPTS_RESUMED = 2;
const REPAIR_RENCODE_ATTEMPTS_FRESH = 1;

const ORIGINAL_CANDIDATE = "output.partial.mp4";
const REPAIRED_CANDIDATE = "output.repaired.partial.mp4";
const CONCAT_FILENAME = "concat.txt";

class DecodeValidationError extends Error {}

/**
 * The single shape of a finalization result.
 *
 * Every finalization branch used to spell this object out again, and the copies
 * had drifted: some carried `evidence`, some carried `error`, some neither, and
 * three re-stated the state string they had just assigned to the manifest.
 * Callers therefore had to treat the presence of a field as a signal.
 *
 * `evidence` and `error` are included only when the branch actually supplies
 * them, which reproduces each call site's previous field set exactly.
 */
function sessionResult(manifest, { state, finalPath = null, evidence, error }) {
  const result = {
    state,
    sessionId: manifest.sessionId,
    canonicalRoomId: manifest.canonicalRoomId,
    finalPath
  };
  if (evidence !== undefined) {
    result.evidence = evidence;
  }
  if (error !== undefined) {
    result.error = error;
  }
  return result;
}

/**
 * The compact projection a target report carries for the last finalization attempt.
 *
 * Derived from the canonical result rather than re-spelled by the consumer, so
 * the two shapes cannot drift apart.
 */
export function finalizationSummary(result) {
  return {
    state: result.state,
    sessionId: result.sessionId,
    finalPath: result.finalPath,
    error: result.error || null
  };
}

/**
 * What finalization should do next, given the persisted facts about a session.
 *
 * This is the whole decision surface of finalization, and it is deliberately pure: it
 * receives facts that the caller has already probed and returns a record that
 * carries everything the executor needs. It touches no disk, reads no
 * environment, and never inspects `manifest`.
 *
 * The rule it replaces read `manifest.state`, three other manifest fields, two
 * filesystem probes and — for the decode-repair case — the *text* of a
 * human-facing error message. Splitting it out is what makes each of the
 * fifteen persisted states assertable by constructing one object literal.
 *
 * Actions are matched in this order; the first match wins, and that order is
 * load-bearing because some actions pre-empt others (the disk guard runs
 * before any state dispatch, so a session mid-repair is still cut off by low disk).
 *
 * The contract is monotone: callers may ask with whatever facts they have
 * already probed. When an action would need disk facts the caller has not
 * supplied, the decision answers `needs_disk_facts` rather than guessing, and
 * the caller probes and asks again. This keeps the disk probe lazy — a
 * published session is settled without ever touching `statfs`, which lets a broken
 * volume still finish cleaning up.
 */
export function finalizeDecision(facts) {
  const {
    state,
    lastError = null,
    pendingDecodeRepair = false,
    validationStreamTypes = null,
    publishedFileBytes = null,
    availableBytes = null,
    totalSessionBytes = null
  } = facts;

  const requireAudio = Boolean(
    Array.isArray(validationStreamTypes) &&
      validationStreamTypes.includes("audio")
  );

  // A published file already in place only needs its workspace cleaned up. The
  // `verified` arm covers a crash between the rename and the state write.
  if (
    state === "published" ||
    state === "cleanup_pending" ||
    (state === "verified" && publishedFileBytes > 0)
  ) {
    return { action: "cleanup_published" };
  }

  // The disk guard runs before any state dispatch: a session that is mid-repair is
  // still cut off here, because publishing without room for the candidate would
  // leave a half-written output behind.
  if (availableBytes === null || totalSessionBytes === null) {
    return { action: "needs_disk_facts" };
  }
  const stopLine = recordingStopLine({
    largestSessionBytes: totalSessionBytes
  });
  if (availableBytes <= stopLine) {
    return { action: "preserve_no_space", stopLine };
  }

  // Decode repair. Three persisted shapes all mean "the candidate failed a full
  // decode and we still owe it one re-encode attempt".
  //
  // The first arm is unreachable in production: `finalize_failed` deliberately
  // carries no `recoverable` role, so the periodic sweep never hands it in. It
  // is kept because it is the shape the resume path would take if that role
  // decision were ever relaxed, and it is exercised by a direct call only.
  if (
    (state === "finalize_failed" && isDecodeRepairPending(facts)) ||
    state === "repairing" ||
    (state === "reencode_required" && pendingDecodeRepair)
  ) {
    return {
      action: "repair_decode",
      resumeInterrupted: state === "repairing",
      reencodeAttemptsAllowed: REPAIR_RENCODE_ATTEMPTS_RESUMED
    };
  }

  // A validated candidate that survived a crash between validation and rename
  // is republished directly, without re-running the media pipeline. Whether it
  // is still there is a fact the caller must probe, so ask for it explicitly
  // rather than letting the executor branch on the state string.
  if (state === "verified") {
    if (facts.candidateBytes === undefined) {
      return {
        action: "needs_candidate_facts",
        candidateFilename: candidateFilenameFor(facts.recoveryMode)
      };
    }
    if (facts.candidateBytes > 0) {
      return {
        action: "publish_verified",
        requireAudio,
        candidateFilename: candidateFilenameFor(facts.recoveryMode)
      };
    }
  }

  // The main loop: rebuild the candidate from the fragments and publish it.
  //
  // `finalizeAttempts` bounds how many times a session may try before it is failed
  // for good, which is what stops a corrupt session from re-running FFmpeg on every
  // sweep. Running out of attempts is itself a decision, not a fall-through:
  // the executor must not silently do nothing.
  const attemptsUsed = Number(facts.finalizeAttempts || 0);
  if (attemptsUsed >= FINALIZE_ATTEMPTS) {
    return { action: "give_up" };
  }

  return {
    action: "build_candidate",
    attempt: attemptsUsed + 1,
    candidateFilename: candidateFilenameFor(facts.recoveryMode),
    // The two re-encode paths carry different budgets on purpose: the main loop
    // gets one fallback encode on top of its attempts, while the decode-repair
    // path gets its own. Naming both here turns two scattered literals into one
    // visible policy.
    reencodeAttemptsAllowed: MAIN_RENCODE_ATTEMPTS
  };
}

/**
 * Which candidate file a session's finalization works against.
 *
 * One derivation, used by both the decision and the executor, so the two can
 * never disagree about which path is in play.
 */
function candidateFilenameFor(recoveryMode = null) {
  return recoveryMode === "reencoded_after_decode_error"
    ? REPAIRED_CANDIDATE
    : ORIGINAL_CANDIDATE;
}

/**
 * Whether a failed finalization was a decode failure that still owes a repair attempt.
 *
 * The typed fact is `decodeRepairRequired`, set when a full-decode validation
 * fails. Workspaces written before that field existed carry only the
 * human-facing error text, so the fallback reads its prefix — kept to this one
 * place so the rest of finalization never has to match on a message. The fallback
 * can be deleted once no `.work` directory can predate the typed field.
 */
function isDecodeRepairPending(facts) {
  if (facts.decodeRepairRequired === true) {
    return true;
  }
  return String(facts.lastError || "").startsWith("完整解码校验失败:");
}

/**
 * Whether the periodic sweep should leave this session alone this round.
 *
 * An in-flight repair holds its session for a while so a second worker does not
 * start the same encode. The staleness window is measured from `updatedAt`,
 * which is stamped on every save — so a repair that has been running longer
 * than the window without saving is treated as abandoned and picked up again.
 */
export function shouldHoldForActiveRepair({ state, updatedAt }, now) {
  if (state !== "repairing") {
    return false;
  }
  const savedAt = Date.parse(updatedAt);
  if (!Number.isFinite(savedAt)) {
    return false;
  }
  return now.valueOf() - savedAt < REPAIR_STALE_MS;
}

function concatEscape(filename) {
  return filename.replaceAll("\\", "/").replaceAll("'", "'\\''");
}

async function probe(env, filename) {
  const result = await runProcess(await resolveFfprobeCommand(env), [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    filename
  ]);
  if (result.code !== 0) {
    throw new Error(`ffprobe 失败: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout);
}

/**
 * Whether a candidate file still carries an audio track.
 *
 * Unlike `probe`, a missing or unreadable file is not an error here: the caller
 * only wants to know which audio contract to preserve, and a candidate that is
 * gone cannot impose one. Throwing would escape finalization and abort the whole sweep,
 * so absence degrades to `false`.
 */
async function candidateHasAudio(env, filename) {
  try {
    const media = await probe(env, filename);
    return (media.streams || []).some(stream => stream.codec_type === "audio");
  } catch {
    return false;
  }
}

async function remux(env, concatFile, candidate) {
  const result = await runProcess(await resolveFfmpegCommand(env), [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "warning",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatFile,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    "-y",
    candidate
  ]);
  if (result.code !== 0) {
    throw new Error(`MP4 转封装失败: ${result.stderr.trim()}`);
  }
}

async function reencode(env, concatFile, candidate) {
  const result = await runProcess(await resolveFfmpegCommand(env), [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "warning",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatFile,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    "-y",
    candidate
  ]);
  if (result.code !== 0) {
    throw new Error(`MP4 编码后备失败: ${result.stderr.trim()}`);
  }
}

function mediaSignature(probe) {
  const video = (probe.streams || []).find(
    stream => stream.codec_type === "video"
  );
  const audio = (probe.streams || []).find(
    stream => stream.codec_type === "audio"
  );
  if (!video) {
    throw new Error("片段没有视频流");
  }
  return JSON.stringify({
    video: [
      video.codec_name,
      video.width,
      video.height,
      video.pix_fmt
    ],
    audio: audio
      ? [audio.codec_name, audio.sample_rate, audio.channels]
      : null
  });
}

async function validate(env, filename, requireAudio = true) {
  const media = await probe(env, filename);
  const formatName = String(media.format?.format_name || "");
  if (!formatName.split(",").includes("mp4")) {
    throw new Error(`成品容器不是 MP4: ${formatName}`);
  }
  const streams = media.streams || [];
  if (!streams.some(stream => stream.codec_type === "video")) {
    throw new Error("成品没有视频流");
  }
  if (requireAudio && !streams.some(stream => stream.codec_type === "audio")) {
    throw new Error("成品没有音频流");
  }
  const duration = Number(media.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`成品时长无效: ${media.format?.duration}`);
  }
  const decode = await runProcess(
    await resolveFfmpegCommand(env),
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-i",
      filename,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-f",
      "framecrc",
      "-"
    ],
    { captureStdout: false }
  );
  if (decode.code !== 0 || decode.stderr.trim()) {
    throw new DecodeValidationError(`完整解码校验失败: ${decode.stderr.trim()}`);
  }
  return {
    duration,
    size: Number(media.format.size),
    streamTypes: streams.map(stream => stream.codec_type)
  };
}

async function recoverDecodeFailure({
  manifest,
  paths,
  env,
  now,
  availableBytes,
  totalBytes,
  requireAudio,
  resumeInterrupted = false
}) {
  const attempts = manifest.reencodeAttempts || 0;
  const budget = resumeInterrupted
    ? REPAIR_RENCODE_ATTEMPTS_RESUMED
    : REPAIR_RENCODE_ATTEMPTS_FRESH;
  if (attempts >= budget) {
    manifest.state = "finalize_failed";
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: manifest.state,
      error: manifest.lastError
    });
  }
  const requiredBytes = reencodeRequiredBytes(totalBytes);
  if (availableBytes < requiredBytes) {
    manifest.state = "reencode_required";
    manifest.pendingDecodeRepair = true;
    manifest.lastError = `reencode_required: available=${availableBytes}, required=${requiredBytes}`;
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: manifest.state,
      error: manifest.lastError
    });
  }
  const concatFile = path.join(paths.workDir, CONCAT_FILENAME);
  const repairedCandidate = path.join(paths.workDir, REPAIRED_CANDIDATE);
  try {
    const fragments = [];
    for (const fragment of manifest.fragments) {
      if ((await stat(fragment.path).catch(() => null))?.size > 0) {
        fragments.push(fragment.path);
      }
    }
    if (!fragments.length) {
      throw new Error("没有可修复的录像片段");
    }
    await writeFile(
      concatFile,
      `${fragments.map(filename => `file '${concatEscape(path.resolve(filename))}'`).join("\n")}\n`,
      "utf8"
    );
    manifest.reencodeAttempts = attempts + 1;
    manifest.state = "repairing";
    manifest.pendingDecodeRepair = false;
    manifest.decodeRepairRequired = false;
    manifest.lastError = null;
    await saveSession(manifest, paths);
    await reencode(env, concatFile, repairedCandidate);
    const evidence = await validate(env, repairedCandidate, requireAudio);
    evidence.recoveryMode = "reencoded_after_decode_error";
    manifest.lastError = null;
    return await publishValidatedCandidate({
      manifest,
      paths,
      candidate: repairedCandidate,
      evidence,
      now
    });
  } catch (error) {
    manifest.state = "finalize_failed";
    manifest.lastError = error.message;
    await writeFile(
      path.join(paths.workDir, "repair-1.log"),
      `${error.stack || error.message}\n`,
      "utf8"
    );
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: manifest.state,
      error: manifest.lastError
    });
  }
}

async function publishValidatedCandidate({
  manifest,
  paths,
  candidate,
  evidence,
  now
}) {
  manifest.state = "verified";
  manifest.validation = evidence;
  await saveSession(manifest, paths);

  await mkdir(path.dirname(manifest.reservedOutputPath), {
    recursive: true
  });
  const occupied = await stat(manifest.reservedOutputPath).catch(() => null);
  if (occupied) {
    throw new Error(`name_conflict: ${manifest.reservedOutputPath}`);
  }
  await rename(candidate, manifest.reservedOutputPath);
  manifest.state = "published";
  manifest.finalPath = manifest.reservedOutputPath;
  manifest.publishedAt = now.toISOString();
  await saveSession(manifest, paths);
  try {
    await rm(paths.workDir, { recursive: true, force: true });
    return sessionResult(manifest, {
      state: "published",
      finalPath: manifest.finalPath,
      evidence
    });
  } catch (error) {
    manifest.state = "cleanup_pending";
    manifest.lastError = error.message;
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: "cleanup_pending",
      finalPath: manifest.finalPath,
      evidence,
      error: error.message
    });
  }
}

async function cleanupPublishedSession(manifest, paths, env, now) {
  const finalInfo = await stat(manifest.reservedOutputPath).catch(() => null);
  if (!finalInfo?.size) {
    manifest.state = "cleanup_pending";
    manifest.lastError = "published_file_missing";
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: "cleanup_pending",
      finalPath: manifest.reservedOutputPath,
      error: manifest.lastError
    });
  }
  const requireAudio = Boolean(
    manifest.validation?.streamTypes?.includes("audio")
  );
  const evidence = await validate(
    env,
    manifest.reservedOutputPath,
    requireAudio
  );
  manifest.state = "published";
  manifest.finalPath = manifest.reservedOutputPath;
  manifest.publishedAt ||= now.toISOString();
  manifest.validation = evidence;
  await saveSession(manifest, paths);
  try {
    await rm(paths.workDir, { recursive: true, force: true });
    return sessionResult(manifest, {
      state: "published",
      finalPath: manifest.finalPath,
      evidence
    });
  } catch (error) {
    manifest.state = "cleanup_pending";
    manifest.lastError = error.message;
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: "cleanup_pending",
      finalPath: manifest.finalPath,
      evidence,
      error: error.message
    });
  }
}

export async function finalizeSession({
  manifest,
  paths,
  env = process.env,
  now = new Date()
}) {
  const originalCandidate = path.join(paths.workDir, ORIGINAL_CANDIDATE);
  const concatFile = path.join(paths.workDir, CONCAT_FILENAME);

  // Ask the decision with the facts we have, then probe only what its next
  // question needs. Published sessions settle without touching the disk at all.
  const alreadyPublished = await stat(manifest.reservedOutputPath).catch(
    () => null
  );
  const baseFacts = () => ({
    state: manifest.state,
    lastError: manifest.lastError || null,
    decodeRepairRequired: manifest.decodeRepairRequired === true,
    pendingDecodeRepair: manifest.pendingDecodeRepair === true,
    recoveryMode: manifest.validation?.recoveryMode || null,
    validationStreamTypes: manifest.validation?.streamTypes || null,
    publishedFileBytes: alreadyPublished?.size || null,
    finalizeAttempts: manifest.finalizeAttempts || 0
  });

  // The decision may ask for a fact we have not probed yet. Loop until it
  // names an action; each round probes exactly one more thing. Two rounds is
  // the most any action needs today (disk, then candidate); the bound only
  // needs to exceed that, and exists so a future fact cannot spin forever.
  let totalBytes = null;
  let availableBytes = null;
  let candidatePath = null;
  let decision = finalizeDecision(baseFacts());

  for (let round = 0; round < 4; round += 1) {
    if (decision.action === "cleanup_published") {
      return cleanupPublishedSession(manifest, paths, env, now);
    }

    if (decision.action === "needs_disk_facts") {
      totalBytes = await sessionBytes(manifest);
      availableBytes = await availableDiskBytes(
        path.dirname(paths.workDir),
        env
      );
      decision = finalizeDecision({
        ...baseFacts(),
        availableBytes,
        totalSessionBytes: totalBytes
      });
      continue;
    }

    if (decision.action === "needs_candidate_facts") {
      candidatePath = path.join(paths.workDir, decision.candidateFilename);
      const candidateInfo = await stat(candidatePath).catch(() => null);
      decision = finalizeDecision({
        ...baseFacts(),
        availableBytes,
        totalSessionBytes: totalBytes,
        candidateBytes: candidateInfo?.size || 0
      });
      continue;
    }

    break;
  }

  if (decision.action === "preserve_no_space") {
    manifest.state = "preserved_no_space";
    manifest.lastError = `preserved_no_space: available=${availableBytes}, required=${decision.stopLine}`;
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: "preserved_no_space",
      error: manifest.lastError
    });
  }

  if (decision.action === "repair_decode") {
    // The audio contract comes from the candidate the failed remux produced, so
    // a repaired output does not silently lose its audio track. That file is not
    // guaranteed to still be there — a crash between the failed validation and
    // the state write, or a workspace touched by hand, can leave it missing —
    // and `probe` throws on a missing file. A throw here would escape into the
    // sweep and abort finalization for every other session, so a missing candidate
    // is treated as "no audio contract to preserve" rather than an error.
    const requireAudio = await candidateHasAudio(env, originalCandidate);
    return recoverDecodeFailure({
      manifest, paths, env, now, availableBytes, totalBytes, requireAudio,
      resumeInterrupted: decision.resumeInterrupted
    });
  }

  if (decision.action === "give_up") {
    manifest.state = "finalize_failed";
    await saveSession(manifest, paths);
    return sessionResult(manifest, {
      state: "finalize_failed",
      error: manifest.lastError
    });
  }

  if (decision.action === "publish_verified") {
    const evidence = await validate(env, candidatePath, decision.requireAudio);
    return await publishValidatedCandidate({
      manifest,
      paths,
      candidate: candidatePath,
      evidence,
      now
    });
  }

  if (decision.action !== "build_candidate") {
    // No action was named after probing everything. Refuse to guess: a silent
    // fall-through here would either skip finalization or invent a state.
    throw new Error(`收尾未能判定下一步动作: ${decision.action}`);
  }

  // Run attempts in a loop against the facts probed once at entry. Re-deriving
  // them per attempt would make a mid-finalization retry answer to a fresh disk
  // reading, which this refactor deliberately does not change.
  for (;;) {
    const outcome = await buildAndPublishCandidate({
      manifest,
      paths,
      env,
      now,
      decision,
      concatFile,
      availableBytes,
      totalBytes
    });
    if (outcome !== "retry") {
      return outcome;
    }
    decision = finalizeDecision({
      ...baseFacts(),
      availableBytes,
      totalSessionBytes: totalBytes,
      candidateBytes: 0
    });
    if (decision.action === "give_up") {
      manifest.state = "finalize_failed";
      await saveSession(manifest, paths);
      return sessionResult(manifest, {
        state: "finalize_failed",
        error: manifest.lastError
      });
    }
    if (decision.action !== "build_candidate") {
      // Only a retry or a give-up can follow a spent attempt: the state is
      // "finalizing" and the disk facts are unchanged from entry.
      throw new Error(`收尾重试未能判定下一步动作: ${decision.action}`);
    }
  }
}

/**
 * The main finalization loop: turn fragments into a candidate, validate it, publish it.
 *
 * The attempt budget is spent and persisted *before* the encode runs, so a
 * crash mid-encode cannot refund an attempt. The decode-repair path already
 * behaved this way; the two used to disagree.
 */
async function buildAndPublishCandidate({
  manifest,
  paths,
  env,
  now,
  decision,
  concatFile,
  availableBytes,
  totalBytes
}) {
  manifest.finalizeAttempts = decision.attempt;
  manifest.state = "remuxing";
  manifest.lastError = null;
  await saveSession(manifest, paths);

  const candidatePath = path.join(paths.workDir, decision.candidateFilename);
  let requireAudio = false;
  try {
    const fragments = [];
    for (const fragment of manifest.fragments) {
      const info = await stat(fragment.path).catch(() => null);
      if (info?.size > 0) {
        fragments.push(fragment.path);
      } else {
        fragment.state = "bad";
      }
    }
    if (fragments.length === 0) {
      throw new Error("没有可收尾的录像片段");
    }
    const probes = [];
    for (const filename of fragments) {
      probes.push(await probe(env, filename));
    }
    const signatures = new Set(probes.map(mediaSignature));
    requireAudio = probes.some(media =>
      (media.streams || []).some(stream => stream.codec_type === "audio")
    );
    const requiresEncoding = signatures.size > 1;
    if (requiresEncoding) {
      const requiredBytes = reencodeRequiredBytes(totalBytes);
      if (availableBytes < requiredBytes) {
        manifest.state = "reencode_required";
        manifest.lastError = `reencode_required: available=${availableBytes}, required=${requiredBytes}`;
        await saveSession(manifest, paths);
        return sessionResult(manifest, {
          state: "reencode_required",
          error: manifest.lastError
        });
      }
      if ((manifest.reencodeAttempts || 0) >= decision.reencodeAttemptsAllowed) {
        throw new Error("编码后备机会已用尽");
      }
      manifest.reencodeAttempts = (manifest.reencodeAttempts || 0) + 1;
      // Persist the spent fallback budget before the encode that spends it.
      await saveSession(manifest, paths);
    }
    await writeFile(
      concatFile,
      `${fragments
        .map(filename => `file '${concatEscape(path.resolve(filename))}'`)
        .join("\n")}\n`,
      "utf8"
    );
    if (requiresEncoding) {
      await reencode(env, concatFile, candidatePath);
    } else {
      await remux(env, concatFile, candidatePath);
    }

    manifest.state = "validating";
    await saveSession(manifest, paths);
    const evidence = await validate(env, candidatePath, requireAudio);
    return await publishValidatedCandidate({
      manifest,
      paths,
      candidate: candidatePath,
      evidence,
      now
    });
  } catch (error) {
    if (error instanceof DecodeValidationError) {
      manifest.lastError = error.message;
      // Record the failure kind as a fact, so the resume path never has to
      // match on the human-facing message again.
      manifest.decodeRepairRequired = true;
      return recoverDecodeFailure({
        manifest, paths, env, now, availableBytes, totalBytes, requireAudio
      });
    }
    manifest.lastError = error.message;
    await writeFile(
      path.join(paths.workDir, `finalize-${manifest.finalizeAttempts}.log`),
      `${error.stack || error.message}\n`,
      "utf8"
    );
    manifest.state = "finalizing";
    await saveSession(manifest, paths);
    return "retry";
  }
}

export async function finalizePendingSessions({
  outputRoot,
  env = process.env,
  now = new Date(),
  canonicalRoomId = null
}) {
  const sessions = await listSessions(outputRoot, {
    canonicalRoomId,
    role: "recoverable"
  });
  const results = [];
  for (const session of sessions) {
    if (shouldHoldForActiveRepair(session.manifest, now)) {
      continue;
    }
    results.push(
      await finalizeSession({
        manifest: session.manifest,
        paths: session.paths,
        env,
        now
      })
    );
  }
  return results;
}
