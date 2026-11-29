import assert from "node:assert/strict";
import test from "node:test";
import {
  redactSensitiveText,
  retryDelayMs
} from "../src/recorder.mjs";

test("reconnect delays follow the specified capped backoff", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 20].map(retryDelayMs),
    [2000, 5000, 15000, 30000, 60000, 60000, 60000]
  );
});

test("sensitive URLs and credential fields are redacted from diagnostics", () => {
  assert.equal(
    redactSensitiveText(
      "failed https://cdn.example/live.flv?token=secret Cookie: SESSDATA=abc"
    ),
    "failed https://cdn.example/live.flv?[redacted] cookie=[redacted]"
  );
});
