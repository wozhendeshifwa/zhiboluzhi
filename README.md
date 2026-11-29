# BiliRecorder

`bili-rec` is a Windows-first, headless Bilibili live recorder. The current
implementation provides configuration, target registration, room monitoring,
persisted live sessions, and MPEG-TS fragment capture. Final MP4 publication
and Windows auto-start are built on later tickets.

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
bili-rec status
bili-rec logs tail --lines 50
```

`run --once` polls every configured target once. For a live target it waits for
one recording connection to end, then returns. `run` keeps polling every 15
seconds and stops with `Ctrl+C`; connection failures use a capped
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

## Data locations

- Configuration, state, logs, and backups:
  `%LOCALAPPDATA%\BiliRecorder`
- Recording output root configured at initialization:
  `D:\直播录制`

Tests override both paths with `BILI_REC_DATA_DIR` and
`BILI_REC_OUTPUT_ROOT`. Tests also inject a local Bilibili API fixture, a
deterministic clock, and an FFmpeg command through
`BILI_REC_FFMPEG_COMMAND`; they never read or modify the user's real config.

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | Success or idempotent no-op |
| `1` | Internal or external API error |
| `2` | Invalid arguments or configuration |

## Development

```powershell
npm test
```

Tests use Node's built-in test runner and local HTTP fixtures. The pipeline
prototype can be run separately with `npm run prototype:pipeline`.
