import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileExists, readConfig, writeJsonAtomic } from "./config.mjs";
import { pollWithNotifications } from "./notifications.mjs";

const cliPath = fileURLToPath(new URL("./cli.mjs", import.meta.url));

export class ControlError extends Error {
  constructor(message, exitCode = 1, code = "CONTROL_ERROR") {
    super(message);
    this.name = "ControlError";
    this.exitCode = exitCode;
    this.code = code;
  }
}

function pipeIdentity(env, paths) {
  return (
    env.BILI_REC_PIPE_KEY ||
    `${os.userInfo().username}|${path.resolve(paths.dataDir)}`
  );
}

export function controlPipePath(env, paths) {
  const hash = createHash("sha256")
    .update(pipeIdentity(env, paths))
    .digest("hex")
    .slice(0, 20);
  return `\\\\.\\pipe\\bili-rec-${hash}`;
}

export function controlTokenPath(paths) {
  return path.join(paths.dataDir, "run", "control.token");
}

export async function ensureControlToken(paths) {
  const filename = controlTokenPath(paths);
  if (await fileExists(filename)) {
    const token = (await readFile(filename, "utf8")).trim();
    if (token) {
      return token;
    }
  }
  await mkdir(path.dirname(filename), { recursive: true });
  const token = randomBytes(32).toString("hex");
  await writeFile(filename, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}

function exchange(message, { env, paths, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(controlPipePath(env, paths));
    const effectiveTimeout = Math.max(
      25,
      Number(env.BILI_REC_CONTROL_TIMEOUT_MS || timeoutMs)
    );
    let buffer = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    socket.setTimeout(effectiveTimeout);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(message)}\n`);
    });
    socket.on("data", chunk => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        if (!response.ok) {
          finish(new Error(response.error || "worker 控制请求失败"));
          return;
        }
        finish(null, response);
      } catch (error) {
        finish(error);
      }
    });
    socket.once("timeout", () =>
      finish(new ControlError("worker 控制请求超时", 6, "CONTROL_TIMEOUT"))
    );
    socket.once("error", finish);
  });
}

export async function sendControl(command, { env, paths, timeoutMs }) {
  try {
    const token = await ensureControlToken(paths);
    return await exchange({ command, token }, { env, paths, timeoutMs });
  } catch (error) {
    if (error.code === "ENOENT" || /pipe/i.test(error.message)) {
      throw new ControlError("worker 未运行", 3, "WORKER_UNAVAILABLE");
    }
    throw error;
  }
}

export async function getWorkerStatus({ env, paths }) {
  try {
    const response = await sendControl("status", {
      env,
      paths,
      timeoutMs: 750
    });
    return { available: true, response };
  } catch (error) {
    if (error.code === "WORKER_UNAVAILABLE") {
      return { available: false, error };
    }
    throw error;
  }
}

export async function startWorker({ env, paths }) {
  const current = await getWorkerStatus({ env, paths });
  if (current.available) {
    return {
      running: true,
      alreadyRunning: true,
      pid: current.response.state.worker.pid
    };
  }
  const config = await readConfig(paths);
  if (!config.targets.length) {
    throw new ControlError("没有直播目标；请先运行 target add", 2);
  }
  const child = spawn(process.execPath, [cliPath, "__worker"], {
    env: { ...process.env, ...env },
    detached: true,
    windowsHide: true,
    stdio: "ignore"
  });
  child.unref();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 75));
    const status = await getWorkerStatus({ env, paths });
    if (status.available) {
      return {
        running: true,
        alreadyRunning: false,
        pid: status.response.state.worker.pid
      };
    }
  }
  throw new ControlError("worker 启动超时", 6, "CONTROL_TIMEOUT");
}

export async function stopWorker({ env, paths }) {
  try {
    const response = await sendControl("stop", {
      env,
      paths,
      timeoutMs: 5000
    });
    return { running: false, stopped: true, pid: response.state?.worker?.pid };
  } catch (error) {
    if (error.code === "WORKER_UNAVAILABLE") {
      return { running: false, stopped: false };
    }
    throw error;
  }
}

async function markWorkerState(paths, state, running, startedAt) {
  const updated = {
    ...state,
    worker: {
      ...(state.worker || {}),
      running,
      pid: process.pid,
      startedAt: startedAt || state.worker?.startedAt || new Date().toISOString()
    }
  };
  await writeJsonAtomic(paths.statePath, updated);
  return updated;
}

export async function runWorker({ env, paths }) {
  const config = await readConfig(paths);
  const token = await ensureControlToken(paths);
  const pipePath = controlPipePath(env, paths);
  const startedAt = new Date().toISOString();
  let state = (await fileExists(paths.statePath))
    ? JSON.parse(await readFile(paths.statePath, "utf8"))
    : { version: 1, targets: [], lastError: null };
  state = await markWorkerState(paths, state, true, startedAt);
  let stopping = false;
  let timer = null;
  let activeController = null;
  let currentTick = null;
  let shutdownPromise = null;
  let resolveServerClosed;
  const serverClosed = new Promise(resolve => {
    resolveServerClosed = resolve;
  });

  const server = net.createServer(socket => {
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      let message;
      try {
        message = JSON.parse(buffer.slice(0, newline));
      } catch {
        socket.end(
          `${JSON.stringify({ ok: false, error: "invalid control message" })}\n`
        );
        return;
      }
      if (message.token !== token) {
        socket.end(`${JSON.stringify({ ok: false, error: "control token invalid" })}\n`);
        return;
      }
      if (message.command === "status") {
        socket.end(`${JSON.stringify({ ok: true, state })}\n`);
        return;
      }
      if (message.command === "reload") {
        readConfig(paths)
          .then(configValue => {
            socket.end(
              `${JSON.stringify({ ok: true, targets: configValue.targets.length })}\n`
            );
          })
          .catch(error => {
            socket.end(
              `${JSON.stringify({ ok: false, error: error.message })}\n`
            );
          });
        return;
      }
      if (message.command === "stop") {
        stopping = true;
        clearTimeout(timer);
        activeController?.abort();
        shutdownPromise ||= (async () => {
          await currentTick?.catch(() => undefined);
          const stoppedState = await markWorkerState(
            paths,
            state,
            false,
            startedAt
          );
          state = stoppedState;
          socket.end(`${JSON.stringify({ ok: true, state })}\n`);
          server.close(() => resolveServerClosed());
        })();
        shutdownPromise.catch(error => {
          socket.end(
            `${JSON.stringify({ ok: false, error: error.message })}\n`
          );
          server.close(() => resolveServerClosed());
        });
        return;
      }
      socket.end(`${JSON.stringify({ ok: false, error: "unknown command" })}\n`);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipePath, resolve);
  });

  const intervalMs = Math.max(
    50,
    Number(env.BILI_REC_WORKER_INTERVAL_MS || 15000)
  );
  const cycles = Number(env.BILI_REC_WORKER_CYCLES || 0);
  let completedCycles = 0;
  const tick = async () => {
    if (stopping) {
      return;
    }
    activeController = new AbortController();
    try {
      const currentConfig = await readConfig(paths);
      state = await pollWithNotifications({
        config: currentConfig,
        paths,
        env,
        signal: activeController.signal
      });
      state = await markWorkerState(paths, state, true, startedAt);
    } catch (error) {
      if (error.name !== "AbortError") {
        state = {
          ...state,
          updatedAt: new Date().toISOString(),
          worker: {
            running: true,
            pid: process.pid,
            startedAt
          },
          lastError: error.message
        };
        await writeJsonAtomic(paths.statePath, state);
      }
    } finally {
      activeController = null;
    }
    completedCycles += 1;
    if (cycles > 0 && completedCycles >= cycles) {
      stopping = true;
      state = await markWorkerState(paths, state, false, startedAt);
      server.close(() => resolveServerClosed());
      return;
    }
    if (!stopping) {
      timer = setTimeout(() => {
        currentTick = tick();
      }, intervalMs);
      timer.unref?.();
    }
  };
  currentTick = tick();
  await serverClosed;
}
