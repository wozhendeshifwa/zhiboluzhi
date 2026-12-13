import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileExists, readConfig } from "./config.mjs";
import { runProcess } from "./process-runner.mjs";

const TASK_NAME = "BiliRecorder-Guardian";
const LEGACY_TASK_NAME = "BiliRecorder\\Autostart";
const cliModulePath = fileURLToPath(new URL("./cli.mjs", import.meta.url));

export class WindowsIntegrationError extends Error {
  constructor(message, exitCode = 5) {
    super(message);
    this.name = "WindowsIntegrationError";
    this.exitCode = exitCode;
  }
}

function fixturePath(env) {
  return env.BILI_REC_WINDOWS_FIXTURE_PATH;
}

async function writeFixture(env, value) {
  const filename = fixturePath(env);
  if (!filename) {
    throw new WindowsIntegrationError("缺少 Windows fixture 路径");
  }
  await writeFile(filename, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readFixture(env) {
  const filename = fixturePath(env);
  if (!filename) {
    return { mechanism: "none" };
  }
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch {
    return { mechanism: "none" };
  }
}

function startupFolder(env) {
  return (
    env.BILI_REC_STARTUP_DIR ||
    path.join(
      env.APPDATA || process.env.APPDATA || "",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup"
    )
  );
}

function shortcutPath(env) {
  return path.join(startupFolder(env), "BiliRecorder.lnk");
}

function workerCommand() {
  return `"${process.execPath}" "${cliModulePath}" ensure`;
}

async function queryScheduledTask(taskName = TASK_NAME) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$task = Get-ScheduledTask -TaskName '${taskName.replaceAll("'", "''")}'`,
    "$task | Select-Object TaskName,State,@{n='Action';e={$_.Actions | ConvertTo-Json -Compress}},@{n='Trigger';e={$_.Triggers | ConvertTo-Json -Compress}} | ConvertTo-Json -Compress"
  ].join("; ");
  const result = await runProcess("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script
  ]);
  if (result.code !== 0) {
    return null;
  }
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    return null;
  }
}

async function backupScheduledTask(paths, taskName) {
  const existing = await runProcess("schtasks.exe", [
    "/Query", "/TN", taskName, "/XML"
  ]);
  if (existing.code !== 0) {
    return null;
  }
  await mkdir(paths.backupDir, { recursive: true });
  const destination = path.join(
    paths.backupDir,
    `task-${Date.now()}-${process.pid}.xml`
  );
  await writeFile(destination, existing.stdout, "utf8");
  return destination;
}

async function installScheduledTask(paths) {
  await backupScheduledTask(paths, TASK_NAME);
  const create = await runProcess("schtasks.exe", [
    "/Create",
    "/TN",
    TASK_NAME,
    "/TR",
    workerCommand(),
    "/SC",
    "MINUTE",
    "/MO",
    "1",
    "/RL",
    "LIMITED",
    "/F"
  ]);
  if (create.code !== 0) {
    return { ok: false, error: create.stderr.trim() || create.stdout.trim() };
  }
  const readBack = await runProcess("schtasks.exe", [
    "/Query", "/TN", TASK_NAME, "/FO", "LIST"
  ]);
  if (readBack.code !== 0) {
    return { ok: false, error: "计划任务创建后无法读回" };
  }
  return { ok: true };
}

async function removeScheduledTask(taskName = TASK_NAME) {
  const result = await runProcess("schtasks.exe", [
    "/Delete",
    "/TN",
    taskName,
    "/F"
  ]);
  return result.code === 0;
}

async function installStartupShortcut(env, paths) {
  const target = shortcutPath(env);
  await mkdir(path.dirname(target), { recursive: true });
  if (await fileExists(target)) {
    await mkdir(paths.backupDir, { recursive: true });
    await copyFile(
      target,
      path.join(paths.backupDir, `startup-${Date.now()}-${process.pid}.lnk`)
    );
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$shortcutPath = '${target.replaceAll("'", "''")}'`,
    "$shell = New-Object -ComObject WScript.Shell",
    "$shortcut = $shell.CreateShortcut($shortcutPath)",
    `$shortcut.TargetPath = '${process.execPath.replaceAll("'", "''")}'`,
    `$shortcut.Arguments = '"${cliModulePath.replaceAll("'", "''")}" ensure'`,
    `$shortcut.WorkingDirectory = '${path.dirname(cliModulePath).replaceAll("'", "''")}'`,
    "$shortcut.WindowStyle = 7",
    "$shortcut.Save()"
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = await runProcess("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encoded
  ]);
  return result.code === 0 && (await fileExists(target));
}

export async function installStartup({ env, paths }) {
  const config = await readConfig(paths);
  if (!config.targets.length) {
    throw new WindowsIntegrationError(
      "配置中没有直播目标，拒绝安装自动启动",
      5
    );
  }
  if (env.BILI_REC_WINDOWS_BACKEND === "fixture") {
    const mode = env.BILI_REC_WINDOWS_TASK_MODE || "scheduled-task";
    if (mode === "scheduled-task") {
      const value = {
        mechanism: "scheduled-task",
        taskName: TASK_NAME,
        command: workerCommand(),
        installedAt: new Date().toISOString()
      };
      await writeFixture(env, value);
      return value;
    }
    if (mode === "fallback") {
      const value = {
        mechanism: "startup-folder-fallback",
        shortcutPath: path.join(
          env.BILI_REC_DATA_DIR || "",
          "BiliRecorder.lnk"
        ),
        command: workerCommand(),
        installedAt: new Date().toISOString()
      };
      await writeFixture(env, value);
      return value;
    }
    await writeFixture(env, { mechanism: "none" });
    throw new WindowsIntegrationError("计划任务与启动文件夹均不可用", 5);
  }

  const scheduled = await installScheduledTask(paths);
  if (scheduled.ok) {
    await backupScheduledTask(paths, LEGACY_TASK_NAME);
    await removeScheduledTask(LEGACY_TASK_NAME);
    const shortcutInstalled = await installStartupShortcut(env, paths);
    if (!shortcutInstalled) {
      await rm(shortcutPath(env), { force: true });
    }
    return {
      mechanism: "scheduled-task",
      taskName: TASK_NAME,
      shortcutInstalled
    };
  }
  const shortcutInstalled = await installStartupShortcut(env, paths);
  if (shortcutInstalled) {
    return {
      mechanism: "startup-folder-fallback",
      shortcutPath: shortcutPath(env),
      scheduledTaskError: scheduled.error
    };
  }
  throw new WindowsIntegrationError(
    `自动启动安装失败：${scheduled.error || "未知错误"}`,
    5
  );
}

export async function getStartupStatus({ env }) {
  if (env.BILI_REC_WINDOWS_BACKEND === "fixture") {
    return readFixture(env);
  }
  const task = await queryScheduledTask();
  if (task) {
    return {
      mechanism: "scheduled-task",
      taskName: task.TaskName,
      state: task.State,
      action: task.Action,
      trigger: task.Trigger
    };
  }
  if (await fileExists(shortcutPath(env))) {
    return {
      mechanism: "startup-folder-fallback",
      shortcutPath: shortcutPath(env)
    };
  }
  return { mechanism: "none" };
}

export async function uninstallStartup({ env }) {
  if (env.BILI_REC_WINDOWS_BACKEND === "fixture") {
    const filename = fixturePath(env);
    if (filename) {
      await rm(filename, { force: true });
    }
    return { mechanism: "none" };
  }
  await removeScheduledTask();
  await removeScheduledTask(LEGACY_TASK_NAME);
  await rm(shortcutPath(env), { force: true });
  return { mechanism: "none" };
}
