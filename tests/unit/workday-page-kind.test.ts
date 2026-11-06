import { describe, expect, it } from "vitest";
import { classifyWorkdayPage } from "../../src/ats/workday/pageKind.js";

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
