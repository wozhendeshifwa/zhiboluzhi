import assert from "node:assert/strict";
import test from "node:test";
import { buildStatus } from "../src/status.mjs";

const config = {
  outputRoot: "D:\\直播录制",
  targets: [
    {
      roomId: "59907",
      canonicalRoomId: "4817762",
      name: "独夫之心",
      url: "https://live.bilibili.com/59907"
    },
    {
      roomId: "60000",
      canonicalRoomId: "4860000",
      name: "第二目标",
      url: "https://live.bilibili.com/60000"
    }
  ]
};

function session(manifest, currentBytes) {
  return { manifest, currentBytes };
}

test("a reachable worker is authoritative and never marked stale", () => {
  const workerState = {
    version: 1,
    updatedAt: "2026-12-13T10:00:00.000Z",
    worker: { running: true, pid: 123 },
    targets: [
      {
        roomId: "59907",
        canonicalRoomId: "4817762",
        name: "独夫之心",
        phase: "recording",
        lastError: null
      }
    ],
    lastError: null
  };

  const state = buildStatus({
    config,
    workerState,
    persistedState: { targets: [{ phase: "WRONG" }] },
    disk: { availableBytes: 120 * 1024 ** 3 }
  });

  assert.equal(state.stale, false);
  assert.equal(state.worker.running, true);
  assert.equal(state.targets[0].phase, "recording");
});

test("an unreachable worker falls back to persisted state and forces running false", () => {
  const persistedState = {
    version: 1,
    updatedAt: "2026-12-13T09:00:00.000Z",
    worker: { running: true, pid: 999 },
    targets: [
      {
        roomId: "59907",
        canonicalRoomId: "4817762",
        name: "独夫之心",
        phase: "offline",
        lastError: null
      }
    ],
    lastError: "previous_failure"
  };

  const state = buildStatus({
    config,
    persistedState,
    workerState: null,
    disk: { availableBytes: 1 }
  });

  assert.equal(state.stale, true);
  assert.equal(state.worker.running, false);
  assert.equal(state.worker.pid, 999);
  assert.equal(state.targets[0].phase, "offline");
  assert.equal(state.lastError, "previous_failure");
});

test("with no persisted state every configured target is reported as not polled", () => {
  const state = buildStatus({
    config,
    persistedState: null,
    workerState: null,
    disk: { availableBytes: 1 }
  });

  assert.equal(state.stale, true);
  assert.equal(state.targets.length, config.targets.length);
  assert.deepEqual(
    state.targets.map(target => target.phase),
    ["not_polled", "not_polled"]
  );
  assert.deepEqual(
    state.targets.map(target => target.roomId),
    ["59907", "60000"]
  );
});

test("an active session overrides the recorded phase and reports measured bytes", () => {
  const sessionsByRoom = new Map([
    [
      "4817762",
      session(
        {
          sessionId: "active-session",
          canonicalRoomId: "4817762",
          state: "reconnecting",
          fragments: [
            {
              index: 1,
              path: "D:\\直播录制\\.work\\active-session\\fragments\\000001.ts",
              state: "captured",
              bytes: 111,
              codec: "avc",
              quality: 250,
              protocol: "http_stream"
            }
          ],
          lastError: null
        },
        4242
      )
    ]
  ]);

  const state = buildStatus({
    config,
    persistedState: {
      targets: [
        {
          roomId: "59907",
          canonicalRoomId: "4817762",
          name: "独夫之心",
          phase: "offline",
          lastError: null
        }
      ]
    },
    sessionsByRoom,
    disk: { availableBytes: 1 }
  });

  const target = state.targets[0];
  assert.equal(target.phase, "reconnecting");
  assert.equal(target.sessionId, "active-session");
  assert.equal(target.sessionState, "reconnecting");
  assert.equal(target.fragmentCount, 1);
  assert.equal(target.currentFragment.bytes, 4242);
  assert.equal(target.currentFragment.codec, "avc");
});

test("a still-running fragment is reported as recording regardless of session state", () => {
  const sessionsByRoom = new Map([
    [
      "4817762",
      session(
        {
          sessionId: "active-session",
          canonicalRoomId: "4817762",
          state: "awaiting_reconnect",
          fragments: [{ index: 1, state: "recording", bytes: 10 }],
          lastError: null
        },
        undefined
      )
    ]
  ]);

  const state = buildStatus({
    config,
    persistedState: {
      targets: [
        {
          roomId: "59907",
          canonicalRoomId: "4817762",
          name: "独夫之心",
          phase: "offline",
          lastError: null
        }
      ]
    },
    sessionsByRoom,
    disk: { availableBytes: 1 }
  });

  assert.equal(state.targets[0].phase, "recording");
  assert.equal(state.targets[0].currentFragment.bytes, 10);
});

test("disk capacity is reported as GiB, and a disk error degrades instead of throwing", () => {
  const healthy = buildStatus({
    config,
    persistedState: { targets: [] },
    disk: { availableBytes: 120 * 1024 ** 3 }
  });
  assert.equal(healthy.disk.availableBytes, 120 * 1024 ** 3);
  assert.equal(healthy.disk.availableGiB, 120);
  assert.equal(healthy.disk.safetyReserveBytes, 10 * 1024 ** 3);
  assert.equal(healthy.disk.error, undefined);

  const broken = buildStatus({
    config,
    persistedState: { targets: [] },
    disk: { error: "statfs failed" }
  });
  assert.equal(broken.disk.availableBytes, null);
  assert.equal(broken.disk.availableGiB, undefined);
  assert.equal(broken.disk.error, "statfs failed");
  assert.equal(broken.disk.safetyReserveBytes, 10 * 1024 ** 3);
});

test("an unreadable state file is surfaced without losing the status report", () => {
  const state = buildStatus({
    config,
    persistedState: null,
    persistedError: "Unexpected token",
    disk: { availableBytes: 1 }
  });

  assert.equal(state.stale, true);
  assert.equal(state.targets.length, 2);
  assert.match(state.lastError, /state_read_failed/);
});

test("the inputs are not mutated", () => {
  const persistedState = {
    targets: [
      {
        roomId: "59907",
        canonicalRoomId: "4817762",
        name: "独夫之心",
        phase: "offline"
      }
    ]
  };
  const snapshot = JSON.parse(JSON.stringify(persistedState));
  const sessionsByRoom = new Map([
    [
      "4817762",
      session(
        {
          sessionId: "s",
          canonicalRoomId: "4817762",
          state: "recording",
          fragments: [{ index: 1, state: "captured", bytes: 5 }],
          lastError: null
        },
        7
      )
    ]
  ]);

  const state = buildStatus({
    config,
    persistedState,
    sessionsByRoom,
    disk: { availableBytes: 1 }
  });

  assert.deepEqual(persistedState, snapshot);
  assert.equal(state.targets[0].phase, "recording");
  assert.equal(persistedState.targets[0].phase, "offline");
});
