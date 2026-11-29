import { spawn } from "node:child_process";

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
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let abortReason = null;

    const onAbort = () => {
      aborted = true;
      abortReason = signal.reason;
      child.kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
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
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("exit", code => {
      signal?.removeEventListener("abort", onAbort);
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
