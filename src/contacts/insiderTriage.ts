import fs from "node:fs";
import { humanPause, jitterMs, paceProfile } from "../browser/humanPace.js";
import path from "node:path";
import type { Page } from "playwright";
import type { Db } from "../storage/db/client.js";
import { getConfig } from "../config/index.js";
import { logger } from "../logging/logger.js";
import { PlaywrightServiceSession } from "../auth/serviceSession.js";
import { detectAuthLossOnPage } from "../auth/authLossDetect.js";
import { resolveGmailCdpUrl } from "../verification/gmailWebProvider.js";
import { getStoredJobInspectionTargetByApplicationId } from "../jobright/storedJobTarget.js";
import { upsertContact } from "./repository.js";
import {
  INSIDER_SELECTOR_REGISTRY_VERSION,
  insiderSelectorsV1,
  type ContactSourceCategory,
} from "./selectors.js";
import { writeJsonAtomic } from "../storage/atomicJson.js";

/**
 * Insider Connection email triage (operator directive 2026-08-18).
 *
 * On a JobRight job page, the "Insider Connection" area recommends people.
 * The triage opens ONLY the "From Your School" and "Beyond Your Network"
 * panels (never "From Your Previous Company"), clicks each person's email
 * icon, and reads the outcome popup:
 *   - "Contact Info Found!"  → click "Connect Now", scrape the EMAIL
 *     ADDRESS ONLY from the "Connect Via Email" modal, then click Cancel.
 *   - "Contact Info Not Found!" → close and continue to the next person.
 * The deliverable is the deduped list of emails for the outreach step.
 *
 * Hard rules:
 *   - "Start Email" is NEVER clicked — the only controls this module ever
 *     clicks are panel expanders, email icons, "Connect Now", "Cancel",
 *     and popup close buttons. JobRight sending mail on the operator's
 *     behalf is exactly the class of action the drafts-only invariant
 *     exists to prevent.
 *   - ONLY the email address is scraped from the modal. The drafted
 *     subject/body JobRight pre-writes is never captured or persisted.
 *     (The person's display NAME comes from their public row card in the
 *     panel — operator follow-up 2026-08-18 — so outreach can greet them;
 *     nothing else is taken from the card.)
 *   - Jobs with no insider panels skip cleanly (skipped reason, no error).
 *   - Bounded: at most maxPeople lookups per run; every wait has a
 *     timeout; one pass, no retries per person.
 */

export type InsiderPersonOutcome = {
  category: ContactSourceCategory;
  index: number;
  outcome:
    | "email_found"
    | "not_found"
    | "popup_timeout"
    | "modal_timeout"
    | "connect_failed";
};

export type InsiderTriageReport = {
  emails: string[];
  /**
   * Deduped by email; name comes from the person's public row card (null
   * when the row text did not read unambiguously as a name — the outreach
   * template then greets "Hi there," instead of guessing).
   */
  contacts: Array<{ name: string | null; email: string }>;
  people_checked: number;
  found: number;
  not_found: number;
  skipped_reason: string | null;
  per_person: InsiderPersonOutcome[];
  notes: string[];
  registry: string;
};

const PANEL_ATTR = "data-dispatch-insider-panel";
const EMAIL_BTN_ATTR = "data-dispatch-insider-email";
const NAME_ATTR = "data-dispatch-insider-name";

/**
 * Tag the target panels and their per-person email-icon buttons with data
 * attributes so subsequent clicks are plain CSS lookups. Runs in the page:
 * live JobRight markup is UNVERIFIED, so classification leans on visible
 * copy (panel headings) and structure (icon-button pairs — the email icon
 * renders LEFT of the LinkedIn icon in every screenshot) rather than
 * class names.
 */
// Browser-side, shipped as a function-expression string (repo convention —
// tsconfig has no DOM lib). Invoked as (FN)(argsJson).
const TAG_PANELS_FN = `(args) => {
  const expandRe = new RegExp(args.expandSrc, "i");
  const results = [];
  for (const el of Array.from(
    document.querySelectorAll("[" + args.panelAttr + "], [" + args.emailBtnAttr + "], [" + args.nameAttr + "]"),
  )) {
    el.removeAttribute(args.panelAttr);
    el.removeAttribute(args.emailBtnAttr);
    el.removeAttribute(args.nameAttr);
  }
  // The person's DISPLAY NAME sits on the same row card as the icon pair
  // (operator screenshots + directive 2026-08-18 follow-up): climb from the
  // button to its row, then take the first leaf element whose text reads
  // like a human name once titles/separators are stripped. Anything
  // ambiguous returns "" — a nameless contact greets "Hi there," which is
  // safer than a guessed or garbled name in a real email.
  const nameRe = /^[A-Za-z\\u00C0-\\u024F][A-Za-z\\u00C0-\\u024F.'-]*(?: [A-Za-z\\u00C0-\\u024F][A-Za-z\\u00C0-\\u024F.'-]*){1,4}$/;
  const titleWords = /\\b(engineer|developer|researcher|analyst|manager|intern|scientist|recruiter|founder|director|lead|head|president|officer|consultant|designer|architect)\\b/i;
  const controlWords = /^(view|find more connections|connect now|connect on linkedin|cancel|start email|email|linkedin)$/i;
  const nameOf = (btn, panel) => {
    let row = btn.parentElement;
    for (let hops = 0; row && row !== panel && hops < 5; hops += 1) {
      const t = (row.textContent || "").replace(/\\s+/g, " ").trim();
      if (t.length >= 3 && t.length <= 200) break;
      row = row.parentElement;
    }
    if (!row || row === panel) return "";
    const leaves = Array.from(row.querySelectorAll("*"))
      .filter((el) => el.children.length === 0 || el.querySelector("svg, img"))
      .concat([row]);
    for (const el of leaves) {
      const raw = (el.innerText != null ? el.innerText : el.textContent) || "";
      const seg = (raw.split(/[\\n\\u2014\\u2013|\\u00b7\\u2022@]/)[0] || "")
        .replace(/\\s+/g, " ")
        .trim();
      if (
        seg &&
        nameRe.test(seg) &&
        !titleWords.test(seg) &&
        !controlWords.test(seg)
      ) {
        return seg;
      }
    }
    return "";
  };
  const clickables = (root) =>
    Array.from(root.querySelectorAll('button, a, [role="button"]'));
  const hintOf = (el) =>
    ((el.getAttribute("aria-label") || "") + " " + (el.className || "") + " " + (el.title || "")).toLowerCase();
  for (const def of args.panelDefs) {
    const headingRe = new RegExp(def.headingSrc, "i");
    const matches = Array.from(document.querySelectorAll("*")).filter(
      (el) =>
        headingRe.test(el.textContent || "") &&
        (el.textContent || "").trim().length < 60,
    );
    const heading = matches[matches.length - 1];
    if (!heading) continue;
    const foreign = [/from your previous company/i].concat(
      args.panelDefs
        .filter((d) => d.category !== def.category)
        .map((d) => new RegExp(d.headingSrc, "i")),
    );
    let panel = null;
    let cursor = heading;
    for (let hops = 0; hops < 6 && cursor && cursor.parentElement; hops += 1) {
      const candidate = cursor.parentElement;
      const text = candidate.textContent || "";
      if (foreign.some((re) => re.test(text))) break;
      cursor = candidate;
      if (clickables(candidate).length > 0) panel = candidate;
    }
    if (!panel) continue;
    panel.setAttribute(args.panelAttr, def.category);
    const icons = clickables(panel).filter((el) => {
      const label = hintOf(el);
      const text = (el.textContent || "").trim();
      if (expandRe.test(text)) return false;
      if (/linkedin/.test(label)) return false;
      const iconish = el.querySelector("svg, img") !== null || text.length === 0;
      return /mail|email|envelope/.test(label) || (iconish && text.length <= 2);
    });
    const withHint = icons.filter((el) => /mail|email|envelope/.test(hintOf(el)));
    const chosen = withHint.length > 0 ? withHint : icons.filter((_, i) => i % 2 === 0);
    chosen.forEach((el, i) => {
      el.setAttribute(args.emailBtnAttr, def.category + ":" + i);
      el.setAttribute(args.nameAttr, nameOf(el, panel));
    });
    results.push({ category: def.category, buttons: chosen.length });
  }
  return results;
}`;

/**
 * Tag the target panels and their per-person email-icon buttons with data
 * attributes so subsequent clicks are plain CSS lookups. Classification
 * leans on visible copy (panel headings) and structure (icon-button pairs
 * — the email icon renders LEFT of the LinkedIn icon in every screenshot)
 * because live JobRight markup is UNVERIFIED.
 */
async function tagPanelsAndEmailButtons(
  page: Page,
): Promise<Array<{ category: string; buttons: number }>> {
  const args = {
    panelDefs: insiderSelectorsV1.panels.map((p) => ({
      category: p.category,
      headingSrc: p.heading.source,
    })),
    panelAttr: PANEL_ATTR,
    emailBtnAttr: EMAIL_BTN_ATTR,
    nameAttr: NAME_ATTR,
    expandSrc: insiderSelectorsV1.expandButton.source,
  };
  return page.evaluate(
    `(${TAG_PANELS_FN})(${JSON.stringify(args)})`,
  ) as Promise<Array<{ category: string; buttons: number }>>;
}

function visibleText(page: Page, pattern: RegExp) {
  return page.getByText(pattern).filter({ visible: true });
}

/**
 * Close button search SCOPED to the layer carrying the popup/modal text:
 * a page-wide [class*=close] .last() clicked the app chrome's job-view X
 * on Exa (live 2026-08-31, #109) and navigated the whole job page away
 * mid-walk. Walks up from the layer's text carrier only until a container
 * yields a close/cancel control; never touches Start Email / Connect.
 */
const CLOSE_LAYER_FN = `(patternSrcs) => {
  const visible = (el) => el.getClientRects().length > 0;
  for (const src of patternSrcs) {
    const pat = new RegExp(src, "i");
    // Carriers must be VISIBLE (a closed ant-modal keeps its text in a
    // hidden node) and never a hover tooltip (the email icon's tooltip
    // repeats "Connect Via Email") — both live Exa 2026-08-31 failure
    // paths that ended with a click on the app chrome's job-detail close
    // button and a navigation to /jobs/recommend.
    const carriers = Array.from(document.querySelectorAll("*")).filter(
      (el) =>
        pat.test(el.textContent || "") &&
        (el.textContent || "").trim().length < 200 &&
        visible(el) &&
        !el.closest('[role="tooltip"], [class*="tooltip" i]'),
    );
    const carrier = carriers[carriers.length - 1] || null;
    if (!carrier) continue;
    // Popups/modals are floating layers: search close controls ONLY inside
    // the carrier's fixed/absolute ancestors (innermost first), never in
    // the page chrome. The found-popup's X is an <svg aria-label="close">,
    // not a button, so the candidate set takes any close-hinted element;
    // className can be an SVGAnimatedString — read it via getAttribute.
    const layers = [];
    for (let node = carrier; node && node !== document.body; node = node.parentElement) {
      const posn = getComputedStyle(node).position;
      if (posn === "fixed" || posn === "absolute") layers.push(node);
    }
    for (const layer of layers) {
      const btns = Array.from(
        layer.querySelectorAll('button, [role="button"], [aria-label], [class*="close" i]'),
      );
      const close = btns.find((b) => {
        const hint = (
          (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("class") || "")
        ).toLowerCase();
        const text = (b.textContent || "").trim().toLowerCase();
        return /close/.test(hint) || text === "cancel" || text === "x" || text === "\\u00d7";
      });
      if (close && visible(close)) {
        close.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
        return true;
      }
    }
  }
  return false;
}`;

/** Best-effort close of whichever popup/modal is on top. Never sends. */
async function closeTopLayer(page: Page): Promise<void> {
  const patterns = [
    insiderSelectorsV1.emailModal.source,
    insiderSelectorsV1.foundPopup.source,
    insiderSelectorsV1.notFoundPopup.source,
  ];
  await page
    .evaluate(`(${CLOSE_LAYER_FN})(${JSON.stringify(patterns)})`)
    .catch(() => false);
  // No Escape fallback: on the live SPA, Escape closes the JOB VIEW and
  // navigates to /jobs/recommend, killing the rest of the walk (#109).
}

async function layerVisible(page: Page): Promise<boolean> {
  // A hover tooltip repeating a layer's text must not count as a layer
  // (#109) — otherwise dismissAllLayers grinds its full loop per person.
  const layerCount = async (pattern: RegExp): Promise<number> => {
    const matches = visibleText(page, pattern);
    const n = await matches.count().catch(() => 0);
    for (let i = 0; i < n; i += 1) {
      const inTooltip = await matches
        .nth(i)
        .evaluate(
          `(el) => !!el.closest('[role="tooltip"], [class*="tooltip" i]')`,
        )
        .catch(() => true);
      if (!inTooltip) return 1;
    }
    return 0;
  };
  const found = (await layerCount(insiderSelectorsV1.foundPopup)) > 0;
  const missing = (await layerCount(insiderSelectorsV1.notFoundPopup)) > 0;
  const modal = (await layerCount(insiderSelectorsV1.emailModal)) > 0;
  return found || missing || modal;
}

/**
 * #253: dismiss first-run product overlays (registry `onboardingOverlays`)
 * before touching the panels. Walks up from the marker text's smallest
 * visible carrier to the first ancestor holding a control whose text or
 * aria-label matches that overlay's dismiss pattern; clicks only that.
 * Returns the markers it dismissed.
 */
const DISMISS_ONBOARDING_FN = `(overlays) => {
  const visible = (el) => el.getClientRects().length > 0;
  const done = [];
  for (const o of overlays) {
    const marker = new RegExp(o.marker, "i");
    const dismiss = new RegExp(o.dismiss, "i");
    const carriers = Array.from(document.querySelectorAll("*")).filter(
      (el) => marker.test(el.textContent || "") && (el.textContent || "").trim().length < 300 && visible(el),
    );
    const carrier = carriers[carriers.length - 1] || null;
    if (!carrier) continue;
    for (let node = carrier, hops = 0; node && node !== document.body && hops < 8; node = node.parentElement, hops += 1) {
      const controls = Array.from(node.querySelectorAll('button, [role="button"], [aria-label], svg'));
      const closeHinted = /close/i.test(o.dismiss);
      const hit = controls.find((b) => {
        const text = (b.textContent || "").trim();
        const label = (b.getAttribute("aria-label") || "").trim();
        // An icon-only X carries its meaning in its class (the found-popup's
        // X is the same shape) — accepted only for a close-type dismiss.
        const cls = (b.getAttribute("class") || "").toLowerCase();
        return visible(b) && (
          dismiss.test(text) ||
          (label && dismiss.test(label)) ||
          (closeHinted && text === "" && /close/.test(cls))
        );
      });
      if (hit) {
        hit.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        done.push(o.marker);
        break;
      }
    }
  }
  return done;
}`;

async function dismissOnboardingOverlays(page: Page): Promise<string[]> {
  const overlays = insiderSelectorsV1.onboardingOverlays.map((o) => ({
    marker: o.marker.source,
    dismiss: o.dismiss.source,
  }));
  // A dismissed tour step can reveal the next one: bounded passes, stop
  // at the first pass that dismisses nothing.
  const all: string[] = [];
  for (let pass = 0; pass < 4; pass += 1) {
    const done = (await page
      .evaluate(`(${DISMISS_ONBOARDING_FN})(${JSON.stringify(overlays)})`)
      .catch(() => [])) as string[];
    if (done.length === 0) break;
    all.push(...done);
    await page.waitForTimeout(700);
  }
  return all;
}

/**
 * The live Jump run left "Contact Info Found!" up after Cancel. The next
 * person's waiter treated that leftover as success, clicked a dead
 * Connect Now, and every remaining lookup died as modal_timeout.
 */
async function dismissAllLayers(page: Page): Promise<void> {
  // #253: a tour step can surface mid-walk and mask the next click.
  await dismissOnboardingOverlays(page);
  for (let i = 0; i < 6; i += 1) {
    if (!(await layerVisible(page))) return;
    await closeTopLayer(page);
    await page.waitForTimeout(200);
  }
}

/**
 * Scrape ONLY the email address out of the "Connect Via Email" modal:
 * every input value and the modal text run through the email pattern,
 * first plausible non-excluded hit wins. Subject and drafted body are
 * never returned.
 */
const SCRAPE_MODAL_FN = `(modalSrc) => {
  const modalRe = new RegExp(modalSrc, "i");
  const heading = Array.from(document.querySelectorAll("*")).find(
    (el) =>
      modalRe.test(el.textContent || "") &&
      (el.textContent || "").trim().length < 120,
  );
  let modal = heading || null;
  for (let hops = 0; hops < 6 && modal && modal.parentElement; hops += 1) {
    modal = modal.parentElement;
    if (modal.querySelectorAll("input, textarea, [contenteditable]").length > 0) break;
  }
  const root = modal || document.body;
  const values = Array.from(root.querySelectorAll("input, textarea")).map(
    (i) => i.value || "",
  );
  return values.concat([root.innerText || ""]);
}`;

async function scrapeModalEmail(
  page: Page,
  exclude: Set<string>,
): Promise<string | null> {
  const texts = (await page.evaluate(
    `(${SCRAPE_MODAL_FN})(${JSON.stringify(insiderSelectorsV1.emailModal.source)})`,
  )) as string[];
  for (const t of texts) {
    for (const m of t.matchAll(new RegExp(insiderSelectorsV1.emailPattern))) {
      const email = m[0].toLowerCase();
      if (!exclude.has(email)) return email;
    }
  }
  return null;
}

export async function triageInsiderEmails(
  page: Page,
  opts?: {
    maxPeople?: number;
    /** Operator-owned addresses that must never count as a contact. */
    excludeEmails?: string[];
    popupTimeoutMs?: number;
    /** Bounded wait for the async Insider Connection section (#253). */
    sectionTimeoutMs?: number;
  },
): Promise<InsiderTriageReport> {
  const maxPeople = opts?.maxPeople ?? 12;
  // 20s: the Exa lookup (live 2026-08-31, #109) resolves on-demand and
  // regularly needs >8s before either popup appears.
  const popupTimeout = opts?.popupTimeoutMs ?? 20_000;
  const exclude = new Set(
    (opts?.excludeEmails ?? []).map((e) => e.toLowerCase()),
  );
  const report: InsiderTriageReport = {
    emails: [],
    contacts: [],
    people_checked: 0,
    found: 0,
    not_found: 0,
    skipped_reason: null,
    per_person: [],
    notes: [],
    registry: INSIDER_SELECTOR_REGISTRY_VERSION,
  };

  // Pass 1: tag panel containers, then expand each panel with ITS OWN
  // expander — a global "View" click could hit the excluded
  // previous-company panel, so every click stays scoped to a tagged
  // container. An already-expanded panel simply has no expander.
  // The section mounts asynchronously; tagging before it exists reads
  // "no people" on a page that has eight (#253). Bounded: a job with no
  // insider section costs at most the timeout.
  const sectionUp = await visibleText(page, insiderSelectorsV1.sectionHeading)
    .first()
    .waitFor({ state: "visible", timeout: opts?.sectionTimeoutMs ?? 10_000 })
    .then(() => true)
    .catch(() => false);
  if (sectionUp) await page.waitForTimeout(1_000);
  const dismissed = await dismissOnboardingOverlays(page);
  if (dismissed.length > 0) {
    report.notes.push(`dismissed first-run overlay(s): ${dismissed.join(", ")} (#253)`);
  }
  let panels = await tagPanelsAndEmailButtons(page);
  for (const p of panels) {
    const candidates = page
      .locator(`[${PANEL_ATTR}="${p.category}"]`)
      .locator('button, a, [role="button"]')
      .filter({ hasText: insiderSelectorsV1.expandButton });
    // #257b (live night30): on an EXPANDED panel the only match is "Find
    // More Connections ↗" — an outbound LinkedIn people-search link. Every
    // walk opened a LinkedIn tab in the outreach browser. An expander never
    // leaves the page: skip anything that is (or sits in) a link to another
    // host or a new tab.
    const n = Math.min(await candidates.count().catch(() => 0), 4);
    for (let k = 0; k < n; k += 1) {
      const c = candidates.nth(k);
      const outbound = await c
        .evaluate(`(el) => {
          const a = el.closest("a[href]");
          if (!a) return false;
          if ((a.getAttribute("target") || "") === "_blank") return true;
          try { return new URL(a.href, location.href).host !== location.host; } catch { return true; }
        }`)
        .catch(() => true);
      if (outbound) continue;
      await humanPause(paceProfile(), 0.15);
      await c.click({ timeout: 2_000 }).catch(() => undefined);
      await page.waitForTimeout(jitterMs(500, 1_400));
      break;
    }
  }
  // Pass 2: re-tag now that rows are visible.
  panels = await tagPanelsAndEmailButtons(page);
  if (panels.length === 0 || panels.every((p) => p.buttons === 0)) {
    report.skipped_reason =
      "no Insider Connection people in the school/beyond panels — triage skipped";
    return report;
  }
  report.notes.push(
    ...panels.map((p) => `${p.category}: ${p.buttons} people to check`),
  );

  // If a stray click ever routes the SPA away from the job page (#109's
  // failure shape), stop instead of blind-clicking a different page.
  const startUrl = page.url();

  for (const panel of panels) {
    for (let i = 0; i < panel.buttons; i += 1) {
      if (page.url() !== startUrl) {
        report.notes.push(
          `stopped: page navigated away mid-walk (${page.url().slice(0, 80)})`,
        );
        return report;
      }
      if (report.people_checked >= maxPeople) {
        report.notes.push(`stopped at the ${maxPeople}-person cap`);
        return report;
      }
      const btn = page.locator(
        `[${EMAIL_BTN_ATTR}="${panel.category}:${i}"]`,
      );
      if ((await btn.count().catch(() => 0)) === 0) {
        // A React re-render after the previous person's popup strips the
        // tag attributes (live Exa 2026-08-31, #109: 4 of 5 people were
        // silently skipped). Re-tag ONCE per person; the panel stays
        // expanded so tagging is deterministic and index-stable.
        await dismissAllLayers(page);
        await tagPanelsAndEmailButtons(page);
        if ((await btn.count().catch(() => 0)) === 0) continue;
        report.notes.push(`${panel.category}:${i} re-tagged after re-render`);
      }
      await dismissAllLayers(page);
      report.people_checked += 1;
      // Display name captured at CLICK time from the person's row card —
      // a post-popup re-render (#109) can strip the attribute, and a late
      // getAttribute on the emptied locator stalls a full auto-wait.
      const rawName = await btn
        .first()
        .getAttribute(NAME_ATTR, { timeout: 2_000 })
        .catch(() => null);
      // One lookup per person at a human cadence (2026-10-19 pacing).
      await humanPause(paceProfile(), 0.3);
      await btn.first().click({ timeout: 3_000 }).catch(() => undefined);

      const found = visibleText(page, insiderSelectorsV1.foundPopup).first();
      const notFound = visibleText(
        page,
        insiderSelectorsV1.notFoundPopup,
      ).first();
      // Both branches carry their own catch so the race's loser can never
      // surface an unhandled rejection when its timeout fires later.
      const outcome = await Promise.race([
        found
          .waitFor({ state: "visible", timeout: popupTimeout })
          .then(() => "found" as const)
          .catch(() => "timeout" as const),
        notFound
          .waitFor({ state: "visible", timeout: popupTimeout })
          .then(() => "not_found" as const)
          .catch(() => "timeout" as const),
      ]);

      if (outcome === "timeout") {
        report.per_person.push({
          category: panel.category as ContactSourceCategory,
          index: i,
          outcome: "popup_timeout",
        });
        await dismissAllLayers(page);
        continue;
      }
      if (outcome === "not_found") {
        report.not_found += 1;
        report.per_person.push({
          category: panel.category as ContactSourceCategory,
          index: i,
          outcome: "not_found",
        });
        await dismissAllLayers(page);
        continue;
      }

      // Found → Connect Now → modal → scrape email ONLY → Cancel.
      // The popup slides in (copilot-panel-enter animation, live Exa
      // 2026-08-31): a cached lookup resolves the waiter mid-animation and
      // the click then fails Playwright's stability check — settle first.
      await page.waitForTimeout(700);
      const connectNow = visibleText(page, insiderSelectorsV1.connectNow).last();
      const connected = await connectNow
        .click({ timeout: 5_000 })
        .then(() => true)
        .catch(() => false);
      if (!connected) {
        report.per_person.push({
          category: panel.category as ContactSourceCategory,
          index: i,
          outcome: "connect_failed",
        });
        report.notes.push(
          `${panel.category}:${i} Connect Now click missed — leftover found-popup?`,
        );
        await dismissAllLayers(page);
        continue;
      }
      const modal = visibleText(page, insiderSelectorsV1.emailModal).first();
      const modalUp = await modal
        .waitFor({ state: "visible", timeout: popupTimeout })
        .then(() => true)
        .catch(() => false);
      if (!modalUp) {
        report.per_person.push({
          category: panel.category as ContactSourceCategory,
          index: i,
          outcome: "modal_timeout",
        });
        await dismissAllLayers(page);
        continue;
      }
      const email = await scrapeModalEmail(page, exclude);
      // Name came from the row card at click time — never from the modal
      // (its drafted subject/body stay untouched).
      const personName =
        rawName && rawName.trim().length > 0 && rawName.trim().length <= 80
          ? rawName.trim()
          : null;
      if (email && !report.emails.includes(email)) {
        report.emails.push(email);
        report.contacts.push({ name: personName, email });
      } else if (email && personName) {
        // Duplicate address (two cards resolving to one inbox): keep the
        // first-seen name, but fill a hole if the first card had none.
        const existing = report.contacts.find((c) => c.email === email);
        if (existing && existing.name === null) existing.name = personName;
      }
      report.found += email ? 1 : 0;
      report.per_person.push({
        category: panel.category as ContactSourceCategory,
        index: i,
        outcome: email ? "email_found" : "modal_timeout",
      });
      // Cancel closes the modal. Start Email is never a click target —
      // see insiderSelectorsV1.startEmailButton, kept only as a guard.
      await dismissAllLayers(page);
    }
  }
  return report;
}

/** Redact for artifacts: first char + domain survive, rest masked. */
export function redactEmailForArtifact(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  return `${local[0]}***@${domain}`;
}

/**
 * Redact a person's name for artifacts: first name + initials survive
 * ("Alex Yang" → "Alex Y."). Full names live only in the contacts table
 * (data/, never committed) and stdout.
 */
export function redactNameForArtifact(name: string | null): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/);
  const first = parts[0] ?? "";
  if (!first) return null;
  const initials = parts
    .slice(1)
    .map((p) => `${p[0]}.`)
    .join(" ");
  return initials ? `${first} ${initials}` : first;
}

/**
 * #250 (operator directive 2026-09-11: run the Gmail pipeline "using a
 * separate cdp instance/chrome window to not interfere with the main job
 * app workflow"). #233 moved only Compose to the dedicated outreach Chrome;
 * the insider panel reads still attached to the APPLIER's browser, opening
 * tabs and spending clicks beside a live fill. The panel read now runs in
 * the dedicated browser whenever that browser is usable for JobRight too —
 * reachable, Gmail-signed-in (resolveGmailCdpUrl), and passing the
 * session's own JobRight auth validation. Anything less falls back to the
 * applier's browser, the previous behaviour, with the reason as a note.
 */
async function openInsiderSession(
  headless: boolean,
): Promise<{ session: PlaywrightServiceSession; note: string | null }> {
  const target = await resolveGmailCdpUrl();
  let note: string | null = target.note;
  if (target.dedicated) {
    const dedicated = new PlaywrightServiceSession({
      service: "jobright",
      mode: "CDP_ATTACH",
      cdpUrl: target.url,
      headless,
      slowMoMs: 40,
    });
    try {
      await dedicated.open();
      return { session: dedicated, note: `insider triage ran in the dedicated outreach Chrome (${target.url})` };
    } catch (err) {
      note =
        `dedicated outreach Chrome at ${target.url} unusable for JobRight — using the applier browser ` +
        `[${err instanceof Error ? err.message.slice(0, 120) : String(err)}]`;
    }
  }
  const session = new PlaywrightServiceSession({
    service: "jobright",
    mode: "CDP_ATTACH",
    headless,
    slowMoMs: 40,
  });
  await session.open();
  return { session, note };
}

/**
 * Live orchestrator: navigate the operator's JobRight session to the
 * stored job page for an application, run the triage, persist each email
 * as a contact row (email + the display name from the person's public row
 * card + source category — the modal's drafted subject/body is still
 * never scraped), and write a REDACTED artifact. Gated by
 * LINKEDIN_ENRICHMENT_ENABLED — each icon click spends a JobRight
 * contact-lookup credit on the operator's account.
 */
export async function runInsiderTriage(input: {
  db: Db;
  applicationId: string;
  headless?: boolean;
}): Promise<InsiderTriageReport> {
  const cfg = getConfig();
  if (!cfg.linkedinEnrichmentEnabled) {
    throw new Error(
      "LINKEDIN_ENRICHMENT_ENABLED is not enabled — insider triage spends JobRight contact-lookup credits",
    );
  }
  const target = getStoredJobInspectionTargetByApplicationId(
    input.db,
    input.applicationId,
  );
  if (!target.ok) {
    throw new Error(`Cannot resolve stored job: ${target.message}`);
  }
  // CDP attach (operator's debug Chrome), mirroring the fill path: a
  // LAUNCHED browser's on-demand email lookups never resolved on Exa
  // (#109, live 2026-08-31 — popup_timeout even at 20s) while the same
  // clicks over CDP resolved; JobRight's anti-bot layer throttles
  // launched browsers (night19 reCAPTCHA note).
  const { session, note } = await openInsiderSession(input.headless ?? true);
  let report: InsiderTriageReport;
  try {
    const page = await session.newPage({ purpose: "insider_triage" });
    try {
      await page.goto(target.target.jobUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      await page.waitForTimeout(2_000);
      if (await detectAuthLossOnPage(page, "jobright")) {
        throw new Error("AUTH_REQUIRED: JobRight session expired");
      }
      report = await triageInsiderEmails(page, {
        excludeEmails: [cfg.portalLoginEmail ?? ""].filter(Boolean),
      });
    } finally {
      await page.close().catch(() => undefined);
    }
  } finally {
    await session.close();
  }
  if (note) report.notes.push(note);

  for (const contact of report.contacts) {
    upsertContact(input.db, {
      applicationId: input.applicationId,
      email: contact.email,
      // Row-card display name so outreach greets by first name instead of
      // "Hi there,". Null when the card text didn't read as a name —
      // upsertContact COALESCEs, so an existing name is never blanked.
      name: contact.name,
      sourceCategory: "email",
      context: { source: "insider_triage", registry: report.registry },
    });
  }

  const dir = path.join(cfg.artifactsDir, "contacts");
  fs.mkdirSync(dir, { recursive: true });
  const artifactPath = path.join(dir, `insider-triage-${Date.now()}.json`);
  writeJsonAtomic(artifactPath, {
    application_id: input.applicationId,
    people_checked: report.people_checked,
    found: report.found,
    not_found: report.not_found,
    skipped_reason: report.skipped_reason,
    // Third-party addresses/names never land in a pushed artifact
    // un-redacted; the full list lives in the contacts table (data/,
    // never committed).
    emails_redacted: report.emails.map(redactEmailForArtifact),
    contacts_redacted: report.contacts.map((c) => ({
      name: redactNameForArtifact(c.name),
      email: redactEmailForArtifact(c.email),
    })),
    per_person: report.per_person,
    notes: report.notes,
    registry: report.registry,
  });
  logger.info("insider triage finished", {
    service: "contacts",
    action: "insider_triage",
    metadata: {
      application_id: input.applicationId,
      people_checked: report.people_checked,
      emails: report.emails.length,
      skipped: report.skipped_reason !== null,
    },
  });
  return report;
}
