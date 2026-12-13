import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  findActiveSession,
  findAttentionSession,
  isActiveState,
  listSessions,
  sessionHasRole,
  SESSION_ROLES
} from "../src/session.mjs";

async function workspaceWith(sessions) {
  const outputRoot = await mkdtemp(path.join(os.tmpdir(), "bili-rec-session-"));
  for (const session of sessions) {
    const workDir = path.join(outputRoot, ".work", session.sessionId);
    await mkdir(path.join(workDir, "fragments"), { recursive: true });
    await writeFile(
      path.join(workDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        canonicalRoomId: "4817762",
        sourceLiveTime: "2026-11-29T20:00:00+08:00",
        fragments: [],
        ...session
      }),
      "utf8"
    );
  }
  await mkdir(path.join(outputRoot, ".work"), { recursive: true });
  return outputRoot;
}

test("state roles are declared for every state the recorder persists", () => {
  const expectedActive = [
    "recording",
    "reconnecting",
    "awaiting_reconnect",
    "interrupted",
    "disk_paused"
  ];
  const expectedAttention = [
    "finalize_failed",
    "repairing",
    "preserved_no_space",
    "reencode_required",
    "cleanup_pending"
  ];
  const expectedRecoverable = [
    "finalizing",
    "remuxing",
    "repairing",
    "validating",
    "verified",
    "published",
    "cleanup_pending",
    "preserved_no_space",
    "reencode_required"
  ];

  for (const state of expectedActive) {
    assert.equal(sessionHasRole(state, "active"), true, `${state} should be active`);
  }
  for (const state of expectedAttention) {
    assert.equal(
      sessionHasRole(state, "attention"),
      true,
      `${state} should need attention`
    );
  }
  for (const state of expectedRecoverable) {
    assert.equal(
      sessionHasRole(state, "recoverable"),
      true,
      `${state} should be recoverable`
    );
  }
});

test("a failed finalization needs attention but is never retried on its own", () => {
  assert.equal(sessionHasRole("finalize_failed", "attention"), true);
  assert.equal(sessionHasRole("finalize_failed", "recoverable"), false);
});

test("an unknown state fails closed to no role", () => {
  for (const role of SESSION_ROLES) {
    assert.equal(sessionHasRole("not_a_real_state", role), false);
  }
  assert.equal(isActiveState("not_a_real_state"), false);
});

test("isActiveState agrees with the active role", () => {
  for (const state of [
    "recording",
    "reconnecting",
    "awaiting_reconnect",
    "interrupted",
    "disk_paused",
    "finalizing",
    "published",
    "finalize_failed"
  ]) {
    assert.equal(isActiveState(state), sessionHasRole(state, "active"), state);
  }
});

test("listSessions filters by room and by role in one scan", async () => {
  const outputRoot = await workspaceWith([
    { sessionId: "a-recording", state: "recording", canonicalRoomId: "1" },
    { sessionId: "b-published", state: "published", canonicalRoomId: "1" },
    { sessionId: "c-recording", state: "recording", canonicalRoomId: "2" },
    { sessionId: "d-failed", state: "finalize_failed", canonicalRoomId: "1" }
  ]);

  assert.equal((await listSessions(outputRoot)).length, 4);

  const roomOne = await listSessions(outputRoot, { canonicalRoomId: "1" });
  assert.deepEqual(roomOne.map(item => item.manifest.sessionId).sort(), [
    "a-recording",
    "b-published",
    "d-failed"
  ]);

  const activeRoomOne = await listSessions(outputRoot, {
    canonicalRoomId: "1",
    role: "active"
  });
  assert.deepEqual(activeRoomOne.map(item => item.manifest.sessionId), [
    "a-recording"
  ]);

  const attention = await listSessions(outputRoot, { role: "attention" });
  assert.deepEqual(attention.map(item => item.manifest.sessionId), [
    "d-failed"
  ]);
});

test("find helpers agree with the filtered scans", async () => {
  const outputRoot = await workspaceWith([
    { sessionId: "a-recording", state: "recording", canonicalRoomId: "1" },
    { sessionId: "d-failed", state: "finalize_failed", canonicalRoomId: "1" }
  ]);

  assert.equal(
    (await findActiveSession(outputRoot, "1")).manifest.sessionId,
    "a-recording"
  );
  assert.equal(
    (await findAttentionSession(outputRoot, "1")).manifest.sessionId,
    "d-failed"
  );
  assert.equal(await findActiveSession(outputRoot, "999"), null);
  assert.equal(await findAttentionSession(outputRoot, "999"), null);
});

test("an unknown role is rejected instead of silently matching nothing", async () => {
  const outputRoot = await workspaceWith([]);
  await assert.rejects(
    listSessions(outputRoot, { role: "recoverabel" }),
    /未知的场次角色/
  );
});

test("a broken workspace is skipped rather than failing the scan", async () => {
  const outputRoot = await workspaceWith([
    { sessionId: "a-recording", state: "recording" }
  ]);
  const brokenDir = path.join(outputRoot, ".work", "b-broken");
  await mkdir(brokenDir, { recursive: true });
  await writeFile(path.join(brokenDir, "manifest.json"), "{not json", "utf8");

  const sessions = await listSessions(outputRoot);
  assert.deepEqual(sessions.map(item => item.manifest.sessionId), ["a-recording"]);
});

test("a missing work root is an empty scan, not an error", async () => {
  const outputRoot = await mkdtemp(path.join(os.tmpdir(), "bili-rec-empty-"));
  assert.deepEqual(await listSessions(outputRoot), []);
});
