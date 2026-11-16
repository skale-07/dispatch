import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";
import { createApplication } from "../../src/queue/stateMachine.js";
import { upsertJobByFingerprint } from "../../src/jobs/repository.js";
import { setEmployerApplicationUrl } from "../../src/pipeline/runPipeline.js";
import { pickNextApplication } from "../../src/automation/worker.js";
import { armSession, getActiveArmSession, L3_SESSION_STAGE, sweepStaleArmSessions } from "../../src/automation/armSession.js";
import { cdpUserDataDir } from "../../src/auth/loginFlow.js";
import { resetConfigCache } from "../../src/config/index.js";
import {
  armStageFor,
  CLAIM_BY_KEY,
  handOffToLane,
  CLAIM_UNTIL_KEY,
  claimedByOther,
  laneForFamily,
  laneProfileSuffix,
  laneTagOf,
  releaseClaim,
  rowBelongsToLane,
  stampClaim,
  tagLane,
  unpick,
} from "../../src/queue/workerLanes.js";
import { lastPickedAtOf } from "../../src/queue/rePickCooldown.js";

/**
 * Worker lanes (operator 2026-11-05): two loop processes share the queue —
 * "ats" (Greenhouse / Lever / Ashby / Workday) and "portal" (everything
 * else) — and a row that turns out to belong to the other lane is handed
 * over, never worked twice.
 */
describe("worker lanes — membership and claims (UNIT_CONFIRMED)", () => {
  it("names the lane of a family; an unresolved row has none", () => {
    expect(laneForFamily("greenhouse")).toBe("ats");
    expect(laneForFamily("lever")).toBe("ats");
    expect(laneForFamily("ashby")).toBe("ats");
    // Operator 2026-11-16: Workday is its own arm.
    expect(laneForFamily("Workday")).toBe("workday");
    expect(laneForFamily("generic")).toBe("portal");
    expect(laneForFamily("workable")).toBe("portal");
    expect(laneForFamily(null)).toBeNull();
    expect(laneForFamily("unknown")).toBeNull();
  });

  it("a known family decides; the tag decides for an unresolved row; an untagged unresolved row is the ats lane's", () => {
    expect(rowBelongsToLane({ family: "greenhouse" }, "ats")).toBe(true);
    expect(rowBelongsToLane({ family: "greenhouse" }, "portal")).toBe(false);
    expect(rowBelongsToLane({ family: "generic" }, "portal")).toBe(true);
    expect(rowBelongsToLane({ family: "workday" }, "workday")).toBe(true);
    expect(rowBelongsToLane({ family: "workday" }, "ats")).toBe(false);
    expect(rowBelongsToLane({ family: null }, "ats")).toBe(true);
    expect(rowBelongsToLane({ family: null }, "portal")).toBe(false);
    expect(rowBelongsToLane({ family: null }, "workday")).toBe(false);
    const tagged = JSON.stringify({ worker_lane: "portal" });
    // A hand-off of an UNRESOLVED row is honoured by its tag.
    expect(rowBelongsToLane({ versions_json: tagged, family: null }, "portal")).toBe(true);
    expect(rowBelongsToLane({ versions_json: tagged, family: null }, "ats")).toBe(false);
    // A known family outranks a stale tag (every Workday row carried "ats" before 2026-11-16).
    const staleAts = JSON.stringify({ worker_lane: "ats" });
    expect(rowBelongsToLane({ versions_json: staleAts, family: "workday" }, "workday")).toBe(true);
    expect(rowBelongsToLane({ versions_json: staleAts, family: "workday" }, "ats")).toBe(false);
    expect(laneTagOf(tagged)).toBe("portal");
    expect(laneTagOf(JSON.stringify({ worker_lane: "workday" }))).toBe("workday");
    expect(laneTagOf("{not json")).toBeNull();
  });

  it("a claim is held only by ANOTHER worker and only until it lapses", () => {
    const now = new Date("2026-11-05T20:00:00Z");
    const versions: Record<string, unknown> = {};
    stampClaim(versions, "ats", now);
    const json = JSON.stringify(versions);
    expect(claimedByOther(json, "portal", now)).toBe(true);
    expect(claimedByOther(json, "ats", now)).toBe(false);
    expect(claimedByOther(json, "portal", new Date(now.getTime() + 31 * 60_000))).toBe(false);
    expect(claimedByOther(JSON.stringify({ [CLAIM_BY_KEY]: "ats" }), "portal", now)).toBe(false);
    expect(claimedByOther(null, "portal", now)).toBe(false);
  });

  it("the portal lane arms beside the base stage and drives its own Chrome profile", () => {
    expect(armStageFor(undefined, L3_SESSION_STAGE)).toBe(L3_SESSION_STAGE);
    expect(armStageFor("ats", L3_SESSION_STAGE)).toBe(L3_SESSION_STAGE);
    expect(armStageFor("portal", L3_SESSION_STAGE)).toBe(`${L3_SESSION_STAGE}:portal`);
    expect(armStageFor("workday", L3_SESSION_STAGE)).toBe(`${L3_SESSION_STAGE}:workday`);
    expect(laneProfileSuffix("portal")).toBe("-portal");
    expect(laneProfileSuffix("workday")).toBe("-workday");
    expect(laneProfileSuffix("ats")).toBe("");
    expect(laneProfileSuffix(undefined)).toBe("");
  });
});

describe("worker lanes — the picker, hand-off tags and arm sessions (UNIT_CONFIRMED)", () => {
  let dbPath: string;
  let db: Db;
  const savedLane = process.env.WORKER_LANE;

  function setLane(lane: "ats" | "portal" | "workday" | undefined): void {
    if (lane === undefined) delete process.env.WORKER_LANE;
    else process.env.WORKER_LANE = lane;
    resetConfigCache();
  }

  function queued(opts: { employerUrl?: string }): string {
    const job = upsertJobByFingerprint(db, {
      jobrightJobId: `jr-${randomUUID().slice(0, 8)}`,
      applicationUrl: `https://jobright.ai/jobs/info/${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      company: `Acme-${randomUUID().slice(0, 6)}`,
      role: "Software Engineering Intern",
    });
    const app = createApplication(db, { jobId: job.id });
    db.prepare(`UPDATE applications SET state = 'QUEUED' WHERE id = ?`).run(app.id);
    if (opts.employerUrl) setEmployerApplicationUrl(db, app.id, opts.employerUrl);
    return app.id;
  }

  function versionsOf(id: string): Record<string, unknown> {
    const row = db.prepare(`SELECT versions_json FROM applications WHERE id = ?`).get(id) as { versions_json: string };
    return JSON.parse(row.versions_json) as Record<string, unknown>;
  }

  function drain(seen: Set<string>): string[] {
    const out: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = pickNextApplication(db, seen);
      if (!id) break;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  beforeEach(() => {
    setLane(undefined);
    dbPath = path.join(os.tmpdir(), `jaa-lanes-${randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = dbPath;
    db = openDatabase(dbPath);
    migrate(db);
  });

  afterEach(() => {
    closeDatabase(db);
    delete process.env.DATABASE_PATH;
    if (savedLane === undefined) delete process.env.WORKER_LANE;
    else process.env.WORKER_LANE = savedLane;
    resetConfigCache();
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  it("each lane is handed only its own rows; the unresolved row goes to the ats lane", () => {
    const greenhouse = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/1" });
    const portal = queued({ employerUrl: "https://careers.acme-corp.com/apply/123" });
    const workday = queued({ employerUrl: "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Austin-TX/Software-Engineering-Intern_R12345" });
    const unresolved = queued({});

    setLane("ats");
    const atsRows = drain(new Set());
    expect(new Set(atsRows)).toEqual(new Set([greenhouse, unresolved]));

    setLane("portal");
    // The ats lane's claims are its own; the portal lane sees only the portal row.
    expect(drain(new Set())).toEqual([portal]);

    setLane("workday");
    expect(drain(new Set())).toEqual([workday]);
  });

  it("a hand-off tag moves an unresolved row to another lane and clears the claim", () => {
    const unresolved = queued({});
    setLane("ats");
    expect(pickNextApplication(db, new Set())).toBe(unresolved);
    expect(versionsOf(unresolved)[CLAIM_BY_KEY]).toBe("ats");
    expect(typeof versionsOf(unresolved)[CLAIM_UNTIL_KEY]).toBe("string");

    handOffToLane(db, unresolved, "portal");
    const v = versionsOf(unresolved);
    expect(v["worker_lane"]).toBe("portal");
    expect(CLAIM_BY_KEY in v).toBe(false);
    // The hand-off is deliberate: the #279 stamp goes too, so the other lane
    // takes the row on its next pick instead of waiting out the cooldown.
    expect("last_picked_at" in v).toBe(false);

    setLane("portal");
    expect(pickNextApplication(db, new Set())).toBe(unresolved);
    setLane("ats");
    expect(pickNextApplication(db, new Set())).toBeNull();
  });

  it("a Workday row tagged under the two-lane map still goes to the workday lane", () => {
    const workday = queued({ employerUrl: "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Austin-TX/Software-Engineering-Intern_R12345" });
    db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify({ worker_lane: "ats" }), workday);
    setLane("ats");
    expect(pickNextApplication(db, new Set())).toBeNull();
    setLane("workday");
    expect(pickNextApplication(db, new Set())).toBe(workday);
  });

  it("a live claim by the other worker hides the row until it lapses", () => {
    const portal = queued({ employerUrl: "https://careers.acme-corp.com/apply/123" });
    setLane("portal");
    const versions: Record<string, unknown> = {};
    stampClaim(versions, "ats", new Date());
    db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify(versions), portal);
    expect(pickNextApplication(db, new Set())).toBeNull();

    const lapsed: Record<string, unknown> = {};
    stampClaim(lapsed, "ats", new Date(Date.now() - 60 * 60_000));
    db.prepare(`UPDATE applications SET versions_json = ? WHERE id = ?`).run(JSON.stringify(lapsed), portal);
    expect(pickNextApplication(db, new Set())).toBe(portal);
    expect(versionsOf(portal)[CLAIM_BY_KEY]).toBe("portal");
  });

  it("a pick the session cannot run is given back: no claim, no cooldown (live 2026-11-06, one row burned per cycle)", () => {
    setLane("ats");
    const id = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/1" });
    expect(pickNextApplication(db, new Set())).toBe(id);
    expect(versionsOf(id)[CLAIM_BY_KEY]).toBe("ats");
    expect(lastPickedAtOf(JSON.stringify(versionsOf(id)))).not.toBeNull();
    unpick(db, id);
    const after = versionsOf(id);
    expect(after[CLAIM_BY_KEY]).toBeUndefined();
    expect(after[CLAIM_UNTIL_KEY]).toBeUndefined();
    expect(lastPickedAtOf(JSON.stringify(after))).toBeNull();
    // and the very next pick takes it again — no 45-minute wait
    expect(pickNextApplication(db, new Set())).toBe(id);
  });

  it("without a lane every row is handed out, as before", () => {
    const greenhouse = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/1" });
    const portal = queued({ employerUrl: "https://careers.acme-corp.com/apply/123" });
    expect(new Set(drain(new Set()))).toEqual(new Set([greenhouse, portal]));
    expect(versionsOf(portal)[CLAIM_BY_KEY]).toBe("single");
  });

  it("the two lanes arm independent sessions; a boot sweep clears both", () => {
    setLane("ats");
    const ats = armSession(db, { armedByTokenHash: "a", durationMinutes: 30 });
    expect(ats.armed).toBe(true);
    setLane("portal");
    expect(getActiveArmSession(db)).toBeUndefined();
    const portal = armSession(db, { armedByTokenHash: "b", durationMinutes: 30 });
    expect(portal.armed).toBe(true);
    expect(portal.arm_run_id).not.toBe(ats.arm_run_id);
    setLane("ats");
    expect(getActiveArmSession(db)?.row.id).toBe(ats.arm_run_id);
    expect(sweepStaleArmSessions(db)).toBe(2);
  });

  it("the portal lane's applier profile is a separate directory", () => {
    setLane(undefined);
    const base = cdpUserDataDir("jobright");
    setLane("portal");
    const portal = cdpUserDataDir("jobright");
    expect(path.basename(base)).toBe("jobright-cdp");
    expect(path.basename(portal)).toBe("jobright-portal-cdp");
    expect(path.dirname(portal)).toBe(path.dirname(base));
    expect(path.basename(cdpUserDataDir("outlook"))).toBe("outlook-cdp");
  });
});
