/**
 * Start a BUILT desktop app on a throwaway (or given) data folder and
 * attach to its window over the Chromium debug port. Shared by the
 * operator-run live checks (desktop-smoke.ts, desktop-onboarding-e2e.ts).
 *
 * It attaches to the app's own window; it never launches a browser of its
 * own. The debug port listens on loopback only, for the life of the run.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";

export const DEFAULT_EXE = "C:\\dev\\dispatch-desktop-build\\release\\win-unpacked\\Dispatch.exe";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type RunningApp = {
  page: Page;
  dataDir: string;
  /** End the app (and everything it started) and detach. The data folder is kept. */
  stop: () => Promise<void>;
};

export function newDataDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dispatch-${label}-`));
}

export function removeDataDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
  } catch {
    console.log(`cleanup: could not remove ${dir} (still locked) — it holds nothing but this run's scratch data`);
  }
}

export async function startApp(options: { exe?: string; dataDir: string; width?: number; height?: number }): Promise<RunningApp> {
  const exe = options.exe ?? DEFAULT_EXE;
  if (!fs.existsSync(exe)) throw new Error(`no built app at ${exe} — build it first (desktop/README.md)`);
  const port = 9400 + Math.floor(Math.random() * 500);
  const app: ChildProcess = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${options.dataDir}`], { stdio: "ignore" });

  let browser: Browser | null = null;
  let page: Page | null = null;
  // Bounded: the window is up within a few seconds or something is wrong.
  for (let i = 0; i < 40 && page === null; i += 1) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 3000 });
      page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("http://127.0.0.1")) ?? null;
      if (page === null) await browser.close();
    } catch {
      // not listening yet
    }
    if (page === null) await sleep(500);
  }
  let exited = false;
  app.once("exit", () => {
    exited = true;
  });
  const stop = async (): Promise<void> => {
    // First the way a person closes it, so the app saves what it saves on the way out. (Ended by force
    // within about ten seconds of a first launch, the OS store's key is not on disk yet and everything
    // sealed with it — the sign-in, the device key — cannot be opened again: found 2026-10-03.)
    try {
      const session = await browser?.newBrowserCDPSession();
      // Not awaited: the answer never comes when the app closes first.
      void session?.send("Browser.close").catch(() => undefined);
    } catch {
      // not attached, or already closing
    }
    for (let i = 0; i < 16 && !exited; i += 1) await sleep(500);
    // The connection may already be gone with the app; do not wait on it for ever.
    await Promise.race([browser?.close().catch(() => undefined), sleep(2000)]);
    if (app.pid && !exited) {
      // The window, the GPU process and the helpers are children: end the whole tree.
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(app.pid), "/T", "/F"], { stdio: "ignore" });
        else app.kill();
      } catch {
        // already gone
      }
    }
    await sleep(1500);
  };
  if (page === null) {
    await stop();
    throw new Error("the app's window did not appear");
  }
  try {
    await page.waitForFunction("typeof window.dispatchDesktop === 'object'", null, { timeout: 15_000 });
    if (options.width && options.height) await page.setViewportSize({ width: options.width, height: options.height });
  } catch (err) {
    // Attached, but the window is not usable: do not leave the app running behind the error.
    await stop();
    throw err;
  }
  return { page, dataDir: options.dataDir, stop };
}
