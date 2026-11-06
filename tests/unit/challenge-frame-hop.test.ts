import { describe, expect, it } from "vitest";
import { isChallengeFrameUrl } from "../../src/ats/shared/frameHop.js";
import { detectBlockingCaptcha } from "../../src/ats/greenhouse/captchaDetection.js";

/**
 * Live Intuitive / SmartRecruiters (VM lanes 2026-11-06): a DataDome
 * challenge iframe (geo.captcha-delivery.com) read as a six-field
 * application form and the row parked AMBIGUOUS_FIELD.
 */
describe("a challenge provider's frame is the wall, never the form (UNIT_CONFIRMED)", () => {
  it("names the providers and leaves employer frames alone", () => {
    expect(isChallengeFrameUrl("https://geo.captcha-delivery.com/captcha/?initialCid=x")).toBe(true);
    expect(isChallengeFrameUrl("https://www.google.com/recaptcha/api2/bframe?hl=en")).toBe(true);
    expect(isChallengeFrameUrl("https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html")).toBe(true);
    expect(isChallengeFrameUrl("https://boards.greenhouse.io/embed/job_app?token=1")).toBe(false);
    expect(isChallengeFrameUrl("https://jobs.smartrecruiters.com/Intuitive/123")).toBe(false);
  });

  it("the HTML detector scores a DataDome frame as a rendered challenge", () => {
    const html = `<html><body><h1>Apply</h1><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=abc"></iframe></body></html>`;
    const d = detectBlockingCaptcha({ finalUrl: "https://jobs.smartrecruiters.com/x", html, formDetected: false, fieldCount: 0 });
    expect(d.detected).toBe(true);
    expect(d.signals).toContain("challenge_iframe_rendered");
  });
});
