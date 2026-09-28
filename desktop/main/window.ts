import { BrowserWindow, session, shell } from "electron";
import { contentSecurityPolicy, isExternalLinkAllowed, sameOrigin } from "./policy.js";

/**
 * The one window. It shows the console the shell itself is serving on
 * loopback, and nothing else: navigation is pinned to that origin, new
 * windows are never opened inside the app, and every permission a page
 * can ask for is refused.
 */

export type WindowOptions = {
  consoleUrl: string;
  consoleToken: string;
  preloadPath: string;
  version: string;
  devMode: boolean;
  /** Origins the page may call besides its own (the identity service, the model proxy). */
  connectOrigins: string[];
};

export function createMainWindow(options: WindowOptions): BrowserWindow {
  const csp = contentSecurityPolicy(options.connectOrigins);
  const ses = session.defaultSession;

  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onHeadersReceived((details, callback) => {
    if (!sameOrigin(details.url, options.consoleUrl)) {
      callback({});
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [csp],
        "X-Content-Type-Options": ["nosniff"],
        "X-Frame-Options": ["DENY"],
        "Referrer-Policy": ["strict-origin-when-cross-origin"],
      },
    });
  });

  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: "#0e1512",
    autoHideMenuBar: true,
    title: "Dispatch",
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: options.devMode,
      additionalArguments: [
        `--dispatch-console-token=${options.consoleToken}`,
        `--dispatch-version=${options.version}`,
        `--dispatch-dev-mode=${options.devMode ? "1" : "0"}`,
      ],
    },
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (sameOrigin(url, options.consoleUrl)) return;
    event.preventDefault();
    if (isExternalLinkAllowed(url)) void shell.openExternal(url);
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!sameOrigin(url, options.consoleUrl)) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalLinkAllowed(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());

  window.once("ready-to-show", () => window.show());
  void window.loadURL(options.consoleUrl);
  return window;
}
