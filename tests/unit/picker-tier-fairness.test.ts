import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";
import { createApplication } from "../../src/queue/stateMachine.js";
import { upsertJobByFingerprint } from "../../src/jobs/repository.js";
import { setEmployerApplicationUrl } from "../../src/pipeline/runPipeline.js";
import { applicationAtsTier, lastPickedTier, pickNextApplication } from "../../src/automation/worker.js";
import { resetConfigCache } from "../../src/config/index.js";

/**
 * Night36 (operator 2026-10-19): "why are you only applying to jobs on
 * greenhouse? try applying to anduril, databricks". Board-discovered tier-0
 * rows arrive every 30 minutes and outranked every unresolved JobRight row,
 * so the JobRight feed never got a turn. Every second hand-out now goes to
 * the unresolved tier when one is eligible.
 */
describe("picker alternates unresolved JobRight rows with tier-0 board rows (UNIT_CONFIRMED)", () => {
  let dbPath: string;
  let db: Db;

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

  beforeEach(() => {
    resetConfigCache();
    dbPath = path.join(os.tmpdir(), `jaa-picker-${randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = dbPath;
    db = openDatabase(dbPath);
    migrate(db);
  });

  afterEach(() => {
    closeDatabase(db);
    delete process.env.DATABASE_PATH;
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  it("hands out tier 0, then an unresolved row, then tier 0 again", () => {
    const board1 = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/1" });
    const jobright = queued({});
    const board2 = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/2" });
    expect(lastPickedTier(db)).toBeNull();

    const first = pickNextApplication(db, new Set());
    expect([board1, board2]).toContain(first);
    expect(lastPickedTier(db)).toBe(0);

    const second = pickNextApplication(db, new Set());
    expect(second).toBe(jobright);
    expect(lastPickedTier(db)).toBe(1);

    const third = pickNextApplication(db, new Set());
    expect([board1, board2]).toContain(third);
    expect(third).not.toBe(first);
  });

  it("with no unresolved row eligible, tier 0 keeps going", () => {
    const board1 = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/1" });
    const board2 = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/2" });
    const first = pickNextApplication(db, new Set());
    const second = pickNextApplication(db, new Set());
    expect(new Set([first, second])).toEqual(new Set([board1, board2]));
  });

  it("tier helper reads the employer URL off versions_json", () => {
    const id = queued({ employerUrl: "https://boards.greenhouse.io/acme/jobs/9" });
    const row = db.prepare(`SELECT a.versions_json, j.raw_json FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id = ?`).get(id) as { versions_json: string; raw_json: string };
    expect(applicationAtsTier({ source_ats: null, versions_json: row.versions_json, raw_json: row.raw_json })).toBe(0);
    expect(applicationAtsTier({ source_ats: null, versions_json: "{}" })).toBe(1);
  });
});
