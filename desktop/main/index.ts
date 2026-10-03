import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from "electron";
import { readAppConfig } from "./appConfig.js";
import { loadOrCreateCandidateKey } from "./candidateKey.js";
import { CloudSession, CloudSessionError } from "./cloudSession.js";
import { findFreeLoopbackPort } from "./freePort.js";
import { createMainLog } from "./mainLog.js";
import { checkMirrorOwner, recordSignIn, startMirror } from "./mirror.js";
import { createSettingsStore } from "./settingsStore.js";
import { startUpdater } from "./updater.js";
import { isExternalLinkAllowed, sameOrigin } from "./policy.js";
import { createMainWindow } from "./window.js";

/**
 * The desktop shell (plan valiant-orbiting-torvalds, M9).
 *
 * It is a host, not a second implementation: the engine, its console
 * server and its console UI are the ones a repo checkout runs. The shell
 * decides where files live, turns the user's settings into the same flag
 * ceiling an operator's env file provides, serves the console on loopback,
 * and shows it in one window.
 *
 * ORDER MATTERS. The engine reads its environment when its modules load
 * (src/config/env.ts resolves the env file at import). So every engine
 * module is imported dynamically, and only after the environment is
 * composed. Nothing above `boot()` may import from ../../src.
 *
 * The shell never launches a browser itself. The user's Chrome is started
 * by the engine's debug Chrome manager as an ordinary OS process.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Compiled layout: desktop/dist/desktop/main/index.js beside desktop/dist/src/**. */
const ENGINE_DIR = path.resolve(HERE, "..", "..", "src");
const DEV_MODE = !app.isPackaged;

let mainWindow: BrowserWindow | null = null;
let shutdown: (() => void) | null = null;

async function boot(): Promise<void> {
  const appRoot = app.getAppPath();
  const dataRoot = app.getPath("userData");
  const log = createMainLog(path.join(dataRoot, "logs"));
  log.write(`boot: version ${app.getVersion()} packaged=${app.isPackaged} platform=${process.platform}`);

  fs.mkdirSync(dataRoot, { recursive: true });
  const bootEnv: NodeJS.ProcessEnv = { ...process.env };

  // The minimum the engine's modules need to see at import time.
  process.env["DISPATCH_INSTALL_MODE"] = "packaged";
  process.env["DISPATCH_DATA_ROOT"] = dataRoot;
  process.env["DISPATCH_RESOURCE_ROOT"] = appRoot;
  process.env["DOTENV_PATH"] = path.join(dataRoot, ".env");
  process.env["DOTENV_OVERRIDE"] = "false";

  const appConfig = readAppConfig(path.join(appRoot, "desktop", "app-config.json"), bootEnv, DEV_MODE);
  for (const problem of appConfig.problems) log.write(`app config: ${problem}`);

  const desktopEnv = await import("../../src/console/desktopEnv.js");
  const settings = createSettingsStore({
    file: path.join(dataRoot, "settings.json"),
    parse: desktopEnv.parseDesktopSettings,
    onChange: (next) => {
      applyEnvironment();
      onSettingsChanged?.(next.share_status);
    },
  });
  for (const problem of settings.read().problems) log.write(`settings: ${problem}`);

  const sealer = {
    // On Linux the store can fall back to one that protects nothing; that is not a store.
    available: () =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
    seal: (plain: string) => safeStorage.encryptString(plain),
    open: (sealed: Buffer) => safeStorage.decryptString(sealed),
  };
  // The key for the candidate's protected data. Opened here and nowhere
  // else: an engine child runs as plain Node and has no secure storage.
  const { dataRootEnv } = await import("../../src/config/paths.js");
  const privateDir = dataRootEnv(dataRoot)["PRIVATE_DIR"] ?? path.join(dataRoot, "private");
  const candidateKey = loadOrCreateCandidateKey({
    privateDir,
    sealer,
    platform: process.platform,
    random: (bytes) => randomBytes(bytes),
  });
  if (candidateKey.kind === "sealed" && candidateKey.replacedUnopenable) {
    log.write("candidate key: the one on this device could not be opened — set aside, new one made");
  } else if (candidateKey.kind === "sealed") log.write(`candidate key: ${candidateKey.created ? "made and sealed" : "opened"}`);
  else if (candidateKey.kind === "native") log.write(`candidate key: ${candidateKey.reason}`);
  else log.write(`candidate key: unavailable — ${candidateKey.problem}`);

  const consolePort = await findFreeLoopbackPort();
  const consoleToken = randomBytes(32).toString("hex");
  const consoleUrl = `http://127.0.0.1:${consolePort}/`;

  /** Set once the mirror exists: switching ITS setting clears what held it back. */
  let onSettingsChanged: ((shareStatus: boolean) => void) | null = null;
  /** What every engine child is started with. Mutated in place when settings change. */
  const childEnv: NodeJS.ProcessEnv = {};
  let resetConfig: (() => void) | null = null;

  function applyEnvironment(): void {
    const composed = desktopEnv.composeDesktopEnv(
      bootEnv,
      settings.read().settings,
      {
        ...(appConfig.config.llmProxyUrl ? { llmProxyUrl: appConfig.config.llmProxyUrl } : {}),
        ...(candidateKey.kind === "sealed" ? { candidateKeyHex: candidateKey.hex } : {}),
        ...(candidateKey.kind === "unavailable" ? { candidateKeyUnavailable: true } : {}),
      },
      {
        dataRoot,
        resourceRoot: appRoot,
        runnerEntryDir: ENGINE_DIR,
        codeVersion: app.getVersion(),
        consolePort,
      },
    );
    // This process: exactly the composed environment, nothing inherited on top.
    for (const key of Object.keys(process.env)) if (!(key in composed)) delete process.env[key];
    for (const [key, value] of Object.entries(composed)) if (value !== undefined) process.env[key] = value;
    // Children: the same, as plain Node, plus where to ask for the user's session.
    for (const key of Object.keys(childEnv)) delete childEnv[key];
    Object.assign(childEnv, desktopEnv.desktopChildBaseEnv(composed), {
      DISPATCH_CONSOLE_URL: consoleUrl,
      DISPATCH_CONSOLE_TOKEN: consoleToken,
    });
    resetConfig?.();
  }
  applyEnvironment();
  process.chdir(dataRoot);

  // From here on the engine may load.
  const [{ resetConfigCache, getConfig }, { openDatabase, migrate }, { RunManager }, { startConsole }, { buildDesktopRoutes }, profilePull] =
    await Promise.all([
      import("../../src/config/index.js"),
      import("../../src/storage/db/client.js"),
      import("../../src/console/runManager.js"),
      import("../../src/console/server.js"),
      import("../../src/console/desktopRoutes.js"),
      import("../../src/cloud/materializeLocal.js"),
    ]);
  const { resolveCandidateDataKey } = await import("../../src/candidate/sensitiveCrypto.js");
  const userSync = await import("../../src/cloud/syncUser.js");
  const { EngineSupervisor } = await import("../../src/console/supervisor.js");
  const { buildSupervisorRoutes } = await import("../../src/console/supervisorRoutes.js");
  resetConfig = resetConfigCache;
  resetConfigCache();
  const cfg = getConfig();

  const cloud = new CloudSession({
    file: path.join(cfg.privateDir, "auth", "cloud-session.safestorage"),
    sealer,
    supabaseUrl: appConfig.config.supabaseUrl,
    anonKey: appConfig.config.supabaseAnonKey,
    log: (line) => log.write(line),
  });
  cloud.load();
  // Which accounts have signed in on this device. A session kept from an
  // earlier launch counts: it is noted here, before anything can mirror.
  const deviceFile = path.join(cfg.privateDir, "cloud", "device-accounts.json");
  {
    const kept = cloud.status();
    if (kept.signed_in && kept.user_id) recordSignIn(deviceFile, kept.user_id);
  }

  const db = openDatabase();
  migrate(db);
  const runManager = new RunManager({
    runsDir: path.join(cfg.artifactsDir, "console", "runs"),
    childEnv,
    cwd: dataRoot,
  });

  // The loop the user may start. Its Gmail step runs on a manager of its own,
  // so drafting never waits behind the next application.
  const tailManager = new RunManager({
    runsDir: path.join(cfg.artifactsDir, "console", "tail-runs"),
    childEnv,
    cwd: dataRoot,
  });
  const supervisor = new EngineSupervisor({
    db,
    runs: runManager,
    tailRuns: tailManager,
    env: () => process.env,
    log: (line) => log.write(line),
    windows: {
      // Out of the way while applying (the person's setting, on by default); never headless.
      putAway: async () => {
        if (!settings.read().settings.windows_out_of_the_way) return;
        // Engine modules are imported after the environment is composed, like everything else here.
        const { probeDebugChrome, debugChromeProfile } = await import("../../src/automation/debugChromeManager.js");
        const { setCdpWindowState } = await import("../../src/browser/cdpWindowState.js");
        for (const kind of ["jobright", "gmail"] as const) {
          if (!(await probeDebugChrome(kind))) continue;
          const r = await setCdpWindowState(debugChromeProfile(kind).cdpUrl, "minimized");
          if (!r.ok) log.write(`windows: could not put the ${kind} window away — ${r.reason}`);
        }
      },
    },
  });

  // The user's own profile: read with their own session, written where the engine reads.
  const candidateDir = path.join(cfg.privateDir, "candidate");
  const onDevice = (name: string): boolean => fs.existsSync(path.join(candidateDir, name));
  const profile =
    appConfig.config.supabaseUrl && appConfig.config.supabaseAnonKey
      ? {
          status: () => ({
            profile: onDevice("public-profile.json"),
            about_me: onDevice("about-me.md"),
            persona: onDevice(path.join("personas", "default.json")),
            default_resume: onDevice(path.join("resumes", "default.pdf")),
            screener_bank: onDevice("screeners.json"),
            pulled_at: onDevice("public-profile.json")
              ? fs.statSync(path.join(candidateDir, "public-profile.json")).mtime.toISOString()
              : null,
          }),
          pull: async (options: { force: boolean }) => {
            const who = cloud.status();
            if (!who.signed_in || !who.user_id || !who.email) return null;
            const report = await profilePull.pullOwnProfile({
              client: profilePull.ownRowsClient({
                supabaseUrl: appConfig.config.supabaseUrl,
                anonKey: appConfig.config.supabaseAnonKey,
                getAccessToken: async () => {
                  const token = await cloud.current();
                  if (!token) throw new profilePull.ProfilePullError("not signed in");
                  return token.access_token;
                },
              }),
              identity: { userId: who.user_id, email: who.email },
              candidateDir,
              answerAliasesSource: path.join(appRoot, "private", "candidate", "answer-aliases.example.json"),
              force: options.force,
              // Whatever key this device uses. It throws when there is none, and then nothing is asked for.
              sensitiveKey: () => resolveCandidateDataKey(),
            });
            log.write(
              `profile pull: ready=${report.ready} written=${report.written.length} downloaded=${report.downloaded.length} kept=${report.kept.length}`,
            );
            return report;
          },
        }
      : undefined;

  const desktopDist = path.join(appRoot, "frontend", "dist-desktop");
  const started = await startConsole({
    db,
    distDir: fs.existsSync(desktopDist) ? desktopDist : path.join(appRoot, "frontend", "dist"),
    runManager,
    token: consoleToken,
    extraRoutes: [
      ...buildSupervisorRoutes({ supervisor }),
      ...buildDesktopRoutes({
        token: consoleToken,
        runManager,
        settings,
        session: { current: () => cloud.current(), refresh: () => cloud.refresh() },
        ...(profile ? { profile } : {}),
      }),
    ],
  });
  log.write(`console: listening on loopback port ${consolePort}`);

  // The person's own statuses, to their own account, with their own session —
  // only when they switched it on. Runs here, never in an engine child.
  const mirror = startMirror({
    inputs: () => ({
      enabled: settings.read().settings.share_status,
      signedIn: cloud.status().signed_in,
      supervisor: supervisor.status().state,
    }),
    pass: async (engineState, since) => {
      const who = cloud.status();
      if (!who.signed_in || !who.user_id) return { result: "refused", problem: "nobody is signed in" };
      if (!appConfig.config.supabaseUrl || !appConfig.config.supabaseAnonKey) {
        return { result: "refused", problem: "this build has no account service configured" };
      }
      const owner = checkMirrorOwner(deviceFile, who.user_id);
      if (!owner.ok) return { result: "refused", problem: owner.problem };
      // The account this pass is for. If it changes while the pass runs, the pass ends.
      const passFor = who.user_id;
      const report = await userSync.mirrorOwnStatus({
        enabled: settings.read().settings.share_status,
        db,
        userId: passFor,
        client: userSync.ownWriteClient({
          supabaseUrl: appConfig.config.supabaseUrl,
          anonKey: appConfig.config.supabaseAnonKey,
          getAccessToken: async () => {
            if (!settings.read().settings.share_status) throw new userSync.UserSyncError("switched off while sending");
            if (cloud.status().user_id !== passFor) throw new userSync.UserSyncError("the account changed while sending");
            const token = await cloud.current();
            if (!token || cloud.status().user_id !== passFor) throw new userSync.UserSyncError("the account changed while sending");
            return token.access_token;
          },
        }),
        engineVersion: app.getVersion(),
        engineState,
        since,
      });
      if (report.truncated) log.write("mirror: more applications than one pass sends; the oldest were left out");
      return report.ok ? { result: "sent" } : { result: "failed", problem: report.problem ?? "failed" };
    },
    log: (line) => log.write(line),
  });
  {
    let shared = settings.read().settings.share_status;
    onSettingsChanged = (next) => {
      if (next !== shared) mirror.reset();
      shared = next;
    };
  }
  /** Sending was one account's choice. It does not pass to the next, or outlive a sign-out. */
  const switchMirrorOff = (why: string): void => {
    const current = settings.read().settings;
    if (current.share_status) {
      settings.write({ ...current, share_status: false });
      log.write(`mirror: switched off — ${why}`);
    }
    mirror.reset();
  };

  // Updates never interrupt work: what counts as work is asked for each time.
  const updater = startUpdater({
    updatesUrl: appConfig.config.updatesUrl,
    packaged: app.isPackaged,
    busy: () => ({
      runActive: runManager.activeRun !== null,
      tailActive: tailManager.activeRun !== null,
      supervisor: supervisor.status().state,
    }),
    log: (line) => log.write(line),
  });

  // The page may only talk to the shell from the console's own origin.
  const fromConsole = (event: Electron.IpcMainInvokeEvent): boolean =>
    event.senderFrame !== null && sameOrigin(event.senderFrame.url, consoleUrl);
  const refuse = (): never => {
    throw new Error("not allowed from this page");
  };

  ipcMain.handle("dispatch:open-external", (event, url: unknown) => {
    if (!fromConsole(event)) return refuse();
    if (typeof url !== "string" || !isExternalLinkAllowed(url)) return false;
    void shell.openExternal(url);
    return true;
  });
  ipcMain.handle("dispatch:update:status", (event) => (fromConsole(event) ? updater.state() : refuse()));

  ipcMain.handle("dispatch:update:check", (event) => (fromConsole(event) ? updater.check() : refuse()));

  ipcMain.handle("dispatch:update:install", (event) => (fromConsole(event) ? updater.install() : refuse()));

  ipcMain.handle("dispatch:mirror:status", (event) => {
    if (!fromConsole(event)) return refuse();
    const who = cloud.status();
    const owner = who.signed_in && who.user_id ? checkMirrorOwner(deviceFile, who.user_id) : { ok: false as const, problem: "nobody is signed in" };
    return { ...mirror.status(), available: owner.ok, unavailable_reason: owner.ok ? null : owner.problem };
  });

  ipcMain.handle("dispatch:cloud:config", (event) => {
    if (!fromConsole(event)) return refuse();
    return { supabase_url: appConfig.config.supabaseUrl, supabase_anon_key: appConfig.config.supabaseAnonKey };
  });
  ipcMain.handle("dispatch:cloud:status", (event) => (fromConsole(event) ? cloud.status() : refuse()));
  ipcMain.handle("dispatch:cloud:set-session", async (event, session: unknown) => {
    if (!fromConsole(event)) return refuse();
    try {
      const before = cloud.status().user_id;
      const status = await cloud.set(session);
      log.write("cloud session: signed in");
      if (status.user_id) {
        const device = recordSignIn(deviceFile, status.user_id);
        if (device.otherAccount) {
          switchMirrorOff("a different account signed in on this device");
          log.write("cloud session: a second account has signed in — this device no longer mirrors for anyone");
        } else if (before !== status.user_id) {
          mirror.reset();
        }
      }
      // The device key opens for whoever is signed in: answers pulled for someone else go now.
      if (profilePull.removePulledSelfIdentification(candidateDir, { exceptUser: status.user_id }) === "removed") {
        log.write("cloud session: a different account signed in — the previous account's sealed answers were removed");
      }
      return { ok: true, status };
    } catch (err) {
      const message = err instanceof CloudSessionError ? err.message : "sign-in could not be completed";
      log.write(`cloud session: sign-in refused — ${message}`);
      return { ok: false, error: message, status: cloud.status() };
    }
  });
  ipcMain.handle("dispatch:cloud:sign-out", (event) => {
    if (!fromConsole(event)) return refuse();
    cloud.clear();
    log.write("cloud session: signed out");
    switchMirrorOff("signed out");
    if (profilePull.removePulledSelfIdentification(candidateDir) === "removed") {
      log.write("cloud session: the sealed answers pulled for that account were removed");
    }
    return cloud.status();
  });

  const connectOrigins = [appConfig.config.supabaseUrl, appConfig.config.llmProxyUrl]
    .filter((u) => u !== "")
    .map((u) => new URL(u).origin);

  const open = (): void => {
    mainWindow = createMainWindow({
      consoleUrl: `${consoleUrl}#token=${consoleToken}`,
      consoleToken,
      preloadPath: path.join(HERE, "preload.cjs"),
      version: app.getVersion(),
      devMode: DEV_MODE || settings.read().settings.developer_mode,
      connectOrigins,
    });
    mainWindow.on("closed", () => {
      mainWindow = null;
    });
  };
  open();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) open();
  });

  shutdown = () => {
    log.write("shutdown");
    updater.stop();
    mirror.stop();
    // Closing the app ends the session: nothing keeps applying with no window open.
    void supervisor.stop();
    tailManager.shutdown();
    runManager.shutdown();
    started.server.close();
    try {
      db.close();
    } catch {
      // already closed
    }
  };
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", () => {
    shutdown?.();
    shutdown = null;
  });
  // No page may create another web contents, and none may load a remote page.
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });
  void app.whenReady().then(() =>
    boot().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox("Dispatch could not start", message);
      app.exit(1);
    }),
  );
}
