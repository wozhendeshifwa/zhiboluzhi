import assert from "node:assert/strict";
import test from "node:test";
import { finalizeDecision } from "../src/finalizer.mjs";

/**
 * 收尾判定 tests.
 *
 * These are the whole coverage story for "given these persisted facts about a
 * 场次, what does 收尾 do next". They call the pure decision directly: no HTTP
 * fixture, no subprocess, no FFmpeg. One entry state, one object literal, one
 * assertion.
 */

test("a published 场次 only needs its workspace cleaned up", () => {
  const decision = finalizeDecision({ state: "published" });
  assert.equal(decision.action, "cleanup_published");
});

test("cleanup_pending: a failed workspace delete still routes to cleanup", () => {
  const decision = finalizeDecision({ state: "cleanup_pending" });
  assert.equal(decision.action, "cleanup_published");
});

test("cleanup_pending: a missing published file still routes to cleanup", () => {
  // The 成品 vanished after publication, so cleanup must re-validate and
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

test("verified with the 成品 in place resumes at cleanup, not at encoding", () => {
  // Covers a crash between the rename and the state write.
  const decision = finalizeDecision({
    state: "verified",
    publishedFileBytes: 1024
  });
  assert.equal(decision.action, "cleanup_published");
});

test("verified without a 成品 does not route to cleanup", () => {
  const decision = finalizeDecision({
    state: "verified",
    publishedFileBytes: null
  });
  assert.notEqual(decision.action, "cleanup_published");
});

test("verified with a zero-byte 成品 does not route to cleanup", () => {
  const decision = finalizeDecision({
    state: "verified",
    publishedFileBytes: 0
  });
  assert.notEqual(decision.action, "cleanup_published");
});

test("the audio contract comes from the recorded stream types", () => {
  assert.equal(
    finalizeDecision({
      state: "published",
      validationStreamTypes: ["video", "audio"]
    }).requireAudio,
    true
  );
  assert.equal(
    finalizeDecision({
      state: "published",
      validationStreamTypes: ["video"]
    }).requireAudio,
    false
  );
  assert.equal(finalizeDecision({ state: "published" }).requireAudio, false);
});

test("an in-progress 场次 is deferred, not decided here yet", () => {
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
      "defer",
      `${state} should not be decided by the cleanup family`
    );
  }
});

test("an unknown or absent state is deferred rather than treated as published", () => {
  assert.equal(finalizeDecision({ state: "some_future_state" }).action, "defer");
  assert.equal(finalizeDecision({ state: undefined }).action, "defer");
  assert.equal(finalizeDecision({}).action, "defer");
});

const GIB = 1024 ** 3;

test("low disk preserves the 场次 without publishing", () => {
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

test("the disk guard cuts off a 场次 that is mid-repair", () => {
  // This ordering is load-bearing: the guard runs before any state dispatch,
  // so even an actively repairing 场次 is preserved rather than encoding into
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

test("a published 场次 is settled before the disk is ever probed", () => {
  // Cleanup must still finish on a volume that has run out of space, so the
  // disk guard deliberately comes after the cleanup family.
  const decision = finalizeDecision({
    state: "published",
    availableBytes: 0,
    totalSessionBytes: 0
  });
  assert.equal(decision.action, "cleanup_published");
});

test("without disk facts the decision defers instead of guessing", () => {
  const decision = finalizeDecision({ state: "finalizing" });
  assert.equal(decision.action, "defer");
});
