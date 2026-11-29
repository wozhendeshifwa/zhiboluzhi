import { spawn } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import path from "node:path";

export function commandFromValue(value, fallback = "ffmpeg") {
  if (!value) {
    return [fallback];
  }
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("命令必须是 JSON 字符串数组");
  }
  return parsed.map(String);
}

async function canExecute(filename) {
  return access(filename).then(
    () => true,
    () => false
  );
}

async function findFile(root, basename, depth = 5) {
  if (depth < 0) {
    return null;
  }
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const child = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === basename.toLowerCase()) {
      return child;
    }
    if (entry.isDirectory()) {
      const found = await findFile(child, basename, depth - 1);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

export async function resolveExecutable(command, env = process.env) {
  if (path.isAbsolute(command) && (await canExecute(command))) {
    return command;
  }
  const located = await runProcess("where.exe", [command], {
    captureStdout: true
  }).catch(() => null);
  if (located?.code === 0) {
    const filename = located.stdout.split(/\r?\n/).find(Boolean);
    if (filename) {
      return filename.trim();
    }
  }
  const localAppData =
    env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
  const packages = path.join(localAppData, "Microsoft", "WinGet", "Packages");
  return findFile(packages, path.basename(command), 6);
}

export function runProcess(
  command,
  args,
  {
    signal,
    captureStdout = true,
    maxStderrBytes = 256 * 1024
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        aborted: true,
        abortReason: signal.reason
      });
      return;
    }

    const [executable, ...prefix] = Array.isArray(command)
      ? command
      : [command];
    const child = spawn(executable, [...prefix, ...args], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let abortReason = null;
    let forceKillTimer = null;

    const onAbort = () => {
      aborted = true;
      abortReason = signal.reason;
      if (child.stdin.writable) {
        child.stdin.write("q\n");
      } else {
        child.kill();
      }
      forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
        }
      }, 2000);
      forceKillTimer.unref?.();
    };
    const cleanup = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin.on("error", () => {});
    child.stdout.on("data", chunk => {
      if (captureStdout) {
        stdout += chunk;
      }
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > maxStderrBytes) {
        stderr = stderr.slice(-maxStderrBytes);
      }
    });
    child.on("error", error => {
      cleanup();
      reject(error);
    });
    child.on("exit", code => {
      cleanup();
      resolve({
        code: code ?? -1,
        stdout,
        stderr,
        aborted,
        abortReason
      });
    });
  });
}
