import { describe, expect, it } from "vitest";
import { discoverFieldsFromHtml } from "../../src/applications/fieldDiscovery.js";

/**
 * Live HP wd5 2026-11-12 (app 81523ff3): Workday's stock Languages row
 * labels its REQUIRED proficiency listbox a bare "Overall"; the page
 * refused Next on it because no tier can read a level question from that
 * word. The row's own Language control names the language.
 */
const ROW = `<div role="group" aria-labelledby="Languages-section"><h4 id="Languages-section">Languages</h4>
  <div data-fkit-id="language-82--null">
    <div data-automation-id="formField-language"><label for="language-82--language">Language<abbr>*</abbr></label>
      <button aria-haspopup="listbox" type="button" aria-label="Language English Required" name="language" id="language-82--language">English</button></div>
    <div data-automation-id="formField-native"><input id="language-82--native" type="checkbox" name="native" /><label for="language-82--native">I am fluent in this language.</label></div>
    <div data-automation-id="formField-98cb"><label for="language-82--98cb"><span>Overall<abbr>*</abbr></span></label>
      <button aria-haspopup="listbox" type="button" aria-label="Overall Select One Required" name="98cb" id="language-82--98cb">Select One</button></div>
  </div></div>`;

describe("Workday language row: the proficiency listbox names its language (UNIT_CONFIRMED)", () => {
  it("relabels a bare 'Overall' with the row's language", () => {
    const fields = discoverFieldsFromHtml(ROW);
    const overall = fields.find((f) => f.id === "language-82--98cb");
    expect(overall?.label).toBe("English language proficiency (Overall)");
    expect(overall?.required).toBe(true);
    // The language control itself keeps its own label.
    expect(fields.find((f) => f.id === "language-82--language")?.label).toBe("Language");
  });
  it("leaves 'Overall' alone when the row has no language yet", () => {
    const html = ROW.replace('aria-label="Language English Required"', 'aria-label="Language Select One Required"').replace(">English<", ">Select One<");
    const overall = discoverFieldsFromHtml(html).find((f) => f.id === "language-82--98cb");
    expect(overall?.label).toBe("Overall");
  });
});
