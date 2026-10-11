import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetConfigCache } from "../../src/config/index.js";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";
import { judgeApplyLinkAgainstAllowlist } from "../../src/jobright/discoveryAllowlist.js";
import { runJobRightDiscovery } from "../../src/jobright/discoveryRun.js";
import { parseAtsAllowlist } from "../../src/ats/shared/atsAllowlist.js";
import { applySafeFillEnv } from "../helpers/fillEnvIsolation.js";

/**
 * The ATS allowlist at discovery (night35, 2026-10-11): three of the first
 * five loop cycles navigated to a company-hosted form and only then refused
 * it as "generic not in this build's ATS allowlist". The detail page the
 * discovery already opens carries the apply link; the verdict is taken
 * there. UNIT_CONFIRMED (pure verdict) + fixture-driven discovery run.
 */
const FOUR = parseAtsAllowlist("greenhouse,lever,ashby,workday");

describe("judgeApplyLinkAgainstAllowlist (UNIT_CONFIRMED)", () => {
  it("a company-hosted careers link is outside the four-family list, by host and family", () => {
    const v = judgeApplyLinkAgainstAllowlist(
      ["https://careers.smud.org/job/Sacramento-Data-&-Analytics-Intern-Year-Round-CA-95817-1899/1435781000/"],
      FOUR,
    );
    expect(v.verdict).toBe("outside");
    if (v.verdict === "outside") {
      expect(v.ats).toBe("generic");
      expect(v.reason).toMatch(/careers\.smud\.org is generic — not in this build's ATS allowlist \(Greenhouse, Lever, Ashby and Workday\)/);
    }
  });

  it("an allowlisted vendor link is allowed, and wins over a careers-site link on the same page", () => {
    expect(
      judgeApplyLinkAgainstAllowlist(["https://jobs.lever.co/palantir/bdcfb29f-4f27-42de-933f-7f83a359b9f0/apply"], FOUR).verdict,
    ).toBe("allowed");
    const mixed = judgeApplyLinkAgainstAllowlist(
      [
        "https://careers.example.com/jobs/123",
        "https://job-boards.greenhouse.io/example/jobs/4567890",
        "https://www.linkedin.com/company/example",
      ],
      FOUR,
    );
    expect(mixed.verdict).toBe("allowed");
    if (mixed.verdict === "allowed") expect(mixed.ats).toBe("greenhouse");
  });

  it("a known vendor the build does not fill is outside; social links alone are unknown; no list allows everything", () => {
    const workable = judgeApplyLinkAgainstAllowlist(["https://apply.workable.com/example/j/ABCDEF1234/"], FOUR);
    expect(workable.verdict).toBe("outside");
    if (workable.verdict === "outside") expect(workable.ats).toBe("workable");
    expect(judgeApplyLinkAgainstAllowlist(["https://www.linkedin.com/company/example", "https://x.com/example"], FOUR).verdict).toBe("unknown");
    expect(judgeApplyLinkAgainstAllowlist([], FOUR).verdict).toBe("unknown");
    expect(judgeApplyLinkAgainstAllowlist(["https://careers.smud.org/job/x/1/"], undefined).verdict).toBe("allowed");
  });
});

describe("discovery filters an outside-allowlist card before it is queued (FIXTURE_CONFIRMED)", () => {
  const feedFixture = path.join(process.cwd(), "tests", "fixtures", "jobright", "job-feed", "dom.sanitized.html");
  let dbPath: string;
  let artifactsDir: string;
  let prevDb: string | undefined;
  let prevArtifacts: string | undefined;
  let prevAllowlist: string | undefined;
  let db: Db;

  beforeEach(() => {
    applySafeFillEnv();
    dbPath = path.join(os.tmpdir(), `jaa-disc-allow-${randomUUID()}.sqlite`);
    artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "jaa-disc-allow-art-"));
    prevDb = process.env.DATABASE_PATH;
    prevArtifacts = process.env.ARTIFACTS_DIR;
    prevAllowlist = process.env.ATS_ALLOWLIST;
    process.env.DATABASE_PATH = dbPath;
    process.env.ARTIFACTS_DIR = artifactsDir;
    resetConfigCache();
    db = openDatabase(dbPath);
    migrate(db);
  });

  afterEach(() => {
    closeDatabase(db);
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevArtifacts === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = prevArtifacts;
    if (prevAllowlist === undefined) delete process.env.ATS_ALLOWLIST;
    else process.env.ATS_ALLOWLIST = prevAllowlist;
    resetConfigCache();
    fs.rmSync(artifactsDir, { recursive: true, force: true });
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  });

  const internFeed = (): string => {
    const file = path.join(os.tmpdir(), `jaa-disc-allow-${randomUUID()}.html`);
    fs.writeFileSync(
      file,
      fs.readFileSync(feedFixture, "utf8").replace(/(index_job-title__[A-Za-z0-9]+[^>]*>)([^<]+)</g, "$1$2 Intern<"),
    );
    return file;
  };

  it("with the four-family list, a card whose apply link is a careers site lands FILTERED_OUT with the check named", async () => {
    process.env.ATS_ALLOWLIST = "greenhouse,lever,ashby,workday";
    resetConfigCache();
    const feed = internFeed();
    try {
      const report = await runJobRightDiscovery({
        feedHtmlPath: feed,
        maxJobs: 1,
        detailReader: async () => "Summer internship for current undergraduate students.",
        applyHrefReader: async () => ["https://careers.smud.org/job/Sacramento-Data-Intern/1435781000/"],
      });
      expect(report.jobs_eligible).toBe(0);
      expect(report.jobs_filtered_out).toBeGreaterThan(0);
      expect((report.notes ?? []).join(" ")).toMatch(/careers\.smud\.org is generic — not in this build's ATS allowlist .* — filtered at discovery/);
      const states = db.prepare("select state, count(*) n from applications group by state").all() as Array<{ state: string; n: number }>;
      expect(states.map((s) => s.state)).toEqual(["FILTERED_OUT"]);
      const elig = JSON.parse(
        fs.readFileSync(
          path.join(artifactsDir, "applications", report.applications[0]!.application_id, "eligibility.json"),
          "utf8",
        ),
      ) as { checks: Array<{ name: string; result: boolean }> };
      expect(elig.checks.some((c) => c.name === "ats_allowlist" && c.result === false)).toBe(true);
    } finally {
      fs.rmSync(feed, { force: true });
    }
  });

  it("without a list, the same card is queued — a checkout is unchanged", async () => {
    delete process.env.ATS_ALLOWLIST;
    resetConfigCache();
    const feed = internFeed();
    try {
      const report = await runJobRightDiscovery({
        feedHtmlPath: feed,
        maxJobs: 1,
        detailReader: async () => "Summer internship for current undergraduate students.",
        applyHrefReader: async () => ["https://careers.smud.org/job/Sacramento-Data-Intern/1435781000/"],
      });
      expect(report.jobs_eligible).toBe(1);
      expect((report.notes ?? []).join(" ")).not.toMatch(/filtered at discovery/);
    } finally {
      fs.rmSync(feed, { force: true });
    }
  });
});
