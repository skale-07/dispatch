import type { Page } from "playwright";
import { performTransition } from "../browser/transition.js";
import { dismissPageObstructions } from "../browser/obstructions.js";
import { discoverFieldsFromHtml } from "./fieldDiscovery.js";
import { readLiveHtml } from "../browser/liveHtml.js";
import { removeIncompleteHistoryRows } from "../ats/shared/incompleteRows.js";
import { genericSelectorsV1 } from "../ats/generic/selectors.js";
import {
  findNamedControl,
  resolveAdvanceControl,
  resolveSubmitControl,
} from "../ats/shared/submitControl.js";
import { classifyPage } from "../ats/shared/pageClassify.js";
import { advancePastPosting } from "../ats/shared/postingAdvance.js";
import { diagnoseDisabledSubmit } from "../ats/shared/submitDiagnostics.js";
import { recoverEmailVerification } from "../verification/recoverSubmitVerification.js";
import { resolveVerificationCodeProvider, type FetchVerificationCode } from "../verification/codeProviders.js";
import { readPageValidationErrors } from "./pageErrors.js";
import {
  expandCollapsedSections,
  openSectionEditors,
  saveOpenSectionEditors,
} from "../ats/shared/sectionExpand.js";

/**
 * Generic multi-page forms (Paycom lead-capture "Continue to application",
 * iframe wizards whose Next is type=button). Workday has its own walker;
 * this is the same idea for the generic adapter.
 *
 * After the landing page is filled, if the only CTA is Next/Continue (the
 * submit cascade correctly refuses those names), click it, re-plan, fill.
 * NEVER clicks a control `resolveSubmitControl` would accept — `--submit`
 * owns that. Bounded. Stops on unchanged page, confirmation, or empty form.
 */

export type GenericAdvancePageResult = {
  page: number;
  url: string;
  kind: string;
  fillable: number;
  filled: number;
  verify_passed: boolean;
};

export type GenericAdvanceWalkResult = {
  /** The page the flow should continue on (a popup, if Continue opened one). */
  page: Page;
  pages: GenericAdvancePageResult[];
  verifyFailed: boolean;
  notes: string[];
};

/** Extra pages beyond the landing page. */
export const GENERIC_ADVANCE_PAGE_CAP = 3;

/**
 * #142: the landed page's HTML once its field count stops growing — a
 * hydrating SPA mounts sections over several seconds and an early capture
 * plans a fraction of the form. One stable interval ends the wait; the
 * settle budget bounds it (settleMs 0 ⇒ single fresh read).
 */
async function settledFormHtml(page: Page, timeoutMs: number): Promise<string> {
  let html = await readLiveHtml(page);
  let count = discoverFieldsFromHtml(html).length;
  let stable = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(700);
    const next = await readLiveHtml(page);
    const nextCount = discoverFieldsFromHtml(next).length;
    // Zero is never "stable": a landed SPA shows a spinner or copy before
    // its first control (live Oracle HCM, Newmark / Staples Canada, VM
    // lanes 2026-11-25: the six code boxes painted ~1 s after Next, and a
    // 0 → 0 read declared the page settled, empty, and the wall unseen).
    // Two unchanged reads, not one (thirteenth pass: the application form's
    // thirteen fields painted in a second wave after the first control and
    // a 1 → 1 read planned one field of fourteen). The budget still bounds
    // a page that truly has no fields.
    if (nextCount === count && nextCount > 0) {
      stable += 1;
      if (stable >= 2) return next;
    } else {
      stable = 0;
    }
    html = next;
    count = nextCount;
  }
  return html;
}

/** Section editors per page — UKG has 8; a runaway Add loop must stop. */
export const SECTION_EDITOR_CAP = 8;

/**
 * #151b (live UKG run 20): right after a Save click the control is hidden
 * while the request is in flight, then re-rendered when the section's
 * validation refuses — one instant read said "closed" and the walk went
 * on to the next trigger with the editor still open. Closed means the
 * control stays gone across a quiet window inside a bounded budget; a
 * reappearance inside it is a refusal. settle 0 ⇒ single read (fixtures).
 */
async function saveControlGone(
  page: Page,
  save: string,
  budgetMs: number,
): Promise<boolean> {
  const visible = () =>
    page
      .locator(save)
      .filter({ visible: true })
      .first()
      .isVisible()
      .catch(() => false);
  if (budgetMs === 0) return !(await visible());
  const quietMs = Math.min(2_500, budgetMs);
  const deadline = Date.now() + budgetMs;
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    if (await visible()) return false;
    quietSince ??= Date.now();
    if (Date.now() - quietSince >= quietMs) return true;
    await page.waitForTimeout(250);
  }
  return true;
}

/**
 * #145c (live UKG OpportunityApply, runs 15-16): the application is ONE
 * page of section EDITORS, strictly one open at a time (other pencils are
 * disabled while an editor is open). Cycle: open the next unopened
 * "Edit <Section>"/"Add <Thing>" editor → re-plan+fill the now-visible
 * controls (same closure the page walk uses) → Save (the section commit —
 * never the application submit) → repeat. Bounded, dedupes by accessible
 * name so an Add that re-renders cannot loop.
 */
export async function walkSectionEditors(
  page: Page,
  fillCurrentPage: (input: {
    page: Page;
    html: string;
    url: string;
  }) => Promise<{ fillable: number; filled: number; verifyPassed: boolean }>,
  cfg: {
    trigger: string;
    triggerNamePattern: RegExp;
    save: string;
    saveNamePattern: RegExp;
  },
  options: { settleMs?: number } = {},
): Promise<{ editors: number; notes: string[] }> {
  const notes: string[] = [];
  const settleTimeoutMs =
    options.settleMs === 0 ? 0 : (options.settleMs ?? 8_000);
  const alreadyOpened = new Set<string>();
  let editors = 0;
  // #153: a plan phase runs minutes; an inactivity keep-alive dialog that
  // mounted meanwhile intercepts the next editor/save click. Sweep before
  // every click that has to land.
  const sweep = async (when: string) => {
    const swept = await dismissPageObstructions(page, {
      settleMs: options.settleMs === 0 ? 0 : 400,
    }).catch(() => null);
    if (swept && swept.dismissed.length > 0) {
      notes.push(`section-editor: cleared ${swept.dismissed.join(", ")} before ${when}`);
    }
  };
  for (let i = 0; i < SECTION_EDITOR_CAP; i++) {
    await sweep("open");
    const opened = await openSectionEditors(page, cfg, {
      maxOpens: 1,
      alreadyOpened,
      settleMs: options.settleMs === 0 ? 0 : 500,
    }).catch(() => null);
    if (!opened || opened.clicked === 0) break;
    editors += 1;
    notes.push(...opened.notes);
    const html = await settledFormHtml(page, settleTimeoutMs).catch(() =>
      page.content(),
    );
    const result = await fillCurrentPage({
      page,
      html: await Promise.resolve(html),
      url: page.url(),
    });
    notes.push(
      `section-editor: filled ${result.filled}/${result.fillable} (verify ${result.verifyPassed ? "passed" : "failed"})`,
    );
    await sweep("save");
    const saved = await saveOpenSectionEditors(page, cfg, {
      settleMs: options.settleMs === 0 ? 0 : 600,
    }).catch(() => null);
    if (saved && saved.clicked > 0) notes.push(...saved.notes);
    else notes.push("section-editor: no save control found after fill — editor left open");
    // A Save the section's own validation refuses leaves the editor open
    // — and every other pencil disabled, the page submit blocked. Record
    // the page's reason and release the editor via its Cancel so the walk
    // (and the submit path) can continue; the section keeps its previous
    // saved state, nothing is invented.
    const saveBudgetMs = options.settleMs === 0 ? 0 : 8_000;
    const stillOpen = !(await saveControlGone(page, cfg.save, saveBudgetMs));
    if (stillOpen) {
      const pageErrors = await readPageValidationErrors(page).catch(() => []);
      notes.push(
        `section-editor: save did not close the editor${
          pageErrors.length > 0 ? ` — page says: ${pageErrors.slice(0, 3).join("; ")}` : ""
        }`,
      );
      // #151: a parsed history row with an empty REQUIRED control nothing
      // truthful can fill (resume fragment) blocks the whole form. Remove
      // that row with the page's own row control and retry Save once
      // before giving the editor up via Cancel.
      const dropped = await removeIncompleteHistoryRows(page, {
        ...(options.settleMs === 0 ? { settleMs: 0 } : {}),
      }).catch(() => ({ removed: 0, notes: [] }));
      notes.push(...dropped.notes);
      if (dropped.removed > 0) {
        const retried = await saveOpenSectionEditors(page, cfg, {
          settleMs: options.settleMs === 0 ? 0 : 600,
        }).catch(() => null);
        if (retried && retried.clicked > 0) {
          const closed = await saveControlGone(page, cfg.save, saveBudgetMs);
          const retryErrors = closed
            ? []
            : await readPageValidationErrors(page).catch(() => []);
          notes.push(
            closed
              ? "section-editor: save succeeded after removing the incomplete row(s)"
              : `section-editor: save still refused after removing the incomplete row(s)${
                  retryErrors.length > 0 ? ` — page says: ${retryErrors.slice(0, 3).join("; ")}` : ""
                }`,
          );
          if (closed) continue;
        }
      }
      const cancel = page.getByRole("button", { name: /^cancel$/i }).first();
      const released = await cancel
        .click({ timeout: 2_000 })
        .then(() => true, () => false);
      notes.push(
        released
          ? "section-editor: released the stuck editor via Cancel"
          : "section-editor: no Cancel control — editor left open",
      );
      if (released && options.settleMs !== 0) await page.waitForTimeout(500);
    }
  }
  if (editors > 0) {
    notes.unshift(`section-editor walk: cycled ${editors} editor(s)`);
  }
  return { editors, notes };
}

export async function walkGenericFormPages(
  page: Page,
  fillCurrentPage: (input: {
    page: Page;
    html: string;
    url: string;
  }) => Promise<{ fillable: number; filled: number; verifyPassed: boolean }>,
  options: {
    settleMs?: number;
    /** Test seam: the mailbox code fetcher (null = none configured). Live walks resolve the configured provider. */
    fetchVerificationCode?: FetchVerificationCode | null;
  } = {},
): Promise<GenericAdvanceWalkResult> {
  const notes: string[] = [];
  const pages: GenericAdvancePageResult[] = [];
  let verifyFailed = false;
  let current = page;
  const settleTimeoutMs =
    options.settleMs === 0 ? 0 : (options.settleMs ?? 10_000);
  // Emailed-code walls met inside the walk; bounded so a rejected code can
  // never loop (house rule: attempt caps on every retry loop).
  let codeWalls = 0;
  // Codes already entered on this walk: a wall that returns wants a NEWER
  // one (live Oracle HCM, thirteenth pass: the first VERIFY was accepted,
  // the portal asked for a second verification, the mailbox poll handed
  // back the code already used and the portal refused it).
  const usedCodes: string[] = [];

  // When the last Next/Continue was clicked: codes mailed before it are
  // stale to the mailbox poll.
  let lastAdvanceAt = new Date().toISOString();

  // Oracle HCM (live Tenet, JPMC, Honeywell, Navy Federal — VM lanes
  // 2026-11-06, and every earlier Oracle row): the e-mail step's Next
  // lands on "enter the six-digit code we sent you" — an emailed-code
  // wall INSIDE the walk. The submit-stage recovery knew that wall; this
  // walk did not, so page 2 "filled" nothing, verify failed and every
  // Oracle application stopped one page in. Read the code from the
  // mailbox (the same providers the submit stage uses), type it (split
  // boxes included), and let the next iteration press Next. The wall
  // page is not a form page: it neither counts against the page cap nor
  // reaches the planner. Bounded: a rejected code never loops.
  const clearWall = async (
    wall: Awaited<ReturnType<typeof diagnoseDisabledSubmit>>,
    pageNo: number,
  ): Promise<"cleared" | "stop"> => {
    codeWalls += 1;
    if (codeWalls > 2) {
      notes.push("form-advance: emailed-code wall seen again after a code was entered — stopping");
      verifyFailed = true;
      return "stop";
    }
    const fetchCode =
      options.fetchVerificationCode === undefined
        ? resolveVerificationCodeProvider()
        : options.fetchVerificationCode;
    if (!fetchCode) {
      notes.push("form-advance: emailed-code wall but no verification-code provider is configured — stopping");
      verifyFailed = true;
      return "stop";
    }
    const recovered = await recoverEmailVerification(current, wall, {
      fetchCode,
      submitSelector: genericSelectorsV1.submit,
      requestedAt: lastAdvanceAt,
      enableTimeoutMs: 1_000,
      // A second round means the first entry did not reach the model:
      // hand the code to the widget's own paste handler this time.
      preferPaste: codeWalls > 1,
      rejectCodes: usedCodes,
    });
    if (recovered.code) usedCodes.push(recovered.code);
    notes.push(...recovered.notes.map((n) => `form-advance: code wall — ${n}`));
    if (!recovered.entered) {
      verifyFailed = true;
      notes.push("form-advance: emailed-code wall not cleared — stopping");
      return "stop";
    }
    pages.push({
      page: pageNo,
      url: current.url(),
      kind: "auth",
      fillable: 0,
      filled: 0,
      verify_passed: true,
    });
    return "cleared";
  };

  // Visible, typeable controls on the live page — the hidden textarea an
  // AI-assist dialog keeps in the DOM does not count.
  const visibleControls = (): Promise<number> =>
    current
      .locator("input:not([type='hidden']), textarea, select")
      .filter({ visible: true })
      .count()
      .catch(() => 0);

  // Live Oracle HCM (Newmark / Staples Canada, VM lanes 2026-11-26, fourth
  // pass): the landed page held one hidden textarea, so the field count
  // settled at 1 before the six code boxes painted; the wall was diagnosed
  // too early, the planner met the boxes a moment later and the page-
  // complete scan named them as six unanswered questions. A landed page
  // with NO visible control is still painting: keep diagnosing, bounded
  // by the settle budget, until the wall or a visible control appears.
  const diagnoseSettledWall = async () => {
    let wall = await diagnoseDisabledSubmit(current).catch(() => null);
    const deadline = Date.now() + settleTimeoutMs;
    while (!wall?.verification.detected && (await visibleControls()) === 0 && Date.now() < deadline) {
      await current.waitForTimeout(500);
      wall = await diagnoseDisabledSubmit(current).catch(() => null);
    }
    return wall;
  };

  // Plan, fill and record one landed page; "stop" ends the walk.
  const fillLanded = async (
    html: string,
    pageClass: string,
    pageNo: number,
  ): Promise<"stop" | "go"> => {
    if (discoverFieldsFromHtml(html).length === 0) {
      notes.push(`form-advance: page ${pageNo} has no fillable fields — stopping`);
      return "stop";
    }
    const result = await fillCurrentPage({
      page: current,
      html,
      url: current.url(),
    });
    if (!result.verifyPassed) {
      // The wall may have painted while the page was being planned and
      // filled: one more look before the failure is final.
      const lateWall = await diagnoseDisabledSubmit(current).catch(() => null);
      if (lateWall?.verification.detected) {
        notes.push(`form-advance: emailed-code wall painted after page ${pageNo} was planned — clearing it`);
        return (await clearWall(lateWall, pageNo)) === "cleared" ? "go" : "stop";
      }
    }
    pages.push({
      page: pageNo,
      url: current.url(),
      kind: pageClass,
      fillable: result.fillable,
      filled: result.filled,
      verify_passed: result.verifyPassed,
    });
    if (!result.verifyPassed) {
      verifyFailed = true;
      notes.push(`form-advance: verify failed on page ${pageNo} — not advancing further`);
      return "stop";
    }
    return "go";
  };

  // Live Oracle HCM (Newmark / Staples Canada, VM lanes 2026-11-26): once
  // the e-mail step signs the candidate in, Next lands BACK on the job
  // posting — "Apply Now" as a signed-in candidate opens the real form.
  // The submit cascade names "apply now", so the walk read the posting's
  // CTA as the form's Submit and left it for the gated submit path, which
  // would have clicked Apply on a posting. A landed posting is a posting:
  // the same Apply walk the landing page gets, then the form it opens.
  const applyIfPosting = async (
    html: string,
  ): Promise<{ html: string; pageClass: string; advanced: boolean }> => {
    const classification = classifyPage({ html, url: current.url() });
    if (classification.page_class !== "posting") {
      return { html, pageClass: classification.page_class, advanced: false };
    }
    // Live Oracle HCM (sixth pass): the apply flow's own e-mail step — a
    // visible e-mail box under the posting's header Apply — classifies as
    // a posting ("none of the fields ask who you are"). A page that asks
    // for an e-mail address is the flow's first step, not a listing: it is
    // planned and filled, never Apply-walked.
    const asksEmail = await current
      .locator("input[type='email'], input[name*='email' i], input[id*='email' i]")
      .filter({ visible: true })
      .count()
      .catch(() => 0);
    if (asksEmail > 0) {
      notes.push("form-advance: a posting-classified page with a visible e-mail box is the apply flow's own step — filling it");
      return { html, pageClass: "form", advanced: false };
    }
    const advance = await advancePastPosting({
      page: current,
      html,
      url: current.url(),
      settleTimeoutMs,
    }).catch(() => null);
    if (!advance) return { html, pageClass: classification.page_class, advanced: false };
    notes.push(...advance.notes.map((n) => `form-advance: ${n}`));
    // An Apply hop that ended on another posting-classified page still
    // moved the walk (live Oracle: posting → Apply → the e-mail step, read
    // as a posting): the page under the walk's feet is the one to plan.
    if (advance.hops === 0) {
      return { html, pageClass: classification.page_class, advanced: false };
    }
    current = advance.page;
    const settled = await settledFormHtml(current, settleTimeoutMs).catch(() => advance.html);
    return {
      html: settled,
      pageClass: advance.advanced ? classifyPage({ html: settled, url: current.url() }).page_class : "form",
      advanced: true,
    };
  };

  // Live Oracle HCM (seventh pass, 2026-11-26): the code page confirms the
  // typed code with its own "VERIFY" button — a type=submit the cascade
  // resolved as the application's Submit, so the walk left the code page
  // "for the gated submit path". The control that confirms a code is that
  // page's way forward, nothing more: Next/Continue when the page has one,
  // else a visible Verify/Confirm; the page it opens is landed on like any
  // other. Returns false when nothing confirmed the code.
  const confirmClearedWall = async (
    pageNo: number,
    inputSelector: string | null,
  ): Promise<"stop" | "go" | "wall-cleared" | "none"> => {
    const adv = await resolveAdvanceControl(current, genericSelectorsV1.submitCascade);
    let control = adv.found ? adv.control : null;
    let how = adv.found ? "advance" : "";
    if (!control) {
      const confirmRe = /^(verify|confirm)(\s+(code|e-?mail|email address))?$/i;
      const confirm = current.getByRole("button", { name: confirmRe }).filter({ visible: true }).first();
      if ((await confirm.count().catch(() => 0)) > 0 && !(await confirm.isDisabled().catch(() => false))) {
        control = confirm;
        how = "confirm";
      } else {
        // Outside the accessibility tree (aria-hidden ancestor): by CSS + name.
        const byCss = await findNamedControl(current, confirmRe);
        if (byCss) {
          control = byCss.control;
          how = "confirm (css)";
        }
      }
    }
    if (!control) return "none";
    const text = ((await control.innerText().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
    notes.push(`form-advance: code wall — confirming the code via ${how} control "${text.slice(0, 40)}"`);
    lastAdvanceAt = new Date().toISOString();
    // No obstruction sweep before this click (live Oracle, eighth pass):
    // the sweep's Escape / overlay clicks can blur and clear a split-box
    // code widget, and VERIFY then confirms six empty cells — the wall
    // comes straight back. The typed code is the state to protect.
    const t = await performTransition(current, control, { settleTimeoutMs, sweepObstructions: false }).catch(
      () => null,
    );
    if (!t || !t.landed) {
      notes.push("form-advance: code wall — the confirm click changed nothing");
      return "none";
    }
    current = t.page;
    // Live Oracle HCM (twelfth pass, 2026-11-26): the first VERIFY was
    // accepted, but the walk looked again while Oracle was still processing
    // it — the boxes were still on screen, "wall again", the same code was
    // pasted and confirmed once more, and Oracle refused the second entry
    // ("The code isn't valid"). The confirm is over when the boxes leave
    // the page or the page refuses the code; until then, bounded, wait.
    if (inputSelector) {
      const boxes = current.locator(inputSelector).first();
      const deadline = Date.now() + settleTimeoutMs;
      while (Date.now() < deadline) {
        if (!(await boxes.isVisible().catch(() => false))) {
          notes.push("form-advance: code wall — the code boxes left the page after the confirm");
          break;
        }
        const said = await readPageValidationErrors(current).catch(() => []);
        const refusal = said.find((e) => /isn'?t valid|not valid|invalid|incorrect|expired|is required/i.test(e));
        if (refusal) {
          notes.push(`form-advance: code wall — the page refused the code: ${refusal.slice(0, 120)}`);
          break;
        }
        await current.waitForTimeout(500);
      }
    }
    return landOn(t.html, pageNo);
  };

  // Everything a landed page gets: section expansion, the settle, the
  // wall check, the posting walk, the confirmation check, the fill.
  const landOn = async (initialHtml: string, pageNo: number): Promise<"stop" | "go" | "wall-cleared"> => {
    // #143: expand collapsed sections BEFORE the settle-and-plan — the
    // landed page's fields include everything behind accordion headers,
    // and the #142 stability poll below then waits for what expansion
    // mounts.
    const expand = await expandCollapsedSections(current).catch(() => null);
    if (expand && expand.clicked > 0) notes.push(...expand.notes);

    // A landed page with no VISIBLE control is still painting (live Oracle
    // HCM, thirteenth pass: a hidden AI-summary textarea made the field
    // count "stable" at one while the application form's thirteen fields
    // were still mounting). Wait, bounded, for the first visible control
    // before the settle counts anything.
    {
      const paintDeadline = Date.now() + settleTimeoutMs;
      while ((await visibleControls()) === 0 && Date.now() < paintDeadline) {
        await current.waitForTimeout(400);
      }
    }

    // #142 (live UKG OpportunityApply 2026-09-01, same class as #138):
    // transition.html is captured at the FIRST DOM change — the landed
    // SPA renders its sections seconds later, so page 2's plan saw only
    // the two early-mounted name fields while required Job Title/Skills
    // questions were still mounting. A bare form marker matches the early
    // paint too; poll until the DISCOVERED FIELD COUNT is stable across
    // one interval (bounded by the settle budget) and plan from that.
    const html = await settledFormHtml(current, settleTimeoutMs).catch(() => initialHtml);

    // Diagnosed AFTER the settle (live Newmark / Staples Canada, VM lanes
    // 2026-11-25): Oracle paints the six boxes seconds after Next lands,
    // so a scan at the first DOM change found no code input, the planner
    // then met the boxes, and the row parked one page in once more.
    const wall = await diagnoseSettledWall();
    if (wall?.verification.detected) {
      if (codeWalls > 0) {
        // A wall right after a confirm: say what the page says about the
        // code before another one is fetched (invalid / expired / empty).
        const said = await readPageValidationErrors(current).catch(() => []);
        notes.push(
          `form-advance: code wall again after a confirm — page says: ${said.length > 0 ? said.slice(0, 3).join("; ") : "nothing visible"}; ${wall.summary.slice(0, 160)}`,
        );
      }
      if ((await clearWall(wall, pageNo)) === "stop") return "stop";
      const confirmed = await confirmClearedWall(pageNo + 1, wall.verification.input_selector);
      return confirmed === "none" ? "wall-cleared" : confirmed;
    }

    const landed = await applyIfPosting(html);
    if (landed.pageClass === "confirmation") {
      notes.push("form-advance: landed on a confirmation — no further pages to fill");
      return "stop";
    }
    return fillLanded(landed.html, landed.pageClass, pageNo);
  };

  for (let extra = 1; extra <= GENERIC_ADVANCE_PAGE_CAP; extra++) {
    // A posting under the walk's feet (Oracle after sign-in) is advanced
    // through its Apply control before anything on it is read as a submit.
    const here = await applyIfPosting(await readLiveHtml(current).catch(() => "")).catch(
      () => null,
    );
    if (here?.advanced) {
      if ((await fillLanded(here.html, here.pageClass, extra + 1)) === "stop") break;
      continue;
    }

    const submit = await resolveSubmitControl(
      current,
      genericSelectorsV1.submitCascade,
    );
    if (submit.found) {
      // Live Oracle HCM (Newmark / Staples Canada, VM lanes 2026-11-26,
      // fifth pass): the cleared code wall auto-advances to the signed-in
      // posting, whose page copy classifies it as a form — and the submit
      // cascade names "apply now". An Apply control is a posting's CTA, not
      // an application's Submit: it opens the form; it never sends one.
      const submitText = (
        ((await submit.control.innerText().catch(() => "")) ?? "") ||
        ((await submit.control.getAttribute("aria-label").catch(() => "")) ?? "")
      )
        .replace(/\s+/g, " ")
        .trim();
      const applyLike = /^apply(\s+now|\s+for\s+this\s+(job|position|role))?$/i.test(submitText);
      const emailStep =
        applyLike &&
        (await current
          .locator("input[type='email'], input[name*='email' i], input[id*='email' i]")
          .filter({ visible: true })
          .count()
          .catch(() => 0)) > 0;
      if (applyLike && emailStep) {
        // The apply flow's own e-mail step keeps the posting's header Apply
        // (live Oracle: it goes nowhere). Next is the way forward here.
        notes.push(`form-advance: "${submitText}" on the e-mail step is the posting's header, not this page's way forward — taking Next`);
      } else if (applyLike) {
        notes.push(
          `form-advance: "${submitText}" under the walk's feet is a posting CTA, not a submit — applying through it`,
        );
        lastAdvanceAt = new Date().toISOString();
        const applied = await performTransition(current, submit.control, {
          settleTimeoutMs,
          sweepObstructions: true,
        }).catch(() => null);
        if (!applied || !applied.landed) {
          notes.push("form-advance: the Apply control did not change the page — stopping");
          break;
        }
        current = applied.page;
        const opened = await settledFormHtml(current, settleTimeoutMs).catch(() => applied.html);
        const openedClass = classifyPage({ html: opened, url: current.url() }).page_class;
        if ((await fillLanded(opened, openedClass, extra + 1)) === "stop") break;
        continue;
      } else {
        notes.push(
          `form-advance: visible submit after page ${extra} — leaving it for the gated submit path (${submit.notes.filter((n) => n.startsWith("resolved via")).join("; ") || "unnamed"})`,
        );
        break;
      }
    }

    const advance = await resolveAdvanceControl(
      current,
      genericSelectorsV1.submitCascade,
    );
    if (!advance.found) {
      // #158: the resolver's evidence was only kept on the SUCCESS path, so
      // the one artifact that mattered — why the walk stopped — said just
      // "no Next/Continue". Keep the notes on the failing branch instead.
      notes.push(...advance.notes.map((n) => `form-advance: ${n}`));
      notes.push(
        `form-advance: no Next/Continue after page ${extra} — stopping`,
      );
      break;
    }

    // The click that asks the portal to send a code: codes mailed before it
    // are stale to the mailbox poll.
    lastAdvanceAt = new Date().toISOString();
    const transition = await performTransition(current, advance.control, {
      settleTimeoutMs,
      sweepObstructions: true,
    });
    notes.push(...advance.notes);
    notes.push(...transition.notes.map((n) => `form-advance: ${n}`));
    if (!transition.landed) {
      notes.push(
        `form-advance: page unchanged after Continue/Next on page ${extra} — stopping`,
      );
      break;
    }
    current = transition.page;
    if (transition.adopted_popup) {
      notes.push(
        "form-advance: click opened a tab — continuing on the adopted page",
      );
    }

    const outcome = await landOn(transition.html, extra + 1);
    if (outcome === "stop") break;
    if (outcome === "wall-cleared") {
      extra -= 1;
      continue;
    }
  }

  if (pages.length > 0) {
    notes.push(
      `form-advance: filled ${pages.length} additional page(s) — ${pages
        .map((p) => `${p.kind}:${p.filled}/${p.fillable}`)
        .join(", ")}`,
    );
  }
  return { page: current, pages, verifyFailed, notes };
}
