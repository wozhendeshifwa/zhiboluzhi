# Issue 14 native live acceptance

Target: https://live.bilibili.com/59907

Session: `20261129T222043-4817762-f865f5726754`

## Live discovery

- Initial offline polls ended at `2026-11-29 22:20:37 +08:00`.
- Bilibili reported `live_status=1` with `live_time=2026-11-29 22:20:43`.
- `live_notification_sent` was written at `22:20:53`, approximately ten
  seconds after the platform live time.
- The notification deduplication state contained exactly one key:
  `bilibili:4817762:2026-11-29 22:20:43`.
- Windows PushNotification-Platform event 3153 at `22:20:54` reported that the
  Toast was delivered to the interactive session.

## Anonymous stream

- Selected path: anonymous HTTP-FLV.
- Codec: AVC.
- Actual quality: `current_qn=250` (超清).
- No Cookie or login credential was supplied.

## Restart coverage

The implementation initially opened fragments while the live stream was being
debugged. Failed connections produced zero-byte TS files and were recorded as
failed rather than reported as accepted recordings.

A controlled worker stop while fragment 23 was active:

- retained fragment 23 with state `interrupted`;
- persisted the session manifest and state;
- allowed a restart without special environment variables;
- selected the newly discovered WinGet FFmpeg/ffprobe binaries;
- resumed the same `liveTime` and session ID;
- continued in fragment 24.

The worker later reported the current fragment as AVC, `quality=250`,
`http_stream`, and showed its live byte size and the output volume's free
space.

## Pending

- Wait for the live stream to end.
- Wait through the configured offline reconnect window.
- Verify automatic finalization, one MP4, audio/video duration, full decode,
  publication, cleanup, and no overwrite of unrelated files.
