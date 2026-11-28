import { createHook } from "node:async_hooks";
import { Session as Inspector } from "node:inspector/promises";
import { getHeapStatistics } from "node:v8";

import { app, BrowserWindow, ipcMain, type Cookie, type Session } from "electron";

import { cookieIpcChannels } from "../../src/shared.ts";

const register = cookieIpcChannels("fixture").register;

// Inspect the real closure at a checkpoint. A shadow list of live frames would
// miss a leaked entry for a destroyed WebFrameMain. Release all remote handles.
async function registrationCount(inspector: Inspector) {
  const group = "soak-registrations";
  try {
    const { result } = await inspector.post("Runtime.evaluate", {
      expression: "globalThis.cookieFixture.soak.registrationListener()",
      objectGroup: group,
    });
    const properties = await inspector.post("Runtime.getProperties", { objectId: result.objectId! });
    const scopes = properties.internalProperties?.find((p) => p.name === "[[Scopes]]")?.value;
    const chain = await inspector.post("Runtime.getProperties", { objectId: scopes!.objectId!, ownProperties: true });
    for (const scope of chain.result) {
      if (!scope.value?.objectId || !scope.value.description?.includes("(installCookieIpc)")) continue;
      const bindings = await inspector.post("Runtime.getProperties", {
        objectId: scope.value.objectId,
        ownProperties: true,
      });
      const map = bindings.result.find((entry) => entry.name === "registrations")?.value;
      if (map?.objectId) {
        const size = await inspector.post("Runtime.callFunctionOn", {
          objectId: map.objectId,
          functionDeclaration: "function () { return this.size }",
          returnByValue: true,
        });
        if (typeof size.result.value === "number") return size.result.value;
      }
    }
    throw new Error("Missing installCookieIpc registrations in Electron inspector");
  } finally {
    await inspector.post("Runtime.releaseObjectGroup", { objectGroup: group });
  }
}

export function soakMonitor(session: Session) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const changes: { cookie: Cookie; cause: string }[] = [];
  const timers = new Set<number>();
  let scheduled = 0;
  // Count Timeout resources with the worker IPC adapter on the allocation stack,
  // including its frame-owner sweep. Other fixture timers do not measure worker cleanup.
  createHook({
    init(id, type) {
      if (type === "Timeout" && new Error().stack?.includes("/main/sw/electron.js:")) {
        timers.add(id);
        scheduled++;
      }
    },
    destroy(id) {
      timers.delete(id);
    },
  }).enable();
  process.on("unhandledRejection", (reason) => errors.push("main unhandled rejection: " + String(reason)));
  process.on("uncaughtExceptionMonitor", (error) => errors.push("main uncaught: " + error.stack));
  app.on("render-process-gone", (_event, contents, details) => {
    if (details.reason !== "clean-exit") errors.push("renderer " + contents.id + ": " + details.reason);
  });
  session.serviceWorkers.on("console-message", (_event, details) => {
    if (details.level === 3) errors.push("worker " + details.versionId + ": " + details.message);
  });
  session.cookies.on("changed", (_event, cookie, cause) => changes.push({ cookie, cause }));
  return {
    errors,
    warnings,
    changes,
    registrationListener: () => ipcMain.listeners(register)[0],
    scheduling: () => ({ pending: timers.size, scheduled }),
    async sample() {
      const inspector = new Inspector();
      inspector.connect();
      try {
        const registrations = await registrationCount(inspector);
        await inspector.post("HeapProfiler.collectGarbage");
        const heap = getHeapStatistics().used_heap_size;
        const handlers: unknown = Reflect.get(ipcMain, "_invokeHandlers");
        if (!(handlers instanceof Map)) throw new Error("Missing Electron ipcMain handler registry");
        return {
          heap,
          registrations,
          listeners: Object.fromEntries(ipcMain.eventNames().map((key) => [String(key), ipcMain.listenerCount(key)])),
          handlers: Array.from(handlers.keys(), String).toSorted(),
        };
      } finally {
        inspector.disconnect();
      }
    },
    processes() {
      const windows = BrowserWindow.getAllWindows();
      const frames = windows.flatMap((win) => win.webContents.mainFrame.framesInSubtree);
      const workers = Object.values(session.serviceWorkers.getAllRunning());
      return {
        windows: windows.length,
        frames: frames.length,
        owners: [...new Set([...frames.map((f) => f.processId), ...workers.map((w) => w.renderProcessId)])],
        renderers: app
          .getAppMetrics()
          .filter((p) => p.type === "Tab")
          .map((p) => p.pid),
      };
    },
  };
}
