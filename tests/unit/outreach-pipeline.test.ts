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
import { createApplication, getApplication } from "../../src/queue/stateMachine.js";
import { listContacts, upsertContact } from "../../src/contacts/repository.js";
import { upsertJobByFingerprint } from "../../src/jobs/repository.js";
import {
  OUTREACH_DEDUPE_WINDOW_DAYS,
  excludeFromAutomation,
  filterAlreadyContacted,
  persistJobIdentityFromSnapshot,
  runOutreachPipeline,
  runPostSubmitGmail,
} from "../../src/outreach/outreachPipeline.js";
import { enqueueJobRightJobs } from "../../src/jobright/enqueueJobs.js";
import type { InsiderTriageReport } from "../../src/contacts/insiderTriage.js";
import {
  OUTREACH_PROMPT_VERSION,
  type EmailGenerationResult,
} from "../../src/contacts/emailGenerate.js";
import type { GmailDraftResult } from "../../src/outreach/gmailDrafts.js";
import type { EmailLlmClient } from "../../src/contacts/emailLlm.js";
import { resetConfigCache } from "../../src/config/index.js";

const JOB_ID = "6a76229767a1ad0bc53c8e9f";

const emptyTriage = (overrides?: Partial<InsiderTriageReport>): InsiderTriageReport => ({
  emails: [],
  contacts: [],
  people_checked: 0,
  found: 0,
  not_found: 0,
  skipped_reason: "no Insider Connection people in the school/beyond panels — triage skipped",
  per_person: [],
  notes: [],
  registry: "test",
  ...overrides,
});

function stubClient(): EmailLlmClient {
  return { generateJson: async () => ({ text: "{}", model: "stub" }) };
}

/** What a real enrich does: the page read gives the job its identity. */
const enrichToAcme = async ({ db: d, applicationId }: { db: Db; applicationId: string }): Promise<void> => {
  persistJobIdentityFromSnapshot(d, applicationId, { company: "Acme", role: "Software Intern", location: null, description_text: "Build software" });
};

// #214 (operator 2026-09-09): 7 Verkada submits × the same 4 insiders = 28
// drafts to 4 people. One person, one email per window, across applications.
describe("filterAlreadyContacted (UNIT_CONFIRMED)", () => {
  let dbPath: string;
  let db: Db;
  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `jaa-or-dedupe-${randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = dbPath;
    resetConfigCache();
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

  it("skips a recipient already drafted for another application; keeps new people and the app's own prior draft", () => {
    const job = upsertJobByFingerprint(db, { company: "Verkada", role: "Backend Intern", applicationUrl: "https://job-boards.greenhouse.io/verkada/jobs/1" });
    const job2 = upsertJobByFingerprint(db, { company: "Verkada", role: "Mobile Intern", applicationUrl: "https://job-boards.greenhouse.io/verkada/jobs/2" });
    const appA = createApplication(db, { jobId: job.id }).id;
    const appB = createApplication(db, { jobId: job2.id }).id;
    const shared = "Pavan.Walvekar@verkada.com";
    const aShared = upsertContact(db, { applicationId: appA, name: "Pavan", email: shared, sourceCategory: "school" });
    const bShared = upsertContact(db, { applicationId: appB, name: "Pavan", email: shared.toLowerCase(), sourceCategory: "school" });
    const bNew = upsertContact(db, { applicationId: appB, name: "Chen", email: "chen.cao@verkada.com", sourceCategory: "beyond" });
    const bNoEmail = upsertContact(db, { applicationId: appB, name: "Tia", email: null, sourceCategory: "school" });
    // App A already drafted to Pavan yesterday.
    db.prepare(
      `INSERT INTO gmail_drafts (id, application_id, contact_id, recipient_email, subject, status, verified, created_at, metadata_json)
       VALUES (?, ?, ?, ?, 's', 'DRAFTED', 0, ?, '{}')`,
    ).run(randomUUID(), appA, aShared.id, shared, new Date(Date.now() - 86_400_000).toISOString());

    const r = filterAlreadyContacted(db, listContacts(db, appB), appB);
    expect(r.kept.map((c) => c.id).sort()).toEqual([bNew.id, bNoEmail.id].sort());
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]!.contact.id).toBe(bShared.id);
    expect(r.skipped[0]!.priorApplicationId).toBe(appA);
    // The app that drafted first keeps its own contact (re-runs are idempotent upstream).
    expect(filterAlreadyContacted(db, listContacts(db, appA), appA).skipped).toEqual([]);
    // Outside the window the person is contactable again.
    const later = new Date(Date.now() + (OUTREACH_DEDUPE_WINDOW_DAYS + 1) * 86_400_000);
    expect(filterAlreadyContacted(db, listContacts(db, appB), appB, later).skipped).toEqual([]);
  });
});

describe("runOutreachPipeline (UNIT_CONFIRMED)", () => {
  let dbPath: string;
  let db: Db;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `jaa-or-${randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = dbPath;
    resetConfigCache();
    db = openDatabase(dbPath);
    migrate(db);
  });

  afterEach(() => {
    closeDatabase(db);
    delete process.env.DATABASE_PATH;
    resetConfigCache();
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  it("refuses an empty ref list before enqueue", async () => {
    await expect(
      runOutreachPipeline({ db, refs: [], deps: { enqueue: () => {
        throw new Error("enqueue must not run");
      } } }),
    ).rejects.toThrow(/at least one JobRight/);
  });

  it("requires a verified submission before the Gmail tail touches any service", async () => {
    const appId = enqueueJobRightJobs(db, [JOB_ID]).applications[0]!.application_id!;
    const result = await runPostSubmitGmail({ db, applicationId: appId, deps: {
      enqueue: () => { throw new Error("must not enqueue"); },
      enrichJob: async () => { throw new Error("must not enrich"); },
    } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/verified submission/);
  });

  it("runs Gmail for a COMPLETED application without re-enqueueing or changing its identity", async () => {
    const appId = enqueueJobRightJobs(db, [JOB_ID]).applications[0]!.application_id!;
    persistJobIdentityFromSnapshot(db, appId, { company: "Acme", role: "Software Intern", location: null, description_text: "Build software" });
    db.prepare("UPDATE applications SET state = 'COMPLETED' WHERE id = ?").run(appId);
    db.prepare("INSERT INTO submissions (id, application_id, submission_attempt_number, status, submitted, receipt_json) VALUES (?, ?, 1, 'VERIFIED', 1, '{}')").run(randomUUID(), appId);
    const result = await runPostSubmitGmail({ db, applicationId: appId, deps: {
      enqueue: () => { throw new Error("must not enqueue"); },
      enrichJob: async () => {}, triage: async () => emptyTriage(),
      makeClient: () => { throw new Error("no contacts needs no LLM"); },
    } });
    expect(result.ok).toBe(true);
    expect(result.drafted).toBe(0);
    expect(getApplication(db, appId)?.state).toBe("COMPLETED");
    expect(JSON.parse(getApplication(db, appId)!.versions_json)).not.toHaveProperty("automation_excluded");
    expect(db.prepare("SELECT company, role FROM jobs WHERE id = ?").get(getApplication(db, appId)!.job_id)).toEqual({ company: "Acme", role: "Software Intern" });
    expect((db.prepare("SELECT count(*) n FROM applications").get() as { n: number }).n).toBe(1);
  });

  // Live 2026-11-21 (NVIDIA 6affd535): the detail read missed the chips,
  // the job kept "Unknown company (manual enqueue)", and seven drafts named
  // the placeholder. With no identity after enrich the run stops before
  // triage, the model, or Gmail, and says why.
  it("stops before triage when the job identity is still the enqueue placeholder after enrich", async () => {
    let triaged = 0;
    const report = await runOutreachPipeline({
      db,
      refs: [JOB_ID],
      headless: true,
      deps: {
        enrichJob: async () => {}, // the page read found nothing
        triage: async () => { triaged += 1; return emptyTriage(); },
        makeClient: () => { throw new Error("no LLM for a nameless job"); },
        generate: async () => { throw new Error("must not generate"); },
        createDraft: async () => { throw new Error("must not draft"); },
      },
    });
    const job = report.jobs[0]!;
    expect(job.ok).toBe(false);
    expect(job.error).toMatch(/job identity unresolved/);
    expect(triaged).toBe(0);
    expect(job.generated).toBe(0);
    expect(job.drafted).toBe(0);
    expect(getApplication(db, job.application_id!)?.state).toBe("QUEUED");
  });

  it("fails loud when every ref is unparseable", async () => {
    await expect(
      runOutreachPipeline({ db, refs: ["not-a-job", "also-bad"] }),
    ).rejects.toThrow(/no JobRight jobs enqueued/);
  });

  it("enqueues, excludes from auto-apply, generates and drafts without leaving QUEUED", async () => {
    const generated: string[] = [];
    const drafted: string[] = [];
    const rolesAtResumePick: string[] = [];
    const report = await runOutreachPipeline({
      db,
      refs: [JOB_ID],
      headless: true,
      deps: {
        // The policy resume is picked by role, so it must run after enrich.
        ensureResume: (d, applicationId) => {
          rolesAtResumePick.push(
            (d.prepare(`SELECT j.role FROM jobs j JOIN applications a ON a.job_id = j.id WHERE a.id = ?`).get(applicationId) as { role: string }).role,
          );
          return "no_default";
        },
        enrichJob: async ({ db: d, applicationId }) => {
          persistJobIdentityFromSnapshot(d, applicationId, {
            company: "Acme Robotics",
            role: "SWE Intern",
            location: "NYC",
            description_text: "Build robots.",
          });
        },
        triage: async ({ db: d, applicationId }) => {
          upsertContact(d, {
            applicationId,
            email: "alex@acme.test",
            name: null,
            sourceCategory: "email",
          });
          return emptyTriage({
            emails: ["alex@acme.test"],
            contacts: [{ name: null, email: "alex@acme.test" }],
            people_checked: 1,
            found: 1,
            skipped_reason: null,
          });
        },
        makeClient: stubClient,
        generate: async ({ db: d, applicationId, contactId }) => {
          generated.push(contactId);
          d.prepare(
            `INSERT INTO email_generations (
               id, application_id, contact_id, prompt_version, model, subject,
               body_text, body_html, payload_json, validation_status, created_at
             ) VALUES (?, ?, ?, ?, 'stub', 'Subj',
                       'Hi there,\nbody', NULL, '{}', 'VALIDATED', ?)`,
          ).run(
            randomUUID(),
            applicationId,
            contactId,
            OUTREACH_PROMPT_VERSION,
            new Date().toISOString(),
          );
          const row: EmailGenerationResult = {
            email_generation_id: randomUUID(),
            contact_id: contactId,
            validation_status: "VALIDATED",
            subject: "Hopkins sophomore interested in Acme Robotics SWE Intern",
            body_text: "Hi there,\n\nbody that is long enough to pass.",
            model: "stub",
            violations: [],
            review_item_id: null,
            application_state: "QUEUED",
          };
          return row;
        },
        createDraft: async ({ contactId }) => {
          drafted.push(contactId);
          const row: GmailDraftResult = {
            gmail_draft_id: randomUUID(),
            recipient_email: "alex@acme.test",
            subject: "subj",
            status: "DRAFTED",
            verified: true,
            notes: [],
          };
          return row;
        },
      },
    });

    expect(report.jobs).toHaveLength(1);
    const job = report.jobs[0]!;
    expect(job.ok).toBe(true);
    expect(rolesAtResumePick).toEqual(["SWE Intern"]);
    expect(job.notes.join(" ")).toMatch(/resume for drafts: none found — pass --resume/);
    expect(job.emails_found).toBe(1);
    expect(job.generated).toBe(1);
    expect(job.drafted).toBe(1);
    expect(generated).toHaveLength(1);
    expect(drafted).toHaveLength(1);
    expect(job.state).toBe("QUEUED");
    expect(getApplication(db, job.application_id!)?.state).toBe("QUEUED");

    const versions = JSON.parse(
      (
        db
          .prepare(`SELECT versions_json FROM applications WHERE id = ?`)
          .get(job.application_id) as { versions_json: string }
      ).versions_json,
    ) as { automation_excluded?: boolean };
    expect(versions.automation_excluded).toBe(true);

    const stored = db
      .prepare(
        `SELECT company, role FROM jobs j JOIN applications a ON a.job_id = j.id WHERE a.id = ?`,
      )
      .get(job.application_id) as { company: string; role: string };
    expect(stored.company).toBe("Acme Robotics");
    expect(stored.role).toBe("SWE Intern");
  });

  it("writes a VALIDATED generation so the draft step runs, and continues past a bad second ref", async () => {
    const drafted: string[] = [];
    const report = await runOutreachPipeline({
      db,
      refs: [JOB_ID, "not-a-job"],
      deps: {
        ensureResume: () => "no_default",
        enrichJob: enrichToAcme,
        triage: async ({ db: d, applicationId }) => {
          const c = upsertContact(d, {
            applicationId,
            email: "pat@acme.test",
            name: "Pat Lee",
            sourceCategory: "school",
          });
          d.prepare(
            `INSERT INTO email_generations (
               id, application_id, contact_id, prompt_version, model, subject,
               body_text, body_html, payload_json, validation_status, created_at
             ) VALUES (?, ?, ?, ?, 'stub', 'Subj',
                       'Hi Pat,\nbody', NULL, '{}', 'VALIDATED', ?)`,
          ).run(
            randomUUID(),
            applicationId,
            c.id,
            OUTREACH_PROMPT_VERSION,
            new Date().toISOString(),
          );
          return emptyTriage({
            emails: ["pat@acme.test"],
            contacts: [{ name: "Pat Lee", email: "pat@acme.test" }],
            people_checked: 1,
            found: 1,
            skipped_reason: null,
          });
        },
        makeClient: stubClient,
        generate: async ({ contactId }) => ({
          email_generation_id: randomUUID(),
          contact_id: contactId,
          validation_status: "VALIDATED",
          subject: "s",
          body_text: "b",
          model: "stub",
          violations: [],
          review_item_id: null,
          application_state: "QUEUED",
        }),
        createDraft: async ({ contactId }) => {
          drafted.push(contactId);
          return {
            gmail_draft_id: randomUUID(),
            recipient_email: "pat@acme.test",
            subject: "s",
            status: "DRAFTED" as const,
            verified: true,
            notes: [],
          };
        },
      },
    });
    expect(report.jobs).toHaveLength(2);
    expect(report.jobs[0]!.ok).toBe(true);
    expect(report.jobs[0]!.drafted).toBe(1);
    expect(report.jobs[1]!.ok).toBe(false);
    expect(report.jobs[1]!.error).toMatch(/Malformed jobright job id|Not a JobRight/);
    expect(drafted).toHaveLength(1);
  });

  it("--resume registers the file the operator submitted; the post-submit tail never touches materials", async () => {
    const registered: Array<{ applicationId: string; filePath: string }> = [];
    const noDrafts = {
      enrichJob: enrichToAcme,
      triage: async () => emptyTriage(),
      makeClient: stubClient,
      registerResume: (i: { applicationId: string; filePath: string }) => {
        registered.push({ applicationId: i.applicationId, filePath: i.filePath });
        return { sha256: "ab".repeat(32) };
      },
      ensureResume: () => {
        throw new Error("policy pick must not run when --resume names the file");
      },
    };
    const report = await runOutreachPipeline({
      db,
      refs: [JOB_ID],
      resumePath: "private/candidate/resumes/general_2028.pdf",
      deps: noDrafts,
    });
    const job = report.jobs[0]!;
    expect(job.ok).toBe(true);
    expect(registered).toEqual([{ applicationId: job.application_id, filePath: "private/candidate/resumes/general_2028.pdf" }]);
    expect(job.notes.join(" ")).toMatch(/resume for drafts: general_2028\.pdf \(--resume, sha abababab\)/);

    // A verified submission already has the resume it submitted: no registration, no policy pick.
    const appId = job.application_id!;
    db.prepare("UPDATE applications SET state = 'COMPLETED' WHERE id = ?").run(appId);
    db.prepare("INSERT INTO submissions (id, application_id, submission_attempt_number, status, submitted, receipt_json) VALUES (?, ?, 1, 'VERIFIED', 1, '{}')").run(randomUUID(), appId);
    registered.length = 0;
    const tail = await runPostSubmitGmail({ db, applicationId: appId, deps: noDrafts });
    expect(tail.ok).toBe(true);
    expect(registered).toEqual([]);
    expect(tail.notes.join(" ")).not.toMatch(/resume for drafts/);
  });

  it("a resume already registered is kept, not replaced by the policy pick", async () => {
    const report = await runOutreachPipeline({
      db,
      refs: [JOB_ID],
      deps: {
        enrichJob: async ({ db: d, applicationId }) => {
          await enrichToAcme({ db: d, applicationId });
          d.prepare(
            `INSERT INTO materials (id, application_id, kind, path, sha256, size_bytes, verified, metadata_json, created_at)
             VALUES (?, ?, 'resume', 'x.pdf', ?, 1, 1, '{}', ?)`,
          ).run(randomUUID(), applicationId, "cd".repeat(32), new Date().toISOString());
        },
        triage: async () => emptyTriage(),
        makeClient: stubClient,
        ensureResume: () => {
          throw new Error("must not re-pick over a registered resume");
        },
      },
    });
    expect(report.jobs[0]!.notes.join(" ")).toMatch(/resume for drafts: already registered \(sha cdcdcdcd\)/);
  });

  it("records a per-job error and keeps going when enrich throws", async () => {
    const report = await runOutreachPipeline({
      db,
      refs: [JOB_ID],
      deps: {
        // The pipeline builds its LLM client eagerly (a keyless run must
        // refuse loudly before touching any job) — so even this
        // enrich-only test has to stub it, or the gate needs a real key.
        makeClient: stubClient,
        enrichJob: async () => {
          throw new Error("AUTH_REQUIRED: JobRight session expired");
        },
        triage: async () => {
          throw new Error("triage must not run");
        },
      },
    });
    expect(report.jobs).toHaveLength(1);
    expect(report.jobs[0]!.ok).toBe(false);
    expect(report.jobs[0]!.error).toMatch(/AUTH_REQUIRED/);
    expect(report.jobs[0]!.state).toBe("QUEUED");
  });
});

describe("persistJobIdentityFromSnapshot + excludeFromAutomation (UNIT_CONFIRMED)", () => {
  let dbPath: string;
  let db: Db;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `jaa-or-id-${randomUUID()}.sqlite`);
    db = openDatabase(dbPath);
    migrate(db);
  });

  afterEach(() => {
    closeDatabase(db);
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  it("overwrites the manual-enqueue placeholder company/role", () => {
    const enq = enqueueJobRightJobs(db, [JOB_ID]);
    const appId = enq.applications[0]!.application_id!;
    expect(
      persistJobIdentityFromSnapshot(db, appId, {
        company: "Jump Trading",
        role: "Quant Intern",
        location: null,
        description_text: "Trade things.",
      }),
    ).toBe(true);
    const row = db
      .prepare(
        `SELECT company, role, description_text FROM jobs j
         JOIN applications a ON a.job_id = j.id WHERE a.id = ?`,
      )
      .get(appId) as { company: string; role: string; description_text: string };
    expect(row.company).toBe("Jump Trading");
    expect(row.role).toBe("Quant Intern");
    expect(row.description_text).toBe("Trade things.");
  });

  it("excludeFromAutomation sets the versions_json flag", () => {
    const enq = enqueueJobRightJobs(db, [JOB_ID]);
    const appId = enq.applications[0]!.application_id!;
    excludeFromAutomation(db, appId);
    excludeFromAutomation(db, appId);
    const versions = JSON.parse(
      (
        db
          .prepare(`SELECT versions_json FROM applications WHERE id = ?`)
          .get(appId) as { versions_json: string }
      ).versions_json,
    ) as { automation_excluded: boolean; manual_enqueue?: boolean };
    expect(versions.automation_excluded).toBe(true);
    expect(versions.manual_enqueue).toBe(true);
  });
});

describe("the draft step opens a GMAIL session (live 2026-10-04: 5 of 5 drafts failed on a JobRight check)", () => {
  it("checks for the inbox, not for a JobRight sign-in in the Gmail window", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "src/outreach/gmailDrafts.ts"), "utf8");
    const at = src.indexOf("const target = await resolveGmailCdpUrl();");
    expect(at).toBeGreaterThan(0);
    const session = src.slice(at, src.indexOf("await session.open();", at));
    expect(session).toContain('service: "gmail",');
    expect(session).not.toContain('service: "jobright"');
    const rewrite = fs.readFileSync(path.join(process.cwd(), "src/outreach/rewriteDraftsCli.ts"), "utf8");
    expect(rewrite).toContain('service: "gmail",');
    expect(rewrite).not.toContain('service: "jobright"');
  });
});
