#!/usr/bin/env node
import { PlaywrightServiceSession } from "../src/auth/serviceSession.js";
import { resolveGmailCdpUrl } from "../src/verification/gmailWebProvider.js";
import { gmailDraftSelectorsV1 } from "../src/outreach/gmailDrafts.js";

/** Read-only: what does the Drafts search actually render? (temporary debug aid) */
const to = process.argv[2] ?? "kennethwong@mercor.com";
const override = process.argv.find((a) => a.startsWith("--cdp="))?.slice("--cdp=".length);
const target = override ? { url: override, reachable: true } : await resolveGmailCdpUrl();
if (!target.reachable) throw new Error("gmail debug Chrome not reachable");
console.log("attaching to:", target.url);
const session = new PlaywrightServiceSession({
  service: "jobright",
  mode: "CDP_ATTACH",
  cdpUrl: target.url,
  headless: true,
  skipAuthValidation: true,
});
await session.open();
const page = await session.newPage({ purpose: "gmail draft probe" });
try {
  const url = gmailDraftSelectorsV1.draftsSearchUrl(to);
  console.log("url:", url);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  for (const waitMs of [2000, 4000, 6000]) {
    await page.waitForTimeout(waitMs);
    const rows = await page.getByRole("row").count().catch(() => -1);
    const trs = await page.locator("tr").count().catch(() => -1);
    const listItems = await page.locator('[role="listitem"], div.zA').count().catch(() => -1);
    console.log(`after ${waitMs}ms: role=row ${rows}, tr ${trs}, zA/listitem ${listItems}, url=${page.url()}`);
  }
  const subject = process.argv[3];
  if (subject) {
    const rows = page.getByRole("row").filter({ hasText: subject });
    console.log("matching rows:", await rows.count());
    const ids = await rows
      .first()
      .locator("[data-legacy-standalone-draft-id], [data-standalone-draft-id], [data-legacy-thread-id]")
      .evaluateAll((els) =>
        els.map((e) => ({
          standalone: e.getAttribute("data-legacy-standalone-draft-id"),
          thread: e.getAttribute("data-legacy-thread-id"),
        })),
      )
      .catch(() => []);
    console.log("draft ids:", JSON.stringify(ids));
    const draftId = ids.find((i) => i.standalone)?.standalone;
    if (draftId) {
      const composeUrl = `https://mail.google.com/mail/u/0/#drafts?compose=${draftId}`;
      console.log("navigating to compose url:", composeUrl);
      await page.goto(composeUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
    }
    for (const waitMs of [2000, 4000, 6000]) {
      await page.waitForTimeout(waitMs);
      const editables = await page.locator('[contenteditable="true"]').count().catch(() => -1);
      const dialogs = await page.getByRole("dialog").count().catch(() => -1);
      const subjectBox = await page.locator('input[name="subjectbox"]').count().catch(() => -1);
      const textbox = await page.locator('div[role="textbox"]').count().catch(() => -1);
      console.log(
        `after click +${waitMs}ms: contenteditable ${editables}, dialog ${dialogs}, subjectbox ${subjectBox}, role=textbox ${textbox}, url=${page.url()}`,
      );
    }
    const labels = await page
      .locator('[contenteditable="true"], div[role="textbox"]')
      .evaluateAll((els) =>
        els.map((e) => ({
          tag: e.tagName,
          aria: e.getAttribute("aria-label"),
          role: e.getAttribute("role"),
          editable: e.getAttribute("contenteditable"),
        })),
      )
      .catch(() => []);
    console.log("editable elements:", JSON.stringify(labels).slice(0, 700));
    await page.screenshot({ path: "artifacts/console/gmail-draft-open.png", fullPage: false }).catch(() => undefined);
    console.log("screenshot: artifacts/console/gmail-draft-open.png");
  }
  const body = await page.locator("body").innerText().catch(() => "");
  console.log("--- first 500 chars of visible text");
  console.log(body.slice(0, 500));
  await page.screenshot({ path: "artifacts/console/gmail-draft-probe.png", fullPage: false }).catch(() => undefined);
  console.log("screenshot: artifacts/console/gmail-draft-probe.png");
} finally {
  await page.close().catch(() => undefined);
  await session.close().catch(() => undefined);
}
