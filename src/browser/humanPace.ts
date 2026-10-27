import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { getConfig } from "../config/index.js";

/**
 * Human pacing for JobRight (operator 2026-10-19: a 7-day bot ban after
 * the loop's fixed-interval, zero-dwell page loads). Every JobRight
 * interaction waits a jittered, human-length pause, reads a page by
 * scrolling it in steps, and the whole process keeps a sliding-window cap
 * on page loads per hour that is persisted to a file so separate cycle
 * processes share one budget. A cap that is hit is a SKIP, never a long
 * sleep: callers ask for a slot and skip their work when none is free.
 *
 * Settings, not capability flags (nothing here mutates): JOBRIGHT_PACE_ENABLED,
 * JOBRIGHT_PACE_MIN_MS / MAX_MS, JOBRIGHT_PACE_MAX_PAGES_PER_HOUR.
 */
export type PaceProfile = {
  enabled: boolean;
  minMs: number;
  maxMs: number;
  maxPagesPerHour: number;
};

export type PaceDeps = { rand?: () => number; sleep?: (ms: number) => Promise<void>; now?: () => number };

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function paceProfile(): PaceProfile {
  const cfg = getConfig();
  return {
    enabled: cfg.jobrightPaceEnabled,
    minMs: cfg.jobrightPaceMinMs,
    maxMs: Math.max(cfg.jobrightPaceMinMs, cfg.jobrightPaceMaxMs),
    maxPagesPerHour: cfg.jobrightPaceMaxPagesPerHour,
  };
}

/** Uniform jitter in [min, max]; never below min, never negative. */
export function jitterMs(minMs: number, maxMs: number, rand: () => number = Math.random): number {
  const lo = Math.max(0, minMs);
  const hi = Math.max(lo, maxMs);
  return Math.round(lo + rand() * (hi - lo));
}

/** A human-length pause between two actions. `scale` shrinks it for small gestures (0.2 = a fifth). */
export async function humanPause(profile: PaceProfile, scale = 1, deps: PaceDeps = {}): Promise<number> {
  if (!profile.enabled) return 0;
  const ms = jitterMs(profile.minMs * scale, profile.maxMs * scale, deps.rand);
  await (deps.sleep ?? defaultSleep)(ms);
  return ms;
}

const SCROLL_STEP_FN = `(fraction) => {
  const el = document.scrollingElement || document.documentElement;
  const target = Math.max(0, Math.min(el.scrollHeight - window.innerHeight, Math.round((el.scrollHeight - window.innerHeight) * fraction)));
  window.scrollTo({ top: target, behavior: "smooth" });
  return target;
}`;

/**
 * Read a page the way a person does: a few smooth scroll steps down with
 * short pauses, a small mouse drift, and a partial scroll back. 3 to 5
 * steps; every step is bounded.
 */
export async function humanReadPage(page: Page, profile: PaceProfile, deps: PaceDeps = {}): Promise<void> {
  if (!profile.enabled) return;
  const rand = deps.rand ?? Math.random;
  const sleep = deps.sleep ?? defaultSleep;
  const steps = 3 + Math.floor(rand() * 3);
  for (let i = 1; i <= steps; i += 1) {
    await page.evaluate(`(${SCROLL_STEP_FN})(${(i / steps).toFixed(3)})`).catch(() => undefined);
    await humanIdleMouse(page, deps);
    await sleep(jitterMs(400, 1_400, rand));
  }
  await page.evaluate(`(${SCROLL_STEP_FN})(${(0.3 + rand() * 0.3).toFixed(3)})`).catch(() => undefined);
  await sleep(jitterMs(300, 900, rand));
}

/** One small mouse drift (a few px), the kind a resting hand makes. */
export async function humanIdleMouse(page: Page, deps: PaceDeps = {}): Promise<void> {
  const rand = deps.rand ?? Math.random;
  const size = page.viewportSize() ?? { width: 1280, height: 900 };
  const x = Math.round(size.width * (0.2 + rand() * 0.6));
  const y = Math.round(size.height * (0.2 + rand() * 0.6));
  await page.mouse.move(x, y, { steps: 6 + Math.floor(rand() * 10) }).catch(() => undefined);
}

/** The shared sliding-window ledger of JobRight page loads (artifacts/jobright-pace.json). */
type PaceLedger = { loads: number[] };

export function paceLedgerPath(): string {
  return path.join(getConfig().artifactsDir, "jobright-pace.json");
}

function readLedger(file: string): PaceLedger {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as PaceLedger;
    return { loads: Array.isArray(raw.loads) ? raw.loads.filter((n) => typeof n === "number") : [] };
  } catch {
    return { loads: [] };
  }
}

export function jobRightLoadsInLastHour(now: number = Date.now(), file: string = paceLedgerPath()): number {
  return readLedger(file).loads.filter((t) => now - t < 3_600_000).length;
}

/**
 * Take one page-load slot or say no. A refused slot is the caller's cue to
 * skip (discovery waits for the next cycle; a crawl stops with "budget").
 */
export function takeJobRightLoadSlot(profile: PaceProfile, now: number = Date.now(), file: string = paceLedgerPath()): { ok: boolean; used: number; cap: number } {
  const ledger = readLedger(file);
  const recent = ledger.loads.filter((t) => now - t < 3_600_000);
  if (profile.enabled && recent.length >= profile.maxPagesPerHour) return { ok: false, used: recent.length, cap: profile.maxPagesPerHour };
  recent.push(now);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ loads: recent }), "utf8");
  } catch {
    // the ledger is protective telemetry; a write failure never blocks a run
  }
  return { ok: true, used: recent.length, cap: profile.maxPagesPerHour };
}
