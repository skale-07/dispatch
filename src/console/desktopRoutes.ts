import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  debugChromeProfile,
  launchDebugChrome,
  parseDebugChromeKind,
  probeDebugChrome,
  type DebugChromeKind,
  type DebugChromeReport,
} from "../automation/debugChromeManager.js";
import { findAnyBrowser, NO_BROWSER_MESSAGE, type LocatedBrowser } from "../browser/chromeLocator.js";
import { setCdpWindowState, type WindowState } from "../browser/cdpWindowState.js";
import type { ProfilePullReport } from "../cloud/materializeLocal.js";
import { readJsonBody } from "./body.js";
import {
  desktopFlagReport,
  desktopSettingsSchema,
  parseDesktopSettings,
  type DesktopSettings,
} from "./desktopEnv.js";
import { AlreadyRunningError, type RunManager } from "./runManager.js";
import type { Route } from "./routes.js";
import { checkBearerToken } from "./security.js";

/**
 * Routes that exist only under the desktop shell (plan
 * valiant-orbiting-torvalds, M7). The shell passes them to `startConsole`
 * as `extraRoutes`; a repo checkout never mounts them.
 *
 * Everything the shell owns — the settings file, the signed-in session —
 * arrives as a dependency, so this module does no I/O of its own beyond
 * asking whether a profile directory exists.
 *
 * The console's GET routes are readable without the bearer token. The two
 * session routes hand out the user's access token, so they check the
 * bearer themselves, on GET as well as POST.
 */

export type DesktopSessionToken = { access_token: string; expires_at: number };

export type DesktopRouteDeps = {
  /** The console's per-boot token. */
  token: string;
  runManager: RunManager;
  settings: {
    read: () => { settings: DesktopSettings; problems: string[] };
    /** Persists, recomposes the shell's environment, resets the config cache. */
    write: (next: DesktopSettings) => void;
  };
  /** Absent until the shell has a sign-in: both session routes answer 401. */
  session?: {
    current: () => Promise<DesktopSessionToken | null>;
    refresh: () => Promise<DesktopSessionToken | null>;
  };
  /**
   * The user's own profile, from the cloud onto this device. Absent when
   * the build has no identity service: both profile routes answer 409.
   */
  profile?: {
    /** What is on the device now. Reads the disk only. */
    status: () => ProfileOnDevice;
    /** Null when nobody is signed in. */
    pull: (options: { force: boolean }) => Promise<ProfilePullReport | null>;
  };
  /** Test seams; the defaults are the real manager and locator. */
  chrome?: {
    probe?: (kind: DebugChromeKind) => Promise<boolean>;
    launch?: (kind: DebugChromeKind) => Promise<DebugChromeReport>;
    /** Minimise or restore the window (default: over its own debugging port). */
    setWindowState?: (kind: DebugChromeKind, state: WindowState) => Promise<{ ok: true } | { ok: false; reason: string }>;
    locate?: () => LocatedBrowser | null;
    profileExists?: (dir: string) => boolean;
  };
};

export type ProfileOnDevice = {
  profile: boolean;
  about_me: boolean;
  persona: boolean;
  default_resume: boolean;
  screener_bank: boolean;
  /** When the profile file was last written, or null. */
  pulled_at: string | null;
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body, null, 2));
}

export function buildDesktopRoutes(deps: DesktopRouteDeps): Route[] {
  const probe = deps.chrome?.probe ?? ((kind: DebugChromeKind) => probeDebugChrome(kind));
  const launch = deps.chrome?.launch ?? ((kind: DebugChromeKind) => launchDebugChrome(kind));
  const setWindowState =
    deps.chrome?.setWindowState ?? ((kind: DebugChromeKind, state: WindowState) => setCdpWindowState(debugChromeProfile(kind).cdpUrl, state));
  const windowStateRoute = (state: WindowState): Route => ({
    method: "POST",
    pattern: `/api/desktop/chrome/:kind/${state === "normal" ? "show" : "hide"}`,
    handler: async ({ res, params }) => {
      const kind = kindOf(res, params["kind"]);
      if (!kind) return;
      if (!(await probe(kind))) {
        json(res, 409, { error: `the ${kind} window is not open` });
        return;
      }
      const result = await setWindowState(kind, state);
      json(res, result.ok ? 200 : 502, { kind, state, ...result });
    },
  });
  const profileExists = deps.chrome?.profileExists ?? ((dir: string) => fs.existsSync(dir));
  const locate = (): LocatedBrowser | null => {
    if (deps.chrome?.locate) return deps.chrome.locate();
    return findAnyBrowser(deps.settings.read().settings.browser_channel);
  };

  const settingsBody = (): Record<string, unknown> => {
    const { settings, problems } = deps.settings.read();
    return { settings, problems, flags: desktopFlagReport(settings) };
  };

  const kindOf = (res: ServerResponse, raw: string | undefined): DebugChromeKind | null => {
    const kind = parseDebugChromeKind(raw);
    if (!kind) json(res, 404, { error: `no such debug browser: ${raw ?? ""} (jobright | gmail)` });
    return kind;
  };

  const chromeStatus = async (kind: DebugChromeKind): Promise<Record<string, unknown>> => {
    const profile = debugChromeProfile(kind);
    const browser = locate();
    return {
      kind,
      cdp_url: profile.cdpUrl,
      reachable: await probe(kind),
      browser,
      // Whether the user has ever opened this window; says nothing about being signed in.
      profile_exists: profileExists(profile.userDataDir),
      ...(browser ? {} : { problem: NO_BROWSER_MESSAGE }),
    };
  };

  const authorized = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (checkBearerToken(req, deps.token)) return true;
    json(res, 401, { error: "missing or invalid bearer token" });
    return false;
  };

  const sendSession = (res: ServerResponse, token: DesktopSessionToken | null): void => {
    if (!token) {
      json(res, 401, { error: "not signed in" });
      return;
    }
    // Exactly two fields: the refresh token never leaves the shell.
    json(res, 200, { access_token: token.access_token, expires_at: token.expires_at });
  };

  return [
    {
      method: "GET",
      pattern: "/api/desktop/settings",
      handler: ({ res }) => json(res, 200, settingsBody()),
    },
    {
      method: "POST",
      pattern: "/api/desktop/settings",
      handler: async ({ req, res }) => {
        const body = await readJsonBody(req);
        const current = deps.settings.read().settings;
        // A partial update: what the page did not send keeps its value.
        const merged = { ...current, ...body, flags: { ...current.flags, ...(isRecord(body["flags"]) ? body["flags"] : {}) } };
        const shape = desktopSettingsSchema.safeParse(merged);
        if (!shape.success) {
          json(res, 400, {
            error: "invalid settings",
            problems: shape.error.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`),
          });
          return;
        }
        const { settings, problems } = parseDesktopSettings(shape.data);
        const refused = problems.filter((p) => p.startsWith("flags."));
        if (refused.length > 0) {
          json(res, 400, { error: "invalid settings", problems: refused });
          return;
        }
        deps.settings.write(settings);
        json(res, 200, settingsBody());
      },
    },
    {
      method: "GET",
      pattern: "/api/desktop/chrome/:kind/status",
      handler: async ({ res, params }) => {
        const kind = kindOf(res, params["kind"]);
        if (kind) json(res, 200, await chromeStatus(kind));
      },
    },
    {
      method: "POST",
      pattern: "/api/desktop/chrome/:kind/open",
      handler: async ({ res, params }) => {
        const kind = kindOf(res, params["kind"]);
        if (!kind) return;
        if (!locate()) {
          json(res, 409, { error: NO_BROWSER_MESSAGE });
          return;
        }
        const report = await launch(kind);
        json(res, report.reachable ? 200 : 502, { ...report, status: await chromeStatus(kind) });
      },
    },
    windowStateRoute("normal"),
    windowStateRoute("minimized"),
    {
      method: "POST",
      pattern: "/api/desktop/chrome/:kind/verify",
      handler: async ({ res, params }) => {
        const kind = kindOf(res, params["kind"]);
        if (!kind) return;
        if (!(await probe(kind))) {
          json(res, 409, { error: `the ${kind} window is not open — open it and sign in first` });
          return;
        }
        try {
          const record = deps.runManager.start({ kind: "login_verify", params: { service: kind }, optIns: {} });
          json(res, 201, { run_id: record.id, status: record.status });
        } catch (err) {
          if (err instanceof AlreadyRunningError) {
            json(res, 409, { error: err.message });
            return;
          }
          throw err;
        }
      },
    },
    {
      method: "GET",
      pattern: "/api/desktop/profile/status",
      handler: ({ res }) => {
        if (!deps.profile) {
          json(res, 409, { error: "this build has no account service configured" });
          return;
        }
        json(res, 200, deps.profile.status());
      },
    },
    {
      method: "POST",
      pattern: "/api/desktop/profile/pull",
      handler: async ({ req, res }) => {
        if (!deps.profile) {
          json(res, 409, { error: "this build has no account service configured" });
          return;
        }
        // A run reads these files while it works; do not change them under it.
        if (deps.runManager.activeRun) {
          json(res, 409, { error: "a run is in progress — pull your profile when it has finished" });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const report = await deps.profile.pull({ force: body["force"] === true });
          if (!report) {
            json(res, 401, { error: "not signed in" });
            return;
          }
          json(res, report.ready ? 200 : 409, { ...report, on_device: deps.profile.status() });
        } catch (err) {
          // The message is this module's own; it never carries a token.
          json(res, 502, { error: err instanceof Error ? err.message : "the profile could not be pulled" });
        }
      },
    },
    {
      method: "GET",
      pattern: "/api/desktop/session/token",
      handler: async ({ req, res }) => {
        if (!authorized(req, res)) return;
        sendSession(res, deps.session ? await deps.session.current() : null);
      },
    },
    {
      method: "POST",
      pattern: "/api/desktop/session/refresh",
      handler: async ({ req, res }) => {
        if (!authorized(req, res)) return;
        sendSession(res, deps.session ? await deps.session.refresh() : null);
      },
    },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
