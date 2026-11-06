import { describe, expect, it } from "vitest";
import { submitGateExpectation } from "../../src/applications/submitRun.js";

/**
 * Live Daiichi Sankyo / SuccessFactors (VM lanes 2026-11-06): the fill leg
 * reached career44.sapsf.com from the posting on careers.daiichisankyo.com
 * and filled the form; the submit leg gated the same held page against the
 * posting's origin and refused UNTRUSTED_FINAL_HOST.
 */
describe("submit gate expectation for a handed-over generic form (UNIT_CONFIRMED)", () => {
  const posting = "https://careers.daiichisankyo.com/job/Basking-Ridge-Intern/61333344/";
  const form = "https://career44.sapsf.com/careers?company=daiichicomP2";

  it("gates a handed-over company-hosted form where it is", () => {
    const e = submitGateExpectation({ bindingId: "generic", reuseFilledPage: true, pageUrl: form, employerUrl: posting, normalizedUrl: posting });
    expect(e.employerUrl).toBe(form);
    expect(e.normalizedUrl).toBe(form);
    expect(e.note).toMatch(/career44\.sapsf\.com/);
  });

  it("a cold entry, a vendor binding, a same-host page, a non-https or JobRight location are unchanged", () => {
    const same = { employerUrl: posting, normalizedUrl: posting, note: null };
    expect(submitGateExpectation({ bindingId: "generic", reuseFilledPage: false, pageUrl: form, employerUrl: posting, normalizedUrl: posting })).toEqual(same);
    expect(submitGateExpectation({ bindingId: "lever", reuseFilledPage: true, pageUrl: form, employerUrl: posting, normalizedUrl: posting })).toEqual(same);
    expect(submitGateExpectation({ bindingId: "generic", reuseFilledPage: true, pageUrl: posting + "apply", employerUrl: posting, normalizedUrl: posting })).toEqual(same);
    expect(submitGateExpectation({ bindingId: "generic", reuseFilledPage: true, pageUrl: "http://career44.sapsf.com/x", employerUrl: posting, normalizedUrl: posting })).toEqual(same);
    expect(submitGateExpectation({ bindingId: "generic", reuseFilledPage: true, pageUrl: "https://jobright.ai/jobs/info/1", employerUrl: posting, normalizedUrl: posting })).toEqual(same);
  });
});
