import {
  runWorker,
  sendControl,
  ensureWorker,
  startWorker,
  stopWorker
} from "../control.mjs";
import { runDoctor } from "../doctor.mjs";
import { sendTestNotification } from "../notifications.mjs";
import {
  getStartupStatus,
  installStartup,
  uninstallStartup
} from "../windows.mjs";
import { printJson } from "./common.mjs";

export async function workerCommand({ env, paths }) {
  await runWorker({ env, paths });
  return 0;
}

export async function startCommand({ env, paths }) {
  printJson(await startWorker({ env, paths }));
  return 0;
}

export async function ensureCommand({ env, paths }) {
  printJson(await ensureWorker({ env, paths }));
  return 0;
}

export async function stopCommand({ env, paths }) {
  printJson(await stopWorker({ env, paths }));
  return 0;
}

export async function restartCommand({ env, paths }) {
  await stopWorker({ env, paths });
  printJson(await startWorker({ env, paths }));
  return 0;
}

export async function reloadCommand({ env, paths }) {
  printJson(
    await sendControl("reload", { env, paths, timeoutMs: 5000 })
  );
  return 0;
}

export async function installStartupCommand({ env, paths }) {
  printJson(await installStartup({ env, paths }));
  return 0;
}

export async function startupStatusCommand({ env, paths }) {
  printJson(await getStartupStatus({ env, paths }));
  return 0;
}

export async function uninstallStartupCommand({ env, paths }) {
  printJson(await uninstallStartup({ env, paths }));
  return 0;
}

export async function notifyTestCommand({ env, paths }) {
  printJson(await sendTestNotification({ env, paths }));
  return 0;
}

export async function doctorCommand({ env, paths }) {
  const result = await runDoctor({ env, paths });
  printJson(result, true);
  return result.ok ? 0 : 4;
}
