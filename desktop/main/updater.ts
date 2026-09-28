import electronUpdater from "electron-updater";
import {
  describeUpdateError,
  isVersion,
  mayInstallNow,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_FIRST_CHECK_DELAY_MS,
  updateFeed,
  type Busy,
  type UpdateState,
} from "./updatePolicy.js";

/**
 * Updates, from the feed the build names. The decisions are
 * updatePolicy.ts; this file only connects them to electron-updater.
 *
 *  - Packaged builds only, https only.
 *  - Downloaded in the background; the published sha512 is checked by the
 *    library before anything is kept.
 *  - Installed when the app is closed. The app never restarts on its own,
 *    and a restart the user asks for is refused while work is in flight.
 *  - Bounded: one check at a time, one timer.
 */

const { autoUpdater } = electronUpdater;

export type Updater = {
  state: () => UpdateState;
  check: () => Promise<UpdateState>;
  /** Restart to install now, if nothing is in flight. */
  install: () => { ok: true } | { ok: false; reason: string };
  stop: () => void;
};

export function startUpdater(options: {
  updatesUrl: string;
  packaged: boolean;
  busy: () => Busy;
  log: (line: string) => void;
}): Updater {
  const feed = updateFeed({ updatesUrl: options.updatesUrl, packaged: options.packaged });
  let state: UpdateState = feed.url === null ? { phase: "off", reason: feed.reason } : { phase: "idle", checked_at: null };
  let checking = false;
  let timers: Array<ReturnType<typeof setTimeout>> = [];

  if (feed.url === null) {
    options.log(`updates: off — ${feed.reason}`);
    return {
      state: () => state,
      check: async () => state,
      install: () => ({ ok: false, reason: feed.reason }),
      stop: () => undefined,
    };
  }

  autoUpdater.setFeedURL({ provider: "generic", url: feed.url });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = null;

  autoUpdater.on("update-available", (info: { version?: unknown }) => {
    if (isVersion(info.version)) {
      state = { phase: "downloading", version: info.version, percent: 0 };
      options.log(`updates: ${info.version} is available`);
    }
  });
  autoUpdater.on("update-not-available", () => {
    state = { phase: "idle", checked_at: new Date().toISOString() };
  });
  autoUpdater.on("download-progress", (p: { percent?: unknown }) => {
    if (state.phase === "downloading" && typeof p.percent === "number") {
      state = { ...state, percent: Math.max(0, Math.min(100, Math.round(p.percent))) };
    }
  });
  autoUpdater.on("update-downloaded", (info: { version?: unknown }) => {
    if (!isVersion(info.version)) return;
    const decision = mayInstallNow(options.busy());
    state = { phase: "ready", version: info.version, waiting_for: decision.allowed ? null : decision.reason };
    options.log(`updates: ${info.version} is downloaded; it installs when the app is closed`);
  });
  autoUpdater.on("error", (err: unknown) => {
    state = { phase: "failed", message: describeUpdateError(err), checked_at: new Date().toISOString() };
    options.log(`updates: ${state.message}`);
  });

  /** Read through a call: the event handlers change `state` behind the compiler's back. */
  const phase = (): UpdateState["phase"] => state.phase;

  const check = async (): Promise<UpdateState> => {
    if (checking || state.phase === "downloading" || state.phase === "ready") return state;
    checking = true;
    state = { phase: "checking" };
    try {
      await autoUpdater.checkForUpdates();
      if (state.phase === "checking") state = { phase: "idle", checked_at: new Date().toISOString() };
    } catch (err) {
      // The library reports a failure twice: as an event, then by rejecting.
      // The event has already recorded and logged it.
      if (phase() !== "failed") {
        state = { phase: "failed", message: describeUpdateError(err), checked_at: new Date().toISOString() };
        options.log(`updates: ${state.message}`);
      }
    } finally {
      checking = false;
    }
    return state;
  };

  timers.push(setTimeout(() => void check(), UPDATE_FIRST_CHECK_DELAY_MS));
  timers.push(setInterval(() => void check(), UPDATE_CHECK_INTERVAL_MS));
  for (const t of timers) t.unref?.();

  return {
    state: () => {
      if (state.phase === "ready") {
        const decision = mayInstallNow(options.busy());
        state = { ...state, waiting_for: decision.allowed ? null : decision.reason };
      }
      return state;
    },
    check,
    install: () => {
      if (state.phase !== "ready") return { ok: false, reason: "no update is downloaded" };
      const decision = mayInstallNow(options.busy());
      if (!decision.allowed) return { ok: false, reason: decision.reason };
      options.log(`updates: restarting to install ${state.version}`);
      // isSilent=false: the installer is shown; isForceRunAfter=true: the app comes back.
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
      return { ok: true };
    },
    stop: () => {
      for (const t of timers) clearTimeout(t);
      timers = [];
    },
  };
}
