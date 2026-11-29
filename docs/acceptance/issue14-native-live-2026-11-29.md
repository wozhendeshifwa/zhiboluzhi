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

## Finalization and recovery

- The target was observed offline at `23:48:38 +08:00`. The configured
  30-minute reconnect window ended at `00:18:38`, when the worker entered
  `remuxing`; it entered `validating` at `00:18:58`.
- Both lossless attempts produced a structurally valid MP4, but strict decode
  found one corrupt H.264 B frame in fragment 23 at source time `499.234`.
  The worker correctly entered `finalize_failed` and retained the original
  fragments, manifest, logs, and invalid candidates.
- A separate decode proved fragment 24 clean. Recovery kept fragment 23's
  original file and copied its valid prefix through the preceding complete
  keyframe at `497.400`, omitting 2.032 seconds at the interrupted boundary.
  The recovered candidate was then remuxed with fragment 24 and fully
  revalidated before atomic publication.
- The initial `ffmpeg ENOENT` failures had already lost the first 5 minutes
  28 seconds of this live session. Later WinGet discovery fixed production
  lookup for the rest of the run. The final file therefore starts later than
  the platform live time; this incident is not represented as complete
  capture.

## Published MP4

- Source session: `20261129T222043-4817762-f865f5726754`
- Published path:
  `D:\直播录制\独夫之心\2026-11-29\22-20_观选9合1.mp4`
- Size: `907832511` bytes
- SHA-256:
  `6E7BD5B40DF0DCC915F638CF6F5A1997044F59F4E10CD05D8D25344BD312722B`
- Container duration: `4914.388667` seconds.
- Video: H.264, 1280x720, duration `4914.330667` seconds.
- Audio: AAC, 48 kHz stereo, duration `4914.323500` seconds.
- Independent post-publication full decode exited `0` with empty stderr.
- The session workspace was removed after publication. No pre-existing
  unrelated output was overwritten.

## Follow-up fixes

The real run exposed two product issues. They were fixed on the default branch
in commit `22a044f`:

- Controlled stop now sends FFmpeg's `q` command and force-kills only after a
  two-second grace period. A real FFmpeg regression abort produced an MPEG-TS
  file with a fully decodable tail.
- Persistent `finalize_failed`, `preserved_no_space`, `reencode_required`, and
  `cleanup_pending` workspaces now remain visible in `status` without retrying
  finalization on every polling cycle.

## Status

| Layer | Status | Evidence |
|---|---|---|
| Implementation | Complete | Default branch `22a044f` |
| Automation | Complete | `npm test`: 40/40; pipeline prototype passed |
| Native live discovery, notification, restart | Complete | Observed on 59907; one Toast key; same session resumed after controlled stop |
| Native final MP4 | Partial, non-blocking feature risk | Real MP4 published and independently decoded after manual valid-prefix recovery; graceful-stop code is regression-tested but was not replayed during another live session |
| Native lock-screen continuity | Complete | Winlogon event at `00:41:07`; `LogonUI` present; worker PID 16420 remained live and polled from `00:41:40` to `00:42:10` while locked |
| Native login startup | Complete, user-confirmed | User confirmed the human login-startup verification completed on 2026-11-30. This acceptance item is attributed to the user's report; the agent did not independently observe a new login before closure |
| Merge | Complete | `22a044f` pushed to default branch |
| Release | Not performed | First-version installer and automatic upgrade are outside this spec |
