# Windows runtime acceptance

Sampled at 2026-11-29 20:22-20:23 Asia/Shanghai on Windows 10 Home China
26H2 (build 26300).

## Startup

- No existing `BiliRecorder\Autostart` scheduled task or application config
  was present before this run.
- `install-startup` attempted the current-user scheduled task. Windows denied
  task creation for the non-elevated account.
- The designed startup-folder fallback was created at
  `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\BiliRecorder.lnk`.
- Reading the shortcut back produced:
  - target: `C:\Program Files\nodejs\node.exe`
  - arguments: `"C:\Users\27263\Desktop\直播录制\src\cli.mjs" __worker`
  - window style: 7 (minimized/hidden)
- `startup-status` reported `startup-folder-fallback`.

This proves the fallback mechanism and command line. An actual sign-out and
sign-in was not performed; that remains part of final end-to-end acceptance.

## Hidden worker and control pipe

- `start` launched one detached worker whose command line was the CLI
  `__worker` entry, with no visible console.
- `status --json` through the named pipe reported `stale=false`,
  `worker.running=true`, canonical room `4817762`, name `独夫之心`, and
  `liveStatus=0`.
- `stop` returned success for the same PID and wrote `worker.running=false`.
- A subsequent status returned the persisted state with `stale=true`, proving
  the CLI did not describe a dead worker as live.

## Windows Toast

`notify test` returned a successful command receipt. The system log
`Microsoft-Windows-PushNotification-Platform/Operational` recorded event 3153:

```text
Toast with notification tracking id ... is delivered to Microsoft.Windows.PowerShell on session 1.
```

This confirms delivery to the interactive Windows session. Visual capture of
the transient toast was not obtained, and Focus Assist could suppress banner
display even when delivery succeeds.

## Later native checks

- The Startup-folder shortcut was invoked directly at `00:40:09 +08:00`.
  It launched exactly one hidden worker (PID 16420); a second `start`
  returned `alreadyRunning=true` with the same PID.
- The desktop was locked at `00:41:07` using `LockWorkStation`; Windows
  `LogonUI` remained present while the worker reported polling at `00:41:40`
  and `00:42:10` with `running=true` and `stale=false`.
- A real room `59907` live notification was delivered during the acceptance
  session; see `issue14-native-live-2026-11-29.md`.
- The user confirmed the human login-startup verification completed on
  2026-11-30. This acceptance item is user-attributed; the agent's direct
  observations remain the Startup-folder shortcut launch and single-instance
  worker behavior above.
