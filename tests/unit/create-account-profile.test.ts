import { describe, expect, it } from "vitest";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { parsePublicProfile } from "../../src/candidate/publicProfile.js";
import { countryCandidates, fillCreateAccountProfileFields } from "../../src/verification/createAccountProfile.js";

/**
 * Live Daiichi Sankyo / SAP SuccessFactors (VM lanes 2026-11-06): the
 * create-account form wants a retyped e-mail, names, a country and the
 * terms box beyond the credentials; "Create Account" answered nothing
 * until they were there.
 */
describe("create-account profile fields (FIXTURE_CONFIRMED)", () => {
  const profile = parsePublicProfile({
    legal_name: { first: "Ada", last: "Lovelace" },
    email: "ada@example.com",
    phone: "4805551234",
    address: { country: "United States" },
  });
  const html = `<html><body><form>
    <label for="u">Email Address: *</label><input id="u" name="fbclc_userName" type="text">
    <label for="u2">Retype Email Address: *</label><input id="u2" name="fbclc_userName2" type="text">
    <label for="p">Choose Password: *</label><input id="p" name="fbclc_pwd" type="password">
    <label for="f">First Name: *</label><input id="f" name="fbclc_fName" type="text" required>
    <label for="l">Last Name: *</label><input id="l" name="fbclc_lName" type="text" required>
    <label for="c">Country/Region of Residence:*</label>
    <select id="c" name="fbclc_country"><option>- Select -</option><option>Canada</option><option>United States of America</option></select>
    <label><input type="checkbox" id="n" name="fbclc_emailEnabled"> Receive new job posting notifications</label>
    <label><input type="checkbox" id="t" name="fbclc_terms"> I agree to the Terms of Use and Privacy Policy</label>
    <button type="button">Create Account</button></form></body></html>`;

  it("fills the retyped e-mail, names, country and terms box; leaves the password and the notification box alone", async () => {
    await withFixtureHtmlPage(html, async (page) => {
      const r = await fillCreateAccountProfileFields(page, { email: "ada@example.com", profile, settleMs: 0 });
      expect(r.filled).toEqual(expect.arrayContaining(["email", "first_name", "last_name", "country=United States of America", "consent"]));
      expect(await page.inputValue("#u")).toBe("ada@example.com");
      expect(await page.inputValue("#u2")).toBe("ada@example.com");
      expect(await page.inputValue("#f")).toBe("Ada");
      expect(await page.inputValue("#l")).toBe("Lovelace");
      expect(await page.inputValue("#c")).toBe("United States of America");
      expect(await page.inputValue("#p")).toBe("");
      expect(await page.isChecked("#t")).toBe(true);
      expect(await page.isChecked("#n")).toBe(false);
    });
  }, 30_000);

  it("never overwrites a value already present", async () => {
    await withFixtureHtmlPage(html.replace('id="f" name="fbclc_fName" type="text" required', 'id="f" name="fbclc_fName" type="text" required value="Augusta"'), async (page) => {
      const r = await fillCreateAccountProfileFields(page, { email: "ada@example.com", profile, settleMs: 0 });
      expect(r.filled).not.toContain("first_name");
      expect(await page.inputValue("#f")).toBe("Augusta");
    });
  }, 30_000);

  it("knows the United States under its common spellings", () => {
    expect(countryCandidates("United States")).toContain("USA");
    expect(countryCandidates("Canada")).toEqual(["Canada"]);
  });
});
