import assert from "node:assert/strict";
import test from "node:test";
import {
  finalizeDecision,
  shouldHoldForActiveRepair
} from "../src/finalizer.mjs";

/**
 * Finalization decision tests.
 *
 * These are the whole coverage story for "given these persisted facts about a
 * session, what does finalization do next". They call the pure decision directly:
 * no HTTP fixture, no subprocess, no FFmpeg. One state, one object literal, one
 * assertion.
 */

test("a published session only needs its workspace cleaned up", () => {
  const decision = finalizeDecision({ state: "published" });
  assert.equal(decision.action, "cleanup_published");
});

test("cleanup_pending: a failed workspace delete still routes to cleanup", () => {
  const decision = finalizeDecision({ state: "cleanup_pending" });
  assert.equal(decision.action, "cleanup_published");
});

test("cleanup_pending: a missing published file still routes to cleanup", () => {
  // The published file vanished after publication, so cleanup must re-validate
  // report published_file_missing rather than silently republishing.
  const decision = finalizeDecision({
    state: "cleanup_pending",
    publishedFileBytes: null
  });
  assert.equal(decision.action, "cleanup_published");
});

test("cleanup_pending: a retried cleanup that fails again still routes to cleanup", () => {
  const decision = finalizeDecision({
    state: "cleanup_pending",
    publishedFileBytes: 4096
  });
  assert.equal(decision.action, "cleanup_published");
});

test("a verified session with its published file in place resumes at cleanup", () => {
  // Covers a crash between the rename and the state write.
  const decision = finalizeDecision({
    state: "verified",
    publishedFileBytes: 1024
  });
  assert.equal(decision.action, "cleanup_published");
});

test("a verified session without a published file does not route to cleanup", () => {
  const decision = finalizeDecision({
    state: "verified",
    publishedFileBytes: null
  });
  assert.notEqual(decision.action, "cleanup_published");
});

test("a verified session with a zero-byte published file does not route to cleanup", () => {
  const decision = finalizeDecision({
    state: "verified",
    publishedFileBytes: 0
  });
  assert.notEqual(decision.action, "cleanup_published");
});

test("the audio contract is carried where the decision can supply it", () => {
  // Only the publish_verified action reads the audio contract from the recorded
  // stream types; the other actions re-derive it from the media they probe.
  assert.equal(
    finalizeDecision({
      state: "verified",
      candidateBytes: 4096,
      validationStreamTypes: ["video", "audio"],
      ...REPAIR_FACTS
    }).requireAudio,
    true
  );
  assert.equal(
    finalizeDecision({
      state: "verified",
      candidateBytes: 4096,
      validationStreamTypes: ["video"],
      ...REPAIR_FACTS
    }).requireAudio,
    false
  );
  assert.equal(
    finalizeDecision({
      state: "verified",
      candidateBytes: 4096,
      ...REPAIR_FACTS
    }).requireAudio,
    false
  );
});

test("an in-progress session asks for disk facts before it is decided", () => {
  for (const state of [
    "recording",
    "reconnecting",
    "awaiting_reconnect",
    "interrupted",
    "disk_paused",
    "finalizing",
    "remuxing",
    "validating",
    "repairing",
    "preserved_no_space",
    "reencode_required",
    "finalize_failed"
  ]) {
    assert.equal(
      finalizeDecision({ state }).action,
      "needs_disk_facts",
      `${state} must not be settled before the disk is probed`
    );
  }
});

test("an unknown or absent state is not treated as published", () => {
  assert.equal(
    finalizeDecision({ state: "some_future_state" }).action,
    "needs_disk_facts"
  );
  assert.equal(finalizeDecision({ state: undefined }).action, "needs_disk_facts");
  assert.equal(finalizeDecision({}).action, "needs_disk_facts");
});

const GIB = 1024 ** 3;

test("low disk preserves the session without publishing", () => {
  const decision = finalizeDecision({
    state: "finalizing",
    availableBytes: 2 * GIB,
    totalSessionBytes: 0
  });
  assert.equal(decision.action, "preserve_no_space");
  // The safety line is reported so the executor can put it in lastError.
  assert.equal(decision.stopLine, 11 * GIB);
});

test("sufficient disk does not preserve", () => {
  const decision = finalizeDecision({
    state: "finalizing",
    availableBytes: 200 * GIB,
    totalSessionBytes: 0
  });
  assert.notEqual(decision.action, "preserve_no_space");
});

test("the disk guard cuts off a session that is mid-repair", () => {
  // This ordering is load-bearing: the guard runs before any state dispatch,
  // so even an actively repairing session is preserved rather than encoding into
  // a full volume.
  for (const state of ["repairing", "reencode_required", "remuxing", "validating"]) {
    assert.equal(
      finalizeDecision({
        state,
        availableBytes: 1 * GIB,
        totalSessionBytes: 0
      }).action,
      "preserve_no_space",
      `${state} should be cut off by the disk guard`
    );
  }
});

test("a published session is settled before the disk is ever probed", () => {
  // Cleanup must still finish on a volume that has run out of space, so the
  // disk guard deliberately comes after the cleanup family.
  const decision = finalizeDecision({
    state: "published",
    availableBytes: 0,
    totalSessionBytes: 0
  });
  assert.equal(decision.action, "cleanup_published");
});

test("without disk facts the decision asks for them instead of guessing", () => {
  const decision = finalizeDecision({ state: "finalizing" });
  assert.equal(decision.action, "needs_disk_facts");
});

const REPAIR_FACTS = { availableBytes: 200 * GIB, totalSessionBytes: 0 };

test("a repairing session resumes the repair as an interruption", () => {
  const decision = finalizeDecision({ state: "repairing", ...REPAIR_FACTS });
  assert.equal(decision.action, "repair_decode");
  assert.equal(decision.resumeInterrupted, true);
});

test("reencode_required with a pending repair resumes the repair", () => {
  const decision = finalizeDecision({
    state: "reencode_required",
    pendingDecodeRepair: true,
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "repair_decode");
  assert.equal(decision.resumeInterrupted, false);
});

test("reencode_required without a pending repair does not repair", () => {
  const decision = finalizeDecision({
    state: "reencode_required",
    pendingDecodeRepair: false,
    ...REPAIR_FACTS
  });
  assert.notEqual(decision.action, "repair_decode");
});

test("a decode failure is recognised from the typed fact alone", () => {
  const decision = finalizeDecision({
    state: "finalize_failed",
    decodeRepairRequired: true,
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "repair_decode");
});

test("a pre-existing workspace without the typed fact falls back to the message", () => {
  // Workspaces written before decodeRepairRequired existed carry only the
  // human-facing text. The fallback lives in one place so nothing else has to
  // match on a message.
  const decision = finalizeDecision({
    state: "finalize_failed",
    lastError: "完整解码校验失败: damaged H.264 frame",
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "repair_decode");
});

test("an unrelated finalize_failed does not trigger a repair", () => {
  const decision = finalizeDecision({
    state: "finalize_failed",
    lastError: "name_conflict: D:\\直播录制\\主播\\2026-11-29\\20-00_直播.mp4",
    ...REPAIR_FACTS
  });
  assert.notEqual(decision.action, "repair_decode");
});

test("the two repair modes carry different encode budgets", () => {
  // Resuming an interrupted repair may spend a second attempt; starting a fresh
  // repair may not. This is the budget difference the two paths always had, now
  // named instead of two scattered literals.
  assert.equal(
    finalizeDecision({ state: "repairing", ...REPAIR_FACTS })
      .reencodeAttemptsAllowed,
    2
  );
  assert.equal(
    finalizeDecision({
      state: "reencode_required",
      pendingDecodeRepair: true,
      ...REPAIR_FACTS
    }).reencodeAttemptsAllowed,
    2
  );
});

test("the main loop names its own, smaller encode budget", () => {
  assert.equal(
    finalizeDecision({ state: "finalizing", ...REPAIR_FACTS })
      .reencodeAttemptsAllowed,
    1
  );
});

test("a fresh session builds a candidate and spends the first attempt", () => {
  const decision = finalizeDecision({ state: "finalizing", ...REPAIR_FACTS });
  assert.equal(decision.action, "build_candidate");
  assert.equal(decision.attempt, 1);
});

test("a session that already failed once retries with the second attempt", () => {
  const decision = finalizeDecision({
    state: "finalizing",
    finalizeAttempts: 1,
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "build_candidate");
  assert.equal(decision.attempt, 2);
});

test("running out of attempts gives up instead of falling through", () => {
  // This is what stops a corrupt session from re-running FFmpeg on every sweep.
  const decision = finalizeDecision({
    state: "finalizing",
    finalizeAttempts: 2,
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "give_up");
});

test("a verified session asks for the candidate fact before publishing", () => {
  const decision = finalizeDecision({ state: "verified", ...REPAIR_FACTS });
  assert.equal(decision.action, "needs_candidate_facts");
  assert.equal(decision.candidateFilename, "output.partial.mp4");
});

test("a verified session with its candidate on disk republishes directly", () => {
  const decision = finalizeDecision({
    state: "verified",
    candidateBytes: 4096,
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "publish_verified");
});

test("a verified session whose candidate is gone falls back to building one", () => {
  const decision = finalizeDecision({
    state: "verified",
    candidateBytes: 0,
    ...REPAIR_FACTS
  });
  assert.equal(decision.action, "build_candidate");
});

const NOW = new Date("2026-12-14T12:00:00+08:00");

test("an in-flight repair is left alone by the sweep", () => {
  assert.equal(
    shouldHoldForActiveRepair(
      { state: "repairing", updatedAt: "2026-12-14T11:30:00+08:00" },
      NOW
    ),
    true
  );
});

test("a repair that stopped saving past the window is picked up again", () => {
  assert.equal(
    shouldHoldForActiveRepair(
      { state: "repairing", updatedAt: "2026-12-14T08:00:00+08:00" },
      NOW
    ),
    false
  );
});

test("only a repairing session is held", () => {
  for (const state of ["finalizing", "remuxing", "validating", "finalize_failed"]) {
    assert.equal(
      shouldHoldForActiveRepair(
        { state, updatedAt: "2026-12-14T11:59:00+08:00" },
        NOW
      ),
      false,
      `${state} must not be held`
    );
  }
});

test("an unparseable updatedAt is not treated as recent", () => {
  assert.equal(
    shouldHoldForActiveRepair({ state: "repairing", updatedAt: null }, NOW),
    false
  );
});
