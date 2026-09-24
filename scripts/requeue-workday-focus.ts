#!/usr/bin/env node
import { closeDatabase, openDatabase } from "../src/storage/db/client.js";
import { listOpenReviewItems } from "../src/queue/reviewItems.js";
import { requeueAmbiguousField } from "../src/queue/reviewResolvers.js";
import { getApplication, transitionApplication } from "../src/queue/stateMachine.js";

/**
 * Put PARKED applications of one ATS back in play (operator directive
 * 2026-09-16: "focus on workday jobs for now").
 *
 *   npx tsx scripts/requeue-workday-focus.ts [--ats workday] [--max-age-h 24] [--apply]
 *
 * Dry run by default: it prints exactly what it would do. With --apply it
 * walks each AMBIGUOUS_FIELD row of that ATS whose application is younger
 * than --max-age-h through the SAME path the console uses —
 * requeueAmbiguousField (resolves the item, clears the pick stamp and the
 * triage park, transitions to FIELD_VERIFICATION) — and then, as the Intel
 * requeue did on 2026-09-15, transitions to NATIVE_AUTOFILL_RUNNING so the
 * next cycle re-FILLS the form instead of only re-verifying a form that is
 * no longer on screen.
 *
 * Age is read from the application row, never reset, so the operator's
 * 24h posting policy is respected rather than side-stepped: an older park
 * is listed and left alone. Every write goes through the state machine.
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

const ATS = (arg("--ats") ?? "workday").toLowerCase();
const MAX_AGE_H = Number(arg("--max-age-h") ?? 24);
const APPLY = process.argv.includes("--apply");

type Row = {
  id: string;
  state: string;
  created_at: string;
  company: string | null;
  role: string | null;
  url: string | null;
  source_ats: string | null;
};

const db = openDatabase();
try {
  const rows = db
    .prepare(
      `SELECT a.id, a.state, a.created_at, j.company, j.role,
              j.normalized_application_url AS url, j.source_ats
       FROM applications a LEFT JOIN jobs j ON j.id = a.job_id
       WHERE a.state = 'AMBIGUOUS_FIELD'
       ORDER BY a.created_at DESC`,
    )
    .all() as Row[];

  const fillRunAts = new Map<string, string>();
  for (const r of db.prepare(`SELECT application_id, ats FROM fill_runs WHERE ats IS NOT NULL`).all() as Array<{
    application_id: string;
    ats: string;
  }>) {
    fillRunAts.set(r.application_id, r.ats.toLowerCase());
  }

  const isAts = (r: Row): boolean =>
    (r.source_ats ?? "").toLowerCase() === ATS ||
    fillRunAts.get(r.id) === ATS ||
    (ATS === "workday" && /myworkdayjobs|myworkdaysite/i.test(r.url ?? ""));

  const now = Date.now();
  const open = listOpenReviewItems(db);
  const report: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    if (!isAts(row)) continue;
    const ageH = (now - Date.parse(row.created_at)) / 3_600_000;
    const item = open.find((i) => i.application_id === row.id && i.kind === "AMBIGUOUS_FIELD");
    const entry: Record<string, unknown> = {
      id: row.id.slice(0, 8),
      company: row.company,
      role: (row.role ?? "").slice(0, 44),
      age_h: Number(ageH.toFixed(1)),
    };
    if (ageH > MAX_AGE_H) {
      report.push({ ...entry, action: "left alone", why: `older than ${MAX_AGE_H}h (posting-age policy)` });
      continue;
    }
    if (!item) {
      report.push({ ...entry, action: "left alone", why: "no open AMBIGUOUS_FIELD review item to resolve" });
      continue;
    }
    if (!APPLY) {
      report.push({ ...entry, action: "would requeue", via: item.id.slice(0, 8) });
      continue;
    }
    try {
      requeueAmbiguousField(db, {
        reviewItemId: item.id,
        note: `operator directive 2026-09-16: focus on ${ATS} jobs`,
      });
      const after = getApplication(db, row.id);
      if (after?.state === "FIELD_VERIFICATION") {
        transitionApplication(db, {
          applicationId: row.id,
          nextState: "NATIVE_AUTOFILL_RUNNING",
          reason: `operator requeue (${ATS} focus): re-fill, not re-verify`,
        });
      }
      report.push({ ...entry, action: "requeued", state: getApplication(db, row.id)?.state ?? "?" });
    } catch (err) {
      report.push({ ...entry, action: "failed", error: err instanceof Error ? err.message.slice(0, 160) : String(err) });
    }
  }

  console.log(
    JSON.stringify(
      {
        ats: ATS,
        max_age_h: MAX_AGE_H,
        applied: APPLY,
        considered: report.length,
        requeued: report.filter((r) => r.action === "requeued").length,
        report,
      },
      null,
      2,
    ),
  );
} finally {
  closeDatabase(db);
}
