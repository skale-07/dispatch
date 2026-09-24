#!/usr/bin/env node
import { getConfig } from "../src/config/index.js";
import { focusedAtsTier } from "../src/automation/worker.js";
import { listOpenReviewItems, isAdvisoryReviewItem } from "../src/queue/reviewItems.js";
import { inRePickCooldown, lastPickedAtOf } from "../src/queue/rePickCooldown.js";
import { closeDatabase, openDatabase } from "../src/storage/db/client.js";

/**
 * Why did the picker not hand out a focused-ATS row? Read-only: it replays
 * the same eligibility tests pickNextApplication applies and names the
 * first reason each focused row was skipped. No writes, no browser.
 */

const db = openDatabase();
try {
  const cfg = getConfig();
  console.log("ATS_FOCUS =", JSON.stringify(cfg.atsFocus));
  const now = new Date();
  const open = listOpenReviewItems(db);
  const blocked = new Set(
    open.filter((it) => it.application_id !== null && !isAdvisoryReviewItem(it)).map((it) => it.application_id as string),
  );
  const rows = db
    .prepare(
      `SELECT a.id, a.state, a.versions_json, a.created_at, j.company, j.source_ats,
              j.normalized_application_url AS url,
              (SELECT f.ats FROM fill_runs f
                WHERE f.application_id = a.id AND f.ats IS NOT NULL
                ORDER BY f.created_at DESC LIMIT 1) AS last_fill_ats
       FROM applications a LEFT JOIN jobs j ON j.id = a.job_id
       WHERE a.state IN ('READY_TO_SUBMIT','QUEUED','MATERIALS_GENERATING','RESUME_DOWNLOADED',
         'APPLICATION_OPENING','ATS_DETECTION','APPLICATION_INSPECTION','NATIVE_AUTOFILL_RUNNING',
         'JOBRIGHT_AUTOFILL_RUNNING','JOBRIGHT_AUTOFILL_VERIFICATION','FORM_RESETTING','FIELD_VERIFICATION')
       ORDER BY a.created_at DESC`,
    )
    .all() as Array<{
    id: string;
    state: string;
    versions_json: string;
    created_at: string;
    company: string | null;
    source_ats: string | null;
    url: string | null;
    last_fill_ats: string | null;
  }>;

  let focusedRows = 0;
  let eligible = 0;
  for (const row of rows) {
    if (focusedAtsTier(row, cfg.atsFocus) >= 0) continue;
    focusedRows += 1;
    const reasons: string[] = [];
    if (blocked.has(row.id)) {
      reasons.push(
        "blocked by review: " +
          open
            .filter((i) => i.application_id === row.id && !isAdvisoryReviewItem(i))
            .map((i) => `${i.kind}:${i.title.slice(0, 40)}`)
            .join(" | "),
      );
    }
    if (inRePickCooldown(row.state, lastPickedAtOf(row.versions_json), now)) {
      reasons.push(`re-pick cooldown until 45m after ${lastPickedAtOf(row.versions_json) ?? "?"}`);
    }
    try {
      const v = JSON.parse(row.versions_json) as { automation_excluded?: unknown };
      if (v.automation_excluded === true) reasons.push("automation_excluded");
    } catch {
      /* unreadable versions_json is not a block */
    }
    if (reasons.length === 0) eligible += 1;
    console.log(
      `${row.id.slice(0, 8)} ${row.state.padEnd(24)} ${(row.company ?? "?").slice(0, 22).padEnd(23)} ${
        reasons.length === 0 ? "ELIGIBLE — would be picked" : reasons.join(" ; ")
      }`,
    );
  }
  console.log(`\nfocused rows: ${focusedRows}, eligible now: ${eligible}`);
} finally {
  closeDatabase(db);
}
