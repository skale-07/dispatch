import { describe, expect, it } from "vitest";
import {
  clickPastStrayPopup,
  fillComboboxControl,
  HOW_HEARD_CLASS_PATTERNS,
} from "../../src/ats/greenhouse/comboboxFill.js";
import { comboboxAlternates } from "../../src/ats/greenhouse/fill.js";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";

/**
 * Day32 Workday walls, browser halves. FIXTURE_CONFIRMED.
 *
 * #277 (live Leidos 2026-09-12, PIMCO wd1 2026-09-14): Workday renders
 * popups in portals, so "first visible listbox in document order" returned
 * the phone COUNTRY-CODE list for `source--source` — how-did-you-hear
 * harvested "United States of America (+1)" and the last-resort rung
 * picked it. The fixture puts a stale listbox FIRST in the DOM, far from
 * the control; the control's own popup opens directly beneath it.
 *
 * Negative control: with the proximity rule removed, the stale list is
 * read, no social-media row exists there, and the pick is "United States
 * of America (+1)" (the operator-directive first-option rung) — this test
 * then fails on the label.
 */
const PORTAL_LISTBOXES = `<!DOCTYPE html><html><body style="margin:0">
  <ul id="stale" role="listbox" style="position:absolute;top:0;left:0;width:300px;background:#eee;list-style:none;margin:0;padding:4px">
    <li role="option">United States of America (+1)</li>
    <li role="option">Uruguay (+598)</li>
  </ul>
  <div style="height:420px"></div>
  <div data-automation-id="formField-source" style="position:relative;width:320px">
    <button id="source--source" type="button" aria-haspopup="listbox" aria-expanded="false"
      style="width:300px;height:36px">Select One</button>
  </div>
  <ul id="src-list" role="listbox" style="display:none;position:absolute;top:470px;left:0;width:300px;background:#fff;list-style:none;margin:0;padding:4px">
    <li role="option">Select One</li>
    <li role="option">Employee Referral</li>
    <li role="option">Career Fair</li>
    <li role="option">Social Networking Site</li>
    <li role="option">Job Board</li>
  </ul>
  <script>
    const btn = document.getElementById('source--source');
    const list = document.getElementById('src-list');
    btn.addEventListener('click', () => {
      const open = list.style.display !== 'none';
      list.style.display = open ? 'none' : 'block';
      btn.setAttribute('aria-expanded', open ? 'false' : 'true');
    });
    for (const li of list.querySelectorAll('li')) {
      li.addEventListener('click', () => {
        btn.textContent = li.textContent;
        list.style.display = 'none';
        btn.setAttribute('aria-expanded', 'false');
      });
    }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') list.style.display = 'none'; });
  </script>
</body></html>`;

/**
 * Live rb.wd5 2026-09-14 (app 02302b66): a country popper stayed open
 * (`data-popper-reference-hidden`) over the name/address inputs, every
 * click timed out ("<div>Uruguay</div> … intercepts pointer events") and
 * six fields failed verify. Escape closes the real popper; the fixture
 * does the same.
 */
const STRAY_POPPER = `<!DOCTYPE html><html><body style="margin:0">
  <div style="height:80px"></div>
  <label>First Name <input id="name--legalName--firstName" style="width:240px;height:30px" /></label>
  <div id="popper" data-popper-placement="bottom" data-popper-reference-hidden=""
       style="position:absolute;top:60px;left:0;width:400px;height:120px;background:#ddd"><div>Uruguay</div></div>
  <script>
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') document.getElementById('popper')?.remove();
    });
  </script>
</body></html>`;

/**
 * Operator directive 2026-09-14: "whenever you search something up in a
 * dropdown, clicking Enter is the best way to see if it's actually there".
 * Live rb.wd5 Field of Study: 337 harvested rows, "Computer Science" never
 * surfaced after typing; the tenant commits the typed match on Enter. The
 * fixture is that widget: a Workday `selectinput` search box whose
 * suggestions never render, and whose Enter commits the top match as a
 * chip in `selectedItemList`. Negative control: without the Enter rung
 * the fill ends "no option matches".
 */
const ENTER_COMMITS = `<!DOCTYPE html><html><body style="margin:0">
  <div style="height:120px"></div>
  <div data-automation-id="formField-fieldOfStudy" data-fkit-id="education-7--fieldOfStudy">
    <div data-automation-id="multiSelectContainer" data-uxi-widget-type="multiselect" id="ms-fos">
      <div data-automation-id="multiselectInputContainer">
        <input id="education-7--fieldOfStudy" placeholder="Search" autocomplete="off" data-uxi-widget-type="selectinput" data-uxi-multiselect-id="ms-fos" style="width:280px;height:30px" />
      </div>
      <ul role="listbox" data-automation-id="selectedItemList" aria-label="items selected" id="chips"></ul>
    </div>
  </div>
  <ul role="listbox" id="results" style="display:none;position:absolute;top:160px;left:0;width:280px;background:#fff;list-style:none;margin:0;padding:4px"></ul>
  <script>
    // The live shape: the popup opens on click and only ever paints the
    // first rows of the catalog (virtualized) — the typed match is not
    // among them — while Enter commits the catalog's own top match.
    const catalog = ['Accounting', 'Actuarial Science', 'Computer Science', 'Computer Engineering', 'Theology'];
    const input = document.getElementById('education-7--fieldOfStudy');
    const results = document.getElementById('results');
    function paint() {
      results.innerHTML = catalog.slice(0, 2).map((c) => '<li role="option" data-automation-id="promptOption">' + c + '</li>').join('');
      results.style.display = 'block';
    }
    input.addEventListener('click', paint);
    input.addEventListener('focus', paint);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { results.style.display = 'none'; return; }
      if (e.key !== 'Enter') return;
      const q = input.value.trim().toLowerCase();
      const hit = catalog.find((c) => c.toLowerCase().startsWith(q));
      if (!hit) return;
      const li = document.createElement('li');
      li.setAttribute('data-automation-id', 'selectedItem');
      li.textContent = hit;
      document.getElementById('chips').appendChild(li);
      input.value = '';
      results.style.display = 'none';
    });
  </script>
</body></html>`;

describe("Enter after typing surfaces or commits the searched option (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("safe");

  it("commits Computer Science through Enter when the suggestion list never renders", async () => {
    await withFixtureHtmlPage(ENTER_COMMITS, async (page) => {
      const r = await fillComboboxControl(page, page.locator("#education-7--fieldOfStudy"), "Computer Science");
      expect(r.committed).toBe(true);
      expect(r.selectedLabel).toBe("Computer Science");
      expect(r.notes.join(" | ")).toMatch(/\+ Enter committed "Computer Science"/);
      expect(await page.locator("#chips li").allTextContents()).toEqual(["Computer Science"]);
    });
  }, 60_000);
});

/**
 * Live Amgen wd1 2026-11-25 (education Degree, app a8e40aa8): the Field of
 * Study multiselect left its popup open (Escape does not close it), the
 * Degree button's own popup painted late, and "no unseen listbox" fell
 * through to the stale list — the pick ground against skills ("Computer
 * and Information Science | Python …"), the REQUIRED Degree stayed empty
 * and the page refused Next. The fixture is that page: a stubborn popup
 * far above, Skills chips rendered as promptOption rows, and a Degree
 * popup that paints 700 ms after the click.
 */
function stalePopupPage(opts: { degreeOpens: boolean }): string {
  return `<!DOCTYPE html><html><body style="margin:0">
  <ul id="fos-popup" role="listbox" style="position:absolute;top:0;left:0;width:300px;background:#eee;list-style:none;margin:0;padding:4px">
    <li role="option" data-automation-id="promptOption">Computer and Information Science</li>
    <li role="option" data-automation-id="promptOption">Computer Engineering</li>
  </ul>
  <div style="height:200px"></div>
  <div data-automation-id="multiSelectContainer" style="width:300px">
    <input id="skills" placeholder="Search" style="width:280px;height:30px" />
    <ul role="listbox" data-automation-id="selectedItemList" aria-label="items selected">
      <li role="option" data-automation-id="promptOption">Python</li>
      <li role="option" data-automation-id="promptOption">Python (Programming Language)</li>
    </ul>
  </div>
  <div style="height:240px"></div>
  <div data-automation-id="formField-degree" style="position:relative;width:320px">
    <button id="education-81--degree" type="button" aria-haspopup="listbox" aria-expanded="false"
      aria-label="Degree Select One Required" style="width:300px;height:36px">Select One</button>
  </div>
  <ul id="degree-list" role="listbox" style="display:none;position:absolute;top:540px;left:0;width:300px;background:#fff;list-style:none;margin:0;padding:4px">
    <li role="option" data-automation-id="promptOption">Select One</li>
    <li role="option" data-automation-id="promptOption">Bachelor of Arts</li>
    <li role="option" data-automation-id="promptOption">Bachelor of Science</li>
    <li role="option" data-automation-id="promptOption">Master of Science</li>
  </ul>
  <script>
    const btn = document.getElementById('education-81--degree');
    const list = document.getElementById('degree-list');
    btn.addEventListener('click', () => {
      if (!${opts.degreeOpens}) return;
      const open = list.style.display !== 'none';
      if (open) { list.style.display = 'none'; btn.setAttribute('aria-expanded', 'false'); return; }
      setTimeout(() => { list.style.display = 'block'; btn.setAttribute('aria-expanded', 'true'); }, 700);
    });
    for (const li of list.querySelectorAll('li')) {
      li.addEventListener('click', () => {
        btn.textContent = li.textContent;
        list.style.display = 'none';
        btn.setAttribute('aria-expanded', 'false');
      });
    }
    // The stale popup ignores Escape; only the Degree list closes on it.
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') list.style.display = 'none'; });
  </script>
</body></html>`;
}

describe("a popup another control left open is never this control's list (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("safe");

  it("waits for the click's own late popup and picks the degree from it, not from the stale list", async () => {
    await withFixtureHtmlPage(stalePopupPage({ degreeOpens: true }), async (page) => {
      const btn = page.locator("#education-81--degree");
      const r = await fillComboboxControl(page, btn, "Bachelor of Science");
      expect(r.committed).toBe(true);
      expect(r.selectedLabel).toBe("Bachelor of Science");
      expect(await btn.textContent()).toBe("Bachelor of Science");
      expect(r.notes.join(" | ")).not.toMatch(/Computer and Information Science|Python/);
      expect(r.notes.join(" | ")).not.toMatch(/popup already open/);
    });
  }, 60_000);

  it("a click that opens nothing refuses loudly instead of reading the stale list or the chips", async () => {
    await withFixtureHtmlPage(stalePopupPage({ degreeOpens: false }), async (page) => {
      const btn = page.locator("#education-81--degree");
      const r = await fillComboboxControl(page, btn, "Bachelor of Science");
      expect(r.committed).toBe(false);
      expect(r.notes.join(" | ")).toMatch(/listbox did not open after click/);
      expect(r.notes.join(" | ")).not.toMatch(/Computer and Information Science|Python/);
    });
  }, 60_000);

  it("the options named in a refusal are the list's rows, never a multiselect's selected chips", async () => {
    await withFixtureHtmlPage(stalePopupPage({ degreeOpens: true }), async (page) => {
      const btn = page.locator("#education-81--degree");
      const r = await fillComboboxControl(page, btn, "Doctorate");
      expect(r.committed).toBe(false);
      const joined = r.notes.join(" | ");
      expect(joined).toMatch(/no option matches "Doctorate"/);
      expect(joined).toMatch(/Bachelor of Science/);
      expect(joined).not.toMatch(/Python/);
    });
  }, 60_000);
});

/**
 * Live Oracle HCM cx-select (VM lanes 2026-11-26): a typeahead combobox
 * whose menu closes when its input blurs. The mouse pick lands on a
 * closing list and nothing commits ("picked … from open list; commit not
 * confirmed: display shows placeholder"); typing the label and pressing
 * Enter commits.
 */
const BLUR_CLOSES_MENU = `<!DOCTYPE html><html><body style="margin:0">
  <div style="height:60px"></div>
  <div class="cx-select-container">
    <input id="300001104178912-15" type="text" role="combobox" aria-autocomplete="list" aria-haspopup="listbox"
      aria-controls="300001104178912-15-listbox" aria-expanded="false" class="cx-select-input" style="width:280px;height:30px" />
  </div>
  <ul id="300001104178912-15-listbox" role="listbox" style="display:none;position:absolute;top:100px;left:0;width:280px;background:#fff;list-style:none;margin:0;padding:4px"></ul>
  <script>
    const input = document.getElementById('300001104178912-15');
    const list = document.getElementById('300001104178912-15-listbox');
    const options = ["Associate's Degree", "Bachelor's Degree", "Master's Degree", "Doctorate"];
    function paint() {
      const q = input.value.trim().toLowerCase();
      list.innerHTML = options.filter((o) => !q || o.toLowerCase().includes(q)).map((o) => '<li role="option">' + o + '</li>').join('');
      list.style.display = 'block';
      input.setAttribute('aria-expanded', 'true');
    }
    input.addEventListener('focus', paint);
    input.addEventListener('click', paint);
    input.addEventListener('input', paint);
    // The widget closes on blur — before a mouse click on an option lands.
    input.addEventListener('blur', () => { list.style.display = 'none'; input.setAttribute('aria-expanded', 'false'); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { list.style.display = 'none'; return; }
      if (e.key !== 'Enter') return;
      const q = input.value.trim().toLowerCase();
      const hit = options.find((o) => o.toLowerCase() === q) || options.find((o) => o.toLowerCase().includes(q));
      if (hit) { input.value = hit; list.style.display = 'none'; input.setAttribute('aria-expanded', 'false'); }
    });
  </script>
</body></html>`;

/**
 * The cx-select contract read from Oracle's bundle (2026-11-26): blur
 * closes the list on a short timer; Enter is ignored while the list is
 * closed; Enter with a highlighted row commits that row; ArrowDown opens
 * the list and highlights the first row. No exact-label Enter here, so
 * only the ArrowDown rung can commit.
 */
const HIGHLIGHT_REQUIRED = `<!DOCTYPE html><html><body style="margin:0">
  <div style="height:60px"></div>
  <input id="gpa-15" type="text" role="combobox" aria-autocomplete="list" aria-haspopup="listbox"
    aria-controls="gpa-15-listbox" aria-expanded="false" class="cx-select-input" style="width:280px;height:30px" />
  <ul id="gpa-15-listbox" role="listbox" style="display:none;position:absolute;top:100px;left:0;width:280px;background:#fff;list-style:none;margin:0;padding:4px"></ul>
  <script>
    const input = document.getElementById('gpa-15');
    const list = document.getElementById('gpa-15-listbox');
    const options = ["3.5", "3.6", "3.7", "3.8", "3.9", "4.0"];
    let rows = [];
    let active = -1;
    let closeTimer = null;
    function paint() {
      const q = input.value.trim().toLowerCase();
      rows = options.filter((o) => !q || o.toLowerCase().includes(q));
      list.innerHTML = rows.map((o, i) => '<li role="option" aria-selected="' + (i === active) + '">' + o + '</li>').join('');
      list.style.display = 'block';
      input.setAttribute('aria-expanded', 'true');
    }
    function close() { list.style.display = 'none'; input.setAttribute('aria-expanded', 'false'); active = -1; }
    input.addEventListener('click', paint);
    input.addEventListener('input', () => { active = -1; paint(); });
    input.addEventListener('blur', () => { closeTimer = setTimeout(close, 150); });
    input.addEventListener('focus', () => { if (closeTimer) clearTimeout(closeTimer); });
    input.addEventListener('keydown', (e) => {
      const open = list.style.display === 'block';
      if (e.key === 'Escape') { close(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) { active = 0; paint(); } else { active = (active + 1) % rows.length; paint(); } return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!open || active < 0) return;
        input.value = rows[active]; close();
      }
    });
  </script>
</body></html>`;

describe("a typeahead select that closes on blur commits through its keyboard path (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("safe");

  it("a widget that commits only a highlighted row takes ArrowDown + Enter after the lost mouse pick", async () => {
    await withFixtureHtmlPage(HIGHLIGHT_REQUIRED, async (page) => {
      const input = page.locator('[id="gpa-15"]');
      const r = await fillComboboxControl(page, input, "3.7");
      const joined = r.notes.join(" | ");
      expect(r.committed, joined).toBe(true);
      expect(await input.inputValue(), joined).toBe("3.7");
      expect(joined).toMatch(/ArrowDown \+ Enter committed "3\.7"/);
    });
  }, 60_000);

  it("a mouse pick that never commits falls through to typing the label and Enter", async () => {
    await withFixtureHtmlPage(BLUR_CLOSES_MENU, async (page) => {
      // Oracle's ids start with a digit: attribute form, never "#…".
      const input = page.locator('[id="300001104178912-15"]');
      const r = await fillComboboxControl(page, input, "Bachelor's Degree");
      const joined = r.notes.join(" | ");
      expect(r.committed, joined).toBe(true);
      expect(await input.inputValue(), joined).toBe("Bachelor's Degree");
    });
  }, 60_000);
});

describe("Workday listbox targeting + stray popups (FIXTURE_CONFIRMED)", () => {
  useIsolatedFillEnv("safe");

  it("reads the control's OWN popup, not the first listbox in the DOM, and picks a social-media row for LinkedIn", async () => {
    await withFixtureHtmlPage(PORTAL_LISTBOXES, async (page) => {
      const btn = page.locator("#source--source");
      const r = await fillComboboxControl(page, btn, "LinkedIn", {
        alternates: comboboxAlternates("how_heard", "LinkedIn"),
        classPatterns: HOW_HEARD_CLASS_PATTERNS,
        allowOtherFallback: true,
        lastResortFirstOption: true,
      });
      expect(r.notes.join(" | ")).not.toMatch(/United States/);
      expect(r.selectedLabel).toBe("Social Networking Site");
      expect(r.committed).toBe(true);
      expect(await btn.textContent()).toBe("Social Networking Site");
    });
  }, 60_000);

  it("a click intercepted by a stray popper is retried once after dismissing it", async () => {
    await withFixtureHtmlPage(STRAY_POPPER, async (page) => {
      const input = page.locator("#name--legalName--firstName");
      // Negative control: the plain click cannot land.
      await expect(input.click({ timeout: 1_000 })).rejects.toThrow(/Timeout|intercepts/);
      const r = await clickPastStrayPopup(page, input, { timeoutMs: 1_500 });
      expect(r.recovered).toBe(true);
      expect(await page.locator("#popper").count()).toBe(0);
      await input.fill("Shubham");
      expect(await input.inputValue()).toBe("Shubham");
    });
  }, 60_000);
});
