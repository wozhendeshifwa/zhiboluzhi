# BiliRecorder

`bili-rec` is a Windows-first, headless Bilibili live recorder. The current
implementation provides configuration, target registration, room monitoring,
background process control, logs, startup integration and live notifications.
Recording and finalization are built on later tickets.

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

`start` launches one hidden background worker. `status` communicates with it
over a current-user Windows named pipe; running it again does not create a
second worker. `stop` performs an idempotent graceful stop.

## Windows login startup

```powershell
bili-rec install-startup
bili-rec startup-status --json
bili-rec uninstall-startup
```

The preferred mechanism is the current-user scheduled task
`\BiliRecorder\Autostart`, triggered 30 seconds after login. The installer reads
the task back after creation. If scheduling policy rejects the task,
`bili-rec` falls back to the current user's Startup folder and reports
`startup-folder-fallback`; if both fail, the exit code is `5`.

`bili-rec notify test` uses the same notification adapter as a live event but
is explicitly marked as a test. Same-room duplicate live notifications are
deduplicated by canonical room id and platform `liveTime`.

`bili-rec doctor --json` checks configuration, Node, FFmpeg, API access, output
volume, worker and startup state. It exits with `4` if any check fails.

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
