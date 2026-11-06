import { describe, expect, it } from "vitest";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { diagnoseLoginWall, locateIdentifierBeforePassword } from "../../src/verification/loginWallDiagnosis.js";

/**
 * Live Moody's / Daiichi Sankyo (SAP SuccessFactors, VM lanes 2026-11-06):
 * the username box is a UI5 control with no e-mail-shaped attribute, so
 * the wall read `email=false password=true` and portal auth gave up. The
 * identifier of a sign-in form is the text box above its password box.
 */
describe("sign-in identifier fallback (FIXTURE_CONFIRMED)", () => {
  const sap = `<html><body><h2>Sign in to apply</h2>
    <span id="lbl0">Username</span><input id="__input0-inner" type="text" aria-labelledby="lbl0">
    <span id="lbl1">Password</span><input id="__input1-inner" type="password" aria-labelledby="lbl1">
    <button>Show</button><button>Sign In</button></body></html>`;

  it("finds the text box above the password box and the diagnosis reports an e-mail field", async () => {
    await withFixtureHtmlPage(sap, async (page) => {
      const id = await locateIdentifierBeforePassword(page);
      expect(id).not.toBeNull();
      expect(await id!.getAttribute("id")).toBe("__input0-inner");
      const d = await diagnoseLoginWall(page);
      expect(d.fields.email).toBe(true);
      expect(d.fields.password).toBe(true);
    });
  }, 30_000);

  it("no password box, or a hidden one, yields nothing", async () => {
    await withFixtureHtmlPage(`<html><body><input type="text" id="q"><button>Search</button></body></html>`, async (page) => {
      expect(await locateIdentifierBeforePassword(page)).toBeNull();
    });
    await withFixtureHtmlPage(`<html><body><input type="text" id="u"><input type="password" style="display:none"></body></html>`, async (page) => {
      expect(await locateIdentifierBeforePassword(page)).toBeNull();
    });
  }, 30_000);
});
