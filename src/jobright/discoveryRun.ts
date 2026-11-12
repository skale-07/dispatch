import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { PlaywrightServiceSession } from "../auth/serviceSession.js";
import { handleAuthExpiry } from "../auth/authExpiry.js";
import { getConfig } from "../config/index.js";
import { laneForFamily, tagLane } from "../queue/workerLanes.js";
import {
  getOrCreateApplicationForJob,
  jobHasVerifiedSubmission,
  newDiscoveryRunId,
} from "../jobs/applicationDedupe.js";
import { upsertJobByFingerprint } from "../jobs/repository.js";
import { hashJobDescription } from "../jobs/fingerprint.js";
import { logger } from "../logging/logger.js";
import { closeDatabase, migrate, openDatabase, type Db } from "../storage/db/client.js";
import {
  ensureApplicationArtifactDirs,
  writeJsonAtomic,
} from "../storage/atomicJson.js";
import { transitionApplication } from "../queue/stateMachine.js";
import { acquireLease, releaseLease } from "../queue/leases.js";
import {
  buildIdempotencyKey,
  claimIdempotencyKey,
  completeIdempotencyKey,
} from "../queue/idempotency.js";
import { upsertOpenReviewItem } from "../queue/reviewItems.js";
import { defaultJobRightStartUrl } from "../recorder/workflows.js";
import { evaluateEligibility } from "./eligibility.js";
import { loadRoleFocus } from "../discovery/roleFocus.js";
import { parseJobCardsFromFeedHtml, type ParsedJobCard } from "./jobFeed.js";
import { readJobDetailSnapshot } from "./jobDetails.js";
import { probeApplyLauncher } from "./applyLauncher.js";
import { probeCoverLetterUi, probeResumeUi } from "./materials.js";
import {
  JOBRIGHT_SELECTOR_REGISTRY_VERSION,
  jobrightSelectorsV1,
} from "./selectors/v1.js";
import { detectAuthLossOnPage } from "../auth/authLossDetect.js";
import { existingRolesForCompany, isNearDuplicateRole } from "../jobs/nearDuplicateRole.js";
import { loadApplicationEducationPolicy, selectEducationPolicy } from "../candidate/applicationEducation.js";
import { feedQueueSize, readFeedQueue, removeFromFeedQueue, replaceFeedQueue } from "./feedQueue.js";
import { MAX_FEED_SCROLLS, scrollFeedToLoadMore } from "./feedScroll.js";
import { humanPause, humanReadPage, paceProfile, takeJobRightLoadSlot } from "../browser/humanPace.js";
import { detectJobRightBotBlock, jobRightCooldownActive, setJobRightCooldown } from "./botBlock.js";
import { sweepMarkAppliedOnFeedPage, type MarkAppliedOutcome } from "./markApplied.js";
import { judgeApplyLinkAgainstAllowlist } from "./discoveryAllowlist.js";
import { readExternalApplyHrefs } from "./navigateToEmployer.js";

export type DiscoveryOptions = {
  feedHtmlPath?: string;
  maxJobs?: number;
  /** Count fresh eligible jobs, scanning past known/ineligible cards in feed order. */
  freshOnly?: boolean;
  scanLimit?: number;
  openJobDetails?: boolean;
  headless?: boolean;
  /** Synthetic detail seam; callers using fixture HTML never access the network. */
  detailReader?: (card: ParsedJobCard) => Promise<string>;
  /** Synthetic seam for the detail page's external apply hrefs (fixture runs only). */
  applyHrefReader?: (card: ParsedJobCard) => Promise<string[]>;
  /**
   * Reuse one feed scrape across runs for this long (see feedQueue.ts).
   * Fresh mode only; unset or 0 reads the feed on every run. The loop sets
   * it — a one-off `discover` always reads the feed itself.
   */
  feedQueueTtlMs?: number;
};

export type DiscoveryReport = {
  selector_registry_version: number;
  feed_url: string;
  jobs_inspected: number;
  jobs_eligible: number;
  jobs_filtered_out: number;
  jobs_reused: number;
  jobs_skipped_submitted: number;
  /** Where this run's cards came from; "queue" = the cached feed, no feed load. */
  feed_source?: "live" | "queue" | "fixture";
  /** Cards still cached for later runs (only when the feed queue is in use). */
  feed_queue_remaining?: number;
  /** Non-fatal per-card problems (fresh-mode detail reads, etc.). */
  notes?: string[];
  applications: Array<{
    application_id: string;
    jobright_job_id: string;
    company: string;
    role: string;
    eligible: boolean;
    state: string;
    dedupe_kind: string;
  }>;
};

/**
 * JobRight feed discovery + eligibility. Idempotent per job for active applications.
 * Does not open employer forms or submit. A live feed load is read-only
 * unless JOBRIGHT_MARK_APPLIED_ENABLED is on (and DRY_RUN off): then
 * verified-submitted jobs whose cards are on screen are marked "Already
 * Applied" in JobRight while the feed is open (markApplied.ts).
 */
export async function runJobRightDiscovery(
  options: DiscoveryOptions = {},
): Promise<DiscoveryReport> {
  const maxJobs = options.maxJobs ?? 10;
  const scanLimit = options.freshOnly
    ? Math.min(100, Math.max(1, options.scanLimit ?? 40))
    : maxJobs;
  const feedUrl = defaultJobRightStartUrl();
  const runId = newDiscoveryRunId();

  const queueTtlMs = options.freshOnly ? Math.max(0, options.feedQueueTtlMs ?? 0) : 0;
  const loadFeed = async (): Promise<ParsedJobCard[]> =>
    options.feedHtmlPath
      ? parseJobCardsFromFeedHtml(
          fs.readFileSync(options.feedHtmlPath, "utf8"),
        ).slice(0, scanLimit)
      : await scrapeFeedCardsLive({
          feedUrl,
          maxJobs: scanLimit,
          headless: options.headless ?? false,
          runId,
        });

  let feedSource: NonNullable<DiscoveryReport["feed_source"]> = options.feedHtmlPath ? "fixture" : "live";
  let cards: ParsedJobCard[] = [];
  if (queueTtlMs > 0) {
    const queueDb = openDatabase();
    migrate(queueDb);
    try {
      cards = readFeedQueue(queueDb, queueTtlMs);
    } finally {
      closeDatabase(queueDb);
    }
    if (cards.length > 0) feedSource = "queue";
  }
  if (feedSource !== "queue") cards = await loadFeed();

  const db = openDatabase();
  migrate(db);
  if (queueTtlMs > 0 && feedSource !== "queue") replaceFeedQueue(db, cards);
  const firstCard = cards[0];

  const report: DiscoveryReport = {
    selector_registry_version: JOBRIGHT_SELECTOR_REGISTRY_VERSION,
    feed_url: feedUrl,
    jobs_inspected: 0,
    jobs_eligible: 0,
    jobs_filtered_out: 0,
    jobs_reused: 0,
    jobs_skipped_submitted: 0,
    feed_source: feedSource,
    notes: [],
    applications: [],
  };

  /**
   * Cards in the order they are worked. When the cached feed runs dry
   * before this run found what it came for, the feed is read once (never
   * more) — a cached run does no worse than the uncached one it replaced.
   */
  async function* cardStream(): AsyncGenerator<ParsedJobCard> {
    yield* cards;
    if (feedSource !== "queue") return;
    // The last cached card may have been the one this run came for.
    if (report.jobs_eligible >= maxJobs) return;
    const reloaded = await loadFeed();
    replaceFeedQueue(db, reloaded);
    (report.notes ??= []).push("cached feed ran dry — feed reloaded");
    yield* reloaded;
  }

  // A reload after the cache runs dry hands back cards this run already settled.
  const seenThisRun = new Set<string>();
  try {
    for await (const card of cardStream()) {
      if (options.freshOnly && report.jobs_eligible >= maxJobs) break;
      if (seenThisRun.has(card.jobright_job_id)) {
        if (queueTtlMs > 0) removeFromFeedQueue(db, card.jobright_job_id);
        continue;
      }
      seenThisRun.add(card.jobright_job_id);
      report.jobs_inspected += 1;
      // Every card this run looks at is settled one way or another below;
      // one it never reached stays cached for the next run.
      if (queueTtlMs > 0) removeFromFeedQueue(db, card.jobright_job_id);
      if (options.freshOnly) {
        const known = db.prepare(
          `SELECT a.id, a.state FROM jobs j JOIN applications a ON a.job_id = j.id
           WHERE j.jobright_job_id = ? ORDER BY a.created_at DESC LIMIT 1`,
        ).get(card.jobright_job_id) as { id: string; state: string } | undefined;
        if (known) {
          report.jobs_reused += 1;
          continue;
        }
        if (!/intern|co-?op/i.test(`${card.role} ${card.employment_type ?? ""}`)) {
          report.jobs_filtered_out += 1;
          continue;
        }
      }
      // #260 (live Zipline night30): #249's term-variant guard ran only in
      // board discovery. JobRight queued "Data Analytics Intern (Summer
      // 2027)" hours after the board's "(Spring 2027)" of the same role was
      // SUBMITTED — the same candidate applying twice to one job. Checked
      // before the detail read (saves a page), and never against a posting
      // we already hold, so a re-seen card still reuses its own row.
      const held = db
        .prepare(
          `SELECT 1 AS hit FROM jobs j JOIN applications a ON a.job_id = j.id
            WHERE j.jobright_job_id = ? LIMIT 1`,
        )
        .get(card.jobright_job_id) as { hit: number } | undefined;
      {
        if (!held && card.company) {
          const near = isNearDuplicateRole(card.role, existingRolesForCompany(db, card.company));
          if (near.duplicate) {
            report.jobs_filtered_out += 1;
            (report.notes ??= []).push(
              `${card.company} "${card.role.slice(0, 60)}": same role as "${near.matched}" once the term is stripped — not applying twice (#249/#260)`,
            );
            continue;
          }
        }
      }
      let description: string;
      // The detail page's external apply links, read in the same visit the
      // requirements are (night35): the allowlist verdict below needs them.
      let applyHrefs: string[] = [];
      if (options.detailReader) {
        description = await options.detailReader(card);
        applyHrefs = options.applyHrefReader ? await options.applyHrefReader(card) : [];
      } else if (options.freshOnly && !options.feedHtmlPath) {
        // A flaky detail page (timeout, auth blip, id mismatch) must cost
        // one CARD, not the whole discovery run — in fresh mode an aborted
        // discovery ends the entire cycle as no_fresh_candidate.
        try {
          const detail = await readDiscoveryDetail(card, options.headless ?? false);
          description = detail.description;
          applyHrefs = detail.applyHrefs;
        } catch (err) {
          const detail = err instanceof Error ? err.message.slice(0, 160) : String(err);
          (report.notes ??= []).push(
            `detail read failed for ${card.jobright_job_id} — card skipped: ${detail}`,
          );
          // Night26: 12 of 12 cards were "filtered" with no visible reason —
          // the worker only logs counts, so the note above never surfaced.
          logger.warn("jobright discovery: detail read failed — card skipped", {
            service: "jobright",
            action: "discovery_detail",
            metadata: { jobright_job_id: card.jobright_job_id, role: card.role.slice(0, 80), error: detail },
          });
          report.jobs_filtered_out += 1;
          continue;
        }
      } else if (!options.feedHtmlPath && !held) {
        // Night35 (2026-10-11): the loop's periodic `discover --max-jobs N`
        // ran here with the role as the whole description — no posting
        // text, so the age policy could not see "3 days ago", the hard
        // exclusions saw nothing, and the allowlist verdict had no link.
        // A NEW card costs one detail page, like the fresh path; a card we
        // already hold costs nothing, as before. A failed read falls back
        // to the role (fail-open), never skips the card.
        try {
          const detail = await readDiscoveryDetail(card, options.headless ?? false);
          description = detail.description;
          applyHrefs = detail.applyHrefs;
        } catch (err) {
          description = card.role;
          (report.notes ??= []).push(
            `detail read failed for ${card.jobright_job_id} — judged on the card alone: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`,
          );
        }
      } else {
        description = card.role;
      }
      const job = upsertJobByFingerprint(db, {
        jobrightJobId: card.jobright_job_id,
        applicationUrl: card.job_url,
        company: card.company,
        role: card.role,
        location: card.location,
        employmentType: card.employment_type,
        descriptionText: description,
        descriptionHash: hashJobDescription(description),
        raw: card,
      });

      const leaseKey = job.job_fingerprint;
      try {
        acquireLease(db, {
          resourceType: "job",
          resourceId: `${leaseKey}:discovery`,
          holderRunId: runId,
          ttlMs: 120_000,
        });
      } catch {
        report.applications.push({
          application_id: "",
          jobright_job_id: card.jobright_job_id,
          company: card.company,
          role: card.role,
          eligible: false,
          state: "LEASE_HELD",
          dedupe_kind: "LEASE_BLOCKED",
        });
        continue;
      }

      try {
        const idemKey = buildIdempotencyKey("discovery_enqueue", {
          job_fingerprint: job.job_fingerprint,
          generation: "active",
        });
        const claim = claimIdempotencyKey(db, idemKey, {
          holderRunId: runId,
          resourceType: "job",
          resourceId: job.id,
        });

        const dedupe = getOrCreateApplicationForJob(db, {
          jobId: job.id,
          versions: {
            selector_registry_version: JOBRIGHT_SELECTOR_REGISTRY_VERSION,
            adapter: "jobright",
            adapter_version: 1,
          },
        });

        if (
          dedupe.kind === "ALREADY_VERIFIED_SUBMITTED" ||
          dedupe.kind === "UNCERTAIN_SUBMISSION" ||
          // #209: abandoned by operator/policy — stays abandoned.
          dedupe.kind === "POLICY_ABANDONED"
        ) {
          report.jobs_skipped_submitted += 1;
          if (claim.action === "execute") {
            completeIdempotencyKey(db, idemKey, dedupe.applicationId);
          }
          report.applications.push({
            application_id: dedupe.applicationId,
            jobright_job_id: card.jobright_job_id,
            company: card.company,
            role: card.role,
            eligible: false,
            state: dedupe.application.state,
            dedupe_kind: dedupe.kind,
          });
          continue;
        }

        if (dedupe.kind === "EXISTING_ACTIVE") {
          report.jobs_reused += 1;
          if (claim.action === "execute") {
            completeIdempotencyKey(db, idemKey, dedupe.applicationId);
          }
          const eligible = !["FILTERED_OUT"].includes(dedupe.application.state);
          if (eligible && dedupe.application.state === "QUEUED") {
            report.jobs_eligible += 1;
          }
          report.applications.push({
            application_id: dedupe.applicationId,
            jobright_job_id: card.jobright_job_id,
            company: card.company,
            role: card.role,
            eligible: dedupe.application.state === "QUEUED",
            state: dedupe.application.state,
            dedupe_kind: dedupe.kind,
          });
          continue;
        }

        // CREATED — run eligibility pipeline once
        const app = dedupe.application;
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "DUPLICATE_CHECK",
          reason: "phase55_discovery_dedupe_pass",
        });

        const alreadySubmitted = jobHasVerifiedSubmission(db, job.id);

        transitionApplication(db, {
          applicationId: app.id,
          nextState: "ELIGIBILITY_CHECK",
          reason: "phase55_discovery",
        });

        let eligibility = evaluateEligibility({
          role: card.role,
          employmentType: card.employment_type,
          description,
          alreadySubmitted,
          location: card.location,
          education: selectEducationPolicy(loadApplicationEducationPolicy(), { role: card.role, description }),
          maxPostingAgeHours: getConfig().postingMaxAgeHours,
          // Operator role focus (2026-11-07): the registry's role / exclude
          // terms gate the feed the way they already gate the board sweep.
          roleFocus: loadRoleFocus(),
        });

        // The ATS allowlist, from the apply link already on the detail page
        // (night35, 2026-10-11): a posting this build refuses is filtered
        // here instead of after a full navigation. No link ⇒ the navigation
        // decides, as before. Unlisted (a checkout) ⇒ nothing changes.
        const allowlistVerdict = judgeApplyLinkAgainstAllowlist(applyHrefs, getConfig().atsAllowlist);
        // Worker lanes: the apply link's family names the lane up front, so the
        // portal worker gets its supply without the ats worker resolving it first.
        if (allowlistVerdict.ats) tagLane(db, app.id, laneForFamily(allowlistVerdict.ats) ?? "portal");
        if (allowlistVerdict.verdict === "outside") {
          eligibility = {
            ...eligibility,
            eligible: false,
            checks: [
              ...eligibility.checks,
              { name: "ats_allowlist", result: false, evidence: allowlistVerdict.reason },
            ],
          };
          (report.notes ??= []).push(
            `${card.company || "?"} "${card.role.slice(0, 60)}": ${allowlistVerdict.reason} — filtered at discovery`,
          );
          logger.info("jobright discovery: apply link outside the ATS allowlist — filtered", {
            service: "jobright",
            action: "discovery_allowlist",
            metadata: { jobright_job_id: card.jobright_job_id, ats: allowlistVerdict.ats, href: allowlistVerdict.href },
          });
        }

        const dirs = ensureApplicationArtifactDirs(app.id);
        writeJsonAtomic(path.join(dirs.root, "job.json"), {
          ...card,
          description_text: description,
          job_db_id: job.id,
          ...(allowlistVerdict.href
            ? { apply_href_hint: allowlistVerdict.href, apply_ats_hint: allowlistVerdict.ats }
            : {}),
        });
        writeJsonAtomic(path.join(dirs.root, "eligibility.json"), eligibility);

        if (!eligibility.eligible) {
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "FILTERED_OUT",
            reason: "ineligible",
            route: "INELIGIBLE",
          });
          report.jobs_filtered_out += 1;
          completeIdempotencyKey(db, idemKey, app.id);
          report.applications.push({
            application_id: app.id,
            jobright_job_id: card.jobright_job_id,
            company: card.company,
            role: card.role,
            eligible: false,
            state: "FILTERED_OUT",
            dedupe_kind: dedupe.kind,
          });
          continue;
        }

        transitionApplication(db, {
          applicationId: app.id,
          nextState: "QUEUED",
          reason: "eligible",
        });
        completeIdempotencyKey(db, idemKey, app.id);
        report.jobs_eligible += 1;
        report.applications.push({
          application_id: app.id,
          jobright_job_id: card.jobright_job_id,
          company: card.company,
          role: card.role,
          eligible: true,
          state: "QUEUED",
          dedupe_kind: dedupe.kind,
        });
      } finally {
        releaseLease(db, {
          resourceType: "job",
          resourceId: `${leaseKey}:discovery`,
          holderRunId: runId,
        });
      }
    }

    if (options.openJobDetails && !options.feedHtmlPath && firstCard) {
      await probeFirstJobDetail(firstCard.job_url, options.headless ?? false);
    }
    if (queueTtlMs > 0) report.feed_queue_remaining = feedQueueSize(db);
  } finally {
    closeDatabase(db);
  }

  logger.info("jobright discovery complete", {
    service: "jobright",
    action: "discovery",
    metadata: {
      inspected: report.jobs_inspected,
      eligible: report.jobs_eligible,
      filtered: report.jobs_filtered_out,
      feed_source: report.feed_source,
      feed_queue_remaining: report.feed_queue_remaining,
      reused: report.jobs_reused,
      skipped_submitted: report.jobs_skipped_submitted,
    },
  });

  return report;
}

/** The requirements text and the external apply links, from one visit to the detail page. */
async function readDiscoveryDetail(
  card: ParsedJobCard,
  headless: boolean,
): Promise<{ description: string; applyHrefs: string[] }> {
  const cooldown = jobRightCooldownActive();
  if (cooldown) throw new Error(`JOBRIGHT_COOLDOWN: ${cooldown}`);
  const pace = paceProfile();
  const slot = takeJobRightLoadSlot(pace);
  if (!slot.ok) throw new Error(`JOBRIGHT_PACE: hourly JobRight page-load cap reached (${slot.used}/${slot.cap}); the card waits for a later cycle`);
  const session = new PlaywrightServiceSession({ service: "jobright", headless, slowMoMs: 40 });
  try {
    await session.open();
    const page = await session.newPage({ purpose: "discovery_requirements" });
    try {
      await humanPause(pace);
      await page.goto(card.job_url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.locator(jobrightSelectorsV1.feed.jobTitle).first().waitFor({ timeout: 15_000 });
      if (await detectAuthLossOnPage(page, "jobright")) throw new Error("AUTH_REQUIRED: JobRight detail session expired");
      const block = await detectJobRightBotBlock(page);
      if (block.blocked) {
        setJobRightCooldown({ hours: getConfig().jobrightBlockCooldownHours, reason: `bot block on a job page: ${block.evidence ?? "?"}` });
        throw new Error(`JOBRIGHT_BOT_BLOCK: ${block.evidence ?? "block page"} — cooldown set, every JobRight entry point closed`);
      }
      await humanReadPage(page, pace);
      const snapshot = await readJobDetailSnapshot(page);
      if (snapshot.jobright_job_id !== card.jobright_job_id || !snapshot.description_text?.trim()) {
        throw new Error(`JobRight requirements unavailable for ${card.jobright_job_id}`);
      }
      // Read-only, like the navigation's phase A; a failure here costs the
      // verdict (unknown), never the card.
      const applyHrefs = await readExternalApplyHrefs(page).catch(() => [] as string[]);
      return { description: snapshot.description_text, applyHrefs };
    } finally { await page.close().catch(() => undefined); }
  } finally { await session.close(); }
}

async function scrapeFeedCardsLive(options: {
  feedUrl: string;
  maxJobs: number;
  headless: boolean;
  runId: string;
}): Promise<ParsedJobCard[]> {
  const session = new PlaywrightServiceSession({
    service: "jobright",
    headless: options.headless,
    slowMoMs: 40,
  });
  const db = openDatabase();
  migrate(db);
  const cooldown = jobRightCooldownActive();
  if (cooldown) throw new Error(`JOBRIGHT_COOLDOWN: ${cooldown}`);
  const pace = paceProfile();
  const slot = takeJobRightLoadSlot(pace);
  if (!slot.ok) throw new Error(`JOBRIGHT_PACE: hourly JobRight page-load cap reached (${slot.used}/${slot.cap}); the feed waits for a later cycle`);
  try {
    await session.open();
    const page = await session.newPage({ purpose: "jobright_feed" });
    try {
      await humanPause(pace, 0.5);
      await page.goto(options.feedUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      // Recommend feed is client-rendered. Prefer waiting for cards over a fixed sleep.
      // Timeout alone is not enough: parser can still return [] if href patterns drift.
      const cardsAttached = await page
        .waitForSelector(jobrightSelectorsV1.feed.jobInfoLinks, {
          timeout: 30_000,
          state: "attached",
        })
        .then(() => true)
        .catch(() => false);
      // No networkidle wait: this feed keeps connections open, so it never
      // settles and only costs the full timeout before being swallowed.
      await page.waitForTimeout(500);
      if (await detectAuthLossOnPage(page, "jobright")) {
        handleAuthExpiry(db, {
          service: "jobright",
          detail: "Login wall during JobRight feed scrape",
        });
        throw new Error("AUTH_REQUIRED: JobRight session expired during discovery");
      }
      const block = await detectJobRightBotBlock(page);
      if (block.blocked) {
        setJobRightCooldown({ hours: getConfig().jobrightBlockCooldownHours, reason: `bot block on the feed: ${block.evidence ?? "?"}` });
        throw new Error(`JOBRIGHT_BOT_BLOCK: ${block.evidence ?? "block page"} — cooldown set, every JobRight entry point closed`);
      }
      await humanReadPage(page, pace);
      // #179 (night26): the recommend feed renders ~8 cards and lazy-loads
      // the rest on scroll; a single content() read starved fresh
      // discovery for 30h+ (same 8 cards every cycle). Scroll, bounded,
      // until the parsed card count reaches maxJobs or stops growing.
      let html = await page.content();
      let parsed = parseJobCardsFromFeedHtml(html);
      for (let i = 0; i < MAX_FEED_SCROLLS && cardsAttached && parsed.length < options.maxJobs; i++) {
        await scrollFeedToLoadMore(page);
        const next = parseJobCardsFromFeedHtml(await page.content());
        if (next.length <= parsed.length) {
          html = await page.content();
          parsed = next.length > parsed.length ? next : parsed;
          break;
        }
        html = await page.content();
        parsed = next;
      }
      // The feed is open anyway: tell JobRight about verified submissions
      // whose cards are on screen (gated — a closed gate does nothing), and
      // do not hand discovery a card that just left the feed.
      const marked: MarkAppliedOutcome[] = await sweepMarkAppliedOnFeedPage(page, db).catch((err) => {
        logger.warn("jobright mark applied sweep failed during feed scrape", {
          service: "jobright",
          action: "mark_applied",
          metadata: { error: err instanceof Error ? err.message.slice(0, 200) : String(err) },
        });
        return [];
      });
      const gone = new Set(marked.filter((m) => m.status === "marked").map((m) => m.jobright_job_id));
      const cards = parsed.filter((c) => !gone.has(c.jobright_job_id)).slice(0, options.maxJobs);
      if (parsed.length === 0) {
        await failLoudEmptyFeed(page, db, {
          feedUrl: options.feedUrl,
          cardsAttached,
          html,
          runId: options.runId,
        });
      }
      return cards;
    } finally {
      await page.close().catch(() => undefined);
    }
  } finally {
    await session.close();
    closeDatabase(db);
  }
}

export type EmptyFeedMeta = {
  feed_url: string;
  final_url: string;
  title: string;
  cards_selector_attached: boolean;
  html_bytes: number;
  html_path: string;
  screenshot_path: string;
  likely_cause: string;
  note: string;
};

/**
 * Pure evidence summary for an empty live feed.
 * `cards_selector_attached` is the discriminator: cards present but unparsed
 * means the parser drifted; cards absent means auth or render never happened.
 */
export function buildEmptyFeedMeta(input: {
  feedUrl: string;
  finalUrl: string;
  title: string;
  cardsAttached: boolean;
  htmlBytes: number;
  htmlPath: string;
  screenshotPath: string;
}): EmptyFeedMeta {
  return {
    feed_url: input.feedUrl,
    final_url: input.finalUrl,
    title: input.title,
    cards_selector_attached: input.cardsAttached,
    html_bytes: input.htmlBytes,
    html_path: input.htmlPath,
    screenshot_path: input.screenshotPath,
    likely_cause: input.cardsAttached
      ? "job card links rendered but parser matched none — selector/parser drift"
      : "no job card links ever rendered — session auth or feed render",
    note: "Live discovery parsed zero job cards — inspect artifacts before changing selectors",
  };
}

/**
 * Empty live feed must never look like success. Persist evidence and open a review item.
 */
async function failLoudEmptyFeed(
  page: Page,
  db: Db,
  input: {
    feedUrl: string;
    cardsAttached: boolean;
    html: string;
    runId: string;
  },
): Promise<never> {
  const dir = path.join(
    getConfig().artifactsDir,
    "discovery",
    `empty-feed-${input.runId}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  const htmlPath = path.join(dir, "page.html");
  const shotPath = path.join(dir, "page.png");
  const metaPath = path.join(dir, "meta.json");
  fs.writeFileSync(htmlPath, input.html, "utf8");
  await page.screenshot({ path: shotPath, fullPage: true }).catch(() => undefined);
  const meta = buildEmptyFeedMeta({
    feedUrl: input.feedUrl,
    finalUrl: page.url(),
    title: await page.title().catch(() => ""),
    cardsAttached: input.cardsAttached,
    htmlBytes: input.html.length,
    htmlPath,
    screenshotPath: shotPath,
  });
  writeJsonAtomic(metaPath, meta);

  const { item } = upsertOpenReviewItem(db, {
    kind: "MANUAL",
    title: "JobRight feed discovery returned zero cards",
    payload: meta,
  });

  logger.error("jobright live discovery empty feed", {
    service: "jobright",
    action: "discovery",
    metadata: { ...meta, review_item_id: item.id },
  });

  throw new Error(
    `EMPTY_FEED: JobRight live discovery found 0 job cards (selector_attached=${input.cardsAttached}). ` +
      `Artifacts: ${dir}. Review item: ${item.id}`,
  );
}

async function probeFirstJobDetail(
  jobUrl: string,
  headless: boolean,
): Promise<void> {
  const session = new PlaywrightServiceSession({
    service: "jobright",
    headless,
    slowMoMs: 40,
  });
  const db = openDatabase();
  migrate(db);
  try {
    await session.open();
    const page = await session.newPage({ purpose: "job_detail_probe" });
    try {
      await page.goto(jobUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      await page.waitForTimeout(1500);
      if (await detectAuthLossOnPage(page, "jobright")) {
        handleAuthExpiry(db, {
          service: "jobright",
          detail: "Login wall during JobRight job detail probe",
        });
        throw new Error("AUTH_REQUIRED: JobRight session expired during detail probe");
      }
      const detail = await readJobDetailSnapshot(page);
      const apply = await probeApplyLauncher(page);
      const resume = await probeResumeUi(page);
      const cover = await probeCoverLetterUi(page);
      const out = path.join(
        getConfig().artifactsDir,
        "discovery",
        `job-detail-probe-${randomUUID()}.json`,
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      writeJsonAtomic(out, {
        detail,
        apply,
        resume,
        cover,
        selector_registry_version: JOBRIGHT_SELECTOR_REGISTRY_VERSION,
        selectors_note: jobrightSelectorsV1.contacts.note,
      });
      console.log(`Wrote job detail probe: ${out}`);
    } finally {
      await page.close().catch(() => undefined);
    }
  } finally {
    await session.close();
    closeDatabase(db);
  }
}

export async function inspectJobById(options: {
  jobId: string;
  feedHtmlPath?: string;
}): Promise<ParsedJobCard | null> {
  if (options.feedHtmlPath) {
    const cards = parseJobCardsFromFeedHtml(
      fs.readFileSync(options.feedHtmlPath, "utf8"),
    );
    return cards.find((c) => c.jobright_job_id === options.jobId) ?? null;
  }
  const cards = await scrapeFeedCardsLive({
    feedUrl: defaultJobRightStartUrl(),
    maxJobs: 40,
    headless: false,
    runId: newDiscoveryRunId(),
  });
  return cards.find((c) => c.jobright_job_id === options.jobId) ?? null;
}
