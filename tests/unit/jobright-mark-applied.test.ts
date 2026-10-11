import { describe, expect, it } from "vitest";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { markCardAlreadyApplied } from "../../src/jobright/markApplied.js";

/**
 * A synthetic feed shaped like the 2026-07-18 capture (card root carries the
 * job id; "…" is an Ant dropdown trigger) with the menu the operator's
 * 2026-10-10 screenshot shows. The menu is rendered outside the card, as
 * Ant portals it. FIXTURE_CONFIRMED only: the live menu markup is unverified.
 */
function feedHtml(options: {
  open: "click" | "hover";
  items?: string[];
  /** What "Already Applied" does to the card. */
  onApplied?: "remove" | "nothing" | "wipe";
}): string {
  const items = options.items ?? ["Remove From List", "Already Applied", "Share", "Report Issue"];
  const ids = ["6a51c40f8d7d3e6cf1cc296d", "6a552bac4119652ff3863dcb"];
  const cards = ids
    .map(
      (id) => `
      <div id="${id}" class="job-card-flag-classname index_job-card__oqX1M">
        <a href="/jobs/info/${id}"><span class="index_job-title__Riiip">Data Science Intern</span></a>
        <div class="ant-space-compact ant-dropdown-button index_job-more-button__SZa1t">
          <img alt="more-options" class="ant-dropdown-trigger" width="16" height="16" data-card="${id}">
        </div>
      </div>`,
    )
    .join("");
  return `<!doctype html><html><body>
    <div id="feed">${cards}</div>
    <div id="log"></div>
    <div class="ant-dropdown ant-dropdown-hidden" style="display:none">
      <ul class="ant-dropdown-menu" role="menu">
        ${items.map((t) => `<li class="ant-dropdown-menu-item" role="menuitem"><span>${t}</span></li>`).join("")}
      </ul>
    </div>
    <script>
      var menu = document.querySelector(".ant-dropdown");
      var current = null;
      function show(id) { current = id; menu.classList.remove("ant-dropdown-hidden"); menu.style.display = "block"; }
      function hide() { menu.classList.add("ant-dropdown-hidden"); menu.style.display = "none"; }
      document.querySelectorAll(".ant-dropdown-trigger").forEach(function (t) {
        t.addEventListener(${JSON.stringify(options.open === "hover" ? "mouseenter" : "click")}, function () {
          if (${options.open === "click"} && current === t.dataset.card && menu.style.display === "block") { hide(); return; }
          show(t.dataset.card);
        });
      });
      document.addEventListener("keydown", function (e) { if (e.key === "Escape") hide(); });
      menu.querySelectorAll("li").forEach(function (li) {
        li.addEventListener("click", function () {
          document.getElementById("log").textContent += "[" + li.textContent.trim() + ":" + current + "]";
          if (li.textContent.trim() === "Already Applied" && ${options.onApplied !== "nothing"}) {
            if (${options.onApplied === "wipe"}) document.getElementById("feed").innerHTML = "";
            else document.getElementById(current).remove();
          }
          hide();
        });
      });
    </script>
  </body></html>`;
}

const TARGET = "6a51c40f8d7d3e6cf1cc296d";
const OTHER = "6a552bac4119652ff3863dcb";

describe("markCardAlreadyApplied (FIXTURE_CONFIRMED)", () => {
  for (const open of ["click", "hover"] as const) {
    it(`clicks only the target card's "Already Applied" (${open}-opened menu) and reads back that the card left`, async () => {
      await withFixtureHtmlPage(feedHtml({ open }), async (page) => {
        const outcome = await markCardAlreadyApplied(page, TARGET);
        expect(outcome).toEqual({ jobright_job_id: TARGET, status: "marked" });
        expect(await page.locator("#log").textContent()).toBe(`[Already Applied:${TARGET}]`);
        expect(await page.locator(`[id="${TARGET}"]`).count()).toBe(0);
        expect(await page.locator(`[id="${OTHER}"]`).count()).toBe(1);
      });
    });
  }

  it("a menu left open by another card is closed first, so the click lands on the target's own menu", async () => {
    await withFixtureHtmlPage(feedHtml({ open: "click" }), async (page) => {
      await page.locator(`[id="${OTHER}"] .ant-dropdown-trigger`).click();
      expect(await page.locator(".ant-dropdown:not(.ant-dropdown-hidden)").count()).toBe(1);
      const outcome = await markCardAlreadyApplied(page, TARGET);
      expect(outcome).toEqual({ jobright_job_id: TARGET, status: "marked" });
      expect(await page.locator("#log").textContent()).toBe(`[Already Applied:${TARGET}]`);
      expect(await page.locator(`[id="${OTHER}"]`).count()).toBe(1);
    });
  });

  it("a click that takes the whole feed away is unconfirmed, not marked", async () => {
    await withFixtureHtmlPage(feedHtml({ open: "click", onApplied: "wipe" }), async (page) => {
      const outcome = await markCardAlreadyApplied(page, TARGET);
      expect(outcome.status).toBe("unconfirmed");
    });
  });

  it("a card that is not rendered is not_in_feed and nothing is clicked", async () => {
    await withFixtureHtmlPage(feedHtml({ open: "click" }), async (page) => {
      const outcome = await markCardAlreadyApplied(page, "0123456789abcdef01234567");
      expect(outcome.status).toBe("not_in_feed");
      expect(await page.locator("#log").textContent()).toBe("");
      // Not a JobRight id at all: never reaches a selector.
      expect((await markCardAlreadyApplied(page, `x"] , [id="${OTHER}`)).status).toBe("not_in_feed");
      expect(await page.locator("#log").textContent()).toBe("");
    });
  });

  it('never falls back to "Remove From List" when the menu has no "Already Applied"', async () => {
    const html = feedHtml({ open: "click", items: ["Remove From List", "Already Applied Elsewhere", "Share"] });
    await withFixtureHtmlPage(html, async (page) => {
      const outcome = await markCardAlreadyApplied(page, TARGET);
      expect(outcome.status).toBe("menu_unavailable");
      expect(await page.locator("#log").textContent()).toBe("");
      expect(await page.locator(`[id="${TARGET}"]`).count()).toBe(1);
    });
  });

  it("a click the feed did not act on is unconfirmed, not marked", async () => {
    await withFixtureHtmlPage(feedHtml({ open: "click", onApplied: "nothing" }), async (page) => {
      const outcome = await markCardAlreadyApplied(page, TARGET);
      expect(outcome.status).toBe("unconfirmed");
      expect(await page.locator("#log").textContent()).toBe(`[Already Applied:${TARGET}]`);
    });
  });
});
