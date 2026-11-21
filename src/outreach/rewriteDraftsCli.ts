#!/usr/bin/env node
import { closeDatabase, openDatabase, type Db } from "../storage/db/client.js";
import { logger } from "../logging/logger.js";
import { PlaywrightServiceSession } from "../auth/serviceSession.js";
import { makeLlmClient } from "../contacts/emailLlm.js";
import {
  OUTREACH_PROMPT_VERSION,
  generateEmailForContact,
} from "../contacts/emailGenerate.js";
import { rewriteDraftBodyOnGmailPage } from "./gmailDrafts.js";
import { resolveGmailCdpUrl } from "../verification/gmailWebProvider.js";

/**
 * Rewrite the BODY of drafts that already exist, in place (operator
 * 2026-09-18: "you have access to my Gmail draft … just replace the text
 * only in each of them").
 *
 *   npm run outreach:rewrite -- --since 2026-09-16 [--limit N] [--apply]
 *                               [--company "Mercor"] [--email a@b.com]
 *
 * Dry run by default: it prints what it would rewrite and why. With
 * --apply it walks each draft and, for each,
 *   1. makes sure a VALIDATED generation exists under the CURRENT prompt
 *      version (generating one if the draft predates it), and
 *   2. opens that draft in Gmail and replaces only its body.
 *
 * Recipient, subject and the attached resume are never touched, nothing is
 * ever sent, and no draft is deleted. A draft whose subject does not match
 * what we came to rewrite is skipped untouched, as is a subject with more
 * than one matching row.
 *
 * One draft at a time, with a bounded wait each: this drives the
 * operator's real mailbox, and a partial pass that says what it did beats
 * a fast one that leaves a mystery.
 */

type Row = {
  application_id: string;
  contact_id: string;
  recipient_email: string;
  subject: string;
  company: string | null;
  role: string | null;
  created_at: string;
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

function draftsToRewrite(db: Db, since: string, company?: string, email?: string): Row[] {
  const rows = db
    .prepare(
      `SELECT g.application_id, g.contact_id, g.recipient_email, g.subject,
              g.created_at, j.company, j.role
       FROM gmail_drafts g
       LEFT JOIN applications a ON a.id = g.application_id
       LEFT JOIN jobs j ON j.id = a.job_id
       WHERE g.created_at >= ? AND g.status = 'DRAFTED'
       ORDER BY g.created_at`,
    )
    .all(since) as Row[];
  return rows.filter(
    (r) =>
      (!company || (r.company ?? "").toLowerCase() === company.toLowerCase()) &&
      (!email || r.recipient_email.toLowerCase() === email.toLowerCase()),
  );
}

/** The text to put in the draft: the newest VALIDATED body at the CURRENT prompt version. */
function currentBody(db: Db, row: Row): { subject: string; body_text: string } | null {
  return (
    (db
      .prepare(
        `SELECT subject, body_text FROM email_generations
         WHERE application_id = ? AND contact_id = ? AND validation_status = 'VALIDATED'
           AND prompt_version = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(row.application_id, row.contact_id, OUTREACH_PROMPT_VERSION) as
      | { subject: string; body_text: string }
      | undefined) ?? null
  );
}

async function main(): Promise<void> {
  const since = arg("--since") ?? "2026-09-16";
  const limit = Number(arg("--limit") ?? "0") || Number.POSITIVE_INFINITY;
  const apply = process.argv.includes("--apply");
  const company = arg("--company");
  const email = arg("--email");
  const db = openDatabase();
  const report: Array<Record<string, unknown>> = [];

  try {
    const rows = draftsToRewrite(db, since, company, email).slice(0, limit);
    if (!apply) {
      for (const row of rows) {
        report.push({
          to: row.recipient_email,
          company: row.company,
          subject: row.subject.slice(0, 64),
          has_current_text: currentBody(db, row) !== null,
        });
      }
      console.log(
        JSON.stringify(
          {
            prompt_version: OUTREACH_PROMPT_VERSION,
            since,
            drafts: rows.length,
            needing_generation: report.filter((r) => r.has_current_text === false).length,
            applied: false,
            report,
          },
          null,
          2,
        ),
      );
      return;
    }

    const target = await resolveGmailCdpUrl();
    if (!target.reachable) {
      throw new Error(
        `the Gmail debug Chrome is not reachable (${target.url || "no OUTREACH_CDP_URL"}) — start it with npm run chrome:debug:gmail`,
      );
    }
    const client = makeLlmClient();
    const session = new PlaywrightServiceSession({
      service: "gmail",
      mode: "CDP_ATTACH",
      cdpUrl: target.url,
      headless: true,
    });
    await session.open();
    const page = await session.newPage({ purpose: "rewrite outreach draft bodies" });
    try {
      for (const row of rows) {
        const entry: Record<string, unknown> = {
          to: row.recipient_email,
          company: row.company,
        };
        let text = currentBody(db, row);
        if (!text) {
          const gen = await generateEmailForContact({
            db,
            applicationId: row.application_id,
            contactId: row.contact_id,
            client,
          });
          entry.generated = gen.validation_status;
          if (gen.validation_status !== "VALIDATED") {
            entry.outcome = "skipped — regeneration did not validate";
            entry.violations = gen.violations;
            report.push(entry);
            continue;
          }
          text = currentBody(db, row);
        }
        if (!text) {
          entry.outcome = "skipped — no validated text to write";
          report.push(entry);
          continue;
        }
        // One draft's failure is that draft's report line, not the end of
        // the batch (live 2026-11-21: a click timeout on the first Amazon
        // draft killed the run with three untouched behind it).
        let res: Awaited<ReturnType<typeof rewriteDraftBodyOnGmailPage>>;
        try {
          res = await rewriteDraftBodyOnGmailPage(page, {
            to: row.recipient_email,
            // The stored draft subject is what Gmail shows; v4 does not change it.
            subject: row.subject,
            body: text.body_text,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message.split("\n")[0] ?? "" : String(err);
          res = { outcome: "body_not_found", notes: [`error: ${msg.slice(0, 200)}`] };
          await page.keyboard.press("Escape").catch(() => undefined);
        }
        entry.outcome = res.outcome;
        entry.notes = res.notes;
        report.push(entry);
        logger.info("outreach draft rewrite", {
          service: "outreach",
          action: "draft_rewrite",
          application_id: row.application_id,
          metadata: { to: row.recipient_email, outcome: res.outcome },
        });
      }
    } finally {
      await page.close().catch(() => undefined);
      await session.close().catch(() => undefined);
    }

    const counts: Record<string, number> = {};
    for (const r of report) {
      const k = String(r.outcome ?? "?");
      counts[k] = (counts[k] ?? 0) + 1;
    }
    console.log(
      JSON.stringify(
        { prompt_version: OUTREACH_PROMPT_VERSION, since, drafts: rows.length, applied: true, counts, report },
        null,
        2,
      ),
    );
    if ((counts.rewritten ?? 0) !== rows.length) process.exitCode = 1;
  } finally {
    closeDatabase(db);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
