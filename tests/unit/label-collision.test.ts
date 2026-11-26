import { describe, expect, it } from "vitest";
import {
  greenhouseFillFromPlan,
  greenhouseVerifyFromPlan,
  locatorForField,
  type FieldMeta,
} from "../../src/ats/greenhouse/fill.js";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";
import type { FillPlanEntry } from "../../src/applications/resolveAnswers.js";

/**
 * Label collision + fast-fail (improve cycle on the 2026-08-16 neuralink
 * run, artifact live-fill-report 19:14Z).
 *
 * Two failure classes from that report:
 *   1. The plan's "LinkedIn" URL entry resolved via getByLabel onto the
 *      how-did-you-hear "LinkedIn" CHECKBOX — the URL went into a
 *      checkbox, verify read `true`, the real LinkedIn input stayed
 *      empty. Labels are not unique; the control class must discriminate.
 *   2. f_28 burned 30 seconds inside locator.evaluate waiting for a label
 *      that was never going to appear — a missing control must be an
 *      instant, NAMED error.
 */

/** A page with the neuralink collision shape: same label, two controls. */
const COLLISION_HTML = `<!DOCTYPE html><html><body>
  <h2>How did you hear about us? (check all that apply)</h2>
  <label><input type="checkbox" id="hdyh_li" /> LinkedIn</label>
  <label><input type="checkbox" id="hdyh_gd" /> Glassdoor</label>

  <label for="li_url">LinkedIn</label>
  <input id="li_url_input" aria-label="LinkedIn" type="text" />

  <label for="onsite_ack"><input type="checkbox" id="onsite_ack" aria-label="I understand that this position requires me to work on-site." />
    I understand that this position requires me to work on-site.</label>
</body></html>`;

/** Databricks export-control shape (issue #10): a fieldset of labeled
 * checkboxes where the planned answer is one option's label text. */
const EXPORT_CONTROL_HTML = `<!DOCTYPE html><html><body>
  <fieldset>
    <legend>Export control status</legend>
    <label for="ec_opt_cuba">Individual granted permanent residency in a country other than Cuba, Iran, North Korea, or Syria</label>
    <input type="checkbox" id="ec_opt_cuba" />
    <label for="ec_opt_us">Individual granted permanent residency in the United States</label>
    <input type="checkbox" id="ec_opt_us" />
    <label for="ec_opt_other">None of the above</label>
    <input type="checkbox" id="ec_opt_other" />
  </fieldset>
</body></html>`;

// The fill loop only executes APPROVED entries — build that shape directly.
const entry = (over: Record<string, unknown>) =>
  ({
    field_id: "x",
    label: "X",
    type: "text",
    required: false,
    action: "FILL",
    approved: true,
    value: "v",
    canonical_field: null,
    reason: "test",
    ...over,
  }) as never;

describe("label collision (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("fixture_fill");

  it("a TEXT entry labeled like a checkbox option lands on the text input", async () => {
    await withFixtureHtmlPage(COLLISION_HTML, async (page) => {
      const e = entry({
        field_id: "li",
        label: "LinkedIn",
        type: "text",
        value: "https://www.linkedin.com/in/ada",
        canonical_field: "linkedin_url",
      });
      const meta = new Map<string, FieldMeta>([["li", { type: "text" }]]);
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(fill.errors).toEqual([]);
      // The URL is in the INPUT…
      expect(await page.locator("#li_url_input").inputValue()).toBe(
        "https://www.linkedin.com/in/ada",
      );
      // …and the same-label checkbox was never touched.
      expect(await page.locator("#hdyh_li").isChecked()).toBe(false);
      // Verify reads the same control — no more `true` off the checkbox.
      const verify = await greenhouseVerifyFromPlan(page, [e], meta);
      expect(verify.fields[0]?.match).toBe(true);
    });
  }, 45_000);

  // Live Oracle HCM (VM lanes 2026-11-26): the phone row's <label for>
  // names the country-code COMBOBOX; the tel input beside it carries only
  // aria-label="Phone Number". Document order put the picker first and the
  // number was committed as a dial code while the real box stayed empty.
  it("a text entry whose label names a combobox AND a plain input lands on the plain input (Oracle phone row)", async () => {
    const ORACLE_PHONE_HTML = `<!DOCTYPE html><html><body>
      <label for="country-codes-dropdownphoneNumber">Phone Number</label>
      <div role="group" aria-labelledby="phoneNumberGroupLabel">
        <input id="country-codes-dropdownphoneNumber" type="text" role="combobox" aria-haspopup="listbox" aria-autocomplete="list" value="+1" />
        <input type="tel" class="phone-row__input" aria-label="Phone Number" aria-required="true" maxlength="30" />
      </div></body></html>`;
    await withFixtureHtmlPage(ORACLE_PHONE_HTML, async (page) => {
      const e = entry({
        field_id: "f_9",
        label: "Phone Number",
        type: "text",
        value: "480-589-7636",
        canonical_field: "phone",
      });
      const meta = new Map<string, FieldMeta>([["f_9", { type: "text" }]]);
      const loc = locatorForField(page, { field_id: "f_9", label: "Phone Number" }, "text", { plainOnly: true });
      expect(await loc.getAttribute("type")).toBe("tel");
      // Without the rung, document order still names the picker — the
      // ladders must ask for the plain control first.
      const unranked = locatorForField(page, { field_id: "f_9", label: "Phone Number" }, "text");
      expect(await unranked.getAttribute("role")).toBe("combobox");
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(fill.errors).toEqual([]);
      expect(await page.locator("input[type=tel]").inputValue()).toBe("480-589-7636");
      expect(await page.locator("#country-codes-dropdownphoneNumber").inputValue()).toBe("+1");
    });
  }, 45_000);

  // #139 (live UKG AuthCode/Register 2026-09-01): web-component hosts
  // MIRROR the name attribute — `<ukg-input name="firstName">` wraps the
  // native `<input name="firstName">`; the bare [name=…].first() resolved
  // the HOST (document order) and both fill and verify errored
  // "Element is not an <input>…".
  it("a name shared by a web-component host and its native input resolves to the input (#139)", async () => {
    const UKG_HTML = `<!DOCTYPE html><html><body>
      <form id="registrationDetailsForm">
        <ukg-input value="" type="text" name="firstName" data-tag-name="input" class="hydrated">
          <ukg-label id="ukg-label-id-a">First name</ukg-label>
          <input aria-labelledby="ukg-label-id-a" class="ukg-native-input" name="firstName" required type="text">
        </ukg-input>
      </form></body></html>`;
    await withFixtureHtmlPage(UKG_HTML, async (page) => {
      const e = entry({
        field_id: "firstName",
        label: "First name",
        type: "text",
        value: "Ada",
        canonical_field: "legal_name.first",
      });
      const meta = new Map<string, FieldMeta>([
        ["firstName", { type: "text", name: "firstName" }],
      ]);
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(fill.errors).toEqual([]);
      expect(await page.locator("input.ukg-native-input").inputValue()).toBe("Ada");
      const verify = await greenhouseVerifyFromPlan(page, [e], meta);
      expect(verify.fields[0]?.match).toBe(true);
    });
  }, 45_000);

  // #146 (live UKG run 15): PreferredName/FormerName are readonly BY
  // DESIGN (account-owned; "change it on My presence") — fill burned 30s
  // timeouts and verify parked a form whose fillable fields all matched.
  it("a readonly control is skipped fast and verify accepts it in place (#146)", async () => {
    const html = `<!DOCTYPE html><html><body><form>
      <label for="PreferredName">Preferred Name</label>
      <input id="PreferredName" readonly value="" />
    </form></body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      const e = entry({
        field_id: "PreferredName",
        label: "Preferred Name",
        type: "text",
        value: "Shubham",
        canonical_field: "preferred_name",
      });
      const meta = new Map<string, FieldMeta>([
        ["PreferredName", { type: "text", inputId: "PreferredName" }],
      ]);
      const t0 = Date.now();
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(fill.errors).toEqual([]);
      expect(fill.skipped.join(" ")).toMatch(/readonly\/disabled/);
      const verify = await greenhouseVerifyFromPlan(page, [e], meta);
      expect(verify.fields[0]?.match).toBe(true);
      expect(verify.warnings.join(" ")).toMatch(/page-owned value accepted in place/);
    });
  }, 45_000);

  // #147 (live UKG run 16 → #145c): controls inside a collapsed section /
  // unopened editor exist but are not painted — fill() burned 30s each.
  // Skip fast with the real reason; a visible sibling still fills.
  it("a hidden text control is skipped fast, a visible one still fills (#147)", async () => {
    const html = `<!DOCTYPE html><html><body><form>
      <div style="display:none">
        <label for="AddressLine1">Address Line 1</label>
        <input id="AddressLine1" />
      </div>
      <label for="City">City</label>
      <input id="City" />
    </form></body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      const hidden = entry({
        field_id: "AddressLine1",
        label: "Address Line 1",
        type: "text",
        value: "1 Main St",
        canonical_field: "address.line1",
      });
      const shown = entry({
        field_id: "City",
        label: "City",
        type: "text",
        value: "Baltimore",
        canonical_field: "address.city",
      });
      const meta = new Map<string, FieldMeta>([
        ["AddressLine1", { type: "text", inputId: "AddressLine1" }],
        ["City", { type: "text", inputId: "City" }],
      ]);
      const t0 = Date.now();
      const fill = await greenhouseFillFromPlan(page, [hidden, shown], meta);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(fill.errors).toEqual([]);
      expect(fill.skipped.join(" ")).toMatch(/AddressLine1 — control is not visible/);
      expect(fill.filled).toEqual(["address.city"]);
      expect(await page.locator("#City").inputValue()).toBe("Baltimore");
      expect(await page.locator("#AddressLine1").inputValue()).toBe("");
    });
  }, 45_000);

  // #112 (live nuvo on jobs.gem.com 2026-08-31): captions are bare spans
  // and inputs carry NO id/name/label/aria/placeholder — every earlier
  // locator tier finds nothing. The caption rung finds the caption text
  // run and takes the first FOLLOWING control; fill and verify share it.
  it("fills and verifies a Gem-style caption-labeled anonymous input (#112)", async () => {
    const GEM_HTML = `<!DOCTYPE html><html><body>
      <h2>Ready to apply?</h2>
      <div class="form">
        <span class="caption">First name<span> *</span></span>
        <div><div><input data-1p-ignore="true" type="text" value=""></div></div>
        <span class="caption">Email<span> *</span></span>
        <div><div><input data-1p-ignore="true" type="text" value=""></div></div>
      </div></body></html>`;
    await withFixtureHtmlPage(GEM_HTML, async (page) => {
      const first = entry({
        field_id: "f_0",
        label: "First name",
        type: "text",
        value: "Ada",
        canonical_field: "legal_name.first",
      });
      const email = entry({
        field_id: "f_1",
        label: "Email",
        type: "text",
        value: "ada@example.com",
        canonical_field: "email",
      });
      const meta = new Map<string, FieldMeta>([
        ["f_0", { type: "text" }],
        ["f_1", { type: "text" }],
      ]);
      const fill = await greenhouseFillFromPlan(page, [first, email], meta);
      expect(fill.errors).toEqual([]);
      const inputs = page.locator("input[type=text]");
      expect(await inputs.nth(0).inputValue()).toBe("Ada");
      expect(await inputs.nth(1).inputValue()).toBe("ada@example.com");
      const verify = await greenhouseVerifyFromPlan(page, [first, email], meta);
      expect(verify.fields.map((f) => f.match)).toEqual([true, true]);
    });
  }, 45_000);

  it("a CHECKBOX entry never lands on a same-label text input", async () => {
    await withFixtureHtmlPage(COLLISION_HTML, async (page) => {
      const e = entry({
        field_id: "ack",
        label: "I understand that this position requires me to work on-site.",
        type: "checkbox",
        value: "Yes",
        canonical_field: "screener:custom:onsite_ack",
      });
      const meta = new Map<string, FieldMeta>([["ack", { type: "checkbox" }]]);
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(fill.errors).toEqual([]);
      expect(await page.locator("#onsite_ack").isChecked()).toBe(true);
      // Checked box verifies as a match for expected "Yes".
      const verify = await greenhouseVerifyFromPlan(page, [e], meta);
      expect(verify.fields[0]?.match).toBe(true);
    });
  }, 45_000);

  it("an option-labeled answer on a checkbox group checks the MATCHING box, not `true`", async () => {
    // Issue #21/#10 (2026-08-29): "United States" on an export-control
    // checkbox group was blind-checked (`true`) on whatever box the entry
    // targeted; verify then compared text to boolean and parked the app.
    await withFixtureHtmlPage(EXPORT_CONTROL_HTML, async (page) => {
      const e = entry({
        field_id: "ec_opt_cuba",
        label: "Export control status",
        type: "checkbox",
        value: "Individual granted permanent residency in the United States",
        canonical_field: "screener:custom:export_control",
      });
      const meta = new Map<string, FieldMeta>([
        ["ec_opt_cuba", { type: "checkbox", inputId: "ec_opt_cuba" }],
      ]);
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(fill.errors).toEqual([]);
      // The MATCHING option is checked — not the targeted first box.
      expect(await page.locator("#ec_opt_us").isChecked()).toBe(true);
      expect(await page.locator("#ec_opt_cuba").isChecked()).toBe(false);
      // Verify compares label text to label text and passes.
      const verify = await greenhouseVerifyFromPlan(page, [e], meta);
      expect(verify.fields[0]?.match).toBe(true);
      expect(verify.fields[0]?.observed).not.toBe(true);
    });
  }, 45_000);

  it("an answer matching NO group option refuses with a named error, nothing checked", async () => {
    await withFixtureHtmlPage(EXPORT_CONTROL_HTML, async (page) => {
      const e = entry({
        field_id: "ec_opt_cuba",
        label: "Export control status",
        type: "checkbox",
        value: "An answer that matches nothing on this form",
        canonical_field: "screener:custom:export_control",
      });
      const meta = new Map<string, FieldMeta>([
        ["ec_opt_cuba", { type: "checkbox", inputId: "ec_opt_cuba" }],
      ]);
      const fill = await greenhouseFillFromPlan(page, [e], meta);
      expect(fill.errors.join(" ")).toMatch(/no option matching/);
      expect(await page.locator("#ec_opt_us").isChecked()).toBe(false);
      expect(await page.locator("#ec_opt_cuba").isChecked()).toBe(false);
      // Verify reports empty observed, no match — parks with the truth.
      const verify = await greenhouseVerifyFromPlan(page, [e], meta);
      expect(verify.fields[0]?.match).toBe(false);
    });
  }, 45_000);

  it("a <label for> that points at a WRAPPER div fills the control inside it (live Workday shape, night19 #54)", async () => {
    const WRAPPER_HTML = `<!DOCTYPE html><html><body>
      <label for="address-wrap">Address</label>
      <div id="address-wrap" data-automation-id="addressLine1">
        <input id="addr_input" type="text" />
      </div>
      <label for="prev-wrap">Have you previously worked for Huntington National Bank?</label>
      <div id="prev-wrap" data-automation-id="prevEmployee">
        <select id="prev_select"><option value="">Select One</option><option>Yes</option><option>No</option></select>
      </div>
    </body></html>`;
    await withFixtureHtmlPage(WRAPPER_HTML, async (page) => {
      const addr = entry({ field_id: "addr", label: "Address", type: "text", value: "4805551234", canonical_field: "phone" });
      const prev = entry({ field_id: "prev", label: "Have you previously worked for Huntington National Bank?", type: "select", value: "No", canonical_field: "screener:previously_applied_or_worked" });
      const meta = new Map<string, FieldMeta>([["addr", { type: "text" }], ["prev", { type: "select" }]]);
      const fill = await greenhouseFillFromPlan(page, [addr, prev], meta);
      expect(fill.errors).toEqual([]);
      expect(await page.locator("#addr_input").inputValue()).toBe("4805551234");
      expect(await page.locator("#prev_select").inputValue()).toBe("No");
      const verify = await greenhouseVerifyFromPlan(page, [addr, prev], meta);
      expect(verify.fields.every((f) => f.match)).toBe(true);
    });
  }, 45_000);

  it("locatorForField without a type keeps today's behavior (first label match)", async () => {
    await withFixtureHtmlPage(COLLISION_HTML, async (page) => {
      const loc = locatorForField(page, { field_id: "li", label: "LinkedIn" });
      expect(await loc.count()).toBeGreaterThan(0);
    });
  }, 45_000);

  it("a missing control fails INSTANTLY with a named error, not a 30s hang", async () => {
    await withFixtureHtmlPage(COLLISION_HTML, async (page) => {
      const e = entry({
        field_id: "ghost",
        label: "A question that is not on this page at all",
        type: "text",
        value: "anything",
        canonical_field: "screener:custom:ghost_question",
      });
      const start = Date.now();
      const fill = await greenhouseFillFromPlan(page, [e], new Map());
      const elapsed = Date.now() - start;
      expect(fill.errors.join(" ")).toMatch(/control not found on the page/);
      expect(elapsed).toBeLessThan(10_000); // was 30s+ per field (live f_28)
      // Verify on the same ghost also fails fast with the named warning.
      const vStart = Date.now();
      const verify = await greenhouseVerifyFromPlan(page, [e], new Map());
      expect(Date.now() - vStart).toBeLessThan(10_000);
      expect(verify.warnings.join(" ")).toMatch(/control not found on the page/);
    });
  }, 45_000);
});
