import { getConfig } from "../config/index.js";
import {
  assertDebugProfileDir as assertDebugProfileDirOfKind,
  debugChromeProfile,
  ensureDebugChrome,
  killDebugChrome as killDebugChromeOfKind,
  listDebugChromePids as listDebugChromePidsOfKind,
} from "./debugChromeManager.js";

/**
 * Ensure the operator's debug Chrome (the CDP endpoint the nav agent
 * attaches to) is running — launching it if the operator opted in with
 * CDP_AUTOLAUNCH_ENABLED. This exists because session 4a7c199b burned its
 * whole queue behind "CDP Chrome unreachable": the scheduled cycle fired
 * while the debug Chrome was closed, and nothing could start it.
 *
 * Same executable + same persistent profile as `npm run chrome:debug:jobright`
 * (src/auth/loginFlow.ts helpers), so the JobRight/Gmail logins the operator
 * performed once in that profile survive across launches. This launches the
 * operator's REAL Chrome as a detached OS process — it is not chromium.launch
 * and it is not a browser this process owns; the session seams still attach
 * to it via CDP like they always did.
 *
 * Fail-closed: without the flag this function only probes and reports.
 * Bounded: one spawn attempt, then a finite readiness poll.
 */
export type EnsureCdpReport = {
  reachable: boolean;
  launched: boolean;
  notes: string[];
};

export type EnsureCdpSeams = {
  probe?: (cdpUrl: string) => Promise<boolean>;
  /** Test seam: replaces the detached OS spawn. */
  spawner?: (command: string, args: string[]) => void;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * The applier debug Chrome. The work lives in debugChromeManager.ts, which
 * manages both debug browsers; these keep the names, the seams and the
 * note text the loop and its tests were written against.
 */
export async function ensureCdpChrome(
  seams: EnsureCdpSeams = {},
): Promise<EnsureCdpReport> {
  return ensureDebugChrome("jobright", seams);
}

/** Only the dedicated jobright-cdp profile may be launched or killed from here. */
export function assertDebugProfileDir(userDataDir: string): void {
  assertDebugProfileDirOfKind(userDataDir, "jobright");
}

export function listDebugChromePids(userDataDir: string): number[] {
  return listDebugChromePidsOfKind(userDataDir, "jobright");
}

function killDebugChrome(userDataDir: string): number[] {
  return killDebugChromeOfKind(userDataDir, "jobright");
}

const KILL_VERIFY_POLLS = 10;
const KILL_VERIFY_INTERVAL_MS = 500;
const ATTACH_PROBE_TIMEOUT_MS = 15_000;

/**
 * The probe that actually matters: /json/version answering proves nothing
 * about a wedged Chrome (night18: the port answered for 45 minutes while
 * every attach timed out). Attach over CDP with a bounded timeout and
 * disconnect — never closes the operator's contexts (connectOverCDP
 * browser.close() only detaches).
 */
export async function probeCdpAttach(
  cdpUrl: string,
  timeoutMs = ATTACH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
    await browser.close().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/**
 * Session cc02e067: the debug Chrome degraded MID-SESSION — /json/version
 * still answered but Playwright's CDP attach failed, and 7 of 13 apps died
 * with "Close ALL Chrome windows, re-run" at 02:50 with nobody there. With
 * the operator's CDP_AUTOLAUNCH_ENABLED standing opt-in, the cycle repairs
 * this itself: kill the stale debug-profile Chrome, relaunch it, re-probe.
 * Fail-closed without the flag; the caller bounds attempts (once/session).
 */
export async function restartCdpChrome(
  seams: EnsureCdpSeams & {
    /** Returns the PIDs it targeted (empty = nothing to kill). */
    killer?: (userDataDir: string) => number[] | void;
    /** Post-kill liveness check; the restart refuses to relaunch over survivors. */
    survivors?: (userDataDir: string) => number[];
    /** Real CDP attach after relaunch — the HTTP probe alone lied (night18). */
    attachProbe?: (cdpUrl: string) => Promise<boolean>;
  } = {},
): Promise<EnsureCdpReport> {
  const cfg = getConfig();
  if (!cfg.cdpAutolaunchEnabled) {
    return {
      reachable: false,
      launched: false,
      notes: ["CDP restart refused: CDP_AUTOLAUNCH_ENABLED is off"],
    };
  }
  const sleep =
    seams.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const userDataDir = debugChromeProfile("jobright").userDataDir;
  const targeted = (seams.killer ?? killDebugChrome)(userDataDir) ?? [];
  const survivors = seams.survivors ?? listDebugChromePids;

  // Verify the kill landed before relaunching: a survivor absorbs the new
  // spawn (single-instance handoff) and the "relaunch" is theatre.
  let alive = survivors(userDataDir);
  for (let i = 0; alive.length > 0 && i < KILL_VERIFY_POLLS; i++) {
    await sleep(KILL_VERIFY_INTERVAL_MS);
    alive = survivors(userDataDir);
  }
  if (alive.length > 0) {
    return {
      reachable: false,
      launched: false,
      notes: [
        `CDP restart: debug-profile Chrome did not terminate (pids ${alive.slice(0, 5).join(",")} still alive after kill) — relaunch would be absorbed by the wedged instance; not relaunching`,
      ],
    };
  }

  await sleep(2_000);
  const report = await ensureCdpChrome(seams);
  report.notes.unshift(
    targeted.length > 0
      ? `CDP restart: killed stale debug-profile Chrome (pids ${targeted.slice(0, 5).join(",")})`
      : "CDP restart: no debug-profile Chrome was running — relaunching",
  );
  if (report.reachable) {
    const attached = await (seams.attachProbe ?? probeCdpAttach)(cfg.agentCdpUrl);
    if (!attached) {
      report.reachable = false;
      report.notes.push(
        "CDP restart: port answers but a real CDP attach still fails after relaunch — not recovered",
      );
    } else {
      report.notes.push("CDP restart: attach probe passed (LIVE_READ_ONLY_CONFIRMED)");
    }
  }
  return report;
}
