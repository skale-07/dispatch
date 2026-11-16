import { DESKTOP_ATS_ALLOWLIST } from "../ats/shared/atsAllowlist.js";
import { getConfig } from "../config/index.js";
import type { Db } from "../storage/db/client.js";
import { clearPickStamp } from "./rePickCooldown.js";

/**
 * Worker lanes (operator 2026-11-05): "one worker can just focus on ashby,
 * lever, greenhouse, workday … the other worker should focus on applying to
 * [the harder portals] … a dynamic queue type of data structure where if one
 * worker runs into a job not matching their eligibility criteria, then give
 * to the other worker."
 *
 * Two loop processes share the one SQLite queue. WORKER_LANE names the lane
 * a process works: "ats" (Greenhouse, Lever, Ashby, Workday) or "portal"
 * (every other employer form); unset keeps the single-lane loop exactly as
 * it was.
 *
 *   - A row's lane is its explicit tag (versions_json.worker_lane) when one
 *     has been written — by discovery from the apply link's family, or by a
 *     hand-off — otherwise the family of its known employer URL / board. An
 *     UNRESOLVED row (no family yet) belongs to the ats lane, which resolves
 *     it through navigation and hands it over the moment the family turns
 *     out to be a portal. The hand-off is the "dynamic queue": nothing is
 *     decided by a regex on the posting, only by what the employer page is.
 *   - The picker stamps an exclusive claim (picked_by / picked_until) in the
 *     SAME transaction as the pick, so two processes never work one row; a
 *     claim lapses by itself when a worker dies.
 *   - Each lane arms its own automation session (stage suffix) and drives
 *     its own debug Chrome profile + CDP port.
 */
/**
 * Operator 2026-11-16: "have one arm focused on applying to workday jobs and
 * have another arm that optimizes for lever/ashby/greenhouse and etc." —
 * Workday is its own lane: its account walls and multi-page wizards cost
 * minutes per row and were starving the one-page vendor forms of cycles.
 */
export type WorkerLane = "ats" | "portal" | "workday";
export const WORKER_LANES: readonly WorkerLane[] = ["ats", "portal", "workday"];
/** The families the ats lane owns — the desktop build's deterministic one-page fillers (Workday has its own lane). */
export const ATS_LANE_FAMILIES: ReadonlySet<string> = new Set<string>(
  DESKTOP_ATS_ALLOWLIST.filter((f) => f !== "workday"),
);
export const WORKDAY_LANE_FAMILIES: ReadonlySet<string> = new Set<string>(["workday"]);
export const LANE_KEY = "worker_lane";
export const CLAIM_BY_KEY = "picked_by";
export const CLAIM_UNTIL_KEY = "picked_until";
/** Longer than any per-app budget plus its navigation; a crashed worker's claim lapses on its own. */
export const CLAIM_TTL_MS = 30 * 60_000;

/** The lane a known ATS family belongs to; null for no family (an unresolved row). */
export function laneForFamily(family: string | null | undefined): WorkerLane | null {
  const f = (family ?? "").trim().toLowerCase();
  if (!f || f === "unknown") return null;
  if (WORKDAY_LANE_FAMILIES.has(f)) return "workday";
  return ATS_LANE_FAMILIES.has(f) ? "ats" : "portal";
}

function isWorkerLane(v: unknown): v is WorkerLane {
  return v === "ats" || v === "portal" || v === "workday";
}

function parseVersions(versionsJson: string | null | undefined): Record<string, unknown> {
  if (!versionsJson) return {};
  try {
    const parsed = JSON.parse(versionsJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // a corrupt blob carries no tag
  }
  return {};
}

/** The explicit lane tag on a row, from its raw versions_json (null = none). */
export function laneTagOf(versionsJson: string | null | undefined): WorkerLane | null {
  const v = parseVersions(versionsJson)[LANE_KEY];
  return isWorkerLane(v) ? v : null;
}

/**
 * Whether a worker of `lane` may be handed this row. A KNOWN family decides
 * (the lane map is the one source of truth, so a row tagged under an older
 * map — every Workday row carried "ats" before 2026-11-16 — still lands in
 * the lane that owns its family); the tag decides only for a row whose
 * family is not known yet (a hand-off of an unresolved row); an untagged
 * unresolved row goes to the ats lane, which resolves it.
 */
export function rowBelongsToLane(
  row: { versions_json?: string | null; family: string | null | undefined },
  lane: WorkerLane,
): boolean {
  const byFamily = laneForFamily(row.family);
  if (byFamily) return byFamily === lane;
  const tagged = laneTagOf(row.versions_json);
  if (tagged) return tagged === lane;
  return lane === "ats";
}

/** The claim label this process writes: its lane, or "single" outside lane mode. */
export function claimLabel(): string {
  return getConfig().workerLane ?? "single";
}

/** True when another worker's claim on the row is still live. */
export function claimedByOther(versionsJson: string | null | undefined, me: string, now: Date = new Date()): boolean {
  const v = parseVersions(versionsJson);
  const by = v[CLAIM_BY_KEY];
  const until = v[CLAIM_UNTIL_KEY];
  if (typeof by !== "string" || by === me) return false;
  if (typeof until !== "string") return false;
  const t = Date.parse(until);
  return Number.isFinite(t) && t > now.getTime();
}

/** Stamp a claim onto a versions object the caller is about to write back. */
export function stampClaim(versions: Record<string, unknown>, me: string, now: Date = new Date()): void {
  versions[CLAIM_BY_KEY] = me;
  versions[CLAIM_UNTIL_KEY] = new Date(now.getTime() + CLAIM_TTL_MS).toISOString();
}

/** Drop the claim (both keys); every other versions_json key is preserved. */
export function releaseClaim(db: Db, applicationId: string): boolean {
  const row = db.prepare(`SELECT versions_json FROM applications WHERE id = ?`).get(applicationId) as
    | { versions_json: string }
    | undefined;
  if (!row) return false;
  const versions = parseVersions(row.versions_json);
  if (!(CLAIM_BY_KEY in versions) && !(CLAIM_UNTIL_KEY in versions)) return false;
  delete versions[CLAIM_BY_KEY];
  delete versions[CLAIM_UNTIL_KEY];
  db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify(versions), applicationId);
  return true;
}

/** Write the lane tag (a hand-off or discovery's apply-link family). */
export function tagLane(db: Db, applicationId: string, lane: WorkerLane): boolean {
  const row = db.prepare(`SELECT versions_json FROM applications WHERE id = ?`).get(applicationId) as
    | { versions_json: string }
    | undefined;
  if (!row) return false;
  const versions = parseVersions(row.versions_json);
  if (versions[LANE_KEY] === lane) return false;
  versions[LANE_KEY] = lane;
  db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify(versions), applicationId);
  return true;
}

/**
 * Hand a row to the other lane: tag it, drop this worker's claim, and drop
 * the #279 pick stamp — the hand-off is deliberate, so the other lane may
 * take it on its very next pick instead of waiting out the cooldown.
 */
export function handOffToLane(db: Db, applicationId: string, lane: WorkerLane): void {
  tagLane(db, applicationId, lane);
  releaseClaim(db, applicationId);
  clearPickStamp(db, applicationId);
}

/**
 * Give a picked row back untouched. Live VM lanes 2026-11-06: every cycle
 * runs one app (max_apps 1); the loop picked the NEXT row — stamping its
 * claim and its #279 pick stamp — before asking the arm for a slot, the
 * slot was refused, and the row then waited the full cooldown without
 * ever being worked. Eleven fresh rows sat QUEUED while both lanes
 * reported an empty queue. A pick the session cannot run is no pick.
 */
export function unpick(db: Db, applicationId: string): void {
  releaseClaim(db, applicationId);
  clearPickStamp(db, applicationId);
}

/** The arm-session stage a lane uses: the portal lane arms beside the base stage, never over it. */
export function armStageFor(lane: WorkerLane | undefined, base: string): string {
  return lane && lane !== "ats" ? `${base}:${lane}` : base;
}

/** The applier debug-Chrome profile suffix for this process's lane ("" in the ats lane and outside lane mode). */
export function laneProfileSuffix(lane: WorkerLane | undefined = getConfig().workerLane): string {
  return lane && lane !== "ats" ? `-${lane}` : "";
}
