import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetConfigCache } from "../../src/config/index.js";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";
import { upsertJobByFingerprint } from "../../src/jobs/repository.js";
import { getOrCreateApplicationForJob } from "../../src/jobs/applicationDedupe.js";
import { runJobRightDiscovery } from "../../src/jobright/discoveryRun.js";
import { parseJobCardsFromFeedHtml, type ParsedJobCard } from "../../src/jobright/jobFeed.js";
import {
  feedQueueSize,
  readFeedQueue,
  removeFromFeedQueue,
  replaceFeedQueue,
} from "../../src/jobright/feedQueue.js";
import {
  MAX_MARK_APPLIED_ATTEMPTS,
  markAppliedGate,
  pendingMarkAppliedIds,
  recordMarkAppliedOutcome,
  runJobRightMarkApplied,
} from "../../src/jobright/markApplied.js";
import { applySafeFillEnv } from "../helpers/fillEnvIsolation.js";

const feedFixture = path.join(process.cwd(), "tests", "fixtures", "jobright", "job-feed", "dom.sanitized.html");
const HOUR = 3_600_000;

function card(id: string, role = "Data Science Intern"): ParsedJobCard {
  return {
    jobright_job_id: id,
    role,
    company: `Company ${id}`,
    location: null,
    employment_type: "Internship",
    job_path: `/jobs/info/${id}`,
    job_url: `https://jobright.ai/jobs/info/${id}`,
    apply_cta_visible: true,
  };
}

describe("JobRight feed queue + mark-applied bookkeeping (UNIT_CONFIRMED)", () => {
  let dbPath: string;
  let prevDb: string | undefined;
  let db: Db;

  beforeEach(() => {
    applySafeFillEnv();
    dbPath = path.join(os.tmpdir(), `jaa-feedq-${randomUUID()}.sqlite`);
    prevDb = process.env.DATABASE_PATH;
    process.env.DATABASE_PATH = dbPath;
    resetConfigCache();
    db = openDatabase(dbPath);
    migrate(db);
  });

  afterEach(() => {
    closeDatabase(db);
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    resetConfigCache();
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  });

  it("keeps feed order, consumes one card at a time, and is replaced wholesale", () => {
    replaceFeedQueue(db, [card("aaaaaaaa01"), card("aaaaaaaa02"), card("aaaaaaaa03")]);
    expect(readFeedQueue(db, 8 * HOUR).map((c) => c.jobright_job_id)).toEqual([
      "aaaaaaaa01",
      "aaaaaaaa02",
      "aaaaaaaa03",
    ]);
    removeFromFeedQueue(db, "aaaaaaaa01");
    expect(readFeedQueue(db, 8 * HOUR).map((c) => c.jobright_job_id)).toEqual(["aaaaaaaa02", "aaaaaaaa03"]);
    replaceFeedQueue(db, [card("bbbbbbbb01")]);
    expect(readFeedQueue(db, 8 * HOUR).map((c) => c.jobright_job_id)).toEqual(["bbbbbbbb01"]);
  });

  it("an expired queue reads as empty and is cleared", () => {
    const scrapedAt = Date.parse("2026-10-10T00:00:00Z");
    replaceFeedQueue(db, [card("aaaaaaaa01"), card("aaaaaaaa02")], scrapedAt);
    expect(readFeedQueue(db, 8 * HOUR, scrapedAt + 8 * HOUR - 1)).toHaveLength(2);
    expect(readFeedQueue(db, 8 * HOUR, scrapedAt + 8 * HOUR + 1)).toEqual([]);
    expect(feedQueueSize(db)).toBe(0);
  });

  it("fresh discovery serves the next run from the cached feed without reading the feed again", async () => {
    const all = parseJobCardsFromFeedHtml(fs.readFileSync(feedFixture, "utf8"));
    expect(all.length).toBeGreaterThan(2);
    // Every card is an eligible internship here, so each run takes exactly one.
    const detailReader = async (): Promise<string> => "Summer internship for current undergraduate students.";
    const asIntern = path.join(os.tmpdir(), `jaa-feedq-${randomUUID()}.html`);
    fs.writeFileSync(
      asIntern,
      fs.readFileSync(feedFixture, "utf8").replace(/(index_job-title__[A-Za-z0-9]+[^>]*>)([^<]+)</g, "$1$2 Intern<"),
    );
    try {
      const first = await runJobRightDiscovery({
        feedHtmlPath: asIntern,
        maxJobs: 1,
        freshOnly: true,
        detailReader,
        feedQueueTtlMs: 8 * HOUR,
      });
      expect(first.feed_source).toBe("fixture");
      expect(first.jobs_eligible).toBe(1);
      expect(first.feed_queue_remaining).toBe(all.length - first.jobs_inspected);

      // The feed file is gone: a second run that touched the feed would throw.
      fs.unlinkSync(asIntern);
      const second = await runJobRightDiscovery({
        feedHtmlPath: asIntern,
        maxJobs: 1,
        freshOnly: true,
        detailReader,
        feedQueueTtlMs: 8 * HOUR,
      });
      expect(second.feed_source).toBe("queue");
      expect(second.jobs_eligible).toBe(1);
      expect(second.applications[0]!.jobright_job_id).not.toBe(first.applications[0]!.jobright_job_id);
      expect(second.feed_queue_remaining).toBe(first.feed_queue_remaining! - second.jobs_inspected);
      expect((second.notes ?? []).join(" ")).not.toMatch(/feed reloaded/);

      // Without the option nothing is cached and the feed is always read.
      await expect(
        runJobRightDiscovery({ feedHtmlPath: asIntern, maxJobs: 1, freshOnly: true, detailReader }),
      ).rejects.toThrow();
    } finally {
      fs.rmSync(asIntern, { force: true });
    }
  });

  it("a cached feed that runs dry reloads the feed once in the same run", async () => {
    const all = parseJobCardsFromFeedHtml(fs.readFileSync(feedFixture, "utf8"));
    // One cached card that is not an internship: the run filters it, the
    // queue is dry, and the feed is read for the rest.
    replaceFeedQueue(db, [{ ...card("cccccccc01", "Senior Staff Engineer"), employment_type: null }]);
    const report = await runJobRightDiscovery({
      feedHtmlPath: feedFixture,
      maxJobs: 1,
      freshOnly: true,
      detailReader: async () => "Summer internship for current undergraduate students.",
      feedQueueTtlMs: 8 * HOUR,
    });
    expect(report.feed_source).toBe("queue");
    expect((report.notes ?? []).join(" ")).toMatch(/cached feed ran dry/);
    expect(report.jobs_inspected).toBeGreaterThan(1);
    expect(report.jobs_inspected).toBeLessThanOrEqual(all.length + 1);
  });

  function submittedJob(jobrightJobId: string, status = "VERIFIED", submitted = 1): void {
    const job = upsertJobByFingerprint(db, {
      company: `Company ${jobrightJobId}`,
      role: "Intern",
      jobrightJobId,
      applicationUrl: `https://example.com/jobs/${jobrightJobId}`,
    });
    const app = getOrCreateApplicationForJob(db, { jobId: job.id });
    db.prepare(
      `INSERT INTO submissions (id, application_id, submission_attempt_number, status, submitted)
       VALUES (?, ?, 1, ?, ?)`,
    ).run(randomUUID(), app.applicationId, status, submitted);
  }

  it("only a VERIFIED submission makes a JobRight job pending, and a confirmed mark settles it", () => {
    submittedJob("dddddddd01");
    submittedJob("dddddddd02", "UNCERTAIN", 0);
    upsertJobByFingerprint(db, {
      company: "Never applied",
      role: "Intern",
      jobrightJobId: "dddddddd03",
      applicationUrl: "https://example.com/jobs/3",
    });
    expect(pendingMarkAppliedIds(db)).toEqual(["dddddddd01"]);

    replaceFeedQueue(db, [card("dddddddd01"), card("eeeeeeee01")]);
    recordMarkAppliedOutcome(db, { jobright_job_id: "dddddddd01", status: "marked" });
    expect(pendingMarkAppliedIds(db)).toEqual([]);
    // A card that left the stream is not served from the cache either.
    expect(readFeedQueue(db, 8 * HOUR).map((c) => c.jobright_job_id)).toEqual(["eeeeeeee01"]);
  });

  it("an unconfirmed click is retried up to the cap; a card not in the feed costs nothing", () => {
    submittedJob("ffffffff01");
    for (let i = 0; i < 10; i++) {
      recordMarkAppliedOutcome(db, { jobright_job_id: "ffffffff01", status: "not_in_feed" });
    }
    expect(pendingMarkAppliedIds(db)).toEqual(["ffffffff01"]);
    for (let i = 0; i < MAX_MARK_APPLIED_ATTEMPTS - 1; i++) {
      recordMarkAppliedOutcome(db, { jobright_job_id: "ffffffff01", status: "unconfirmed" });
      expect(pendingMarkAppliedIds(db)).toEqual(["ffffffff01"]);
    }
    // No menu means no click was made: it does not use up an attempt either.
    recordMarkAppliedOutcome(db, { jobright_job_id: "ffffffff01", status: "menu_unavailable" });
    expect(pendingMarkAppliedIds(db)).toEqual(["ffffffff01"]);
    recordMarkAppliedOutcome(db, { jobright_job_id: "ffffffff01", status: "unconfirmed" });
    expect(pendingMarkAppliedIds(db)).toEqual([]);
  });

  it("is fail-closed: flag off, or a dry run, opens no browser", async () => {
    submittedJob("abababab01");
    expect(markAppliedGate()).toEqual({ enabled: false, reason: "JOBRIGHT_MARK_APPLIED_ENABLED is off" });
    const off = await runJobRightMarkApplied({ jobrightJobIds: ["abababab01"], headless: true });
    expect(off).toEqual({ ran: false, skipped_reason: "JOBRIGHT_MARK_APPLIED_ENABLED is off", outcomes: [] });

    process.env.JOBRIGHT_MARK_APPLIED_ENABLED = "true";
    resetConfigCache();
    try {
      // applySafeFillEnv left DRY_RUN=true.
      expect(markAppliedGate()).toEqual({ enabled: false, reason: "DRY_RUN is on" });
      const dry = await runJobRightMarkApplied({ jobrightJobIds: ["abababab01"], headless: true });
      expect(dry.ran).toBe(false);
    } finally {
      delete process.env.JOBRIGHT_MARK_APPLIED_ENABLED;
      resetConfigCache();
    }
    expect(pendingMarkAppliedIds(db)).toEqual(["abababab01"]);
  });
});
