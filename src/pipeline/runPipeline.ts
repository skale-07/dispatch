import fs from "node:fs";
import { getConfig } from "../config/index.js";
import { logger } from "../logging/logger.js";
import { confirmEmployerOnPage } from "../navigation/pageIdentity.js";
import type { Db } from "../storage/db/client.js";
import type { ApplicationState } from "../queue/states.js";
import {
  getApplication,
  transitionApplication,
  type ApplicationRow,
} from "../queue/stateMachine.js";
import { acquireLease, releaseLease } from "../queue/leases.js";
import { clearPickStamp } from "../queue/rePickCooldown.js";
import {
  isAdvisoryReviewItem,
  isCompletenessUnansweredReview,
  isTriageParkReview,
  isRetryablePortalAuthWall,
  listOpenReviewItems,
  resolveReviewItem,
  upsertOpenReviewItem,
} from "../queue/reviewItems.js";
import { createAutomationRun, completeAutomationRun } from "../queue/automationRuns.js";
import { inspectApplicationHtml } from "../applications/applicationInspector.js";
import { openEssayReviewItem } from "../applications/essayAnswers.js";
import { essayFieldsOnly } from "../applications/essayDetector.js";
import { runAtsFixtureFill } from "../applications/applicationFiller.js";
import { runAtsSubmission } from "../applications/submitRun.js";
import type { ConfirmSubmission } from "../applications/submitConfirmation.js";
import {
  GreenhouseLiveFillError,
  runGreenhouseLiveFill,
} from "../ats/greenhouse/liveFill.js";
import { runAtsLiveFill } from "../applications/atsLiveFill.js";
import { resolveFillStrategy } from "../applications/fillStrategy.js";
import {
  probeCdpEndpoint,
  runNavigation,
  type NavigationReport,
  type RunNavigationInput,
} from "../navigation/runNavigation.js";
import {
  checkUrlCongruence,
  getJobIdentity,
} from "../navigation/congruence.js";
import { PlaywrightServiceSession } from "../auth/serviceSession.js";
import type { Page } from "playwright";
import { ATS_BINDINGS } from "../applications/atsBindings.js";
import { atsAllowed } from "../ats/shared/atsAllowlist.js";
import { handOffToLane, laneForFamily } from "../queue/workerLanes.js";
import { detectAtsFromUrl } from "../ats/shared/urlValidationDispatch.js";
import { greenhouseEmbedFallbackUrl } from "../ats/greenhouse/liveFill.js";
import {
  ensureResumeForApplication,
  getRegisteredResume,
} from "../jobright/materialsRegister.js";
import { findCompanyTwinJob } from "../jobright/storedJobTarget.js";
import {
  openPublicUrlSession,
  withPublicUrlPage,
  type PublicUrlSession,
} from "../browser/fixtureSession.js";
import { resolveBrowserChannel } from "../browser/launchOptions.js";
import { hasLlmKey } from "../contacts/emailLlm.js";
import { withLlmContext } from "../contacts/llmCallContext.js";
import { describeSessionReadiness } from "../auth/serviceSession.js";
import { runContactsExtraction } from "../contacts/extractContacts.js";
import {
  printOperatorFieldBrief,
  type OperatorFieldBrief,
} from "../applications/operatorFieldBrief.js";

export const MAX_ATTEMPTS = 3;

export type PipelineStop =
  | "review"
  | "gate"
  | "terminal"
  | "submit_boundary"
  /** The operator pressed Skip on this application while it was running. */
  | "skipped"
  /** Worker lanes: the employer form belongs to the other lane; the row was tagged and left for it. */
  | "handoff";

export type PipelineStepLog = {
  from: ApplicationState;
  to: ApplicationState | null;
  note: string;
};

export type PipelineAppReport = {
  application_id: string;
  start_state: ApplicationState;
  end_state: ApplicationState;
  steps: PipelineStepLog[];
  stopped: PipelineStop | null;
  stop_reason: string | null;
};

export type PipelineReport = {
  run_id: string;
  applications: PipelineAppReport[];
};

export type PipelineOptions = {
  db: Db;
  applicationId?: string;
  maxApplications?: number;
  headless?: boolean;
  /** Fixture HTML path for the employer form — offline walk, no browser for inspect. */
  fixtureHtmlPath?: string;
  /** Delegate READY_TO_SUBMIT to the (fully gated) submission path. */
  submit?: boolean;
  /** Forwarded to runAtsSubmission for unattended runs. */
  assumeYes?: boolean;
  /** Confirmation transport forwarded to runAtsSubmission (web modal seam). */
  confirmSubmission?: ConfirmSubmission;
  /** Fixture HTML for the contacts page — offline post-submit walk. */
  contactsFixtureHtmlPath?: string;
  /**
   * Test seam: force JobRight session readiness for the contacts step.
   * Production always asks describeSessionReadiness.
   */
  jobrightContactsReady?: boolean;
  /** Test seam: replaces runNavigation for offline pipeline tests. */
  navigationRunner?: (input: RunNavigationInput) => Promise<NavigationReport>;
  /**
   * Caller-owned JobRight session reused across navigation runs (the L3
   * worker passes ONE session for the whole loop instead of paying a
   * fresh browser open+validate per app). Navigation closes only the
   * pages it opens; the caller closes the session.
   */
  navSession?: RunNavigationInput["sessionOverride"];
  /**
   * Shared automation run to attribute this walk to instead of minting a
   * fresh one. The L3 worker passes its arm-session row here so every
   * submit across every app in the session consumes from the ONE arm
   * budget (not a per-app cap). When set, the caller owns the row's
   * lifecycle — runPipeline neither creates nor completes it.
   */
  automationRunId?: string;
  /**
   * Cooperative skip seam. Checked at the TOP of each step iteration, so a
   * skip lands between transitions and never inside one — a form is never
   * left half-filled and a submit in flight is never abandoned mid-click.
   * The console's Skip button writes the marker this reads (see
   * automation/skipRequests.ts); tests inject their own predicate.
   */
  shouldSkip?: (applicationId: string) => boolean;
};

/** States the sequential driver can pick up and advance. */
const ADVANCEABLE: ApplicationState[] = [
  "QUEUED",
  "MATERIALS_GENERATING",
  "RESUME_DOWNLOADED",
  "APPLICATION_OPENING",
  "ATS_DETECTION",
  "APPLICATION_INSPECTION",
  "NATIVE_AUTOFILL_RUNNING",
  "FIELD_VERIFICATION",
  "READY_TO_SUBMIT",
  "SUBMITTED",
  "CONTACTS_EXTRACTED",
  "EMAIL_GENERATED",
];

export {
  getEmployerApplicationUrl,
  setEmployerApplicationUrl,
} from "../applications/employerUrl.js";

/** Does this application's job carry a JobRight job id (vs. a board/ATS discovery row)? */
export function hasJobRightJobId(db: Db, applicationId: string): boolean {
  const row = db
    .prepare(
      `SELECT j.jobright_job_id AS id, j.company AS company FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id = ?`,
    )
    .get(applicationId) as { id: string | null; company: string | null } | undefined;
  if (row?.id && String(row.id).trim().length > 0) return true;
  // #207: a board-discovered row can still read insiders through a stored
  // JobRight job of the same company (see storedJobTarget.findCompanyTwinJob).
  return Boolean(row && findCompanyTwinJob(db, row.company));
}
import {
  getEmployerApplicationUrl,
  setEmployerApplicationUrl,
  resolveMissingEmployerUrlReviews,
  isMissingEmployerUrlReview,
  MISSING_EMPLOYER_URL_REVIEW_TITLE,
} from "../applications/employerUrl.js";

type StepContext = {
  db: Db;
  app: ApplicationRow;
  runId: string;
  options: PipelineOptions;
  /** Same-run fill page held for `--submit` so the click is on that DOM. */
  heldSubmitSession: { current: PublicUrlSession | null };
  /**
   * X2: outcome of the JOBRIGHT_AUTOFILL_RUNNING step, consumed by the
   * VERIFICATION step in the SAME run — the extension's writes live in
   * the page, so the two steps share one loop pass. Absent after a
   * restart, which VERIFICATION treats as "run native".
   */
  extensionOutcome?:
    | {
        ran: boolean;
        verifyPassed: boolean;
        detail: string;
        operatorBrief?: OperatorFieldBrief;
      }
    | undefined;
};

const URL_MISMATCH_REVIEW_RE = /URL belongs to/;

function resolveStaleUrlMismatchReviews(db: Db, applicationId: string): void {
  for (const item of listOpenReviewItems(db)) {
    if (
      item.application_id === applicationId &&
      item.kind === "MANUAL" &&
      URL_MISMATCH_REVIEW_RE.test(item.title)
    ) {
      resolveReviewItem(
        db,
        item.id,
        { reason: "company identity is no longer a mismatch" },
        "RESOLVED",
      );
    }
  }
}

/**
 * Route a navigation run that ended on a wall into the state machine.
 * jobright_auth already got its review item + AUTH_REQUIRED transition via
 * handleAuthExpiry inside runNavigation.
 */
function routeNavigationWall(
  db: Db,
  applicationId: string,
  nav: NavigationReport,
  runId: string,
): StepOutcome {
  switch (nav.wall) {
    case "jobright_auth":
      return {
        to: null,
        note: "JobRight authentication required for navigation",
        stop: "review",
      };
    case "auth":
    case "phone_otp": {
      upsertOpenReviewItem(db, {
        applicationId,
        kind: "MANUAL",
        title: "Navigation blocked by employer identity wall",
        payload: {
          wall: nav.wall,
          nav_run_id: nav.run_id,
          report_path: nav.report_path ?? null,
        },
      });
      return { to: null, note: `navigation blocked: ${nav.wall}`, stop: "review" };
    }
    case "closed": {
      // Dead posting: nothing to retry, nothing for a human to unblock.
      // FILTERED_OUT keeps it out of every future selection sweep.
      transitionApplication(db, {
        applicationId,
        nextState: "FILTERED_OUT",
        reason: "navigation: JobRight says the posting is closed",
        runId,
        route: "INELIGIBLE",
      });
      return {
        to: "FILTERED_OUT",
        note: "posting closed on JobRight",
        stop: "terminal",
      };
    }
    case "captcha": {
      transitionApplication(db, {
        applicationId,
        nextState: "CAPTCHA_REQUIRED",
        reason: "navigation: blocking CAPTCHA on the employer path",
        runId,
        route: "CAPTCHA_REQUIRED",
      });
      upsertOpenReviewItem(db, {
        applicationId,
        kind: "CAPTCHA_REQUIRED",
        title: "Navigation blocked by CAPTCHA",
        // C2: carry the page so the console can offer "open and solve" —
        // a park without the URL costs the operator a manual hunt.
        payload: {
          nav_run_id: nav.run_id,
          url: nav.resolved_url ?? getEmployerApplicationUrl(db, applicationId),
        },
      });
      return { to: "CAPTCHA_REQUIRED", note: "navigation captcha", stop: "review" };
    }
    case "mismatch": {
      transitionApplication(db, {
        applicationId,
        nextState: "FAILED_RETRYABLE",
        reason: "navigation: resolved URL belongs to a different employer",
        runId,
      });
      upsertOpenReviewItem(db, {
        applicationId,
        kind: "MANUAL",
        title: `Navigation found the wrong company's application page${nav.congruence ? ` (got "${nav.congruence.slug ?? "?"}", expected ${nav.congruence.expected_company})` : ""}`,
        payload: {
          wall: nav.wall,
          nav_run_id: nav.run_id,
          congruence: nav.congruence,
          report_path: nav.report_path ?? null,
          hint: "Nothing was stored or filled. Paste the correct application URL on the application, or dismiss if the posting is gone.",
        },
      });
      return {
        to: "FAILED_RETRYABLE",
        note: "navigation refused: wrong-employer URL",
        stop: "review",
      };
    }
    case "duplicate_url": {
      transitionApplication(db, {
        applicationId,
        nextState: "FAILED_RETRYABLE",
        reason: "navigation: employer URL already held by another application",
        runId,
      });
      upsertOpenReviewItem(db, {
        applicationId,
        kind: "MANUAL",
        title: "Duplicate posting — another application already targets this URL",
        payload: {
          wall: nav.wall,
          nav_run_id: nav.run_id,
          duplicates: nav.duplicates,
          report_path: nav.report_path ?? null,
          hint: "JobRight listed this posting more than once (or navigation reused a stale page). Dismiss this one; the original application keeps going.",
        },
      });
      return {
        to: "FAILED_RETRYABLE",
        note: "navigation refused: duplicate employer URL",
        stop: "review",
      };
    }
    default: {
      transitionApplication(db, {
        applicationId,
        nextState: "FAILED_RETRYABLE",
        reason: `navigation unresolved (${nav.wall})`,
        runId,
      });
      // Budget walls used to leave NO trace in the queue: they set
      // FAILED_RETRYABLE and vanished, visible only to navRequeue's capped
      // sweep. 21 of them accumulated before anyone noticed. Advisory, so
      // it does not freeze the app — it just makes the failure countable.
      upsertOpenReviewItem(db, {
        applicationId,
        kind: "MANUAL",
        title: `Answer needed: navigation unresolved (${nav.wall})`,
        payload: {
          wall: nav.wall,
          run_id: runId,
          nav_run_id: nav.run_id,
          report_path: nav.report_path ?? null,
          notes: nav.notes.slice(-5),
        },
      });
      return {
        to: "FAILED_RETRYABLE",
        note: `navigation unresolved: ${nav.wall}`,
        stop: "review",
      };
    }
  }
}

type StepOutcome = {
  to: ApplicationState | null;
  note: string;
  stop?: PipelineStop;
};

/** nav_session recorded by storeResolvedEmployerUrl ("cdp" | "ephemeral"). */
function getNavSessionKind(db: Db, applicationId: string): string | null {
  const row = db
    .prepare(
      `SELECT j.raw_json FROM jobs j
       JOIN applications a ON a.job_id = j.id WHERE a.id = ?`,
    )
    .get(applicationId) as { raw_json: string } | undefined;
  if (!row) return null;
  const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
  return typeof raw["nav_session"] === "string"
    ? (raw["nav_session"] as string)
    : null;
}

/**
 * Session handoff (nav N6): when navigation ran in the operator's CDP
 * Chrome, attach to the same Chrome so employer cookies survive into
 * inspection/fill. Nobody owns that Chrome: this attaches, hands the
 * caller a page, and disconnects — falling back to the ephemeral path on
 * any unreachable/attach error.
 */
async function withNavHandoffPage<T>(
  ctx: StepContext,
  fn: (page: Page | null) => Promise<T>,
): Promise<T> {
  const cfg = getConfig();
  const kind = getNavSessionKind(ctx.db, ctx.app.id);
  if (kind !== "cdp" || !(await probeCdpEndpoint(cfg.agentCdpUrl))) {
    return fn(null);
  }
  // The catch guards ONLY attach/open/newPage — an error thrown by the
  // caller's work must propagate, never silently re-run on the ephemeral
  // path (a live fill re-executed twice would double-mutate the form).
  let session: PlaywrightServiceSession | null = null;
  let page: Page | null = null;
  try {
    session = new PlaywrightServiceSession({
      service: "jobright",
      mode: "CDP_ATTACH",
      skipAuthValidation: true,
    });
    await session.open();
    page = await session.newPage({ purpose: "nav-handoff" });
  } catch {
    if (session) await session.close().catch(() => undefined);
    session = null;
    page = null;
  }
  if (!page) return fn(null);
  try {
    return await fn(page);
  } finally {
    if (session) await session.close().catch(() => undefined);
  }
}

async function fetchEmployerPageHtml(
  ctx: StepContext,
  url: string,
): Promise<{ html: string; finalUrl: string; title: string }> {
  if (ctx.options.fixtureHtmlPath) {
    return {
      html: fs.readFileSync(ctx.options.fixtureHtmlPath, "utf8"),
      finalUrl: url,
      title: "fixture",
    };
  }
  // #212 (live Coinbase, day28 cycles 58–67): boards.greenhouse.io/<token>/
  // jobs/<id> resets the connection on its redirect to the company site;
  // the canonical embed app is derivable from the URL we hold and skips
  // that hop. Null for every non-Greenhouse URL — no other ATS is touched.
  const embedFallback =
    detectAtsFromUrl(url).ats === "greenhouse"
      ? greenhouseEmbedFallbackUrl(url, null, url)
      : null;
  return withNavHandoffPage(ctx, async (handoff) => {
    if (handoff) {
      try {
        await handoff.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!embedFallback || !/net::ERR_|ECONNRESET|ETIMEDOUT/.test(message)) throw err;
        logger.warn("inspection navigation failed — retrying via the canonical embed app", {
          service: "pipeline",
          action: "inspect_nav_fallback",
          metadata: { url, fallback: embedFallback, error: message.slice(0, 120) },
        });
        await handoff.goto(embedFallback, { waitUntil: "domcontentloaded", timeout: 60_000 });
      }
      return {
        html: await handoff.content(),
        finalUrl: handoff.url(),
        title: await handoff.title().catch(() => ""),
      };
    }
    return withPublicUrlPage(
      url,
      async (page) => ({
        html: await page.content(),
        finalUrl: page.url(),
        title: await page.title().catch(() => ""),
      }),
      {
        headless: ctx.options.headless ?? true,
        fallbackUrl: embedFallback,
        onFallback: (note) =>
          logger.warn(note, { service: "pipeline", action: "inspect_nav_fallback", metadata: { url } }),
      },
    );
  });
}

/**
 * Sequential single-application pipeline driver. No daemon, no parallelism:
 * one app, one lease, one step at a time. Every stop leaves the application
 * in a state the CLI surfaces (report/dashboard) with a review item when
 * human input is what unblocks it.
 */
export async function runPipeline(
  options: PipelineOptions,
): Promise<PipelineReport> {
  const { db } = options;
  // application_events.run_id references automation_runs(id): the run row IS
  // the run id used for transitions. A caller-supplied automationRunId (the
  // L3 worker's arm row) is used verbatim and NOT completed here; otherwise
  // we mint and complete our own row.
  const ownsRun = !options.automationRunId;
  const runId =
    options.automationRunId ?? createAutomationRun(db, { stage: "pipeline" }).id;

  const candidates = options.applicationId
    ? [options.applicationId]
    : (
        db
          .prepare(
            `SELECT id FROM applications
             WHERE state IN (${ADVANCEABLE.map(() => "?").join(",")})
             ORDER BY created_at ASC LIMIT ?`,
          )
          .all(...ADVANCEABLE, options.maxApplications ?? 1) as Array<{
          id: string;
        }>
      ).map((r) => r.id);

  const report: PipelineReport = { run_id: runId, applications: [] };

  try {
    for (const applicationId of candidates) {
      report.applications.push(
        // Every model call made while this application is worked carries its id,
        // so the metering proxy can count per application (src/contacts/llmCallContext.ts).
        await withLlmContext({ applicationId }, () =>
          runOneApplication({ db, applicationId, runId, options, automationRunId: runId }),
        ),
      );
    }
  } finally {
    if (ownsRun) completeAutomationRun(db, runId);
  }

  logger.info("pipeline run complete", {
    service: "pipeline",
    action: "run",
    metadata: {
      run_id: runId,
      applications: report.applications.length,
      results: report.applications.map((a) => ({
        application_id: a.application_id,
        start_state: a.start_state,
        end_state: a.end_state,
        stopped: a.stopped,
        stop_reason: a.stop_reason,
        steps: a.steps.map((s) => `${s.from}→${s.to ?? "stop"}: ${s.note}`),
      })),
    },
  });
  return report;
}

async function runOneApplication(input: {
  db: Db;
  applicationId: string;
  runId: string;
  options: PipelineOptions;
  automationRunId: string;
}): Promise<PipelineAppReport> {
  const { db, applicationId, runId, options } = input;
  const first = getApplication(db, applicationId);
  if (!first) {
    return {
      application_id: applicationId,
      start_state: "FAILED_FINAL",
      end_state: "FAILED_FINAL",
      steps: [],
      stopped: "terminal",
      stop_reason: `Unknown application: ${applicationId}`,
    };
  }

  const appReport: PipelineAppReport = {
    application_id: applicationId,
    start_state: first.state,
    end_state: first.state,
    steps: [],
    stopped: null,
    stop_reason: null,
  };

  logger.info("pipeline app begin", {
    service: "pipeline",
    action: "app_begin",
    application_id: applicationId,
    metadata: {
      run_id: runId,
      start_state: first.state,
      headless: options.headless ?? true,
      submit_opt_in: options.submit === true,
      has_employer_url: Boolean(getEmployerApplicationUrl(db, applicationId)),
      fixture: Boolean(options.fixtureHtmlPath),
    },
  });

  const storedUrl = getEmployerApplicationUrl(db, applicationId);
  if (storedUrl) {
    resolveMissingEmployerUrlReviews(db, applicationId);
    const identity = getJobIdentity(db, applicationId);
    if (
      identity &&
      checkUrlCongruence(identity.company, storedUrl).verdict !== "mismatch"
    ) {
      resolveStaleUrlMismatchReviews(db, applicationId);
    }
  }

  acquireLease(db, {
    resourceType: "application",
    resourceId: `${applicationId}:pipeline`,
    holderRunId: runId,
    ttlMs: 600_000,
  });

  const heldSubmitSession: { current: PublicUrlSession | null } = {
    current: null,
  };

  try {
    // Bounded loop: every iteration must transition or stop.
    for (let i = 0; i < 25; i++) {
      const app = getApplication(db, applicationId);
      if (!app) break;
      appReport.end_state = app.state;

      // The operator pressed Skip while this app was in flight. Stop here,
      // at a step boundary — the application keeps whatever state it
      // reached, so it can be inspected and re-included later.
      if (options.shouldSkip?.(applicationId)) {
        appReport.stopped = "skipped";
        appReport.stop_reason = "operator skipped this application";
        logger.warn("pipeline stopped: operator skip", {
          service: "pipeline",
          action: "stop_skipped",
          application_id: applicationId,
          metadata: { state: app.state, iteration: i },
        });
        break;
      }

      // A human owns anything with an open review item.
      // Advisory notes (an unmapped dropdown, a learned question) are not
      // walls: they describe ONE field, and the submit-side completeness
      // scan already refuses anything genuinely incomplete before the
      // click. Halting on them froze applications whose remaining fields
      // were fillable — 20 such notes on one live Lever form.
      const cfg = getConfig();
      const standingPortalPassword = cfg.portalLoginPassword;
      const openItems = listOpenReviewItems(db).filter(
        (it) =>
          it.application_id === applicationId &&
          !isAdvisoryReviewItem(it) &&
          !isRetryablePortalAuthWall(it, standingPortalPassword) &&
          // Fill wrote this when the URL was missing. With navigation on,
          // the fill step returns to APPLICATION_OPENING — a leftover
          // item must not halt that recovery (Datadog 2026-08-17).
          !(cfg.navigationEnabled && isMissingEmployerUrlReview(it)),
      );
      if (openItems.length > 0) {
        appReport.stopped = "review";
        appReport.stop_reason = `open review item: ${openItems[0]?.kind} — ${openItems[0]?.title}`;
        logger.warn("pipeline stopped: open review", {
          service: "pipeline",
          action: "stop_review",
          application_id: applicationId,
          metadata: {
            state: app.state,
            review_kind: openItems[0]?.kind,
            review_title: openItems[0]?.title,
            review_id: openItems[0]?.id,
          },
        });
        break;
      }

      if (!ADVANCEABLE.includes(app.state)) {
        appReport.stopped = "terminal";
        appReport.stop_reason = `state ${app.state} is not pipeline-advanceable`;
        logger.info("pipeline stopped: non-advanceable state", {
          service: "pipeline",
          action: "stop_terminal",
          application_id: applicationId,
          metadata: { state: app.state },
        });
        break;
      }

      logger.info(`pipeline step: ${app.state}`, {
        service: "pipeline",
        action: "step_enter",
        application_id: applicationId,
        metadata: {
          run_id: runId,
          iteration: i,
          state: app.state,
          employer_url: getEmployerApplicationUrl(db, applicationId),
        },
      });

      let outcome: StepOutcome;
      try {
        outcome = await step(
          { db, app, runId, options, heldSubmitSession },
          input.automationRunId,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        logger.error("pipeline step threw", {
          service: "pipeline",
          action: "step_error",
          application_id: applicationId,
          metadata: {
            state: app.state,
            error: message.slice(0, 500),
            stack: stack?.split("\n").slice(0, 8).join(" | "),
          },
        });
        throw err;
      }

      appReport.steps.push({
        from: app.state,
        to: outcome.to,
        note: outcome.note,
      });
      if (outcome.to) {
        appReport.end_state = outcome.to;
      }

      logger.info(`pipeline step done: ${app.state}`, {
        service: "pipeline",
        action: "step_exit",
        application_id: applicationId,
        metadata: {
          from: app.state,
          to: outcome.to,
          note: outcome.note,
          stop: outcome.stop ?? null,
        },
      });

      if (outcome.stop) {
        appReport.stopped = outcome.stop;
        appReport.stop_reason = outcome.note;
        const level = outcome.stop === "gate" || outcome.stop === "review" ? "warn" : "info";
        logger[level](`pipeline stop: ${outcome.stop}`, {
          service: "pipeline",
          action: "stop",
          application_id: applicationId,
          metadata: {
            stop: outcome.stop,
            stop_reason: outcome.note,
            last_state: app.state,
            next_state: outcome.to,
          },
        });
        break;
      }
    }
  } finally {
    await heldSubmitSession.current?.close().catch(() => undefined);
    heldSubmitSession.current = null;
    releaseLease(db, {
      resourceType: "application",
      resourceId: `${applicationId}:pipeline`,
      holderRunId: runId,
    });
  }

  const finalApp = getApplication(db, applicationId);
  if (finalApp) appReport.end_state = finalApp.state;

  logger.info("pipeline app end", {
    service: "pipeline",
    action: "app_end",
    application_id: applicationId,
    metadata: {
      run_id: runId,
      start_state: appReport.start_state,
      end_state: appReport.end_state,
      stopped: appReport.stopped,
      stop_reason: appReport.stop_reason,
      step_count: appReport.steps.length,
      steps: appReport.steps.map((s) => `${s.from}→${s.to ?? "—"} (${s.note})`),
    },
  });
  return appReport;
}

async function step(
  ctx: StepContext,
  automationRunId: string,
): Promise<StepOutcome> {
  const { db, app, runId } = ctx;
  const cfg = getConfig();

  switch (app.state) {
    case "QUEUED": {
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "MATERIALS_GENERATING",
        reason: "pipeline: materials stage",
        runId,
      });
      return { to: "MATERIALS_GENERATING", note: "materials stage entered" };
    }

    case "MATERIALS_GENERATING": {
      // Auto-attach the configured default resume before giving up — so an
      // unattended session processing a freshly discovered app is not
      // dead-ended by a sticky review item. No-op when one is already
      // registered; loud when there is no default file to fall back to.
      ensureResumeForApplication(db, app.id);
      const resume = getRegisteredResume(db, app.id);
      if (!resume) {
        upsertOpenReviewItem(db, {
          applicationId: app.id,
          kind: "MANUAL",
          title: "Resume material not registered",
          payload: {
            hint: `Register one (materials:register) or set DEFAULT_RESUME_PATH; app ${app.id}`,
          },
        });
        return {
          to: null,
          note: "no verified resume material and no default resume to auto-attach",
          stop: "review",
        };
      }
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "RESUME_DOWNLOADED",
        reason: `pipeline: verified resume present (sha256 ${resume.sha256.slice(0, 12)})`,
        runId,
      });
      return { to: "RESUME_DOWNLOADED", note: "verified resume material found" };
    }

    case "RESUME_DOWNLOADED": {
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "APPLICATION_OPENING",
        reason: "pipeline: open employer application",
        runId,
      });
      return { to: "APPLICATION_OPENING", note: "opening employer application" };
    }

    case "APPLICATION_OPENING": {
      const url = getEmployerApplicationUrl(db, app.id);
      if (!url) {
        if (cfg.navigationEnabled) {
          const nav = await (ctx.options.navigationRunner ?? runNavigation)({
            db,
            applicationId: app.id,
            headless: ctx.options.headless ?? true,
            ...(ctx.options.navSession
              ? { sessionOverride: ctx.options.navSession, callerOwnedSession: true }
              : {}),
          });
          if (nav.resolved_url) {
            // Stored by runNavigation; the next iteration of this same case
            // validates and advances (self-transition is legal).
            return {
              to: null,
              note: `nav resolved employer URL via ${nav.method} (${nav.resolved_ats ?? "unsupported ats"})`,
            };
          }
          return routeNavigationWall(db, app.id, nav, runId);
        }
        upsertOpenReviewItem(db, {
          applicationId: app.id,
          kind: "MANUAL",
          title: "Employer application URL unknown",
          payload: {
            hint: `npm run run -- --pipeline --app ${app.id} --url <ATS_APPLICATION_URL>`,
          },
        });
        return {
          to: null,
          note: "employer application URL not stored for this job",
          stop: "review",
        };
      }
      const detected = detectAtsFromUrl(url);
      if (detected.ats === null) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "UNSUPPORTED_ATS",
          reason: `pipeline: employer URL not a supported ATS (${detected.failureReason})`,
          runId,
          route: "UNSUPPORTED_ATS",
        });
        upsertOpenReviewItem(db, {
          applicationId: app.id,
          kind: "UNSUPPORTED_ATS",
          title: "Employer ATS unsupported in V1",
          payload: { url, reason: detected.failureReason },
        });
        return { to: "UNSUPPORTED_ATS", note: "unsupported ATS", stop: "review" };
      }
      // Worker lanes (operator 2026-11-05): a row whose employer family belongs
      // to the OTHER lane is handed over — tagged, its claim released, left in
      // this re-pickable state — instead of being worked here. Decided by the
      // page the navigation reached, not by any regex on the posting.
      {
        const myLane = getConfig().workerLane;
        const rowLane = laneForFamily(detected.ats);
        if (myLane && rowLane && rowLane !== myLane) {
          handOffToLane(db, app.id, rowLane);
          logger.info("pipeline: employer form belongs to the other worker lane — handed off", {
            service: "pipeline",
            action: "lane_handoff",
            application_id: app.id,
            metadata: { from_lane: myLane, to_lane: rowLane, ats: detected.ats },
          });
          return { to: null, note: `handed to the ${rowLane} lane (${detected.ats} employer form)`, stop: "handoff" };
        }
      }
      // A family this build does not apply through (ATS_ALLOWLIST): marked before a page is
      // opened or a model call is paid for. No review item — nothing to do about it in this release.
      if (!atsAllowed(getConfig().atsAllowlist, detected.ats)) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "UNSUPPORTED_ATS",
          reason: `pipeline: ${detected.ats} is not in this build's ATS allowlist`,
          runId,
          route: "UNSUPPORTED_ATS",
        });
        return { to: "UNSUPPORTED_ATS", note: `${detected.ats} not in this build's ATS allowlist`, stop: "review" };
      }
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "ATS_DETECTION",
        reason: `pipeline: ${detected.ats} URL validated`,
        runId,
      });
      return { to: "ATS_DETECTION", note: `${detected.ats} URL validated` };
    }

    case "ATS_DETECTION": {
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "APPLICATION_INSPECTION",
        reason: "pipeline: inspect employer form",
        runId,
      });
      return { to: "APPLICATION_INSPECTION", note: "inspection stage entered" };
    }

    case "APPLICATION_INSPECTION": {
      const url = getEmployerApplicationUrl(db, app.id) ?? "https://fixture.local/";
      const page = await fetchEmployerPageHtml(ctx, url);
      const inspect = await inspectApplicationHtml({
        url: page.finalUrl,
        html: page.html,
        title: page.title,
      });

      switch (inspect.route) {
        case "needs_human_captcha":
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "CAPTCHA_REQUIRED",
            reason: "pipeline: blocking CAPTCHA on employer form",
            runId,
            route: "CAPTCHA_REQUIRED",
          });
          upsertOpenReviewItem(db, {
            applicationId: app.id,
            kind: "CAPTCHA_REQUIRED",
            title: "Blocking CAPTCHA on employer form",
            payload: { url: page.finalUrl },
          });
          return { to: "CAPTCHA_REQUIRED", note: "blocking captcha", stop: "review" };
        case "needs_login":
        case "needs_account_creation": {
          // Standing PORTAL_LOGIN_* is for every recognized ATS host, not
          // Workday only. Parking Greenhouse/Lever/Ashby walls as
          // AUTH_REQUIRED skipped portal auth entirely (gate LOGIN_WALL
          // returned before authenticateAtsPortal). Fill still parks if
          // sign-in does not clear the wall (SSO, phone OTP, …).
          if (cfg.navigationEnabled) {
            transitionApplication(db, {
              applicationId: app.id,
              nextState: "NATIVE_AUTOFILL_RUNNING",
              reason: `pipeline: ${inspect.route} — fill owns portal sign-in`,
              runId,
            });
            return {
              to: "NATIVE_AUTOFILL_RUNNING",
              note: `${inspect.route} — proceeding to fill (portal auth)`,
            };
          }
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "AUTH_REQUIRED",
            reason: `pipeline: ${inspect.route}`,
            runId,
            route: "AUTH_REQUIRED",
          });
          upsertOpenReviewItem(db, {
            applicationId: app.id,
            kind: "AUTH_REQUIRED",
            title: "Employer form requires login/account",
            payload: { url: page.finalUrl, route: inspect.route },
          });
          return { to: "AUTH_REQUIRED", note: inspect.route, stop: "review" };
        }
        case "skip_unsupported_ats":
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "UNSUPPORTED_ATS",
            reason: "pipeline: detected unsupported ATS markers",
            runId,
            route: "UNSUPPORTED_ATS",
          });
          upsertOpenReviewItem(db, {
            applicationId: app.id,
            kind: "UNSUPPORTED_ATS",
            title: "Employer ATS unsupported in V1",
            payload: { url: page.finalUrl },
          });
          return { to: "UNSUPPORTED_ATS", note: "unsupported ATS", stop: "review" };
        case "needs_essay": {
          // Reached only when ESSAY_REQUIRED_GATE_ENABLED=true (the
          // inspector suppresses the needs_essay route otherwise). Even
          // with the gate on, only REQUIRED essay fields block — an
          // optional "anything else?" textarea is simply left blank
          // (essays are never auto-filled either way).
          const essayIds = new Set(
            essayFieldsOnly(inspect.inspection.fields).map((e) => e.field_id),
          );
          const requiredEssays = inspect.inspection.fields.filter(
            (f) => essayIds.has(f.id) && f.required,
          );
          if (requiredEssays.length === 0) {
            const note =
              "only optional essay fields — proceeding, leaving them blank";
            transitionApplication(db, {
              applicationId: app.id,
              nextState: "NATIVE_AUTOFILL_RUNNING",
              reason: `pipeline: ${note}`,
              runId,
            });
            return { to: "NATIVE_AUTOFILL_RUNNING", note };
          }
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "ESSAY_REQUIRED",
            reason: "pipeline: human essays required",
            runId,
            route: "ESSAY_REQUIRED",
          });
          openEssayReviewItem(db, {
            applicationId: app.id,
            fields: inspect.inspection.fields,
          });
          return {
            to: "ESSAY_REQUIRED",
            note: "essays required — write them via resume-essay",
            stop: "review",
          };
        }
        default: {
          // X2 strategy seam: EXTENSION_FIRST only when every precondition
          // holds (flag, non-fixture, non-submit-held, extension present,
          // promoted trigger selectors) — resolveFillStrategy is the one
          // place that decision lives.
          const strategy = await resolveFillStrategy({
            fixture: Boolean(ctx.options.fixtureHtmlPath),
            submitHeld: Boolean(ctx.options.submit),
          });
          const next =
            strategy.strategy === "EXTENSION_FIRST"
              ? "JOBRIGHT_AUTOFILL_RUNNING"
              : "NATIVE_AUTOFILL_RUNNING";
          transitionApplication(db, {
            applicationId: app.id,
            nextState: next,
            reason: `pipeline: inspection route ${inspect.route} (${strategy.strategy}: ${strategy.notes[0] ?? ""})`,
            runId,
          });
          return {
            to: next,
            note: `route ${inspect.route} — ${strategy.strategy === "EXTENSION_FIRST" ? "extension-first fill" : "proceeding to deterministic fill"}`,
          };
        }
      }
    }

    case "JOBRIGHT_AUTOFILL_RUNNING": {
      // X2: the extension-first fill happens in ONE browser session inside
      // runAtsLiveFill (activate → pre-verify → native gap-fill → whole
      // verify) — this state exists so the transition log and training
      // data can tell extension-first apps from native ones. The heavy
      // lifting reuses the NATIVE handler below by falling through via
      // states: RUNNING → VERIFICATION here, VERIFICATION routes on the
      // stored outcome.
      if (!cfg.formFillEnabled || cfg.dryRun) {
        return {
          to: null,
          note: "fill gate closed (FORM_FILL_ENABLED/DRY_RUN) — set flags to proceed",
          stop: "gate",
        };
      }
      const url = getEmployerApplicationUrl(db, app.id);
      const detected = url ? detectAtsFromUrl(url) : null;
      // Preconditions the extension path cannot serve: no URL yet (native
      // handler owns the navigation bounce), greenhouse (dedicated
      // deterministic runner, no extensionFirst seam), fixture/submit runs
      // (no extension in those browsers — strategy should not have routed
      // here, but re-check rather than trust).
      const fallbackReason =
        !url
          ? "no employer URL — native path owns the navigation bounce"
          : detected?.ats === null
            ? "employer URL no longer validates"
            : detected?.ats === "greenhouse"
              ? "greenhouse uses the dedicated deterministic runner"
              : ctx.options.fixtureHtmlPath || ctx.options.submit
                ? "fixture/submit-held run cannot reach the extension"
                : null;
      if (fallbackReason) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "JOBRIGHT_AUTOFILL_VERIFICATION",
          reason: `pipeline: extension fill not attempted — ${fallbackReason}`,
          runId,
        });
        ctx.extensionOutcome = { ran: false, verifyPassed: false, detail: fallbackReason };
        return {
          to: "JOBRIGHT_AUTOFILL_VERIFICATION",
          note: `extension fill skipped: ${fallbackReason}`,
        };
      }
      const filled = await withNavHandoffPage(ctx, async (handoff) => {
        if (!handoff) return null;
        const liveReport = await runAtsLiveFill({
          binding: ATS_BINDINGS[detected!.ats as keyof typeof ATS_BINDINGS],
          url: url!,
          execute: true,
          extensionFirst: true,
          headless: ctx.options.headless ?? false,
          capture: { db, applicationId: app.id },
          existingPage: handoff,
        });
        return liveReport;
      });
      if (!filled) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "JOBRIGHT_AUTOFILL_VERIFICATION",
          reason:
            "pipeline: extension fill not attempted — CDP session unavailable",
          runId,
        });
        ctx.extensionOutcome = {
          ran: false,
          verifyPassed: false,
          detail: "CDP session unavailable — extension lives in the CDP Chrome",
        };
        return {
          to: "JOBRIGHT_AUTOFILL_VERIFICATION",
          note: "extension fill skipped: CDP session unavailable",
        };
      }
      if (!filled.gate.ok) {
        return {
          to: null,
          note: `${detected!.ats} extension-first fill refused: ${filled.gate.failure_code}`,
          stop: "gate",
        };
      }
      const detail = `extension-first fill: activated=${filled.extension?.activated === true}, satisfied ${filled.extension?.satisfied_answers.length ?? 0}, native-filled ${filled.fill?.filled.length ?? 0}`;
      ctx.extensionOutcome = {
        ran: true,
        verifyPassed: filled.verify?.passed === true,
        detail,
        ...(filled.operator_brief ? { operatorBrief: filled.operator_brief } : {}),
      };
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "JOBRIGHT_AUTOFILL_VERIFICATION",
        reason: `pipeline: ${detail}`,
        runId,
      });
      return {
        to: "JOBRIGHT_AUTOFILL_VERIFICATION",
        note: detail,
      };
    }

    case "JOBRIGHT_AUTOFILL_VERIFICATION": {
      const outcome = ctx.extensionOutcome;
      ctx.extensionOutcome = undefined;
      if (!outcome || !outcome.ran) {
        // Extension never filled (precondition miss, CDP loss, or a
        // process restart dropped the in-memory outcome) — run the full
        // native fill; nothing was typed yet in the no-outcome case, and
        // a re-fill is idempotent when it was.
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "NATIVE_AUTOFILL_RUNNING",
          reason: `pipeline: extension outcome ${outcome ? `unusable (${outcome.detail})` : "not in memory"} — native fill`,
          runId,
        });
        return {
          to: "NATIVE_AUTOFILL_RUNNING",
          note: "falling back to native fill",
        };
      }
      if (!outcome.verifyPassed) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "AMBIGUOUS_FIELD",
          reason: "pipeline: extension-first read-back verification failed",
          runId,
          route: "AMBIGUOUS_FIELD",
        });
        upsertOpenReviewItem(db, {
          applicationId: app.id,
          kind: "AMBIGUOUS_FIELD",
          title: "Extension-first fill verification failed",
          payload: {
            detail: outcome.detail,
            filled_by: "extension",
            ...(outcome.operatorBrief
              ? { operator_brief: outcome.operatorBrief }
              : {}),
          },
        });
        return {
          to: "AMBIGUOUS_FIELD",
          note: "extension-first verification failed",
          stop: "review",
        };
      }
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "FIELD_VERIFICATION",
        reason: `pipeline: ${outcome.detail} — verified`,
        runId,
      });
      return { to: "FIELD_VERIFICATION", note: `verified (${outcome.detail})` };
    }

    case "FORM_RESETTING": {
      // Legal edge kept honest: nothing automated routes here yet (the
      // gap-fill overwrites instead of resetting), but a hand-moved app
      // must not park as "no handler". Native fill overwrites committed
      // values field-by-field, which is the reset we actually trust.
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "NATIVE_AUTOFILL_RUNNING",
        reason: "pipeline: form reset delegated to native overwrite",
        runId,
      });
      return {
        to: "NATIVE_AUTOFILL_RUNNING",
        note: "native fill overwrites in place — proceeding",
      };
    }

    case "NATIVE_AUTOFILL_RUNNING": {
      if (!cfg.formFillEnabled || cfg.dryRun) {
        return {
          to: null,
          note: "fill gate closed (FORM_FILL_ENABLED/DRY_RUN) — set flags to proceed",
          stop: "gate",
        };
      }
      let verifyPassed = false;
      let detail = "";
      let operatorBrief: OperatorFieldBrief | undefined;
      if (ctx.options.fixtureHtmlPath) {
        const fillReport = await runAtsFixtureFill("greenhouse", {
          execute: true,
          includeHumanEssays: { db, applicationId: app.id },
        });
        verifyPassed = fillReport.verify?.passed === true;
        detail = `fixture fill: ${fillReport.fill?.filled.length ?? 0} filled`;
        if (fillReport.operator_brief) {
          operatorBrief = fillReport.operator_brief;
        }
      } else {
        const url = getEmployerApplicationUrl(db, app.id);
        if (!url) {
          if (cfg.navigationEnabled) {
            // Enqueue reuses a mid-fill row; upsert used to wipe the
            // nav-owned URL. Navigation only runs at APPLICATION_OPENING.
            resolveMissingEmployerUrlReviews(
              db,
              app.id,
              "returning to navigation — employer URL missing at fill",
            );
            transitionApplication(db, {
              applicationId: app.id,
              nextState: "APPLICATION_OPENING",
              reason:
                "pipeline: employer URL missing at fill — returning to navigation",
              runId,
            });
            return {
              to: "APPLICATION_OPENING",
              note: "employer URL missing — returning to navigation",
            };
          }
          // Without a review item this app is a zombie: no URL, no progress,
          // re-picked every armed session (the two post-merge sessions each
          // burned their pick on one). Park it visibly instead.
          upsertOpenReviewItem(db, {
            applicationId: app.id,
            kind: "MANUAL",
            title: MISSING_EMPLOYER_URL_REVIEW_TITLE,
            payload: {
              stage: "fill",
              state: app.state,
              hint: `npm run run -- --pipeline --app ${app.id} --url <ATS_APPLICATION_URL> --headed`,
            },
          });
          return {
            to: null,
            note: "employer URL missing at fill stage — parked for review",
            stop: "gate",
          };
        }
        // Never fill on a wrong-employer page: re-check the stored URL
        // against the job's company (the nav-agent mismatch defense —
        // filling the wrong company's form wastes budget and risks a
        // duplicate submission later).
        const fillIdentity = getJobIdentity(db, app.id);
        if (fillIdentity?.company) {
          const cong = checkUrlCongruence(fillIdentity.company, url);
          if (cong.verdict === "mismatch") {
            // #197 (live Daylit 2026-09-08): the slug is a label the ATS
            // assigned once — jobs.polymer.co/lendica/… is titled "at
            // Daylit (Formerly Lendica)". Read the page before refusing on
            // the URL alone; fixture runs have no page to read and park
            // exactly as before.
            const pageIdentity = ctx.options.fixtureHtmlPath
              ? null
              : await confirmEmployerOnPage({
                  url,
                  company: fillIdentity.company,
                  cdpUrl: getConfig().agentCdpUrl,
                  headless: ctx.options.headless ?? true,
                });
            if (pageIdentity?.named) {
              logger.info("fill gate: URL slug mismatch overruled by page identity", {
                service: "pipeline",
                action: "fill_gate_page_identity",
                application_id: app.id,
                metadata: {
                  employer_url: url,
                  url_slug: cong.slug,
                  company: fillIdentity.company,
                  page_hit: pageIdentity.hit,
                  page_title: pageIdentity.title?.slice(0, 160) ?? null,
                },
              });
            } else {
              upsertOpenReviewItem(db, {
                applicationId: app.id,
                kind: "MANUAL",
                title: `Stored application URL belongs to "${cong.slug}", not ${fillIdentity.company}`,
                payload: {
                  stage: "fill",
                  employer_url: url,
                  congruence: cong,
                  page_identity: pageIdentity,
                  hint: "Navigation stored the wrong company's page for this job. Clear/replace the URL, then requeue.",
                },
              });
              return {
                to: null,
                note: `fill refused: stored URL is for "${cong.slug}", not ${fillIdentity.company}${
                  pageIdentity ? ` (page ${pageIdentity.error ? `unreadable: ${pageIdentity.error}` : "does not name the company either"})` : ""
                }`,
                stop: "gate",
              };
            }
          }
        }
        const detected = detectAtsFromUrl(url);
        if (detected.ats === null) {
          return {
            to: null,
            note: `employer URL no longer validates: ${detected.failureReason}`,
            stop: "gate",
          };
        }
        // #89 (night21, cycles 2/3/7/9/10): USAJOBS postings require the
        // login.gov federal account flow — categorically unsupported.
        // JobRight's feed re-enqueues fresh twins after every abandon, so
        // each one burned a full cycle at the fill gate. Terminal here,
        // reason named, no attempt spent.
        const applyHost = ((): string => {
          try {
            return new URL(url).hostname.toLowerCase();
          } catch {
            return "";
          }
        })();
        if (/(^|\.)usajobs\.gov$/i.test(applyHost)) {
          return {
            to: "FAILED_FINAL",
            note: "unsupported portal: USAJOBS requires the login.gov federal flow",
            stop: "gate",
          };
        }
        const runLiveFill = async (
          existingPage: Page | undefined,
          sessionNote: string,
        ) => {
          const onPageChanged = (page: Page): void => {
            const held = ctx.heldSubmitSession.current;
            if (held && held.page !== page) {
              const close = held.close;
              held.page = page;
              held.close = async () => { await page.close().catch(() => undefined); await close(); };
            }
          };
          if (detected.ats !== "greenhouse") {
            // #72 (live tiaa #22u): the Workday wizard's My Experience page
            // REQUIRES the resume ("Upload a file (5MB max) is required")
            // and this branch never passed one — only the greenhouse
            // branch threaded the registered resume. Same file as the
            // submit path (night19 #49).
            const registeredResumeAts = getRegisteredResume(db, app.id);
            const liveReport = await runAtsLiveFill({
              binding: ATS_BINDINGS[detected.ats],
              url,
              execute: true,
              headless: ctx.options.headless ?? false,
              capture: { db, applicationId: app.id },
              onPageChanged,
              ...(existingPage ? { existingPage } : {}),
              ...(registeredResumeAts && !ctx.options.fixtureHtmlPath
                ? { resumePath: registeredResumeAts.path }
                : {}),
            });
            if (!liveReport.gate.ok) {
              // Live Kensho / spgi.wd5 2026-11-17: the employer page says the
              // candidate already applied (View Application, no Apply). A
              // finished application is terminal here, not a gate park the
              // picker returns to every cooldown.
              if (liveReport.gate.failure_code === "ALREADY_APPLIED") {
                transitionApplication(db, {
                  applicationId: app.id,
                  nextState: "FAILED_FINAL",
                  reason: "pipeline: employer site shows this job as already applied — nothing to submit",
                  runId,
                  route: "DUPLICATE",
                });
                return {
                  gateFailure: null,
                  verifyPassed: false,
                  detail: "",
                  operatorBrief: undefined as OperatorFieldBrief | undefined,
                  terminal: { to: "FAILED_FINAL" as const, note: "already applied on the employer site (View Application) — final" },
                };
              }
              return {
                gateFailure: `${detected.ats} live fill refused: ${liveReport.gate.failure_code}`,
                verifyPassed: false,
                detail: "",
                operatorBrief: undefined as OperatorFieldBrief | undefined,
                ...(liveReport.gate.failure_code === "ATS_HANDOFF" && liveReport.handoff
                  ? { handoff: liveReport.handoff }
                  : {}),
              };
            }
            return {
              gateFailure: null,
              // Live Intel Workday 2026-09-14 (e52e2060): the base-page verify passed
              // while the questionnaire page refused Next twice with two
              // required fields empty — the walk reported it (verify_passed
              // false on that page) and the pipeline still promoted to
              // READY_TO_SUBMIT, where the submit step found no Submit button.
              // A wizard page that did not verify is a failed fill — and so
              // is a walk the form itself refused to move on from (live
              // Salesforce wd12 2026-11-08: every page read verified, the
              // page refused Next, the submit step found no Submit button).
              verifyPassed:
                liveReport.verify?.passed === true &&
                (liveReport.wizard_pages ?? []).every((p) => p.verify_passed) &&
                !liveReport.wizard_refused,
              detail: `${detected.ats} live fill: ${liveReport.fill?.filled.length ?? 0} filled${sessionNote}`,
              operatorBrief: liveReport.operator_brief,
            };
          }
          try {
            // The same registered resume the submit path uploads — so the
            // upload happens ONCE, before the fill, and the submit path's
            // chip check finds it (night19 #49).
            const registeredResume = getRegisteredResume(db, app.id);
            const liveReport = await runGreenhouseLiveFill({
              url,
              execute: true,
              headless: ctx.options.headless ?? false,
              capture: { db, applicationId: app.id },
              onPageChanged,
              ...(existingPage ? { existingPage } : {}),
              ...(registeredResume && !ctx.options.fixtureHtmlPath
                ? { resumePath: registeredResume.path }
                : {}),
            });
            return {
              gateFailure: null,
              verifyPassed: liveReport.verify?.passed === true,
              detail: `live fill: ${liveReport.fill?.filled.length ?? 0} filled${sessionNote}`,
              operatorBrief: liveReport.operator_brief,
            };
          } catch (err) {
            if (err instanceof GreenhouseLiveFillError) {
              return {
                gateFailure: `greenhouse live fill refused: ${err.report.failure_code ?? "unknown"}`,
                verifyPassed: false,
                detail: "",
                operatorBrief: undefined as OperatorFieldBrief | undefined,
              };
            }
            throw err;
          }
        };

        let filled;
        if (ctx.options.submit) {
          ctx.heldSubmitSession.current = await openPublicUrlSession({
            headless: ctx.options.headless ?? false,
            // Live only: fixture runs keep the bundled Chromium (no
            // installed-browser dependency in tests).
            ...(ctx.options.fixtureHtmlPath
              ? {}
              : {
                  channel: resolveBrowserChannel(),
                  // Operator's debug Chrome (the nav seam) when navigation
                  // is on — the trusted, signed-in profile.
                  ...(getConfig().navigationEnabled
                    ? { cdpUrl: getConfig().agentCdpUrl }
                    : {}),
                }),
          });
          try {
            filled = await runLiveFill(
              ctx.heldSubmitSession.current.page,
              " (held for submit)",
            );
          } catch (err) {
            await ctx.heldSubmitSession.current.close().catch(() => undefined);
            ctx.heldSubmitSession.current = null;
            throw err;
          }
        } else {
          filled = await withNavHandoffPage(ctx, async (handoff) =>
            runLiveFill(
              handoff ?? undefined,
              handoff ? " (cdp session)" : "",
            ),
          );
        }
        // ATS handoff (night19 #52): Apply on a careers site landed on the
        // employer's real ATS. Store that URL and go back through
        // APPLICATION_OPENING → ATS_DETECTION with the right adapter.
        // Bounded by the attempt cap like every other retry.
        const terminal = (filled as { terminal?: { to: "FAILED_FINAL"; note: string } }).terminal;
        if (terminal) {
          await ctx.heldSubmitSession.current?.close().catch(() => undefined);
          ctx.heldSubmitSession.current = null;
          return { to: terminal.to, note: terminal.note, stop: "gate" };
        }
        const handoff = (filled as { handoff?: { ats: string; url: string } }).handoff;
        if (handoff) {
          setEmployerApplicationUrl(db, app.id, handoff.url);
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "APPLICATION_OPENING",
            reason: `ATS handoff: Apply landed on ${handoff.ats} — re-detecting from ${handoff.url}`,
            runId,
          });
          return {
            to: "APPLICATION_OPENING",
            note: `ATS handoff: ${detected.ats} → ${handoff.ats} (${handoff.url})`,
          };
        }
        if (filled.gateFailure || !filled.verifyPassed) {
          await ctx.heldSubmitSession.current?.close().catch(() => undefined);
          ctx.heldSubmitSession.current = null;
        }
        if (filled.gateFailure) {
          return { to: null, note: filled.gateFailure, stop: "gate" };
        }
        verifyPassed = filled.verifyPassed;
        detail = filled.detail;
        operatorBrief = filled.operatorBrief;
      }

      transitionApplication(db, {
        applicationId: app.id,
        nextState: "FIELD_VERIFICATION",
        reason: `pipeline: fill executed (${detail})`,
        runId,
      });
      if (!verifyPassed) {
        // Live fill already printed; fixture path may not have.
        if (operatorBrief && ctx.options.fixtureHtmlPath) {
          printOperatorFieldBrief(operatorBrief);
        }
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "AMBIGUOUS_FIELD",
          reason: "pipeline: read-back verification failed",
          runId,
          route: "AMBIGUOUS_FIELD",
        });
        upsertOpenReviewItem(db, {
          applicationId: app.id,
          kind: "AMBIGUOUS_FIELD",
          title: "Fill verification failed",
          payload: {
            detail,
            ...(operatorBrief ? { operator_brief: operatorBrief } : {}),
          },
        });
        return { to: "AMBIGUOUS_FIELD", note: "verification failed", stop: "review" };
      }
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "READY_TO_SUBMIT",
        reason: "pipeline: fill rehearsal verified",
        runId,
      });
      return { to: "READY_TO_SUBMIT", note: `verified (${detail})` };
    }

    case "AMBIGUOUS_FIELD": {
      // Verify miss is not a terminal identity crisis. Re-run fill so a
      // combobox fix can actually land (Paylocity 2026-08-19 parked here
      // with no handler — `no handler for state AMBIGUOUS_FIELD`).
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "NATIVE_AUTOFILL_RUNNING",
        reason: "pipeline: retry fill after verification miss",
        runId,
      });
      return {
        to: "NATIVE_AUTOFILL_RUNNING",
        note: "retrying fill after verification miss",
      };
    }

    case "FIELD_VERIFICATION": {
      // Reached via the essay path (resume-essay). The binding pre-click
      // verification happens inside runAtsSubmission on the live page;
      // this stage records readiness only.
      // #62 (live tiaa.wd1 2026-08-30): a COLD entry on a WORKDAY app can
      // never submit from here — the wizard lives behind portal auth +
      // the Apply walk, which only the FILL leg performs; the submit
      // runner would open the posting URL and refuse NO_APPLICATION_FORM.
      // Without a held same-run page, re-run the fill leg: it reaches the
      // wizard, re-fills (overwrite is the trusted reset), and hands the
      // live page to submit. Bounded by the fill leg's own attempt caps.
      if (!ctx.heldSubmitSession.current) {
        const url = getEmployerApplicationUrl(db, app.id);
        const coldAts = url ? detectAtsFromUrl(url).ats : null;
        if (coldAts === "workday") {
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "NATIVE_AUTOFILL_RUNNING",
            reason:
              "pipeline: workday submit needs the wizard reach — re-running the fill leg (#62)",
            runId,
          });
          return {
            to: "NATIVE_AUTOFILL_RUNNING",
            note: "workday: re-filling to reach the wizard for submit (#62)",
          };
        }
      }
      transitionApplication(db, {
        applicationId: app.id,
        nextState: "READY_TO_SUBMIT",
        reason:
          "pipeline: essays complete — final verification occurs pre-click in submit",
        runId,
      });
      return { to: "READY_TO_SUBMIT", note: "essays complete" };
    }

    case "READY_TO_SUBMIT": {
      if (!ctx.options.submit) {
        return {
          to: null,
          note: "ready — submission requires explicit `submit` command or --submit",
          stop: "submit_boundary",
        };
      }
      const held = ctx.heldSubmitSession.current;
      // Live rb.wd5 2026-09-14 (5d8afb36, cycles 155/156): READY_TO_SUBMIT
      // reached by a wizard walk, cut at the per-app deadline, then picked
      // COLD by the next cycle — the submit runner opened the posting URL
      // and refused NO_APPLICATION_FORM ("posting/description page"). A
      // Workday submit needs the same-run page the fill leg holds (#62).
      if (!held) {
        const url = getEmployerApplicationUrl(db, app.id);
        const coldAts = url ? detectAtsFromUrl(url).ats : null;
        if (coldAts === "workday") {
          transitionApplication(db, {
            applicationId: app.id,
            nextState: "NATIVE_AUTOFILL_RUNNING",
            reason:
              "pipeline: cold Workday submit needs the wizard reach — re-running the fill leg (#62)",
            runId,
          });
          return {
            to: "NATIVE_AUTOFILL_RUNNING",
            note: "workday: cold READY_TO_SUBMIT — re-filling to reach the wizard for submit (#62)",
          };
        }
      }
      const result = await runAtsSubmission({
        db,
        applicationId: app.id,
        headless: ctx.options.headless ?? false,
        assumeYes: ctx.options.assumeYes ?? false,
        automationRunId,
        ...(ctx.options.confirmSubmission
          ? { confirmSubmission: ctx.options.confirmSubmission }
          : {}),
        ...(held
          ? { existingPage: held.page, reuseFilledPage: true }
          : {}),
      });
      if (result.outcome !== "SUBMITTED_VERIFIED") {
        return {
          to: null,
          note: `submission not verified: ${result.outcome} — ${result.reason}`,
          stop: result.outcome === "UNCERTAIN" ? "review" : "gate",
        };
      }
      return { to: "SUBMITTED", note: "submission verified" };
    }

    case "SUBMITTED": {
      // Post-submit: contact extraction needs a JobRight session (or a
      // fixture). When neither is available, complete rather than fail —
      // the operator can run contacts:extract manually later is NOT possible
      // once COMPLETED, so we stop instead when a session might exist.
      const readiness =
        ctx.options.jobrightContactsReady !== undefined
          ? {
              ready: ctx.options.jobrightContactsReady,
              detail: ctx.options.jobrightContactsReady
                ? "test seam: ready"
                : "test seam: not ready",
            }
          : describeSessionReadiness("jobright", "STORAGE_STATE");
      logger.info("contacts step session readiness", {
        service: "pipeline",
        action: "contacts_readiness",
        application_id: app.id,
        metadata: {
          ready: readiness.ready,
          detail: readiness.detail,
          has_fixture: Boolean(ctx.options.contactsFixtureHtmlPath),
        },
      });
      if (!ctx.options.contactsFixtureHtmlPath && !readiness.ready) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "COMPLETED",
          reason: "pipeline: no jobright session for contacts — completing",
          runId,
        });
        return {
          to: "COMPLETED",
          note: "completed (no jobright session for contact extraction)",
        };
      }
      // Contact extraction reads the JobRight job page. A row that entered
      // through the boards.json / ATS discovery has no JobRight job id
      // (live 2026-08-30: neuralink 1e213072's VERIFIED submit parked
      // "Cannot resolve stored job: … has no JobRight job id"). Nothing to
      // extract from — complete, do not park.
      if (!ctx.options.contactsFixtureHtmlPath && !hasJobRightJobId(db, app.id)) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "COMPLETED",
          reason: "pipeline: no JobRight job id — contact extraction not applicable, completing",
          runId,
        });
        return {
          to: "COMPLETED",
          note: "completed (no JobRight job id — contact extraction not applicable)",
        };
      }
      try {
        const contactsReport = await runContactsExtraction({
          db,
          applicationId: app.id,
          ...(ctx.options.contactsFixtureHtmlPath
            ? { fixtureHtmlPath: ctx.options.contactsFixtureHtmlPath }
            : {}),
          headless: ctx.options.headless ?? true,
        });
        return {
          to: contactsReport.end_state as ApplicationState,
          note: `contacts extracted: ${contactsReport.extracted}`,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("contacts extraction failed", {
          service: "pipeline",
          action: "contacts_error",
          application_id: app.id,
          metadata: {
            error: message.slice(0, 500),
            jobright_ready: readiness.ready,
            fixture: Boolean(ctx.options.contactsFixtureHtmlPath),
          },
        });
        upsertOpenReviewItem(db, {
          applicationId: app.id,
          kind: "MANUAL",
          title: "Contact extraction failed after submit",
          payload: { error: message.slice(0, 500) },
        });
        return {
          to: null,
          note: `contacts extraction failed: ${message.slice(0, 200)}`,
          stop: "review",
        };
      }
    }

    case "CONTACTS_EXTRACTED": {
      if (!cfg.emailGenerationEnabled || !hasLlmKey(cfg)) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "COMPLETED",
          reason: "pipeline: outreach generation disabled — completing",
          runId,
        });
        return {
          to: "COMPLETED",
          note: "completed (EMAIL_GENERATION_ENABLED off — run email:generate manually if desired)",
        };
      }
      return {
        to: null,
        note: "outreach generation runs via email:generate (per-contact, operator-reviewed)",
        stop: "gate",
      };
    }

    case "EMAIL_GENERATED": {
      // Draft creation (M6) is operator-driven via draft:create; the pipeline
      // completes here. The Outlook Drafts folder is the review surface.
      if (!cfg.outlookDraftsEnabled) {
        transitionApplication(db, {
          applicationId: app.id,
          nextState: "COMPLETED",
          reason: "pipeline: drafts disabled — completing",
          runId,
        });
        return { to: "COMPLETED", note: "completed (OUTLOOK_DRAFTS_ENABLED off)" };
      }
      return {
        to: null,
        note: "validated email ready — create the draft via draft:create",
        stop: "gate",
      };
    }

    default:
      return {
        to: null,
        note: `no handler for state ${app.state}`,
        stop: "terminal",
      };
  }
}

/**
 * Re-queue FAILED_RETRYABLE applications with an attempt cap. Beyond the cap
 * a herd retry finalizes rather than looping forever. A named application
 * (`--app`) is an operator override: requeue even at the cap. Attempt still
 * increments so the override is visible in the event log.
 */
export function retryFailedApplications(
  db: Db,
  options: {
    maxAttempts?: number;
    applicationId?: string;
    /**
     * An OPERATOR retry (`npm run retry`) drops the #279 pick stamp so the
     * row runs on the next cycle. The loop's own per-cycle retry and
     * triage requeues leave it: live CACI ba188b11 (cycles 158/159) was
     * demoted, retried and re-picked two minutes later when every retry
     * cleared the stamp.
     */
    operator?: boolean;
  } = {},
): Array<{ application_id: string; action: "requeued" | "finalized"; attempt: number }> {
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
  const named = Boolean(options.applicationId);
  const rows = (
    options.applicationId
      ? db
          .prepare(
            `SELECT id, attempt FROM applications WHERE id = ? AND state = 'FAILED_RETRYABLE'`,
          )
          .all(options.applicationId)
      : db
          .prepare(
            `SELECT id, attempt FROM applications WHERE state = 'FAILED_RETRYABLE'`,
          )
          .all()
  ) as Array<{ id: string; attempt: number }>;

  const results: Array<{
    application_id: string;
    action: "requeued" | "finalized";
    attempt: number;
  }> = [];
  for (const row of rows) {
    if (row.attempt >= maxAttempts && !named) {
      transitionApplication(db, {
        applicationId: row.id,
        nextState: "FAILED_FINAL",
        reason: `retry cap reached (${row.attempt}/${maxAttempts})`,
      });
      results.push({
        application_id: row.id,
        action: "finalized",
        attempt: row.attempt,
      });
      continue;
    }
    transitionApplication(db, {
      applicationId: row.id,
      nextState: "QUEUED",
      reason:
        row.attempt >= maxAttempts
          ? `operator retry ${row.attempt + 1} (cap ${maxAttempts} overridden for named app)`
          : `retry ${row.attempt + 1}/${maxAttempts}`,
      attempt: row.attempt + 1,
    });
    // A deliberate operator retry runs on the next cycle: drop the #279
    // pick stamp. Automated retries keep it (the cooldown is for them).
    if (options.operator) clearPickStamp(db, row.id);
    results.push({
      application_id: row.id,
      action: "requeued",
      attempt: row.attempt + 1,
    });
    // #241 (night29): a requeue IS the decision the triage park asked for.
    // The LLM triage opens "Triage: operator decision needed …" when it
    // parks an app; that item outlived `retry --app`, so an application
    // explicitly returned to QUEUED could never be picked again. Live
    // tonight: four apps requeued to prove a fix sat unreachable behind
    // their own park. Clearing it here keeps the park meaningful (it still
    // stops the loop) without making it permanent.
    for (const item of listOpenReviewItems(db)) {
      if (
        item.application_id === row.id &&
        (isCompletenessUnansweredReview(item) || isTriageParkReview(item))
      ) {
        resolveReviewItem(
          db,
          item.id,
          { action: "dismissed", by: "retry" },
          "DISMISSED",
        );
      }
    }
  }
  return results;
}
