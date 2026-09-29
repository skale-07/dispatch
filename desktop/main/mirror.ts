import fs from "node:fs";
import path from "node:path";

/**
 * When the desktop app mirrors the person's application statuses to the
 * web app, and for whom. The decisions are here, free of Electron and of
 * the engine, so they are tested as plain functions; index.ts supplies
 * what is asked for.
 *
 * WHOSE APPLICATIONS THESE ARE. The database on a device has no account
 * in it: its rows belong to whoever used the device, not to whoever is
 * signed in now. So the device remembers the accounts that have signed in
 * on it (recordSignIn, called at every sign-in and at start):
 *
 *   - the first account to sign in is the device's account;
 *   - the moment a second account signs in, the device is marked shared,
 *     for good. Its database may now hold two people's applications and
 *     nothing here can tell them apart, so it never mirrors again.
 *
 * Found in review, 2026-09-29: binding the device at the first MIRROR
 * instead let an account that never switched the mirror on have its
 * applications sent to the next account that did.
 *
 * WHEN.
 *  - Only when the person switched it on (Settings, off by default; the
 *    shell switches it off again at sign-out and when the account
 *    changes) and somebody is signed in.
 *  - While Dispatch is applying, on a fixed interval; and after it stops,
 *    until one pass succeeds, so the web app is not left saying "running".
 *  - One pass at a time. A pass that fails is not retried: the next
 *    interval is the retry. Five failures in a row stop it until the
 *    setting is switched, the account changes, or the app restarts. A
 *    refusal (not this device's account) is not a failure and sends
 *    nothing.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const DEVICE_SHARED_PROBLEM =
  "more than one account has signed in on this device, so its applications are not sent to any of them";
export const DEVICE_OTHER_ACCOUNT_PROBLEM =
  "the applications on this device belong to a different account, so they are not sent to this one";
export const DEVICE_UNRECORDED_PROBLEM = "this device has no account on record yet — sign in again";

type DeviceRecord = { owner: string; shared: boolean };

function readDevice(file: string): DeviceRecord | "absent" | "unreadable" {
  if (!fs.existsSync(file)) return "absent";
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { owner?: unknown; shared?: unknown };
    if (typeof raw.owner !== "string" || !UUID.test(raw.owner) || typeof raw.shared !== "boolean") return "unreadable";
    return { owner: raw.owner, shared: raw.shared };
  } catch {
    return "unreadable";
  }
}

function writeDevice(file: string, record: DeviceRecord): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

export type SignInRecord = {
  /** This sign-in is by a different account than the device's. */
  otherAccount: boolean;
  /** The device is, or has just become, shared. */
  shared: boolean;
};

/**
 * Note a sign-in. Idempotent for the device's own account. A record that
 * cannot be read or written is treated as shared: what is not known to be
 * one person's is not sent.
 */
export function recordSignIn(file: string, userId: string): SignInRecord {
  const id = userId.trim().toLowerCase();
  if (!UUID.test(id)) return { otherAccount: false, shared: readDevice(file) !== "absent" };
  const device = readDevice(file);
  if (device === "absent") {
    return writeDevice(file, { owner: id, shared: false }) ? { otherAccount: false, shared: false } : { otherAccount: false, shared: true };
  }
  if (device === "unreadable") return { otherAccount: true, shared: true };
  if (device.owner === id) return { otherAccount: false, shared: device.shared };
  if (!device.shared) writeDevice(file, { owner: device.owner, shared: true });
  return { otherAccount: true, shared: true };
}

export type OwnerCheck = { ok: true } | { ok: false; problem: string };

/** May this account mirror from this device? Reads, never writes. */
export function checkMirrorOwner(file: string, userId: string): OwnerCheck {
  const id = userId.trim().toLowerCase();
  if (!UUID.test(id)) return { ok: false, problem: "nobody is signed in" };
  const device = readDevice(file);
  if (device === "absent") return { ok: false, problem: DEVICE_UNRECORDED_PROBLEM };
  if (device === "unreadable" || device.shared) return { ok: false, problem: DEVICE_SHARED_PROBLEM };
  if (device.owner !== id) return { ok: false, problem: DEVICE_OTHER_ACCOUNT_PROBLEM };
  return { ok: true };
}

export const MIRROR_INTERVAL_MS = 5 * 60 * 1000;
export const MIRROR_MAX_CONSECUTIVE_FAILURES = 5;

/** The loop's states in which work is, or may be, in flight. */
const ACTIVE = new Set(["running", "paused", "stopping"]);
export const isActive = (supervisor: string): boolean => ACTIVE.has(supervisor);

export type MirrorInputs = {
  enabled: boolean;
  signedIn: boolean;
  /** The loop's state: idle | running | paused | stopping | finished. */
  supervisor: string;
  /** The loop was active and no pass has succeeded since it stopped. */
  owesFinal: boolean;
  consecutiveFailures: number;
};

export type MirrorDecision = { run: true; engineState: "running" | "idle" } | { run: false; reason: string };

export function mirrorDecision(input: MirrorInputs): MirrorDecision {
  if (!input.enabled) return { run: false, reason: "off in Settings" };
  if (!input.signedIn) return { run: false, reason: "nobody is signed in" };
  if (input.consecutiveFailures >= MIRROR_MAX_CONSECUTIVE_FAILURES) {
    return { run: false, reason: "stopped after repeated failures" };
  }
  if (isActive(input.supervisor)) return { run: true, engineState: input.supervisor === "running" ? "running" : "idle" };
  if (input.owesFinal) return { run: true, engineState: "idle" };
  return { run: false, reason: "Dispatch is not applying" };
}

/**
 * sent     a pass ran and everything was written
 * failed   a pass ran and something was not written
 * refused  nothing was attempted (not this device's account, no service)
 */
export type MirrorOutcome = { result: "sent" } | { result: "failed" | "refused"; problem: string };

export type MirrorStatus = {
  last_at: string | null;
  last_result: "sent" | "failed" | "refused" | null;
  last_problem: string | null;
  consecutive_failures: number;
  held: boolean;
};

export type Mirror = {
  /** Look now; run a pass if one is due. Resolves when that pass is over. */
  tick: () => Promise<void>;
  /** The setting was switched, or the account changed: start clean. */
  reset: () => void;
  stop: () => void;
  status: () => MirrorStatus;
};

export function startMirror(deps: {
  inputs: () => Pick<MirrorInputs, "enabled" | "signedIn" | "supervisor">;
  /** `since`: when the last pass that sent everything began, or null for the first. */
  pass: (engineState: "running" | "idle", since: string | null) => Promise<MirrorOutcome>;
  log: (line: string) => void;
  intervalMs?: number;
  now?: () => Date;
}): Mirror {
  const now = deps.now ?? (() => new Date());
  let owesFinal = false;
  let failures = 0;
  let running = false;
  let heldLogged = false;
  let since: string | null = null;
  let last: Pick<MirrorStatus, "last_at" | "last_result" | "last_problem"> = { last_at: null, last_result: null, last_problem: null };

  const tick = async (): Promise<void> => {
    if (running) return;
    const seen = deps.inputs();
    const active = isActive(seen.supervisor);
    if (active) owesFinal = true;
    const decision = mirrorDecision({ ...seen, owesFinal, consecutiveFailures: failures });
    if (!decision.run) {
      // Off, or signed out: there is nothing left to say on anyone's behalf.
      if (!seen.enabled || !seen.signedIn) owesFinal = false;
      if (decision.reason === "stopped after repeated failures" && !heldLogged) {
        heldLogged = true;
        deps.log(`mirror: ${decision.reason} — switch the setting off and on, or restart, to try again`);
      }
      return;
    }
    running = true;
    const began = now().toISOString();
    let outcome: MirrorOutcome;
    try {
      outcome = await deps.pass(decision.engineState, since);
    } catch {
      // Whatever was thrown can carry a token or a row. It is not repeated.
      outcome = { result: "failed", problem: "the mirror stopped unexpectedly" };
    } finally {
      running = false;
    }
    last = { last_at: began, last_result: outcome.result, last_problem: outcome.result === "sent" ? null : outcome.problem };
    if (outcome.result === "sent") {
      failures = 0;
      since = began;
      if (!active) owesFinal = false;
      deps.log("mirror: statuses sent");
    } else if (outcome.result === "failed") {
      failures += 1;
      deps.log(`mirror: ${outcome.problem}`);
    } else {
      // A refusal is an answer, not a fault: it is not counted and not repeated after the loop stops.
      if (!active) owesFinal = false;
      deps.log(`mirror: not sent — ${outcome.problem}`);
    }
  };

  const timer = setInterval(() => void tick(), deps.intervalMs ?? MIRROR_INTERVAL_MS);
  timer.unref?.();

  return {
    tick,
    reset: () => {
      failures = 0;
      heldLogged = false;
      since = null;
      owesFinal = false;
      last = { last_at: null, last_result: null, last_problem: null };
    },
    stop: () => clearInterval(timer),
    status: () => ({ ...last, consecutive_failures: failures, held: failures >= MIRROR_MAX_CONSECUTIVE_FAILURES }),
  };
}
