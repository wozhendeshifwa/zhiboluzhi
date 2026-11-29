# BiliRecorder

`bili-rec` is a Windows-first, headless Bilibili live recorder. The first
implementation slice provides configuration, target registration, offline room
monitoring, state inspection, and logs. Recording and finalization are built on
later tickets.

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

`run --once` polls every configured target once. `run` keeps polling every 15
seconds and stops with `Ctrl+C`. This stage only reports whether a room is
offline; it does not create recording files.

## Data locations

- Configuration, state, logs, and backups:
  `%LOCALAPPDATA%\BiliRecorder`
- Recording output root configured at initialization:
  `D:\直播录制`

Tests override both paths with `BILI_REC_DATA_DIR` and
`BILI_REC_OUTPUT_ROOT`. They never read or modify the user's real config.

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
