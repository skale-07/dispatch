import type { Page } from "playwright";
import type { Db } from "../../storage/db/client.js";
import type { FillResult } from "../adapter.js";
import { assertFormFillAllowed } from "../../applications/formFillGuards.js";
import {
  assertExecutableHumanEssayEntry,
  type HumanEssayEntry,
} from "../../applications/essayFill.js";
import { locatorForField, type FieldMeta } from "./fill.js";
import { getConfig } from "../../config/index.js";
import { isEssayGeneratedCanonical, type ApprovedFillPlanEntry } from "../../applications/approvedFillPlan.js";

/**
 * Fill Greenhouse essay textareas from human-authored answers only.
 * Every entry passes assertExecutableHumanEssayEntry, which re-reads the
 * backing application_answers row (source='human') at execution time.
 * This module never touches non-textarea fields and never submits.
 */
export async function greenhouseFillEssays(
  page: Page,
  entries: HumanEssayEntry[],
  fieldMeta: Map<string, FieldMeta>,
  db: Db,
): Promise<FillResult> {
  assertFormFillAllowed("greenhouse.essayFill");
  const filled: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const entry of entries) {
    try {
      assertExecutableHumanEssayEntry(db, entry);
    } catch (err) {
      errors.push(
        `${entry.field_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    try {
      await writeEssayTextarea(page, entry, fieldMeta.get(entry.field_id));
      filled.push(entry.field_id);
    } catch (err) {
      errors.push(
        `${entry.field_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { filled, skipped, errors };
}

/** One textarea, by the field's own locator, read back after the write. */
async function writeEssayTextarea(
  page: Page,
  entry: { field_id: string; label: string; value: string },
  meta: FieldMeta | undefined,
): Promise<void> {
  const loc = locatorForField(page, {
    field_id: entry.field_id,
    label: entry.label,
    ...(meta?.name ? { name: meta.name } : {}),
    ...(meta?.inputId ? { inputId: meta.inputId } : {}),
  });
  const tag = await loc.evaluate((el: { tagName: string }) => el.tagName.toLowerCase());
  if (tag !== "textarea") {
    throw new Error(`resolved element is <${tag}>, expected <textarea>`);
  }
  await loc.fill(entry.value);
  const readBack = await loc.inputValue();
  if (readBack !== entry.value) {
    throw new Error("read-back mismatch after essay fill");
  }
}

/**
 * Generated essays the approved plan carries — written from
 * private/candidate/about-me.md and passed through validateDraft at plan
 * time (house rule) — onto Greenhouse textareas.
 *
 * Night35 (live GCM Grosvenor, 2026-10-11): the plan held two such answers
 * for REQUIRED textareas; the deterministic filler rejects essay entries by
 * design, so they stayed empty, the submit was refused "3 required
 * question(s) unanswered", and the session logged the drafts as
 * suggestions only. The generic/Lever/Ashby runner writes these; this
 * gives Greenhouse the same, behind the same operator switch (the plan
 * only carries them when ESSAY_AUTOFILL_ENABLED or
 * SCREENER_PREDICT_LLM_ENABLED is on; checked again here, fail closed).
 */
export async function greenhouseFillGeneratedEssays(
  page: Page,
  entries: ApprovedFillPlanEntry[],
  fieldMeta: Map<string, FieldMeta>,
): Promise<FillResult & { notes: string[] }> {
  const filled: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  const notes: string[] = [];
  const candidates = entries.filter(
    (e) =>
      e.approved &&
      e.action === "FILL" &&
      e.type === "textarea" &&
      isEssayGeneratedCanonical(e.canonical_field) &&
      typeof e.value === "string" &&
      e.value.trim() !== "",
  );
  if (candidates.length === 0) return { filled, skipped, errors, notes };
  const cfg = getConfig();
  if (!cfg.essayAutofillEnabled && !cfg.screenerPredictLlmEnabled) {
    skipped.push(...candidates.map((e) => e.field_id));
    notes.push(
      `generated essays left for review: ESSAY_AUTOFILL_ENABLED and SCREENER_PREDICT_LLM_ENABLED are off (${candidates.length})`,
    );
    return { filled, skipped, errors, notes };
  }
  assertFormFillAllowed("greenhouse.generatedEssayFill");
  for (const entry of candidates) {
    try {
      await writeEssayTextarea(
        page,
        { field_id: entry.field_id, label: entry.label, value: entry.value as string },
        fieldMeta.get(entry.field_id),
      );
      filled.push(entry.field_id);
    } catch (err) {
      errors.push(`${entry.field_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { filled, skipped, errors, notes };
}
