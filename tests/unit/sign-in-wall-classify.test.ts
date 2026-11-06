import { describe, expect, it } from "vitest";
import { classifyPage, isCredentialsOnlyForm } from "../../src/ats/shared/pageClassify.js";

/**
 * Moody's / SuccessFactors (VM lanes 2026-11-06): the Apply click landed on
 * "Sign in to apply" with an e-mail box and a password box the SPA renders
 * as text until "Show" is toggled. Two credential fields under a sign-in
 * call to action are the wall, not an application form.
 */
describe("a credentials-only form under a sign-in call to action is a login wall (UNIT_CONFIRMED)", () => {
  const signIn = `<html><body><h2>Sign in to apply at Moody's</h2>
    <label for="e">Email</label><input id="e" type="text" name="username">
    <label for="p">Password</label><input id="p" type="text" name="pwd" aria-label="Password"><button type="button">Show</button>
    <button type="submit">Sign in to apply at Moody's</button></body></html>`;
  const application = `<html><body><h1>Apply</h1>
    <label for="f">First name</label><input id="f" type="text" name="first_name">
    <label for="e">Email</label><input id="e" type="email" name="email">
    <button type="submit">Submit application</button></body></html>`;
  const newsletter = `<html><body><h1>Careers</h1><a href="/apply">Apply now</a>
    <label for="e">Email</label><input id="e" type="email" name="email"><button>Sign up for job alerts</button></body></html>`;

  it("classifies the Moody's shape as auth", () => {
    const c = classifyPage({ html: signIn, url: "https://career8.successfactors.com/career?company=x" });
    expect(c.page_class).toBe("auth");
    expect(c.evidence).toMatch(/credentials-only/);
  });

  it("a real two-field application form stays a form", () => {
    expect(classifyPage({ html: application, url: "https://careers.acme.com/apply/123" }).page_class).toBe("form");
  });

  it("an e-mail-only job-alert box under 'Sign up' is never a wall", () => {
    // Pre-existing classification of such a page (an e-mail box is an identity
    // field, so it reads as a form) is not this rule's business — only that
    // the sign-up wording plus a lone identifier does not become `auth`.
    expect(classifyPage({ html: newsletter, url: "https://careers.acme.com/jobs/123" }).page_class).not.toBe("auth");
  });

  it("isCredentialsOnlyForm: a password-shaped field with no application identity beside it", () => {
    expect(isCredentialsOnlyForm([{ label: "Email", type: "text", name: "username" }, { label: "Password", type: "text", name: "pwd" }])).toBe(true);
    // Site furniture beside the credentials (live Daiichi Sankyo / SuccessFactors) is still a sign-in page.
    expect(
      isCredentialsOnlyForm([
        { label: "Search by Keyword", type: "unknown" },
        { label: "Email Address:", type: "text" },
        { label: "Password:", type: "unknown" },
        { label: "Required Cookies", type: "checkbox" },
        { label: "Cookies from provider SAP are required", type: "checkbox" },
      ]),
    ).toBe(true);
    expect(isCredentialsOnlyForm([{ label: "First name", type: "text", name: "first_name" }, { label: "Password", type: "password" }])).toBe(false);
    // An identifier alone (a job-alert box) is not a wall: a password-shaped field is required.
    expect(isCredentialsOnlyForm([{ label: "Email", type: "email", name: "email" }])).toBe(false);
    expect(isCredentialsOnlyForm([])).toBe(false);
  });
});
