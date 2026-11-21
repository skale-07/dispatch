import { describe, expect, it } from "vitest";
import { classifyWorkdayPage, isWorkdayAlreadyApplied } from "../../src/ats/workday/pageKind.js";

// Live Kensho / spgi.wd5 (workday lane 2026-11-17): "You applied for this job
// on September 9, 2026." + View Application, no Apply — four NO_APPLICATION_FORM
// parks in one window.
describe("isWorkdayAlreadyApplied (UNIT_CONFIRMED)", () => {
  it("reads the applied notice with its date and the generic already-applied phrasing", () => {
    expect(
      isWorkdayAlreadyApplied(
        `<h2>Machine Learning Engineer - Summer Intern 2027</h2><p>You applied for this job on September 9, 2026.</p><button>View Application</button>`,
      ),
    ).toBe(true);
    expect(isWorkdayAlreadyApplied(`<div>You have already applied to this position.</div>`)).toBe(true);
  });
  it("a plain posting, and a bundle string literal, are not an applied notice", () => {
    expect(isWorkdayAlreadyApplied(`<h1>Intern</h1><a data-automation-id="adventureButton">Apply</a>`)).toBe(false);
    expect(isWorkdayAlreadyApplied(`<script>var s = "You applied for this job on";</script><a>Apply</a>`)).toBe(false);
  });
});

describe("classifyWorkdayPage (UNIT_CONFIRMED)", () => {
  it("Crowe posting: Apply, no password, no My Information", () => {
    expect(
      classifyWorkdayPage(
        `<h1>AI Engineering Intern</h1><button data-automation-id="adventureButton">Apply</button>`,
      ),
    ).toBe("posting");
  });

  it("chooser: Apply Manually, never Autofill", () => {
    expect(
      classifyWorkdayPage(
        `<h2>Start Your Application</h2><button data-automation-id="applyManually">Apply Manually</button>`,
      ),
    ).toBe("chooser");
  });

  it("auth: password field", () => {
    expect(
      classifyWorkdayPage(
        `<input data-automation-id="email" type="email"/><input data-automation-id="password" type="password"/>`,
      ),
    ).toBe("auth");
  });

  /**
   * Live 2026-08-14 (Crowe): Create Account IS step 1 of the wizard and
   * draws the same progress bar as My Information. Classified "wizard",
   * the auth branch never ran, portal auth reported "no sign-in form on
   * this page", and the app parked with credentials unused in the env.
   */
  it("Create Account inside the wizard chrome is auth, not wizard", () => {
    expect(
      classifyWorkdayPage(
        `<div data-automation-id="progressBar">Create Account/Sign In · My Information · Review</div>
         <h2>Create Account</h2>
         <input data-automation-id="email" type="email"/>
         <input data-automation-id="password" type="password"/>
         <input data-automation-id="verifyPassword" type="password"/>`,
      ),
    ).toBe("auth");
  });

  /**
   * Live tiaa.wd1 2026-08-30: the apply flow's SSO chooser draws the
   * wizard progress bar around provider buttons and NO inputs — it was
   * classified "wizard" and parked "nothing to fill". It is an auth
   * page; portal auth clicks "Sign in with email" (never a third party).
   */
  it("TIAA SSO chooser inside the wizard chrome is auth, not wizard (night20)", () => {
    expect(
      classifyWorkdayPage(
        `<div data-automation-id="progressBar">step 1 of 8</div>
         <div data-automation-id="signInContent">
           <button data-automation-id="GoogleSignInButton">Sign in with Google</button>
           <button data-automation-id="SignInWithEmailButton">Sign in with email</button>
         </div>`,
      ),
    ).toBe("auth");
  });

  it("a branded shell longer than 200k characters before the sign-in chooser is still auth (live NVIDIA wd5 2026-11-06)", () => {
    const filler = `<div class="hero"><img src="/a.jpg" alt="Like no place you've ever worked"></div>`.repeat(3_000);
    const html = `<html><body><header><button>Sign In</button></header>${filler}<div data-automation-id="signInContent"><button data-automation-id="SignInWithEmailButton">Sign in with email</button></div></body></html>`;
    expect(html.length).toBeGreaterThan(200_000);
    expect(classifyWorkdayPage(html)).toBe("auth");
  });

  it("wizard: My Information first-name hook", () => {
    expect(
      classifyWorkdayPage(
        `<input data-automation-id="legalNameSection_firstName" name="firstName"/>`,
      ),
    ).toBe("wizard");
  });
});
