import { afterEach, describe, expect, it } from "vitest";
import { greenhouseFillGeneratedEssays } from "../../src/ats/greenhouse/essayFill.js";
import type { FieldMeta } from "../../src/ats/greenhouse/fill.js";
import type { ApprovedFillPlanEntry } from "../../src/applications/approvedFillPlan.js";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { resetConfigCache } from "../../src/config/index.js";
import { applyControlledFillEnv, useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";

/**
 * Night35 (live GCM Grosvenor greenhouse, 2026-10-11): the approved plan
 * carried two generated essays for REQUIRED textareas; the Greenhouse
 * runner's deterministic filler rejects essay entries by design, so they
 * stayed empty and the submit was refused as "3 required question(s)
 * unanswered". The writer below is what the runner now calls after the
 * plan is applied. FIXTURE_CONFIRMED.
 */
const PAGE = `<!DOCTYPE html><html><body><form>
  <label for="question_33012091003">Are you involved in any active or potential relationships with Grosvenor?*</label>
  <textarea id="question_33012091003" name="job_application[answers_attributes][7][text_value]"></textarea>
  <label for="question_1">Why us?</label>
  <input id="question_1" name="job_application[answers_attributes][8][text_value]" />
</form></body></html>`;

const META = new Map<string, FieldMeta>([
  ["question_33012091003", { type: "textarea", name: "job_application[answers_attributes][7][text_value]", inputId: "question_33012091003" }],
  ["question_1", { type: "text", name: "job_application[answers_attributes][8][text_value]", inputId: "question_1" }],
]);

function entry(over: Partial<ApprovedFillPlanEntry> = {}): ApprovedFillPlanEntry {
  return {
    field_id: "question_33012091003",
    label: "Are you involved in any active or potential relationships with Grosvenor?*",
    type: "textarea",
    canonical_field: "essay:generated:question_33012091003",
    action: "FILL",
    approved: true,
    value: "No. I have no current or prospective relationships with GCM Grosvenor or its affiliates.",
    reason: "Essay generated from the operator's about-me context",
    ...over,
  };
}

describe("Greenhouse generated essays (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("safe");
  const prevEssay = process.env.ESSAY_AUTOFILL_ENABLED;
  afterEach(() => {
    if (prevEssay === undefined) delete process.env.ESSAY_AUTOFILL_ENABLED;
    else process.env.ESSAY_AUTOFILL_ENABLED = prevEssay;
    resetConfigCache();
  });

  it("writes an approved generated essay onto its textarea and reads it back", async () => {
    applyControlledFillEnv({ FORM_FILL_ENABLED: "true", DRY_RUN: "false" });
    process.env.ESSAY_AUTOFILL_ENABLED = "true";
    resetConfigCache();
    await withFixtureHtmlPage(PAGE, async (page) => {
      const r = await greenhouseFillGeneratedEssays(page, [entry()], META);
      expect(r.filled).toEqual(["question_33012091003"]);
      expect(r.errors).toEqual([]);
      expect(await page.locator("#question_33012091003").inputValue()).toMatch(/^No\. I have no current/);
    });
  }, 60_000);

  it("with both switches off nothing is written and the entries are named as left for review", async () => {
    applyControlledFillEnv({ FORM_FILL_ENABLED: "true", DRY_RUN: "false" });
    delete process.env.ESSAY_AUTOFILL_ENABLED;
    process.env.SCREENER_PREDICT_LLM_ENABLED = "false";
    resetConfigCache();
    await withFixtureHtmlPage(PAGE, async (page) => {
      const r = await greenhouseFillGeneratedEssays(page, [entry()], META);
      expect(r.filled).toEqual([]);
      expect(r.skipped).toEqual(["question_33012091003"]);
      expect(r.notes.join(" ")).toMatch(/left for review/);
      expect(await page.locator("#question_33012091003").inputValue()).toBe("");
    });
  }, 60_000);

  it("ignores entries that are not approved generated textareas, and names a non-textarea target", async () => {
    applyControlledFillEnv({ FORM_FILL_ENABLED: "true", DRY_RUN: "false" });
    process.env.ESSAY_AUTOFILL_ENABLED = "true";
    resetConfigCache();
    await withFixtureHtmlPage(PAGE, async (page) => {
      const r = await greenhouseFillGeneratedEssays(
        page,
        [
          entry({ approved: false }),
          entry({ canonical_field: "screener:custom:why_us" }),
          entry({ value: "   " }),
          entry({ field_id: "question_1", label: "Why us?", canonical_field: "essay:generated:question_1" }),
        ],
        META,
      );
      expect(r.filled).toEqual([]);
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toMatch(/question_1: resolved element is <input>, expected <textarea>/);
    });
  }, 60_000);
});
