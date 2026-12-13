# BiliRecorder

`bili-rec` is a Windows-first, headless Bilibili live recorder. The current
implementation provides configuration, target registration, room monitoring,
background process control, logs, startup integration and live notifications.
It records persisted live sessions as MPEG-TS fragments and publishes one
validated MP4 per continuous Bilibili live session.

## Requirements

- Windows 10 or newer
- Node.js 22 or newer
- FFmpeg and ffprobe available on `PATH`

Install FFmpeg with WinGet:

```powershell
winget install --id Gyan.FFmpeg --exact --scope user
```

Open a new terminal after installation so the updated `PATH` is loaded.

## Quick start

From the repository:

```powershell
npm install
npm link
bili-rec init
bili-rec target add 59907
bili-rec config validate
bili-rec run --once
bili-rec start
bili-rec status
bili-rec doctor
bili-rec notify test
bili-rec logs tail --lines 50
bili-rec stop
```

`run --once` polls every configured target once. `run` keeps polling every 15
seconds and stops with `Ctrl+C`.

`target add` accepts a numeric room id, a `live.bilibili.com` room URL, or a
`space.bilibili.com/<uid>` homepage. A homepage is resolved to the user's
current live room through Bilibili's public API before it is saved.

`start` launches one hidden background worker. `status` communicates with it
over a current-user Windows named pipe; running it again does not create a
second worker. `stop` performs an idempotent graceful stop.
An explicit `stop` also pauses automatic recovery; `start` enables it again.

## Windows startup and recovery

```powershell
bili-rec install-startup
bili-rec startup-status --json
bili-rec uninstall-startup
```

The preferred mechanism is the current-user scheduled task
`\BiliRecorder-Guardian`. It runs `bili-rec ensure` every minute, restarting a
worker that exited unexpectedly without creating a second worker. A Startup
folder shortcut also starts monitoring promptly after login. The installer
backs up an existing shortcut before updating it and reads the task back after
creation. If scheduling policy rejects the task, the shortcut remains a
login-only fallback and the command reports `startup-folder-fallback`; if both
fail, the exit code is `5`.

`bili-rec notify test` uses the same notification adapter as a live event but
is explicitly marked as a test. Same-room duplicate live notifications are
deduplicated by canonical room id and platform `liveTime`.

`bili-rec status --json` includes the output volume, available bytes/GiB and
the 10 GiB safety reserve even when the worker is not running. `bili-rec
doctor --json` checks configuration, Node, FFmpeg, ffprobe, API access, output
volume, worker and startup state. It exits with `4` if any check fails.

For a live target, room status continues to be checked every 15 seconds while
the current connection is recording. Connection failures use a capped
2/5/15/30/60-second retry delay.

Live connections write MPEG-TS fragments below:

```text
D:\直播录制\.work\<session-id>\
  manifest.json
  state.json
  fragments\000001.ts
```

The session identity is the canonical room id plus Bilibili `live_time`.
Reconnecting with the same identity appends a new fragment. A new `live_time`
keeps the old workspace for finalization and starts a new session.

Finalization concatenates the fragments with stream copy when their media
parameters match, writes an `output.partial.mp4` candidate, checks the
container and streams, fully decodes it, then atomically publishes it to:

```text
D:\直播录制\<主播名>\<YYYY-MM-DD>\<HH-mm>_<直播标题>.mp4
```

Finalized files are never deleted automatically. Failed fragments, manifests,
state and attempt logs remain under `.work` for diagnosis. A session uses a
10 GiB filesystem reserve and a 44 GiB admission budget; recording is stopped
in a controlled way before free space reaches the session's dynamic safety
line.

## Data locations

- Configuration, state, logs, and backups:
  `%LOCALAPPDATA%\BiliRecorder`
- Recording output root configured at initialization:
  `D:\直播录制`

Tests override both paths with `BILI_REC_DATA_DIR` and
`BILI_REC_OUTPUT_ROOT`. Tests also inject a local Bilibili API fixture, a
deterministic clock, and an FFmpeg command through
`BILI_REC_FFMPEG_COMMAND`; they never read or modify the user's real config.
Daily logs are retained for 30 days with a 200 MiB total cap; only
`recorder-YYYY-MM-DD.log` files are pruned.

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | Success or idempotent no-op |
| `1` | Internal or external API error |
| `2` | Invalid arguments or configuration |
| `3` | Worker is not running or is unreachable |
| `4` | `doctor` found an unhealthy dependency or runtime |
| `5` | Windows startup integration failed |
| `6` | Worker control operation timed out |

## Development

```powershell
npm test
```

Tests use Node's built-in test runner and local HTTP fixtures. The pipeline
prototype can be run separately with `npm run prototype:pipeline`.
