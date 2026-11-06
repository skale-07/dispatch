import { describe, expect, it } from "vitest";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { parsePublicProfile } from "../../src/candidate/publicProfile.js";
import { acceptRequiredTermsDialog, countryCandidates, fillCreateAccountProfileFields, readVisibleValidationTexts } from "../../src/verification/createAccountProfile.js";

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

describe("a required terms link that opens a dialog is accepted (FIXTURE_CONFIRMED)", () => {
  // Live Daiichi Sankyo / SAP: "Please open the data privacy agreement to accept terms of use."
  const html = `<html><body><form>
    <label>Terms of Use:* <a href="#" id="terms" onclick="document.getElementById('dlg').style.display='block';return false;">Your data may be shared … review our Privacy Policy.</a></label>
    <a href="https://example.com/privacy" id="away">Privacy Policy (external)</a>
    <div id="dlg" role="dialog" style="display:none;position:fixed;top:10px;left:10px;background:#fff;border:1px solid #000;padding:8px">
      <p>Data privacy statement</p>
      <button type="button" onclick="document.getElementById('dlg').style.display='none';document.body.dataset.accepted='1'">I Accept</button>
      <button type="button">Decline</button>
    </div>
    <div role="alert" style="display:none" id="err">Please complete all required fields and re-submit.</div>
    <button type="button">Create Account</button></form></body></html>`;

  it("opens the in-page terms link, presses Accept, and never follows an external privacy link", async () => {
    await withFixtureHtmlPage(html, async (page) => {
      const r = await acceptRequiredTermsDialog(page);
      expect(r.opened).toBe(true);
      expect(r.accepted).toBe(true);
      expect(await page.evaluate("document.body.dataset.accepted")).toBe("1");
      expect(page.url()).not.toContain("example.com");
    });
  }, 30_000);

  it("reads the page's own validation banner once it shows", async () => {
    await withFixtureHtmlPage(html, async (page) => {
      expect(await readVisibleValidationTexts(page)).toEqual([]);
      await page.evaluate("document.getElementById('err').style.display = 'block'");
      expect(await readVisibleValidationTexts(page)).toEqual(["Please complete all required fields and re-submit."]);
    });
  }, 30_000);
});
