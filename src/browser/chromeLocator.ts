import fs from "node:fs";
import path from "node:path";

/**
 * Where the user's own browser lives, on every platform the desktop app
 * ships for (plan valiant-orbiting-torvalds, M7). The engine never bundles
 * a browser and never downloads one: it drives the Chrome (or Edge) the
 * user already has, started as an ordinary detached OS process.
 *
 * Pure apart from the existence check, which is injectable — so the tables
 * below are testable for Windows, macOS and Linux from any host.
 */

export type BrowserChannel = "chrome" | "msedge";

export const BROWSER_CHANNELS: readonly BrowserChannel[] = ["chrome", "msedge"];

export type LocatorDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
  homeDir?: string;
};

/** An explicit path always wins; it is still checked for existence. */
const OVERRIDE_ENV: Record<BrowserChannel, string> = {
  chrome: "CHROME_PATH",
  msedge: "EDGE_PATH",
};

function windowsCandidates(channel: BrowserChannel, env: NodeJS.ProcessEnv): string[] {
  const join = path.win32.join;
  const local = env["LOCALAPPDATA"];
  if (channel === "chrome") {
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ...(local ? [join(local, "Google", "Chrome", "Application", "chrome.exe")] : []),
      ...[env["ProgramFiles"], env["ProgramFiles(x86)"]]
        .filter((root): root is string => typeof root === "string" && root.trim() !== "")
        .map((root) => join(root, "Google", "Chrome", "Application", "chrome.exe")),
    ];
  }
  return [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ...(local ? [join(local, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
    ...[env["ProgramFiles(x86)"], env["ProgramFiles"]]
      .filter((root): root is string => typeof root === "string" && root.trim() !== "")
      .map((root) => join(root, "Microsoft", "Edge", "Application", "msedge.exe")),
  ];
}

function macCandidates(channel: BrowserChannel, homeDir: string | undefined): string[] {
  const join = path.posix.join;
  const apps = ["/Applications", ...(homeDir ? [join(homeDir, "Applications")] : [])];
  const bundles =
    channel === "chrome"
      ? [
          ["Google Chrome.app", "Google Chrome"],
          ["Chromium.app", "Chromium"],
        ]
      : [["Microsoft Edge.app", "Microsoft Edge"]];
  return bundles.flatMap(([bundle, binary]) => apps.map((dir) => join(dir, bundle!, "Contents", "MacOS", binary!)));
}

function linuxCandidates(channel: BrowserChannel): string[] {
  return channel === "chrome"
    ? [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/opt/google/chrome/chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium",
      ]
    : ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/opt/microsoft/msedge/msedge"];
}

/** Every place `channel` may be installed, most specific first, without duplicates. */
export function browserCandidates(channel: BrowserChannel, deps: LocatorDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const override = env[OVERRIDE_ENV[channel]]?.trim();
  const table =
    platform === "win32"
      ? windowsCandidates(channel, env)
      : platform === "darwin"
        ? macCandidates(channel, deps.homeDir ?? env["HOME"])
        : linuxCandidates(channel);
  return [...new Set([...(override ? [override] : []), ...table])];
}

export function findBrowserExecutable(channel: BrowserChannel, deps: LocatorDeps = {}): string | null {
  const exists = deps.exists ?? fs.existsSync;
  for (const candidate of browserCandidates(channel, deps)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export type LocatedBrowser = { channel: BrowserChannel; path: string };

/** The preferred channel if it is installed, else the other one. */
export function findAnyBrowser(preferred: BrowserChannel = "chrome", deps: LocatorDeps = {}): LocatedBrowser | null {
  const order = [preferred, ...BROWSER_CHANNELS.filter((c) => c !== preferred)];
  for (const channel of order) {
    const found = findBrowserExecutable(channel, deps);
    if (found) return { channel, path: found };
  }
  return null;
}

/** Image names a debug browser may run under, for finding its processes. */
export function browserProcessNames(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? ["chrome.exe", "msedge.exe"] : ["chrome", "msedge", "Google Chrome", "Microsoft Edge", "chromium"];
}

/** What the user is told when neither browser is installed. */
export const NO_BROWSER_MESSAGE = "Install Google Chrome (or Microsoft Edge) and click Re-check";

/**
 * Flags for the debug browser. `--remote-allow-origins=*` is required on
 * modern Chrome: without it `/json/version` and the websocket still answer,
 * but Playwright's connectOverCDP hangs after "ws connected" (live
 * 2026-08-12, Chrome 151).
 */
export function chromeCdpLaunchArgs(input: { port: string; userDataDir: string; startUrl?: string }): string[] {
  return [
    `--remote-debugging-port=${input.port}`,
    `--remote-debugging-address=127.0.0.1`,
    "--remote-allow-origins=*",
    `--user-data-dir=${input.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    input.startUrl ?? "about:blank",
  ];
}
