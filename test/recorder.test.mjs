import assert from "node:assert/strict";
import test from "node:test";
import {
  choosePlayInfo,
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

test("AVC HLS is preferred over HEVC HTTP-FLV", async () => {
  const origin = "https://cdn.example";
  const selected = await choosePlayInfo({
    playurl_info: {
      playurl: {
        stream: [
          {
            protocol_name: "http_stream",
            format: [
              {
                format_name: "flv",
                codec: [
                  {
                    codec_name: "hevc",
                    current_qn: 10000,
                    base_url: "/hevc.flv",
                    url_info: [{ host: origin, extra: "?token=hevc" }]
                  }
                ]
              }
            ]
          },
          {
            protocol_name: "http_hls",
            format: [
              {
                format_name: "ts",
                codec: [
                  {
                    codec_name: "avc",
                    current_qn: 250,
                    base_url: "/avc.m3u8",
                    url_info: [{ host: origin, extra: "?token=avc" }]
                  }
                ]
              }
            ]
          }
        ]
      }
    }
  });

  assert.equal(selected.codec, "avc");
  assert.equal(selected.protocol, "http_hls");
  assert.equal(selected.format, "ts");
});
