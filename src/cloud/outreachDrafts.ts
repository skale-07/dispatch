import type { Db } from "../storage/db/client.js";

/**
 * What the web app may know about a person's referral drafts: THAT a
 * draft exists, for which application, company and contact, with its
 * subject and a draft id to link to — never a body. The field-by-field
 * construction below IS the engine → cloud data boundary; adding a field
 * here needs the same scrutiny as a new capability flag.
 *
 * Kept from the hosted engine (src/cloud/engineQueue.ts and
 * src/tenants/outreachMirror.ts, removed 2026-09-28) because the
 * `outreach_drafts` table is one the desktop app's user may write
 * (supabase/migrations/20260924000100_desktop_user_writes.sql). Nothing
 * calls the push yet. Nothing here reads config or opens a connection:
 * the caller owns the gate and the client.
 */

const MAX_TEXT = 300;

function clampText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return trimmed.length > MAX_TEXT ? trimmed.slice(0, MAX_TEXT) : trimmed;
}

export type OutreachDraftRow = {
  user_id: string;
  engine_application_id: string;
  company: string | null;
  contact_name: string | null;
  subject: string | null;
  gmail_draft_id: string | null;
};

/**
 * Records THAT a referral draft is waiting in the user's own Gmail Drafts.
 * There is deliberately no body field: the draft's text never leaves the
 * device, and the web app links to Gmail instead of re-rendering it.
 */
export function toOutreachDraftRow(input: {
  userId: string;
  engineApplicationId: string;
  company?: string | null;
  contactName?: string | null;
  subject?: string | null;
  gmailDraftId?: string | null;
}): OutreachDraftRow {
  if (input.userId.trim() === "") throw new Error("outreach draft requires a cloud user id");
  if (input.engineApplicationId.trim() === "") {
    throw new Error("outreach draft requires an engine application id");
  }
  return {
    user_id: input.userId,
    engine_application_id: input.engineApplicationId,
    company: clampText(input.company),
    contact_name: clampText(input.contactName),
    subject: clampText(input.subject),
    gmail_draft_id: clampText(input.gmailDraftId),
  };
}

/**
 * Structural subset of supabase-js. Declared here so this module imports
 * no dependency and the tests can pass a hand-written fake.
 */
export type OutreachDraftsClient = {
  from(table: string): {
    upsert(rows: unknown, options?: { onConflict?: string }): PromiseLike<{ error: { message: string } | null }>;
  };
};

export async function pushOutreachDrafts(client: OutreachDraftsClient, rows: OutreachDraftRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const { error } = await client
    .from("outreach_drafts")
    .upsert(rows, { onConflict: "user_id,engine_application_id,gmail_draft_id" });
  if (error) throw new Error(`outreach_drafts upsert failed: ${error.message}`);
  return rows.length;
}

/**
 * The drafts this device has saved (status DRAFTED), as rows for the web
 * app. The id is the engine's draft row id; when the drafts-only API
 * transport recorded Gmail's own draft id in metadata_json.gmail_draft_id,
 * that one is preferred so the web app can deep-link into Gmail.
 */
export function selectOutreachDraftRows(db: Db, userId: string, limit = 200): OutreachDraftRow[] {
  const rows = db
    .prepare(
      `SELECT g.id AS row_id, g.application_id, g.subject, g.metadata_json,
              c.name AS contact_name, j.company
       FROM gmail_drafts g
       JOIN contacts c ON c.id = g.contact_id
       JOIN applications a ON a.id = g.application_id
       JOIN jobs j ON j.id = a.job_id
       WHERE g.status = 'DRAFTED'
       ORDER BY g.created_at DESC
       LIMIT ?`,
    )
    .all(Math.max(1, Math.min(limit, 1000))) as Array<{
    row_id: string;
    application_id: string;
    subject: string | null;
    metadata_json: string;
    contact_name: string | null;
    company: string | null;
  }>;
  return rows.map((r) => {
    let gmailDraftId: string | null = null;
    try {
      const meta = JSON.parse(r.metadata_json) as { gmail_draft_id?: unknown };
      gmailDraftId = typeof meta.gmail_draft_id === "string" && meta.gmail_draft_id ? meta.gmail_draft_id : null;
    } catch {
      gmailDraftId = null;
    }
    return toOutreachDraftRow({
      userId,
      engineApplicationId: r.application_id,
      company: r.company,
      contactName: r.contact_name,
      subject: r.subject,
      gmailDraftId: gmailDraftId ?? r.row_id,
    });
  });
}
