import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  migrate,
  openDatabase,
  type Db,
} from "../../src/storage/db/client.js";
import { createApplication } from "../../src/queue/stateMachine.js";
import { upsertJobByFingerprint } from "../../src/jobs/repository.js";
import {
  ensureResumeForApplication,
  getRegisteredResume,
  postingPlainText,
  registerResumeMaterial,
  reselectResumeForPosting,
} from "../../src/jobright/materialsRegister.js";
import { resetConfigCache } from "../../src/config/index.js";

const REAL_PDF = path.join(
  process.cwd(),
  "tests",
  "fixtures",
  "ats",
  "greenhouse",
  "sample-resume.pdf",
);

describe("default resume auto-attach (UNIT_CONFIRMED)", () => {
  let tmpDir: string;
  let db: Db;
  let appId: string;

  beforeEach(() => {
    resetConfigCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jaa-defres-"));
    // #228 gave the resume choice a role-matched family, read from the
    // OPERATOR'S private/candidate/application-education-policy.json. These
    // unit tests pin the DEFAULT_RESUME_PATH contract, so they must not see
    // that file: on a machine that has one, `resumeForApplication` returns a
    // real resume and both "no_default" and "already" become "attached"
    // (which is exactly how this file was left failing). An empty
    // PRIVATE_DIR makes the assertions machine-independent again.
    process.env.PRIVATE_DIR = path.join(tmpDir, "private");
    fs.mkdirSync(process.env.PRIVATE_DIR, { recursive: true });
    process.env.DATABASE_PATH = path.join(tmpDir, "app.sqlite");
    db = openDatabase(process.env.DATABASE_PATH);
    migrate(db);
    const job = upsertJobByFingerprint(db, {
      jobrightJobId: `jr-${randomUUID().slice(0, 8)}`,
      applicationUrl: `https://boards.greenhouse.io/acme/jobs/${Math.floor(Math.random() * 1e6)}`,
      company: "Acme",
      role: "SWE",
    });
    appId = createApplication(db, { jobId: job.id }).id;
  });

  afterEach(() => {
    closeDatabase(db);
    delete process.env.DATABASE_PATH;
    delete process.env.DEFAULT_RESUME_PATH;
    delete process.env.PRIVATE_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    resetConfigCache();
  });

  it("no_default when the file is absent; leaves the app without a resume", () => {
    process.env.DEFAULT_RESUME_PATH = path.join(tmpDir, "missing.pdf");
    resetConfigCache();
    expect(ensureResumeForApplication(db, appId)).toBe("no_default");
    expect(getRegisteredResume(db, appId)).toBeNull();
  });

  it("attaches the default (label 'default') when the file exists", () => {
    const defaultPath = path.join(tmpDir, "default.pdf");
    fs.copyFileSync(REAL_PDF, defaultPath);
    process.env.DEFAULT_RESUME_PATH = defaultPath;
    resetConfigCache();

    expect(ensureResumeForApplication(db, appId)).toBe("attached");
    const resume = getRegisteredResume(db, appId);
    expect(resume).not.toBeNull();
    // A second call is a no-op (already registered).
    expect(ensureResumeForApplication(db, appId)).toBe("already");
  });

  it("re-attaches when the registered file is gone from disk (live Northrop Workday 2026-11-06)", () => {
    const stale = path.join(tmpDir, "other-machine.pdf");
    fs.copyFileSync(REAL_PDF, stale);
    registerResumeMaterial({ db, applicationId: appId, filePath: stale, label: "swe" });
    const before = getRegisteredResume(db, appId)!;
    // The materials store copies the bytes under artifacts/; drop that
    // copy as if the row had come from another machine's database.
    fs.rmSync(before.path, { force: true });
    expect(fs.existsSync(before.path)).toBe(false);
    const defaultPath = path.join(tmpDir, "default.pdf");
    fs.copyFileSync(REAL_PDF, defaultPath);
    process.env.DEFAULT_RESUME_PATH = defaultPath;
    resetConfigCache();

    expect(ensureResumeForApplication(db, appId)).toBe("attached");
    const after = getRegisteredResume(db, appId)!;
    expect(fs.existsSync(after.path)).toBe(true);
    // And once the file is there, nothing is re-registered again.
    expect(ensureResumeForApplication(db, appId)).toBe("already");
  });

  it("re-selects the 2028 resume from the live posting text when the stored description was empty (operator 2026-11-17)", () => {
    // The operator's early-graduation policy, in this test's private dir.
    const early = path.join(tmpDir, "resume-2028.pdf");
    fs.copyFileSync(REAL_PDF, early);
    const candidateDir = path.join(process.env.PRIVATE_DIR!, "candidate");
    fs.mkdirSync(candidateDir, { recursive: true });
    fs.writeFileSync(
      path.join(candidateDir, "application-education-policy.json"),
      JSON.stringify({
        version: 1,
        graduation_year: 2028,
        graduation_month: "May",
        academic_standing: "Sophomore",
        statement: "I am a sophomore graduating early in May 2028.",
        resumes: { general: early, ds_ai: early },
      }),
    );
    const defaultPath = path.join(tmpDir, "default.pdf");
    fs.copyFileSync(REAL_PDF, defaultPath);
    process.env.DEFAULT_RESUME_PATH = defaultPath;
    resetConfigCache();
    // Materials stage: the job has no description, so the baseline goes on.
    expect(ensureResumeForApplication(db, appId)).toBe("attached");
    const before = getRegisteredResume(db, appId)!;
    // The live posting page names the requirement.
    const html = `<html><body><h1>SWE Intern</h1><p>Build the data platform with a small team in Baltimore this summer.</p><script>var x="Graduate by 2029";</script><ul><li>Must graduate by May 2028.</li></ul></body></html>`;
    expect(postingPlainText(html)).toContain("Must graduate by May 2028.");
    expect(postingPlainText(html)).not.toContain("var x");
    const pick = reselectResumeForPosting(db, appId, postingPlainText(html), before.path);
    expect(pick.changed).toBe(true);
    expect(pick.note).toMatch(/early graduation 2028/);
    const meta = db.prepare(`SELECT metadata_json FROM materials WHERE application_id = ? AND kind = 'resume'`).get(appId) as { metadata_json: string };
    expect(JSON.parse(meta.metadata_json).original_path).toBe(path.resolve(early));
    // Idempotent: the stored description now carries the text, nothing changes again.
    expect(reselectResumeForPosting(db, appId, postingPlainText(html), pick.path).changed).toBe(false);
  });

  it("is a no-op when a resume is already registered (never overwrites)", () => {
    registerResumeMaterial({ db, applicationId: appId, filePath: REAL_PDF, label: "swe" });
    const before = getRegisteredResume(db, appId)!;
    // Even with a different default configured, an existing resume wins.
    const defaultPath = path.join(tmpDir, "default.pdf");
    fs.copyFileSync(REAL_PDF, defaultPath);
    process.env.DEFAULT_RESUME_PATH = defaultPath;
    resetConfigCache();

    expect(ensureResumeForApplication(db, appId)).toBe("already");
    expect(getRegisteredResume(db, appId)!.path).toBe(before.path);
  });
});
