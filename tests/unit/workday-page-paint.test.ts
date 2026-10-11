import { describe, expect, it } from "vitest";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { waitForWorkdayPagePaint } from "../../src/applications/atsLiveFill.js";

/**
 * Live RTX globalhr.wd5 2026-10-10: after Create Account, Workday redirected
 * to …/apply/applyManually and the page was read while the wizard was still
 * an empty shell — classified unknown, zero fields, parked "nothing to
 * fill". The wait below is what now stands between the redirect and the
 * read. FIXTURE_CONFIRMED.
 */
const LATE_WIZARD = `<!DOCTYPE html><html><body>
  <div id="shell" style="border:1px solid #999;height:120px"></div>
  <script>
    setTimeout(() => {
      document.getElementById("shell").innerHTML =
        '<div data-automation-id="progressBar">My Information</div>' +
        '<input data-automation-id="legalNameSection_firstName" type="text">';
    }, 1500);
  </script>
</body></html>`;

describe("waitForWorkdayPagePaint", () => {
  it("waits for a wizard that paints late, and names what appeared", async () => {
    await withFixtureHtmlPage(LATE_WIZARD, async (page) => {
      const r = await waitForWorkdayPagePaint(page, 8_000);
      expect(r.found).toBe("progressBar");
      expect(r.waited_ms).toBeGreaterThan(800);
      expect(r.waited_ms).toBeLessThan(8_000);
    });
  }, 30_000);

  it("returns at once when the page already shows a marker", async () => {
    await withFixtureHtmlPage(`<html><body><button data-automation-id="adventureButton">Apply</button></body></html>`, async (page) => {
      const r = await waitForWorkdayPagePaint(page, 8_000);
      expect(r).toEqual({ waited_ms: 0, found: "adventureButton" });
    });
  }, 30_000);

  it("an attached, empty sign-in box is not painted until it holds a control (live Workday early-careers, night35)", async () => {
    const LATE_SIGN_IN = `<!DOCTYPE html><html><body>
      <div data-automation-id="signInContent" style="border:1px solid #999;height:120px"><span class="spinner">• •</span></div>
      <script>
        setTimeout(() => {
          document.querySelector('[data-automation-id="signInContent"]').innerHTML =
            '<input type="email" data-automation-id="email"><input type="password"><button>Sign In</button>';
        }, 1500);
      </script>
    </body></html>`;
    await withFixtureHtmlPage(LATE_SIGN_IN, async (page) => {
      const r = await waitForWorkdayPagePaint(page, 8_000);
      expect(r.found).toBe("signInContent");
      expect(r.waited_ms).toBeGreaterThan(800);
      expect(r.waited_ms).toBeLessThan(8_000);
    });
  }, 30_000);

  it("an attached but hidden marker does not count as painted", async () => {
    await withFixtureHtmlPage(`<html><body><div data-automation-id="progressBar" style="display:none">My Information</div></body></html>`, async (page) => {
      const r = await waitForWorkdayPagePaint(page, 1_200);
      expect(r.found).toBeNull();
    });
  }, 30_000);

  it("gives up at the bound on a page that never paints, without throwing", async () => {
    await withFixtureHtmlPage(`<html><body><div style="border:1px solid #999;height:120px"></div></body></html>`, async (page) => {
      const r = await waitForWorkdayPagePaint(page, 1_200);
      expect(r.found).toBeNull();
      expect(r.waited_ms).toBeGreaterThanOrEqual(1_100);
      expect(r.waited_ms).toBeLessThan(5_000);
    });
  }, 30_000);
});
