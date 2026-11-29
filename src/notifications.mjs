import { spawn } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { fileExists, writeJsonAtomic } from "./config.mjs";
import { pollOnce } from "./monitor.mjs";
import { writeLog } from "./logger.mjs";

function notificationStatePath(paths) {
  return paths.notificationStatePath;
}

let notificationStateQueue = Promise.resolve();

async function withNotificationStateLock(work) {
  const run = notificationStateQueue.then(work, work);
  notificationStateQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function loadNotificationState(paths) {
  const filename = notificationStatePath(paths);
  if (!(await fileExists(filename))) {
    return { version: 1, notified: [] };
  }
  try {
    const parsed = JSON.parse(await readFile(filename, "utf8"));
    return {
      version: 1,
      notified: Array.isArray(parsed.notified) ? parsed.notified : []
    };
  } catch {
    return { version: 1, notified: [] };
  }
}

async function showWindowsToast(item) {
  const escapeXml = value =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;");
  const title = escapeXml(item.title || "直播已开播");
  const anchor = escapeXml(item.name || "B站主播");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    `$title = '${title.replaceAll("'", "''")}'`,
    `$anchor = '${anchor.replaceAll("'", "''")}'`,
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$xml.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>B站开播</text><text>$anchor</text><text>$title</text></binding></visual></toast>\")",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell').Show($toast)"
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = await new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", code => resolve({ code: code ?? -1, stderr }));
  });
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `Toast 退出码 ${result.code}`);
  }
}

async function notify({ item, env }) {
  if (env.BILI_REC_NOTIFICATION_BACKEND === "fixture") {
    if (env.BILI_REC_NOTIFICATION_FAIL === "1") {
      throw new Error("simulated notification failure");
    }
    if (!env.BILI_REC_NOTIFICATION_FIXTURE_PATH) {
      throw new Error("缺少通知 fixture 路径");
    }
    await appendFile(
      env.BILI_REC_NOTIFICATION_FIXTURE_PATH,
      `${JSON.stringify(item)}\n`,
      "utf8"
    );
    return;
  }
  await showWindowsToast(item);
}

export async function sendTestNotification({ env, paths, now = new Date() }) {
  const item = {
    event: "notification_test",
    name: "BiliRecorder",
    title: "测试通知",
    liveTime: null,
    notifiedAt: now.toISOString()
  };
  await notify({ item, env });
  await writeLog(paths, "info", "notification_test_sent", {}, now);
  return item;
}

export async function dispatchLiveNotifications({
  state,
  paths,
  env,
  now = new Date()
}) {
  const notificationState = await loadNotificationState(paths);
  const notified = new Set(notificationState.notified);
  let failure = null;
  for (const target of state.targets || []) {
    if (Number(target.liveStatus) !== 1 || !target.liveTime) {
      continue;
    }
    const key = `bilibili:${target.canonicalRoomId}:${target.liveTime}`;
    if (notified.has(key)) {
      continue;
    }
    const item = {
      event: "live_started",
      key,
      canonicalRoomId: String(target.canonicalRoomId),
      name: target.name,
      title: target.title || "",
      liveTime: String(target.liveTime),
      notifiedAt: now.toISOString()
    };
    try {
      await notify({ item, env });
      notified.add(key);
      await writeJsonAtomic(notificationStatePath(paths), {
        version: 1,
        notified: [...notified]
      });
      await writeLog(
        paths,
        "info",
        "live_notification_sent",
        { canonicalRoomId: target.canonicalRoomId, liveTime: target.liveTime },
        now
      );
    } catch (error) {
      failure = `notification_failed: ${error.message}`;
      await writeLog(
        paths,
        "error",
        "notification_failed",
        { canonicalRoomId: target.canonicalRoomId, error: error.message },
        now
      );
    }
  }
  if (failure) {
    const updated = { ...state, lastError: failure };
    await writeJsonAtomic(paths.statePath, updated);
    return updated;
  }
  return state;
}

async function notifyLiveTarget({ target, room, paths, env, now }) {
  const liveTime = room?.live_time;
  if (Number(room?.live_status) !== 1 || !liveTime) {
    return { sent: false, failure: null };
  }
  return withNotificationStateLock(async () => {
    const notificationState = await loadNotificationState(paths);
    const notified = new Set(notificationState.notified);
    const key = `bilibili:${target.canonicalRoomId}:${liveTime}`;
    if (notified.has(key)) {
      return { sent: false, failure: null };
    }
    const item = {
      event: "live_started",
      key,
      canonicalRoomId: String(target.canonicalRoomId),
      name: target.name,
      title: room.title || "",
      liveTime: String(liveTime),
      notifiedAt: now.toISOString()
    };
    try {
      await notify({ item, env });
      notified.add(key);
      await writeJsonAtomic(notificationStatePath(paths), {
        version: 1,
        notified: [...notified]
      });
      await writeLog(
        paths,
        "info",
        "live_notification_sent",
        { canonicalRoomId: target.canonicalRoomId, liveTime },
        now
      );
      return { sent: true, failure: null };
    } catch (error) {
      const failure = `notification_failed: ${error.message}`;
      await writeLog(
        paths,
        "error",
        "notification_failed",
        { canonicalRoomId: target.canonicalRoomId, error: error.message },
        now
      );
      return { sent: false, failure };
    }
  });
}

export async function pollWithNotifications(options) {
  let notificationFailure = null;
  const onLiveDetected = async ({ target, room, now }) => {
    const result = await notifyLiveTarget({
      target,
      room,
      paths: options.paths,
      env: options.env,
      now
    });
    if (result.failure) {
      notificationFailure = result.failure;
    }
  };
  const state = await pollOnce({ ...options, onLiveDetected });
  if (notificationFailure) {
    const failedState = { ...state, lastError: notificationFailure };
    await writeJsonAtomic(options.paths.statePath, failedState);
    return failedState;
  }
  if (String(state.lastError || "").startsWith("notification_failed:")) {
    return { ...state, lastError: null };
  }
  return state;
}
