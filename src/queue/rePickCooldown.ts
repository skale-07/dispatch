import type { Db } from "../storage/db/client.js";

/**
 * #279 (day31/day32 livelock): every re-pick of an in-flight application
 * refreshes its updated_at, and the worker's second pass orders by recency
 * inside an ATS tier, so a row that had just failed re-selected itself
 * while everything behind it starved — Guardian Life ×12, First Internet
 * Bank ×9, Federal Reserve Board ×7 on 2026-09-14, each time behind the
 * same sign-in wall; 125 cycles produced one submission.
 *
 * The picker stamps `versions_json.last_picked_at` on every hand-out; a
 * row picked inside this window is not handed out again — whatever its
 * state (live 04e7ae17, cycles 153/154: an automated requeue put the row
 * back to QUEUED and the old QUEUED exemption re-handed it three minutes
 * later). READY_TO_SUBMIT (one click from done) is the only exemption.
 * OPERATOR requeues (retry, review resolutions) clear the stamp, so a
 * deliberate requeue runs on the next cycle; fresh rows carry no stamp.
 * Pure predicate, so the picker's behaviour is unit-testable without the
 * worker.
 */
export const RE_PICK_COOLDOWN_MS = 45 * 60_000;
export const LAST_PICKED_KEY = "last_picked_at";
/**
 * Cold READY_TO_SUBMIT livelock (docs/roadmap/ready-to-submit-livelock-2026-09-23.md):
 * the READY_TO_SUBMIT exemption assumes the row is one click from done. A
 * COLD row (no live context) takes the #62 re-fill instead, which costs
 * ~2x the per-app budget, is cut at the boundary, and lands back in
 * READY_TO_SUBMIT - exempt again, so it took every cycle (Booz Allen x8,
 * Stryker x2, both 2026-09-23). The worker stamps this key when a
 * READY_TO_SUBMIT round ends in READY_TO_SUBMIT without a submit; a
 * stamped row loses the exemption and obeys the ordinary window, and a
 * second consecutive stamp asks the worker to skip it. Progress clears it;
 * so does an operator requeue (clearPickStamp).
 */
export const READY_NO_PROGRESS_KEY = "ready_to_submit_no_progress_at";

export function inRePickCooldown(
  state: string,
  lastPickedAt: string | null | undefined,
  now: Date = new Date(),
  noProgressLastPick = false,
): boolean {
  if (state === "READY_TO_SUBMIT" && !noProgressLastPick) return false;
  if (!lastPickedAt) return false;
  const t = Date.parse(lastPickedAt);
  if (Number.isNaN(t)) return false;
  return now.getTime() - t < RE_PICK_COOLDOWN_MS;
}

function stringKeyOf(versionsJson: string | null | undefined, key: string): string | null {
  if (!versionsJson) return null;
  try {
    const v = JSON.parse(versionsJson) as Record<string, unknown>;
    const s = v[key];
    return typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

/** The stamp the picker reads, from a raw versions_json string. */
export function lastPickedAtOf(versionsJson: string | null | undefined): string | null {
  return stringKeyOf(versionsJson, LAST_PICKED_KEY);
}

/** The no-progress stamp, from a raw versions_json string (null = none). */
export function readyNoProgressAtOf(versionsJson: string | null | undefined): string | null {
  return stringKeyOf(versionsJson, READY_NO_PROGRESS_KEY);
}

function readVersions(db: Db, applicationId: string): Record<string, unknown> | null {
  const row = db.prepare(`SELECT versions_json FROM applications WHERE id = ?`).get(applicationId) as
    | { versions_json: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.versions_json || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // a corrupt blob is replaced, never a reason to refuse
  }
  return {};
}

function writeVersions(db: Db, applicationId: string, versions: Record<string, unknown>): void {
  db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify(versions), applicationId);
}

/** The stored no-progress stamp for an application (null = none / no row). */
export function readyNoProgressStamp(db: Db, applicationId: string): string | null {
  const v = readVersions(db, applicationId);
  const s = v?.[READY_NO_PROGRESS_KEY];
  return typeof s === "string" ? s : null;
}

/** Record that a READY_TO_SUBMIT round ended in READY_TO_SUBMIT without a submit. */
export function stampReadyNoProgress(db: Db, applicationId: string, now: Date = new Date()): boolean {
  const v = readVersions(db, applicationId);
  if (v === null) return false;
  v[READY_NO_PROGRESS_KEY] = now.toISOString();
  writeVersions(db, applicationId, v);
  return true;
}

/** Progress (a submit, or any state other than READY_TO_SUBMIT) clears the stamp. */
export function clearReadyNoProgress(db: Db, applicationId: string): boolean {
  const v = readVersions(db, applicationId);
  if (v === null || !(READY_NO_PROGRESS_KEY in v)) return false;
  delete v[READY_NO_PROGRESS_KEY];
  writeVersions(db, applicationId, v);
  return true;
}

/**
 * An operator requeue is deliberate: drop the pick stamp so the row is
 * eligible on the next cycle. Every other versions_json key is preserved;
 * a row without a stamp is untouched.
 */
export function clearPickStamp(db: Db, applicationId: string): boolean {
  const row = db.prepare(`SELECT versions_json FROM applications WHERE id = ?`).get(applicationId) as
    | { versions_json: string }
    | undefined;
  if (!row) return false;
  let versions: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.versions_json || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) versions = parsed as Record<string, unknown>;
  } catch {
    versions = {};
  }
  if (!(LAST_PICKED_KEY in versions) && !(READY_NO_PROGRESS_KEY in versions)) return false;
  delete versions[LAST_PICKED_KEY];
  // A deliberate requeue also forgives the no-progress stamp.
  delete versions[READY_NO_PROGRESS_KEY];
  db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify(versions), applicationId);
  return true;
}
