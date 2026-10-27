import type { Page } from "playwright";
import { humanPause, paceProfile } from "../browser/humanPace.js";
import { PlaywrightServiceSession } from "../auth/serviceSession.js";
import { detectAuthLossOnPage } from "../auth/authLossDetect.js";
import { getConfig } from "../config/index.js";
import { logger } from "../logging/logger.js";
import { defaultJobRightStartUrl } from "../recorder/workflows.js";
import { closeDatabase, migrate, openDatabase, type Db } from "../storage/db/client.js";
import { removeFromFeedQueue } from "./feedQueue.js";
import { MAX_FEED_SCROLLS, scrollFeedToLoadMore } from "./feedScroll.js";
import { jobrightSelectorsV1 } from "./selectors/v1.js";

/**
 * Tell JobRight a job was applied to, so it leaves the recommend stream
 * (operator 2026-10-10): the card's own "…" menu → "Already Applied".
 *
 * A mutation of the operator's JobRight account, so it is fail-closed
 * behind JOBRIGHT_MARK_APPLIED_ENABLED and never runs in a dry run. Only a
 * job with a VERIFIED submission is ever marked, and "marked" is recorded
 * only after a deterministic read-back: the card left the feed.
 */

/** A click that never confirmed is retried this many times, then left. */
export const MAX_MARK_APPLIED_ATTEMPTS = 3;
/** Cap on clicks per feed visit, so a backlog cannot turn a read into a long write. */
export const MAX_MARKS_PER_FEED_VISIT = 10;

const JOBRIGHT_JOB_ID = /^[a-f0-9]{8,}$/i;

export type MarkAppliedStatus =
  /** Clicked, and the card left the feed. */
  | "marked"
  /** The card is not rendered in the feed right now — nothing to click. */
  | "not_in_feed"
  /** The overflow menu or its "Already Applied" item never appeared. */
  | "menu_unavailable"
  /** Clicked, but the card was still in the feed after the wait. */
  | "unconfirmed";

export type MarkAppliedOutcome = {
  jobright_job_id: string;
  status: MarkAppliedStatus;
  detail?: string;
};

export type MarkAppliedGate = { enabled: boolean; reason?: string };

export function markAppliedGate(): MarkAppliedGate {
  const cfg = getConfig();
  if (!cfg.jobrightMarkAppliedEnabled) {
    return { enabled: false, reason: "JOBRIGHT_MARK_APPLIED_ENABLED is off" };
  }
  if (cfg.dryRun) return { enabled: false, reason: "DRY_RUN is on" };
  return { enabled: true };
}

/**
 * JobRight jobs with a verified submission that the feed has not been told
 * about. Jobs whose click failed to confirm MAX_MARK_APPLIED_ATTEMPTS times
 * are left alone.
 */
export function pendingMarkAppliedIds(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT j.jobright_job_id AS id
         FROM jobs j
         JOIN applications a ON a.job_id = j.id
         JOIN submissions s ON s.application_id = a.id
        WHERE j.jobright_job_id IS NOT NULL
          AND s.status = 'VERIFIED' AND s.submitted = 1
          AND j.jobright_marked_applied_at IS NULL
          AND j.jobright_mark_applied_attempts < ?`,
    )
    .all(MAX_MARK_APPLIED_ATTEMPTS) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** The JobRight job behind an application, when it has one. */
export function jobrightJobIdForApplication(db: Db, applicationId: string): string | null {
  const row = db
    .prepare(
      `SELECT j.jobright_job_id AS id FROM applications a JOIN jobs j ON j.id = a.job_id
        WHERE a.id = ?`,
    )
    .get(applicationId) as { id: string | null } | undefined;
  return row?.id ?? null;
}

export function recordMarkAppliedOutcome(db: Db, outcome: MarkAppliedOutcome): void {
  // Only a click counts against the cap: with no card, or no menu, nothing
  // was done to the account and nothing was learned about this job.
  if (outcome.status === "not_in_feed" || outcome.status === "menu_unavailable") return;
  if (outcome.status === "marked") {
    db.prepare(
      `UPDATE jobs SET jobright_marked_applied_at = ?,
              jobright_mark_applied_attempts = jobright_mark_applied_attempts + 1
        WHERE jobright_job_id = ?`,
    ).run(new Date().toISOString(), outcome.jobright_job_id);
    // The card is gone from the stream; discovery must not serve it from cache.
    removeFromFeedQueue(db, outcome.jobright_job_id);
    return;
  }
  db.prepare(
    `UPDATE jobs SET jobright_mark_applied_attempts = jobright_mark_applied_attempts + 1
      WHERE jobright_job_id = ?`,
  ).run(outcome.jobright_job_id);
}

/**
 * Click one card's "…" → "Already Applied" on an open feed page and read
 * back that the card left. Page-level and ungated: every caller that can
 * reach a live page goes through {@link sweepMarkAppliedOnFeedPage}.
 */
export async function markCardAlreadyApplied(
  page: Page,
  jobrightJobId: string,
): Promise<MarkAppliedOutcome> {
  const sel = jobrightSelectorsV1.feed;
  const out = (status: MarkAppliedStatus, detail?: string): MarkAppliedOutcome => ({
    jobright_job_id: jobrightJobId,
    status,
    ...(detail ? { detail } : {}),
  });
  if (!JOBRIGHT_JOB_ID.test(jobrightJobId)) return out("not_in_feed", "not a JobRight job id");

  const card = page.locator(sel.jobCard).and(page.locator(`[id="${jobrightJobId}"]`)).first();
  if ((await card.count()) === 0) return out("not_in_feed");
  await card.scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => undefined);

  const trigger = card.locator(sel.jobMoreTrigger).first();
  if ((await trigger.count()) === 0) return out("menu_unavailable", "no overflow control on the card");
  const item = page.locator(sel.openMenuItems).filter({ hasText: sel.alreadyAppliedMenuItem }).first();
  const openMenus = page.locator(sel.openMenu);

  // The menu is matched page-wide, so it must be THIS card's: no menu may
  // be open before the trigger is touched (a previous card's can still be
  // fading out), and exactly one may be open after.
  if ((await openMenus.count()) > 0) {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.mouse.move(2, 2).catch(() => undefined);
    const cleared = await openMenus
      .first()
      .waitFor({ state: "hidden", timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!cleared || (await openMenus.count()) > 0) {
      return out("menu_unavailable", "another menu was already open and did not close");
    }
  }
  const urlBefore = page.url();
  const cardsBefore = await page.locator(sel.jobCard).count();

  // Ant dropdowns open on hover or on click depending on how the page
  // configured them. Hover first: a click on a hover-opened menu is inert,
  // while a click on a click-opened one would close it again.
  await trigger.hover({ timeout: 5_000 }).catch(() => undefined);
  await humanPause(paceProfile(), 0.15);
  let open = await item
    .waitFor({ state: "visible", timeout: 1_500 })
    .then(() => true)
    .catch(() => false);
  if (!open) {
    await trigger.click({ timeout: 5_000 }).catch(() => undefined);
    open = await item
      .waitFor({ state: "visible", timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
  }
  if (!open) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return out("menu_unavailable", '"Already Applied" never appeared in the card menu');
  }
  if ((await openMenus.count()) !== 1) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return out("menu_unavailable", "more than one menu open — cannot tell which card it belongs to");
  }

  try {
    await item.click({ timeout: 5_000 });
  } catch (err) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return out("menu_unavailable", err instanceof Error ? err.message.slice(0, 160) : String(err));
  }

  const gone = await card
    .waitFor({ state: "detached", timeout: 6_000 })
    .then(() => true)
    .catch(() => false);
  if (!gone) return out("unconfirmed", "card still in the feed after the click");
  // "Detached" is also what a navigation, a login redirect or a list
  // re-render looks like. The card left the FEED only if the feed is still
  // here: same page, the card still absent after a beat, its neighbours
  // still rendered.
  await page.waitForTimeout(800);
  if (page.url() !== urlBefore) return out("unconfirmed", "the page changed after the click");
  if ((await card.count()) > 0) return out("unconfirmed", "the card came back after the click");
  if (cardsBefore > 1 && (await page.locator(sel.jobCard).count()) === 0) {
    return out("unconfirmed", "the whole feed disappeared after the click");
  }
  return out("marked");
}

/**
 * Mark every pending job whose card is rendered on this feed page. Gated
 * here; a closed gate does nothing and says why once in the log.
 */
export async function sweepMarkAppliedOnFeedPage(
  page: Page,
  db: Db,
  options: { alreadyHandled?: Set<string> } = {},
): Promise<MarkAppliedOutcome[]> {
  if (!markAppliedGate().enabled) return [];
  const handled = options.alreadyHandled ?? new Set<string>();
  const outcomes: MarkAppliedOutcome[] = [];
  for (const id of pendingMarkAppliedIds(db)) {
    if (handled.has(id)) continue;
    if (handled.size >= MAX_MARKS_PER_FEED_VISIT) break;
    const outcome = await markCardAlreadyApplied(page, id);
    if (outcome.status === "not_in_feed") continue;
    handled.add(id);
    recordMarkAppliedOutcome(db, outcome);
    outcomes.push(outcome);
    logger.info("jobright mark applied", {
      service: "jobright",
      action: "mark_applied",
      metadata: { ...outcome },
    });
    // Anything but a clean mark means the page is not behaving as expected
    // (an overlay, a changed menu). Stop here rather than repeat it on
    // every other card; the rest stay pending for the next feed visit.
    if (outcome.status !== "marked") break;
  }
  return outcomes;
}

export type MarkAppliedRunReport = {
  ran: boolean;
  skipped_reason?: string;
  outcomes: MarkAppliedOutcome[];
};

/**
 * Open the feed and mark the given jobs (and any other pending job that
 * happens to be on screen). Opens no browser when the gate is closed or
 * none of the targets is pending.
 */
export async function runJobRightMarkApplied(input: {
  jobrightJobIds: string[];
  headless?: boolean;
}): Promise<MarkAppliedRunReport> {
  const gate = markAppliedGate();
  if (!gate.enabled) return { ran: false, skipped_reason: gate.reason ?? "gate closed", outcomes: [] };

  const db = openDatabase();
  migrate(db);
  try {
    const pending = new Set(pendingMarkAppliedIds(db));
    const targets = input.jobrightJobIds.filter((id) => pending.has(id));
    if (targets.length === 0) {
      return { ran: false, skipped_reason: "no pending JobRight job to mark", outcomes: [] };
    }
    const session = new PlaywrightServiceSession({
      service: "jobright",
      headless: input.headless ?? false,
      slowMoMs: 40,
    });
    try {
      await session.open();
      const page = await session.newPage({ purpose: "jobright_mark_applied" });
      try {
        await page.goto(defaultJobRightStartUrl(), { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page
          .waitForSelector(jobrightSelectorsV1.feed.jobInfoLinks, { timeout: 30_000, state: "attached" })
          .catch(() => undefined);
        await page.waitForTimeout(500);
        if (await detectAuthLossOnPage(page, "jobright")) {
          throw new Error("AUTH_REQUIRED: JobRight session expired before marking applied");
        }
        const handled = new Set<string>();
        const outcomes: MarkAppliedOutcome[] = [];
        // The feed is a virtual list: a card exists only near the viewport,
        // so each scroll position is swept. Bounded by the scroll cap.
        for (let i = 0; i <= MAX_FEED_SCROLLS; i++) {
          const swept = await sweepMarkAppliedOnFeedPage(page, db, { alreadyHandled: handled });
          outcomes.push(...swept);
          if (swept.some((o) => o.status !== "marked")) break;
          if (targets.every((id) => handled.has(id))) break;
          if (i < MAX_FEED_SCROLLS) await scrollFeedToLoadMore(page);
        }
        for (const id of targets) {
          if (!handled.has(id)) outcomes.push({ jobright_job_id: id, status: "not_in_feed" });
        }
        return { ran: true, outcomes };
      } finally {
        await page.close().catch(() => undefined);
      }
    } finally {
      await session.close();
    }
  } finally {
    closeDatabase(db);
  }
}
