import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildFilterCandidates,
  detectControlKind,
  fillComboboxControl,
  findOtherOptionLabel,
  firstRealOptionLabel,
  labelsCompatible,
  pickOptionLabel,
  readComboboxValue,
} from "../../src/ats/greenhouse/comboboxFill.js";
import {
  comboboxExpected,
  greenhouseFillFromPlan,
  greenhouseVerifyFromPlan,
  type FieldMeta,
} from "../../src/ats/greenhouse/fill.js";
import { healFailedFillEntries } from "../../src/ats/greenhouse/fillHealer.js";
import type { ApprovedFillPlanEntry } from "../../src/applications/approvedFillPlan.js";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";

const fixtureHtml = fs.readFileSync(
  path.join(
    process.cwd(),
    "tests",
    "fixtures",
    "ats",
    "greenhouse-combobox",
    "dom.sanitized.html",
  ),
  "utf8",
);

function entry(
  overrides: Partial<ApprovedFillPlanEntry> = {},
): ApprovedFillPlanEntry {
  return {
    field_id: "country",
    label: "Country",
    type: "select",
    canonical_field: "address.country",
    action: "FILL",
    approved: true,
    value: "United States",
    reason: "Mapped from public profile",
    ...overrides,
  };
}

// #223 (operator directive 2026-09-09): a how-did-you-hear list that does
// not offer "LinkedIn" should take the form's own "Other" rather than
// block the submit. The label match is anchored so it can never grab a
// question that merely contains the word.
describe("findOtherOptionLabel (UNIT_CONFIRMED)", () => {
  it("matches the shapes forms actually use", () => {
    expect(findOtherOptionLabel(["Job Board", "Other", "Referral"])).toBe("Other");
    expect(findOtherOptionLabel(["Other (please specify)"])).toBe("Other (please specify)");
    expect(findOtherOptionLabel(["Other:"])).toBe("Other:");
    expect(findOtherOptionLabel(["Other - please specify"])).toBe("Other - please specify");
    expect(findOtherOptionLabel(["  Other  "])).toBe("  Other  ");
  });

  it("never matches a word that merely contains 'other'", () => {
    expect(findOtherOptionLabel(["Mother tongue", "Otherwise", "Another source"])).toBeNull();
    expect(findOtherOptionLabel(["Other duties as assigned"])).toBeNull();
    expect(findOtherOptionLabel([])).toBeNull();
  });
});

// #225 (operator directive 2026-09-09): how-did-you-hear must never block
// a submit — after LinkedIn and the job-board classes miss, take the first
// REAL option, never the "Select one" prompt row.
describe("firstRealOptionLabel (UNIT_CONFIRMED)", () => {
  it("skips placeholder prompt rows", () => {
    expect(firstRealOptionLabel(["Select one", "Careers Page", "Referral"])).toBe("Careers Page");
    expect(firstRealOptionLabel(["", "  ", "--", "Please select...", "Job Fair"])).toBe("Job Fair");
    expect(firstRealOptionLabel(["Choose an option", "Company Website"])).toBe("Company Website");
    expect(firstRealOptionLabel(["N/A", "None", "University Event"])).toBe("University Event");
  });

  it("prefers a real option over the catch-all, and reports nothing when there is none", () => {
    // "Other" is the #223 rung; this last resort must not duplicate it.
    expect(firstRealOptionLabel(["Other", "Employee Referral"])).toBe("Employee Referral");
    expect(firstRealOptionLabel(["Select one", "Other"])).toBeNull();
    expect(firstRealOptionLabel([])).toBeNull();
  });
});

describe("pickOptionLabel (UNIT_CONFIRMED)", () => {
  // #237 (live Saronic ashby 2026-09-10, two apps). Ashby's education
  // "School" control is a typeahead over a school DIRECTORY whose rows
  // concatenate name + country + domain. Every row for a namesake school
  // contains the query, so the substring filter refused as ambiguous and
  // the required school field stayed empty. Among rows that START with
  // the query the shortest is the one the query names; the longer ones
  // add name words the operator never typed.
  it("resolves a directory typeahead namesake to the shortest prefix row", () => {
    const options = [
      "Johns Hopkins UniversityUnited Statesjhu.edu",
      "Johns Hopkins University School of Advanced International StudiesUnited Statessais-jhu.edu",
      "Johns Hopkins University SAIS Bologna CenterItalysais-jhu.edu",
    ];
    expect(pickOptionLabel(options, "Johns Hopkins University")).toMatchObject({
      ok: true,
      label: "Johns Hopkins UniversityUnited Statesjhu.edu",
    });
  });

  it("still refuses when the rows continue the NAME rather than gluing metadata", () => {
    // Both continue with a space, so neither is "the school the query
    // names with metadata appended" — an honest refusal.
    const options = ["Springfield College AAA", "Springfield College BBB"];
    expect(pickOptionLabel(options, "Springfield College")).toMatchObject({ ok: false });
    // Two different places sharing a name: the comma keeps both out.
    expect(
      pickOptionLabel(
        ["Baltimore, Maryland, United States", "Baltimore, County Cork, Ireland"],
        "Baltimore",
      ).ok,
    ).toBe(false);
  });

  it("does not let the shortest-prefix rule swallow a longer intended name", () => {
    // The query names the LONGER school; it is still an exact prefix of
    // exactly one row, so nothing is stolen by the shorter namesake.
    const options = [
      "Johns Hopkins UniversityUnited Statesjhu.edu",
      "Johns Hopkins University School of Advanced International StudiesUnited Statessais-jhu.edu",
    ];
    expect(
      pickOptionLabel(options, "Johns Hopkins University School of Advanced International Studies"),
    ).toMatchObject({
      ok: true,
      label:
        "Johns Hopkins University School of Advanced International StudiesUnited Statessais-jhu.edu",
    });
  });

  const options = [
    "Canada",
    "United Kingdom",
    "United States",
    "Bachelor of Science",
    "Applied Mathematics & Statistics",
  ];

  it("exact, then case-insensitive, then unique substring", () => {
    expect(pickOptionLabel(options, "United States")).toMatchObject({
      ok: true,
      via: "exact",
    });
    expect(pickOptionLabel(options, "united states")).toMatchObject({
      ok: true,
      label: "United States",
      via: "ci_exact",
    });
    expect(pickOptionLabel(options, "Applied Math")).toMatchObject({
      ok: true,
      label: "Applied Mathematics & Statistics",
      via: "unique_substring",
    });
  });

  // Live failure (impact.com, session cc02e067): profile
  // "Baltimore, Maryland, USA" vs a places autocomplete — country synonym
  // plus near-tie city variants defeated token scoring, and the operator's
  // location field stayed empty behind a verify wall.
  it("matches comma-shaped locations across country synonyms, preferring the bare city", () => {
    const places = [
      "Baltimore County, Maryland, United States",
      "Baltimore, Maryland, United States",
      "Baltimore Highlands, Maryland, United States",
      "Baltimore, Ohio, United States",
    ];
    expect(pickOptionLabel(places, "Baltimore, Maryland, USA")).toMatchObject({
      ok: true,
      label: "Baltimore, Maryland, United States",
      via: "synonym",
    });
  });

  it("still refuses when no location option shares the city+state prefix", () => {
    // The exact junk list the live run collected under filter residue.
    const junk = [
      "Maryland Heights, Missouri, United States",
      "Maryland City, Maryland, United States",
      "New Maryland, New Brunswick, Canada",
      "Town of Maryland, New York, United States",
    ];
    expect(pickOptionLabel(junk, "Baltimore, Maryland, USA").ok).toBe(false);
  });

  // Live failure (Figma greenhouse, 2026-08-28, apps 312aad81/9a6bdf11):
  // the plan holds the bare city ("Baltimore"); the places list doubled the
  // true row and offered prefix/suffix towns. The ambiguity refusal blocked
  // two otherwise-complete fills (17 and 21 fields verified) from submit.
  it("bare-city expected resolves a doubled places row by first comma part", () => {
    const places = [
      "Baltimore, Maryland, United States",
      "Baltimore, Maryland, United States",
      "New Baltimore, Michigan, United States",
      "New Baltimore, Virginia, United States",
      "Baltimore Highlands, Maryland, United States",
    ];
    expect(pickOptionLabel(places, "Baltimore")).toMatchObject({
      ok: true,
      label: "Baltimore, Maryland, United States",
      via: "synonym",
    });
    // Two DIFFERENT cities sharing the name stay refused — the expected
    // value carries no state to tell them apart.
    expect(
      pickOptionLabel(
        ["Baltimore, Maryland, United States", "Baltimore, County Cork, Ireland"],
        "Baltimore",
      ).ok,
    ).toBe(false);
  });

  it("identical duplicated labels are one choice, not an ambiguity", () => {
    expect(
      pickOptionLabel(
        ["Summer 2027 Intern", "Summer 2027 Intern"],
        "Summer 2027",
      ),
    ).toMatchObject({ ok: true, label: "Summer 2027 Intern" });
  });

  it("maps US state names to USPS abbreviations and back", () => {
    const codes = ["AL", "CA", "MD", "NY", "VA"];
    expect(pickOptionLabel(codes, "Maryland")).toMatchObject({
      ok: true,
      label: "MD",
      via: "synonym",
    });
    expect(pickOptionLabel(["Maryland", "Massachusetts"], "MD")).toMatchObject({
      ok: true,
      label: "Maryland",
      via: "synonym",
    });
    expect(pickOptionLabel(["Maryland Heights", "MD"], "Maryland")).toMatchObject({
      ok: true,
      label: "MD",
    });
    expect(pickOptionLabel(["Maryland Heights"], "Maryland").ok).toBe(false);
    expect(pickOptionLabel([], "Maryland").ok).toBe(false);
  });

  it("location-shaped values still match Maryland vs MD in the state slot", () => {
    expect(
      pickOptionLabel(
        ["Baltimore, MD, United States", "Baltimore, OH, United States"],
        "Baltimore, Maryland, USA",
      ),
    ).toMatchObject({
      ok: true,
      label: "Baltimore, MD, United States",
    });
  });

  it("location-shaped values filter by CITY first", () => {
    const candidates = buildFilterCandidates("Baltimore, Maryland, USA");
    expect(candidates[0]).toBe("Baltimore");
    expect(candidates).not.toContain("MD");
  });

  it("types the USPS code first for a bare state name", () => {
    expect(buildFilterCandidates("Maryland")[0]).toBe("MD");
  });

  it("maps job-boards country dial labels and degree taxonomy", () => {
    const countries = [
      "United States +1",
      "Canada +1",
      "United Kingdom +44",
    ];
    expect(pickOptionLabel(countries, "United States")).toMatchObject({
      ok: true,
      label: "United States +1",
    });

    const degrees = [
      "Associate's Degree",
      "Bachelor's Degree",
      "Master's Degree",
      "Doctor of Philosophy (Ph.D.)",
    ];
    expect(pickOptionLabel(degrees, "Bachelor of Science")).toMatchObject({
      ok: true,
      label: "Bachelor's Degree",
      via: "synonym",
    });

    const disciplines = [
      "Accounting",
      "Applied Health Services",
      "Applied Mathematics & Statistics",
      "Architecture",
    ];
    expect(pickOptionLabel(disciplines, "Applied Math & Stats")).toMatchObject({
      ok: true,
      label: "Applied Mathematics & Statistics",
    });

    // Bare Mathematics always wins when present (operator rule).
    expect(
      pickOptionLabel(
        [
          "Applied Health Services",
          "Applied Mathematics & Statistics",
          "Mathematics",
          "Architecture",
        ],
        "Applied Math & Stats",
      ),
    ).toMatchObject({
      ok: true,
      label: "Mathematics",
      via: "synonym",
    });

    // Live GH board often has bare "Mathematics" / "Statistics…", not the compound major.
    expect(
      pickOptionLabel(
        ["Applied Health Services", "Mathematics", "Architecture"],
        "Applied Math & Stats",
      ),
    ).toMatchObject({
      ok: true,
      label: "Mathematics",
    });
    expect(
      pickOptionLabel(
        ["Applied Health Services", "Statistics & Decision Theory", "Architecture"],
        "Applied Math & Stats",
      ),
    ).toMatchObject({
      ok: true,
      label: "Statistics & Decision Theory",
    });
  });

  it("buildFilterCandidates tries Mathematics before applied composites", () => {
    const c = buildFilterCandidates("Applied Math & Stats");
    expect(c[0]).toBe("Mathematics");
    expect(c.indexOf("Mathematics")).toBeLessThan(c.indexOf("Applied Math & Stats"));
  });

  it("buildFilterCandidates tries Bachelor before Bachelor of Science", () => {
    const c = buildFilterCandidates("Bachelor of Science");
    expect(c[0]).toBe("Bachelor");
    expect(c.indexOf("Bachelor")).toBeLessThan(c.indexOf("Bachelor of Science"));
    expect(c.indexOf("Bachelor's Degree")).toBeLessThan(
      c.indexOf("Bachelor of Science"),
    );
  });

  it("buildFilterCandidates does not inject Statistics for United States", () => {
    const c = buildFilterCandidates("United States");
    expect(c).not.toContain("Statistics");
    expect(c[0]).toBe("United States");
    // Major still gets Statistics when the word is intentional
    const stats = buildFilterCandidates("Applied Statistics");
    expect(stats).toContain("Statistics");
  });

  it("yes/no normalization picks the right binary option", () => {
    expect(pickOptionLabel(["Yes", "No"], "true")).toMatchObject({
      ok: true,
      label: "Yes",
    });
    expect(pickOptionLabel(["Yes", "No"], "0")).toMatchObject({
      ok: true,
      label: "No",
    });
  });

  it("bare No selects OFCCP disability sentence, not decline", () => {
    // Live sandbox failure: ambiguous "No" matched both disability No and
    // "I do not want to answer" because "not".includes("no").
    const disability = [
      "Yes, I have a disability, or have had one in the past",
      "No, I do not have a disability and have not had one in the past",
      "I do not want to answer",
    ];
    expect(pickOptionLabel(disability, "No")).toMatchObject({
      ok: true,
      label:
        "No, I do not have a disability and have not had one in the past",
    });
    expect(pickOptionLabel(disability, "Yes")).toMatchObject({
      ok: true,
      label: "Yes, I have a disability, or have had one in the past",
    });
    // Decline is only via decline-ish expected, not bare No.
    const decline = pickOptionLabel(disability, "I do not want to answer");
    expect(decline.ok).toBe(true);
    if (decline.ok) {
      expect(decline.label).toMatch(/do not want to answer/i);
    }
  });

  it("veteran: full phrase and bare No pick non-protected veteran", () => {
    const veteran = [
      "I identify as one or more of the classifications of a protected veteran",
      "I am not a protected veteran",
      "I do not want to answer",
    ];
    expect(
      pickOptionLabel(veteran, "I am not a protected veteran"),
    ).toMatchObject({
      ok: true,
      label: "I am not a protected veteran",
    });
    expect(pickOptionLabel(veteran, "No")).toMatchObject({
      ok: true,
      label: "I am not a protected veteran",
    });
  });

  it("veteran: simplified board copy without 'protected' never flips polarity", () => {
    // Some boards drop "protected" from the negative option. The full profile
    // phrase must land on the negative row — never the "I identify as" row,
    // even though that row also contains the token "veteran" and sits first.
    const simplified = [
      "I identify as one or more of the classifications of a protected veteran",
      "I am not a veteran",
      "I do not want to answer",
    ];
    expect(
      pickOptionLabel(simplified, "I am not a protected veteran"),
    ).toMatchObject({ ok: true, label: "I am not a veteran" });
    // And the reverse phrasing still lands on the standard board copy.
    const standard = [
      "I identify as one or more of the classifications of a protected veteran",
      "I am not a protected veteran",
      "I do not want to answer",
    ];
    expect(pickOptionLabel(standard, "I am not a veteran")).toMatchObject({
      ok: true,
      label: "I am not a protected veteran",
    });
  });

  it("ambiguous and missing both refuse with evidence", () => {
    const ambiguous = pickOptionLabel(options, "United");
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.reason).toMatch(/ambiguous/);

    const missing = pickOptionLabel(options, "Atlantis");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/no option matches/);
    expect(pickOptionLabel(options, " ").ok).toBe(false);
  });

  it("a graduation year plus month names one seasonal option; a bare year does not", () => {
    const terms = ["Winter 2029", "Spring/Summer 2029", "Fall 2029"];
    const bare = pickOptionLabel(terms, "2029");
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.reason).toMatch(/ambiguous match for "2029"/);

    expect(pickOptionLabel(terms, "May 2029")).toMatchObject({
      ok: true,
      label: "Spring/Summer 2029",
      via: "synonym",
    });
    expect(pickOptionLabel(terms, "January 2029")).toMatchObject({
      ok: true,
      label: "Winter 2029",
    });
    expect(pickOptionLabel(terms, "September 2029")).toMatchObject({
      ok: true,
      label: "Fall 2029",
    });
    expect(pickOptionLabel(["Fall 2029", "Fall 2030"], "2029")).toMatchObject({
      ok: true,
      label: "Fall 2029",
      via: "unique_substring",
    });
  });
});

// Live 2026-08-28 (Databricks ×4): a places list can hold namesake cities
// past the ambiguity note's 5-entry display cap, so the bare plan city must
// gain the profile's state+country BEFORE matching — exact comma-part match
// then names one row regardless of how many namesakes the list carries.
describe("comboboxExpected (UNIT_CONFIRMED)", () => {
  const profile = { address: { state: "Maryland", country: "United States" } };

  it("composes city, state, country for a bare address.city", () => {
    expect(comboboxExpected("address.city", "Baltimore", profile)).toBe(
      "Baltimore, Maryland, United States",
    );
    expect(
      comboboxExpected("address.city", "Baltimore", {
        address: { state: "Maryland" },
      }),
    ).toBe("Baltimore, Maryland");
  });

  it("leaves comma-shaped, empty, and stateless values untouched", () => {
    expect(
      comboboxExpected("address.city", "Baltimore, Maryland, USA", profile),
    ).toBe("Baltimore, Maryland, USA");
    expect(comboboxExpected("address.city", "", profile)).toBe("");
    expect(comboboxExpected("address.city", "Baltimore", { address: {} })).toBe(
      "Baltimore",
    );
  });

  it("does not touch other canonical fields", () => {
    expect(comboboxExpected("email", "x@y.z", profile)).toBe("x@y.z");
    expect(comboboxExpected(null, "Baltimore", profile)).toBe("Baltimore");
  });
});

describe("labelsCompatible (UNIT_CONFIRMED)", () => {
  it("accepts dial-code collapse after country pick", () => {
    expect(labelsCompatible("United States +1", "+1")).toBe(true);
    expect(labelsCompatible("United States +1", "United States")).toBe(true);
    expect(labelsCompatible("May", "May")).toBe(true);
    expect(labelsCompatible("Maryland", "MD")).toBe(true);
    expect(labelsCompatible("MD", "Maryland")).toBe(true);
    expect(labelsCompatible("Yes", null)).toBe(false);
  });
});

describe("valuesMatch country dial + phone (via greenhouseVerify fixture helpers)", () => {
  // Imported pure path is package-private; assert through exported label rules
  // plus a small isolated re-export surface is overkill — spot-check public
  // labelsCompatible + pickOptionLabel already cover commit side. Profile
  // "United States" vs "+1" is handled inside fill.ts valuesMatch; covered
  // by live FILL_VERIFY runs rather than private-function export.
  it("pickOptionLabel keeps US distinct from Canada under shared +1", () => {
    const countries = ["United States +1", "Canada +1", "United Kingdom +44"];
    expect(pickOptionLabel(countries, "United States")).toMatchObject({
      label: "United States +1",
    });
    expect(pickOptionLabel(countries, "Canada")).toMatchObject({
      label: "Canada +1",
    });
  });
});

describe("combobox interaction on fixture (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("fixture_fill");

  it("detects control kinds on the live DOM", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      expect(await detectControlKind(page.locator("#country"))).toBe(
        "combobox",
      );
      expect(await detectControlKind(page.locator("#degree_native"))).toBe(
        "native_select",
      );
      expect(await detectControlKind(page.locator("#first_name"))).toBe(
        "text",
      );
    });
  }, 30_000);

  it("fills and commits a combobox; read-back sees the committed label", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      const loc = page.locator("#country");
      expect(await readComboboxValue(loc)).toBeNull();
      const result = await fillComboboxControl(page, loc, "United States");
      expect(result.committed).toBe(true);
      expect(result.selectedLabel).toBe("United States");
      expect(await readComboboxValue(loc)).toBe("United States");
      // The filter input carries no residue.
      expect(await loc.inputValue()).toBe("");
    });
  }, 30_000);

  it("clicks United States in a Paylocity-style listbox with no role=option (FIXTURE_CONFIRMED)", async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="pcty-input-select-full-container" id="country-select-wrapper"
           aria-haspopup="listbox" aria-owns="country-dropdown-list-container">
        <div class="input-select-input-single-value" id="country-display">Select a country</div>
        <div class="pcty-input-select__input">
          <input id="country" aria-autocomplete="list" />
        </div>
        <div class="pcty-input-select__dropdown-icon" aria-label="expand">v</div>
      </div>
      <div id="country-dropdown-list-container" hidden></div>
      <script>
        const input = document.getElementById("country");
        const list = document.getElementById("country-dropdown-list-container");
        const display = document.getElementById("country-display");
        const expand = document.querySelector('[aria-label="expand"]');
        const open = () => {
          list.hidden = false;
          list.innerHTML = "<div>Canada</div><div>United Kingdom</div><div>United States</div>";
        };
        expand.addEventListener("click", open);
        list.addEventListener("click", (e) => {
          const t = e.target && e.target.textContent.trim();
          if (!t) return;
          display.textContent = t;
          list.hidden = true;
          list.innerHTML = "";
        });
      </script>
    </body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      const loc = page.locator("#country");
      const result = await fillComboboxControl(page, loc, "United States");
      expect(result.committed).toBe(true);
      expect(result.selectedLabel).toBe("United States");
      expect(await page.locator("#country-display").innerText()).toBe(
        "United States",
      );
    });
  }, 30_000);

  const consentFixture = (option: string) => `<!DOCTYPE html><html><body>
      <div aria-haspopup="listbox" aria-owns="consent-list" class="pcty-input-select-full-container">
        <div id="consent-display" class="input-select-input-single-value">Select...</div>
        <input id="consent" aria-autocomplete="list" />
        <div aria-label="expand">v</div>
      </div>
      <div id="consent-list" role="listbox" hidden></div>
      <script>
        const input = document.getElementById("consent");
        const list = document.getElementById("consent-list");
        const display = document.getElementById("consent-display");
        const open = () => { list.hidden = false; list.innerHTML = '<div role="option">${option}</div>'; };
        input.addEventListener("click", open);
        document.querySelector('[aria-label="expand"]').addEventListener("click", open);
        list.addEventListener("click", (e) => {
          display.textContent = e.target.textContent.trim();
          list.hidden = true; list.innerHTML = "";
        });
      </script>
    </body></html>`;

  it("sole consent option accepts an affirmative plan value (samsara Acknowledge/Confirm)", async () => {
    // Live 2026-08-29: "Processing of Personal Data" plans "Yes"; the menu's
    // only option is "Acknowledge/Confirm". Affirmative → sole consent
    // option is a synonym pick, not authorship.
    await withFixtureHtmlPage(consentFixture("Acknowledge/Confirm"), async (page) => {
      const result = await fillComboboxControl(page, page.locator("#consent"), "Yes");
      expect(result.committed).toBe(true);
      expect(result.selectedLabel).toBe("Acknowledge/Confirm");
      expect(result.pickVia).toBe("synonym");
    });
  }, 30_000);

  it("sole consent option still refuses a NON-affirmative plan value", async () => {
    await withFixtureHtmlPage(consentFixture("Acknowledge/Confirm"), async (page) => {
      const result = await fillComboboxControl(page, page.locator("#consent"), "No");
      expect(result.committed).toBe(false);
    });
  }, 30_000);

  it("a sole NON-consent option refuses an affirmative plan value", async () => {
    await withFixtureHtmlPage(consentFixture("Blue"), async (page) => {
      const result = await fillComboboxControl(page, page.locator("#consent"), "Yes");
      expect(result.committed).toBe(false);
    });
  }, 30_000);

  it("picks MD from a Paylocity-style state list when the plan says Maryland (FIXTURE_CONFIRMED)", async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="pcty-input-select-full-container" id="state-select-wrapper"
           aria-haspopup="listbox" aria-owns="state-dropdown-list-container">
        <div class="input-select-input-single-value" id="state-display">Select a state</div>
        <div class="pcty-input-select__input">
          <input id="state" aria-autocomplete="list" />
        </div>
        <div class="pcty-input-select__dropdown-icon" aria-label="expand">v</div>
      </div>
      <div id="state-dropdown-list-container" hidden></div>
      <script>
        const list = document.getElementById("state-dropdown-list-container");
        const display = document.getElementById("state-display");
        const expand = document.querySelector('[aria-label="expand"]');
        const rows = ["AL","CA","MD","NY","VA"];
        const open = () => {
          list.hidden = false;
          list.innerHTML = rows.map((s) => "<div>" + s + "</div>").join("");
        };
        expand.addEventListener("click", open);
        list.addEventListener("click", (e) => {
          const t = e.target && e.target.textContent.trim();
          if (!t) return;
          display.textContent = t;
          list.hidden = true;
          list.innerHTML = "";
        });
      </script>
    </body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      const result = await fillComboboxControl(
        page,
        page.locator("#state"),
        "Maryland",
      );
      expect(result.committed).toBe(true);
      expect(result.selectedLabel).toBe("MD");
      expect(await page.locator("#state-display").innerText()).toBe("MD");
    });
  }, 30_000);

  it("commits the doubled places row for a bare-city plan value (FIXTURE_CONFIRMED, live 2026-08-28)", async () => {
    // Greenhouse candidate-location shape that blocked two Figma fills:
    // the places dropdown lists the true row twice plus prefix/suffix towns.
    const html = `<!DOCTYPE html><html><body>
      <div class="select__control" aria-haspopup="listbox" aria-owns="location-dropdown-list">
        <div class="select__single-value" id="location-display"></div>
        <input id="candidate-location" aria-autocomplete="list" />
        <div class="select__dropdown-icon" aria-label="expand">v</div>
      </div>
      <div id="location-dropdown-list" hidden></div>
      <script>
        const list = document.getElementById("location-dropdown-list");
        const display = document.getElementById("location-display");
        const expand = document.querySelector('[aria-label="expand"]');
        const rows = [
          "Baltimore, Maryland, United States",
          "Baltimore, Maryland, United States",
          "New Baltimore, Michigan, United States",
          "New Baltimore, Virginia, United States",
          "Baltimore Highlands, Maryland, United States",
        ];
        const open = () => {
          list.hidden = false;
          list.innerHTML = rows.map((s) => "<div>" + s + "</div>").join("");
        };
        expand.addEventListener("click", open);
        list.addEventListener("click", (e) => {
          const t = e.target && e.target.textContent.trim();
          if (!t) return;
          display.textContent = t;
          list.hidden = true;
          list.innerHTML = "";
        });
      </script>
    </body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      const result = await fillComboboxControl(
        page,
        page.locator("#candidate-location"),
        "Baltimore",
      );
      expect(result.committed).toBe(true);
      expect(result.selectedLabel).toBe("Baltimore, Maryland, United States");
      expect(await page.locator("#location-display").innerText()).toBe(
        "Baltimore, Maryland, United States",
      );
    });
  }, 30_000);

  it("does not reopen a Paylocity country that already shows the value (FIXTURE_CONFIRMED)", async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="pcty-input-select-full-container" id="country-select-wrapper">
        <div class="input-select-input-single-value">United States</div>
        <div class="pcty-input-select__input">
          <input id="country" aria-autocomplete="list" value="" />
        </div>
      </div>
    </body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      expect(await readComboboxValue(page.locator("#country"))).toBe(
        "United States",
      );
      const result = await fillComboboxControl(
        page,
        page.locator("#country"),
        "United States",
      );
      expect(result.committed).toBe(true);
      expect(result.notes.join(" ")).toMatch(/already committed/);
      expect(await page.locator("#country").inputValue()).toBe("");
    });
  }, 30_000);

  it("no matching option → uncommitted, no residue, loud notes", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      const loc = page.locator("#country");
      const result = await fillComboboxControl(page, loc, "Atlantis");
      expect(result.committed).toBe(false);
      expect(result.notes.join(" ")).toMatch(/no option matches/);
      expect(await readComboboxValue(loc)).toBeNull();
      expect(await loc.inputValue()).toBe("");
    });
  }, 30_000);

  it("greenhouseFillFromPlan routes comboboxes and native selects correctly", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      const meta = new Map<string, FieldMeta>([
        ["country", { type: "select", inputId: "country" }],
        ["work_auth", { type: "text", inputId: "work_auth" }],
        ["degree_native", { type: "select", inputId: "degree_native" }],
      ]);
      const entries = [
        entry(),
        entry({
          field_id: "work_auth",
          label: "Are you legally authorized to work?",
          type: "text",
          canonical_field: "work_authorization",
          value: "Yes",
        }),
        entry({
          field_id: "degree_native",
          label: "Degree",
          canonical_field: "degree",
          value: "Bachelor of Science",
        }),
      ];
      const fill = await greenhouseFillFromPlan(page, entries, meta);
      expect(fill.errors).toEqual([]);
      expect(fill.filled).toHaveLength(3);

      const verify = await greenhouseVerifyFromPlan(page, entries, meta);
      expect(verify.passed).toBe(true);
      // UI truth: committed labels, not filter text.
      expect(await readComboboxValue(page.locator("#work_auth"))).toBe("Yes");
    });
  }, 30_000);

  it("verify is FALSE for a half-open combobox with filter text (the live bug)", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      const loc = page.locator("#work_auth");
      // Reproduce the old behavior: type into the filter, never commit.
      await loc.click();
      await loc.fill("Yes");
      expect(await loc.inputValue()).toBe("Yes"); // the old read would pass
      const meta = new Map<string, FieldMeta>([
        ["work_auth", { type: "text", inputId: "work_auth" }],
      ]);
      const verify = await greenhouseVerifyFromPlan(
        page,
        [
          entry({
            field_id: "work_auth",
            label: "Are you legally authorized to work?",
            type: "text",
            canonical_field: "work_authorization",
            value: "Yes",
          }),
        ],
        meta,
      );
      expect(verify.passed).toBe(false); // committed display still placeholder
    });
  }, 30_000);

  it("healer honesty: un-committable combobox ends still_failing with truthful notes", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      const report = await healFailedFillEntries({
        page,
        failedEntries: [
          entry({
            field_id: "country",
            label: "Country",
            value: "Atlantis", // not an option — must never appear anywhere
          }),
        ],
      });
      expect(report.healed).toEqual([]);
      expect(report.still_failing).toEqual(["country"]);
      expect(await readComboboxValue(page.locator("#country"))).toBeNull();
    });
  }, 60_000);

  it("healer heals a combobox with a REAL option after relocation", async () => {
    await withFixtureHtmlPage(fixtureHtml, async (page) => {
      // Meta drift: entry points at a dead id; healer relocates by label,
      // then the combobox-aware retry commits a genuine option.
      const report = await healFailedFillEntries({
        page,
        failedEntries: [
          entry({
            field_id: "country_old",
            label: "Country",
            value: "United States",
          }),
        ],
      });
      expect(report.healed).toEqual(["country_old"]);
      expect(await readComboboxValue(page.locator("#country"))).toBe(
        "United States",
      );
    });
  }, 30_000);

  it("commits a native role=combobox whose value lives on the input (FIXTURE_CONFIRMED)", async () => {
    const html = `<!doctype html><html><body>
      <label for="q_tz">Which time zone will you primarily frobnicate from?</label>
      <div class="combo">
        <input id="q_tz" name="q_tz" role="combobox" aria-autocomplete="list"
               autocomplete="off" placeholder="Select..." />
        <div id="q_tz_list" class="combo-list" style="display:none" role="listbox"></div>
      </div>
      <script>
        const TZ = ['Eastern (US)', 'Central (US)', 'Mountain (US)', 'Pacific (US)'];
        const tz = document.getElementById('q_tz');
        const list = document.getElementById('q_tz_list');
        const renderList = (filter) => {
          const items = TZ.filter((t) => !filter || t.toLowerCase().includes(filter.toLowerCase()));
          list.innerHTML = items.map((t) => '<div role="option">' + t + '</div>').join('');
          list.style.display = 'block';
        };
        tz.addEventListener('focus', () => renderList(''));
        tz.addEventListener('click', () => renderList(tz.value));
        tz.addEventListener('input', () => renderList(tz.value));
        list.addEventListener('click', (e) => {
          const t = e.target.closest('[role=option]');
          if (t) { tz.value = t.textContent; list.style.display = 'none'; }
        });
      </script>
    </body></html>`;
    await withFixtureHtmlPage(html, async (page) => {
      const loc = page.locator("#q_tz");
      expect(await detectControlKind(loc)).toBe("combobox");
      expect(await readComboboxValue(loc)).toBeNull();
      const result = await fillComboboxControl(page, loc, "Eastern (US)");
      expect(result.committed).toBe(true);
      expect(result.selectedLabel).toBe("Eastern (US)");
      expect(await readComboboxValue(loc)).toBe("Eastern (US)");
      expect(await loc.inputValue()).toBe("Eastern (US)");
    });
  }, 30_000);
});

describe("duplicate rows and one qualified row are not ambiguity (live Devon Energy Workday 2026-10-04)", () => {
  it('picks "Python (Programming Language)" from a skills list that repeats it and pads with look-alikes', () => {
    const options = [
      "Python (Programming Language)",
      "Python (Programming Language)",
      "Python IDLE",
      "Python IDLE",
      "Python Scripting",
      "Pythonic Testing",
      "Jython",
    ];
    expect(pickOptionLabel(options, "Python")).toMatchObject({ ok: true, label: "Python (Programming Language)" });
  });

  it("the same label twice is one candidate", () => {
    expect(pickOptionLabel(["SQL", "SQL"], "SQL")).toMatchObject({ ok: true, label: "SQL" });
    expect(pickOptionLabel(["Data Science Track", "Data Science Track"], "Data Science")).toMatchObject({ ok: true, label: "Data Science Track" });
  });

  it("genuinely different rows are still refused by name", () => {
    const r = pickOptionLabel(["Python IDLE", "Python Scripting"], "Python");
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/ambiguous match for "Python" \(2 candidates\)/);
    // two different qualified forms are two answers, not one
    expect(pickOptionLabel(["Python (Programming Language)", "Python (Snake)"], "Python").ok).toBe(false);
  });
});
