import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { browserProcessEnv } from "../browser/launchOptions.js";
import { getConfig } from "../config/index.js";
import { laneProfileSuffix } from "../queue/workerLanes.js";
import { cdpUserDataDir } from "../auth/loginFlow.js";
import { getServiceAuthConfig } from "../auth/serviceRegistry.js";
import { isLoopbackCdpUrl } from "../auth/cdpPolicy.js";
import { probeCdpEndpoint } from "../navigation/runNavigation.js";
import {
  browserProcessNames,
  chromeCdpLaunchArgs,
  findAnyBrowser,
  type BrowserChannel,
  type LocatedBrowser,
} from "../browser/chromeLocator.js";

/**
 * The two debug browsers the engine attaches to, managed in one place
 * (plan valiant-orbiting-torvalds, M7):
 *
 *   jobright — the applier's browser  (AGENT_CDP_URL,    …/jobright-cdp)
 *   gmail    — the Gmail tail's       (OUTREACH_CDP_URL, …/gmail-cdp)
 *
 * Each is the user's REAL browser, started as a detached OS process on a
 * dedicated profile and a loopback port. This is not chromium.launch and
 * not a browser this process owns: the session seams attach over CDP as
 * they always have.
 *
 * Two ways in, and they differ only in who asked:
 *   launchDebugChrome — a person clicked "open". Not gated.
 *   ensureDebugChrome — nobody is there. Gated by CDP_AUTOLAUNCH_ENABLED.
 * Both are bounded: one spawn, then a finite readiness poll.
 */

export type DebugChromeKind = "jobright" | "gmail";

export const DEBUG_CHROME_KINDS: readonly DebugChromeKind[] = ["jobright", "gmail"];

export function parseDebugChromeKind(value: unknown): DebugChromeKind | null {
  return value === "jobright" || value === "gmail" ? value : null;
}

/** The dedicated profile dir per kind; the applier's carries the worker lane (jobright-portal-cdp in the portal lane). */
function profileBasename(kind: DebugChromeKind): string {
  return kind === "jobright" ? `jobright${laneProfileSuffix()}-cdp` : "gmail-cdp";
}

const URL_SETTING: Record<DebugChromeKind, string> = {
  jobright: "AGENT_CDP_URL",
  gmail: "OUTREACH_CDP_URL",
};

const DEFAULT_PORT: Record<DebugChromeKind, string> = { jobright: "9222", gmail: "9223" };

export type DebugChromeProfile = {
  kind: DebugChromeKind;
  cdpUrl: string;
  /** The setting the URL came from, for messages. */
  setting: string;
  userDataDir: string;
  /** Where a person signs in. */
  loginUrl: string;
};

export function debugChromeProfile(kind: DebugChromeKind): DebugChromeProfile {
  const cfg = getConfig();
  const jobrightDir = cdpUserDataDir("jobright");
  return {
    kind,
    cdpUrl:
      kind === "jobright"
        ? cfg.agentCdpUrl
        : cfg.outreachCdpUrl || `http://127.0.0.1:${DEFAULT_PORT.gmail}`,
    setting: URL_SETTING[kind],
    userDataDir:
      kind === "jobright" ? jobrightDir : path.join(path.dirname(jobrightDir), profileBasename("gmail")),
    loginUrl: getServiceAuthConfig(kind).loginUrl,
  };
}

/**
 * Structural guard for every destructive/managing action here: the target
 * must be the DEDICATED debug profile of that kind, never the user's
 * everyday browser. The user may point a CDP URL at a browser they started
 * themselves — that browser is attach-only; launch and kill must refuse to
 * manage it. An empty/mis-resolved dir would make `pkill -f` dangerously
 * broad, so that throws too.
 */
export function assertDebugProfileDir(userDataDir: string, kind: DebugChromeKind = "jobright"): void {
  const trimmed = (userDataDir ?? "").trim();
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? "";
  if (trimmed.length < 8 || base !== profileBasename(kind)) {
    throw new Error(
      `refusing to manage Chrome profile "${trimmed}" — only the dedicated ${profileBasename(kind)} debug profile may be launched or killed by this process`,
    );
  }
}

/**
 * PIDs of every browser process whose command line names the debug profile
 * dir. Windows: PowerShell CIM — `wmic` is REMOVED on Windows 11 24H2+ (live
 * 2026-08-30, build 26200: `where wmic` → not found), which made the old
 * kill a silent no-op. Non-Windows: pgrep -f. Empty on any tool failure.
 */
export function listDebugChromePids(userDataDir: string, kind: DebugChromeKind = "jobright"): number[] {
  assertDebugProfileDir(userDataDir, kind);
  try {
    let out: string;
    if (process.platform === "win32") {
      const needle = userDataDir.replace(/'/g, "''");
      const names = browserProcessNames("win32")
        .map((n) => `Name='${n}'`)
        .join(" OR ");
      out = execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "${names}" | Where-Object { $_.CommandLine -like '*${needle}*' } | ForEach-Object { $_.ProcessId }`,
        ],
        { timeout: 30_000, encoding: "utf8" },
      );
    } else {
      out = execFileSync("pgrep", ["-f", userDataDir], {
        timeout: 30_000,
        encoding: "utf8",
      });
    }
    return out
      .split(/\r?\n/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

/**
 * Kill ONLY the debug-profile browser: process match is on the debug
 * user-data-dir in the command line, so the user's everyday windows are
 * never touched. Best-effort — "no process matched" is fine.
 *
 * Returns the PIDs it targeted so the caller can VERIFY they are gone: a
 * kill that does not terminate means a relaunch is absorbed by the
 * still-running (wedged) instance via Chrome's single-instance handoff —
 * exactly how night18 reported "relaunched and reachable" three times
 * against the same dead process.
 */
export function killDebugChrome(userDataDir: string, kind: DebugChromeKind = "jobright"): number[] {
  assertDebugProfileDir(userDataDir, kind);
  const pids = listDebugChromePids(userDataDir, kind);
  if (pids.length === 0) return pids;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/F", ...pids.flatMap((p) => ["/PID", String(p)])], { timeout: 30_000 });
    } else {
      execFileSync("kill", ["-9", ...pids.map(String)], { timeout: 30_000 });
    }
  } catch {
    // partial or failed kill — the post-kill liveness poll decides
  }
  return pids;
}

export type DebugChromeReport = {
  reachable: boolean;
  launched: boolean;
  notes: string[];
};

export type DebugChromeSeams = {
  probe?: (cdpUrl: string) => Promise<boolean>;
  /** Test seam: replaces the detached OS spawn. */
  spawner?: (command: string, args: string[]) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Test seam: replaces the search for an installed browser. */
  locate?: (preferred: BrowserChannel) => LocatedBrowser | null;
};

const READINESS_POLLS = 10;
const POLL_INTERVAL_MS = 1_500;

export async function probeDebugChrome(kind: DebugChromeKind, seams: DebugChromeSeams = {}): Promise<boolean> {
  return (seams.probe ?? probeCdpEndpoint)(debugChromeProfile(kind).cdpUrl);
}

function preferredChannel(): BrowserChannel {
  return getConfig().browserChannel === "msedge" ? "msedge" : "chrome";
}

async function startDebugChrome(
  kind: DebugChromeKind,
  mode: { unattended: boolean; startUrl?: string },
  seams: DebugChromeSeams,
): Promise<DebugChromeReport> {
  const cfg = getConfig();
  const profile = debugChromeProfile(kind);
  const probe = seams.probe ?? probeCdpEndpoint;
  const sleep = seams.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const label = mode.unattended ? "CDP autolaunch" : `debug Chrome (${kind})`;
  const report: DebugChromeReport = { reachable: false, launched: false, notes: [] };

  if (await probe(profile.cdpUrl)) {
    report.reachable = true;
    return report;
  }
  if (mode.unattended && !cfg.cdpAutolaunchEnabled) {
    report.notes.push("CDP Chrome unreachable and CDP_AUTOLAUNCH_ENABLED is off — not launching");
    return report;
  }

  const browser = (seams.locate ?? ((preferred) => findAnyBrowser(preferred)))(preferredChannel());
  if (!browser) {
    report.notes.push(`${label}: Chrome executable not found (install Chrome or set CHROME_PATH)`);
    return report;
  }
  assertDebugProfileDir(profile.userDataDir, kind);
  // Spawn on the port we PROBE. Live 2026-09-23: this line read CDP_URL
  // while both probes read AGENT_CDP_URL, so a differing CDP_URL launched
  // Chrome on one port and polled another until the poll budget ran out.
  // The debug browser is loopback by construction.
  if (!isLoopbackCdpUrl(profile.cdpUrl)) {
    report.notes.push(`${label} refused: ${profile.setting} is not loopback (${profile.cdpUrl})`);
    return report;
  }
  const port = new URL(profile.cdpUrl).port || DEFAULT_PORT[kind];
  if (kind === "jobright") {
    // Only an EXPLICITLY set CDP_URL is worth a note; its unset default is not something the operator chose.
    const legacyUrl = process.env.CDP_URL?.trim();
    if (legacyUrl && legacyUrl !== profile.cdpUrl) {
      report.notes.push(
        `${label}: CDP_URL (${legacyUrl}) differs from AGENT_CDP_URL (${profile.cdpUrl}) — autolaunch obeys AGENT_CDP_URL`,
      );
    }
  }
  const args = chromeCdpLaunchArgs({
    port,
    userDataDir: profile.userDataDir,
    startUrl: mode.startUrl ?? "about:blank",
  });
  try {
    fs.mkdirSync(profile.userDataDir, { recursive: true });
    if (seams.spawner) {
      seams.spawner(browser.path, args);
    } else {
      // The browser outlives this process and starts helpers of its own: it gets no secret.
      const child = spawn(browser.path, args, { detached: true, stdio: "ignore", env: browserProcessEnv() });
      child.unref();
    }
    report.launched = true;
    report.notes.push(`${label}: started debug Chrome on port ${port}`);
  } catch (err) {
    report.notes.push(`${label}: spawn failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
    return report;
  }

  for (let i = 0; i < READINESS_POLLS; i++) {
    await sleep(POLL_INTERVAL_MS);
    if (await probe(profile.cdpUrl)) {
      report.reachable = true;
      return report;
    }
  }
  report.notes.push(
    mode.unattended && kind === "jobright"
      ? `${label}: endpoint still unreachable after ${READINESS_POLLS} polls — agent phase will be skipped`
      : `${label}: endpoint still unreachable after ${READINESS_POLLS} polls`,
  );
  return report;
}

/** A person asked for the window: opens on the sign-in page unless told otherwise. */
export async function launchDebugChrome(
  kind: DebugChromeKind,
  options: { startUrl?: string } = {},
  seams: DebugChromeSeams = {},
): Promise<DebugChromeReport> {
  return startDebugChrome(
    kind,
    { unattended: false, startUrl: options.startUrl ?? debugChromeProfile(kind).loginUrl },
    seams,
  );
}

/** Nobody is there: fail-closed unless CDP_AUTOLAUNCH_ENABLED. */
export async function ensureDebugChrome(
  kind: DebugChromeKind,
  seams: DebugChromeSeams = {},
): Promise<DebugChromeReport> {
  return startDebugChrome(kind, { unattended: true }, seams);
}
