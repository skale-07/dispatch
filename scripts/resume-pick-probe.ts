#!/usr/bin/env node
import { closeDatabase, openDatabase } from "../src/storage/db/client.js";
import { resumeForApplication, resumeVariantForRole } from "../src/candidate/applicationEducation.js";

/**
 * Which resume the engine would attach, per role (operator 2026-09-17:
 * "ensure youre using the right resume for the job as well"). Read-only:
 * it asks the same two functions the fill and the Gmail tail ask, for the
 * roles currently in the queue, so a mis-routed resume is visible BEFORE
 * a submit rather than after.
 *
 *   npx tsx scripts/resume-pick-probe.ts [--all]
 */

const ROLE_SAMPLES = [
  "Machine Learning Intern",
  "Data Science Intern",
  "AI Solutions Engineering Undergraduate Intern",
  "Applied Scientist Intern",
  "Software Engineer Intern",
  "Full Stack Software Engineering Intern",
  "Platform Development (Systems Engineering) Intern",
  "Forward Deployed Engineer (New Grad)",
];

const db = openDatabase();
try {
  console.log("=== role → resume variant (the rule both paths share)");
  for (const role of ROLE_SAMPLES) {
    console.log(`  ${resumeVariantForRole(role).padEnd(8)} ${role}`);
  }

  const states = process.argv.includes("--all")
    ? "'QUEUED','READY_TO_SUBMIT','NATIVE_AUTOFILL_RUNNING','FIELD_VERIFICATION','APPLICATION_OPENING','COMPLETED','SUBMITTED'"
    : "'QUEUED','READY_TO_SUBMIT','NATIVE_AUTOFILL_RUNNING','FIELD_VERIFICATION','APPLICATION_OPENING'";
  const rows = db
    .prepare(
      `SELECT a.id, a.state, j.company, j.role
       FROM applications a LEFT JOIN jobs j ON j.id = a.job_id
       WHERE a.state IN (${states})
       ORDER BY a.updated_at DESC LIMIT 40`,
    )
    .all() as Array<{ id: string; state: string; company: string | null; role: string | null }>;

  console.log(`\n=== what the engine would attach for ${rows.length} live application(s)`);
  let missing = 0;
  for (const r of rows) {
    const pick = resumeForApplication(db, r.id);
    if (!pick) missing += 1;
    const file = pick ? pick.path.split(/[\\/]/).pop() : "(default — no role match)";
    console.log(
      `  ${r.id.slice(0, 8)} ${r.state.padEnd(24)} ${String(file).padEnd(18)} ${(r.company ?? "?").slice(0, 20).padEnd(21)} ${(r.role ?? "").slice(0, 44)}`,
    );
  }
  if (missing > 0) {
    console.log(`\n${missing} application(s) fall back to the configured default resume (no policy match).`);
  }
} finally {
  closeDatabase(db);
}
