/**
 * The only bridge between the page and the shell. Runs sandboxed, with
 * context isolation: the page gets a frozen object of functions and
 * strings, never Node, never Electron, never ipcRenderer itself.
 *
 * CommonJS on purpose — a sandboxed preload cannot be an ES module.
 */
const { contextBridge, ipcRenderer } = require("electron");

function argument(name) {
  const prefix = `--dispatch-${name}=`;
  const hit = process.argv.find((a) => typeof a === "string" && a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

contextBridge.exposeInMainWorld(
  "dispatchDesktop",
  Object.freeze({
    consoleToken: argument("console-token"),
    version: argument("version") ?? "0.0.0",
    platform: process.platform,
    devMode: argument("dev-mode") === "1",
    /** https links only; the shell refuses anything else. */
    openExternal: (url) => ipcRenderer.invoke("dispatch:open-external", String(url)),
    update: Object.freeze({
      status: () => ipcRenderer.invoke("dispatch:update:status"),
      check: () => ipcRenderer.invoke("dispatch:update:check"),
      /** Restart to install. Refused while an application is being worked on. */
      install: () => ipcRenderer.invoke("dispatch:update:install"),
    }),
    mirror: Object.freeze({
      /** Whether this device may send statuses for the signed-in account, and how the last pass went. */
      status: () => ipcRenderer.invoke("dispatch:mirror:status"),
    }),
    cloud: Object.freeze({
      /** The identity service's URL and publishable key — public values. */
      config: () => ipcRenderer.invoke("dispatch:cloud:config"),
      status: () => ipcRenderer.invoke("dispatch:cloud:status"),
      /** Hand over a session once, after signing in. The shell verifies it before keeping it. */
      setSession: (session) => ipcRenderer.invoke("dispatch:cloud:set-session", session),
      signOut: () => ipcRenderer.invoke("dispatch:cloud:sign-out"),
    }),
  }),
);
