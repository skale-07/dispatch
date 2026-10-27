import fs from "node:fs";
import type { Browser, BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import { attachDialogGuard } from "../browser/dialogGuard.js";
import { browserLaunchOptions } from "../browser/launchOptions.js";
import { getConfig } from "../config/index.js";
import { jobRightCooldownActive } from "../jobright/botBlock.js";
import { logger } from "../logging/logger.js";
import { validateAuthFromPage } from "./authValidation.js";
import { assertCdpUrlAllowed } from "./cdpPolicy.js";
import { getServiceAuthConfig } from "./serviceRegistry.js";
import { requireStorageState, storageStateExists } from "./storageStateManager.js";
import type {
  AuthValidationResult,
  ServiceName,
  ServiceSessionOptions,
  SessionPersistenceMode,
} from "./types.js";

/**
 * Every request a "jobright" session's page would send to jobright.ai
 * (any subdomain, any path). While the bot-block cooldown is in force
 * (src/jobright/botBlock.ts) such requests are aborted at the page, so no
 * caller — navigation, the outreach tail, mark-applied, materials — can
 * knock on the banned account even by accident. Employer pages in the
 * same Chrome are untouched.
 */
export const JOBRIGHT_REQUEST_PATTERN = /^https?:\/\/([a-z0-9-]+\.)*jobright\.ai(\/|$)/i;

export interface ServiceSession {
  readonly service: ServiceName;
  readonly mode: SessionPersistenceMode;
  open(): Promise<void>;
  newPage(options?: { purpose?: string }): Promise<Page>;
  validate(): Promise<AuthValidationResult>;
  close(): Promise<void>;
}

/**
 * Per-service browser session. No module-level browser globals.
 * STORAGE_STATE is default; PERSISTENT_CONTEXT is a per-service fallback.
 */
export class PlaywrightServiceSession implements ServiceSession {
  readonly service: ServiceName;
  readonly mode: SessionPersistenceMode;
  private readonly cdpUrlOverride: string | undefined;
  private readonly headless: boolean;
  private readonly slowMoMs: number;
  private readonly acceptDownloads: boolean;
  private readonly skipAuthValidation: boolean;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private detachDialogGuard: (() => void) | null = null;
  private opened = false;
  /**
   * #258: pages THIS session opened in an attached Chrome (and popups they
   * spawned). close() closes exactly these — never a tab the operator or
   * another session owns.
   */
  private readonly ownedPages = new Set<Page>();
  /** The cooldown reason, logged once per session, not once per page. */
  private cooldownWarned = false;

  constructor(options: ServiceSessionOptions) {
    const cfg = getServiceAuthConfig(options.service);
    this.service = options.service;
    this.mode = options.mode ?? cfg.defaultMode;
    this.cdpUrlOverride = options.cdpUrl;
    this.headless = options.headless ?? false;
    this.slowMoMs = options.slowMoMs ?? 50;
    this.acceptDownloads = options.acceptDownloads ?? false;
    this.skipAuthValidation = options.skipAuthValidation ?? false;
  }

  async open(): Promise<void> {
    if (this.opened) {
      throw new Error(`ServiceSession already open for ${this.service}`);
    }
    const cfg = getServiceAuthConfig(this.service);
    const launch = browserLaunchOptions({
      headless: this.headless,
      slowMoMs: this.slowMoMs,
    });

    if (this.mode === "CDP_ATTACH") {
      // Attach to the operator's debug Chrome (scripts/start-chrome-debug-*).
      // We do not own this browser: close() disconnects and must never kill
      // it or close its real contexts/pages.
      const cdpUrl = this.cdpUrlOverride ?? getConfig().agentCdpUrl;
      // Loopback only: a browser on this machine.
      assertCdpUrlAllowed(cdpUrl);
      try {
        this.browser = await chromium.connectOverCDP(cdpUrl, { timeout: 20_000 });
      } catch (err) {
        // The live failure this names: the debug port answers HTTP (so the
        // availability probe passes) but the websocket handshake hangs —
        // a wedged Chrome. #133 (6 wedges on 2026-09-01 alone): the
        // automation worker already had a bounded restart-and-verify
        // path; DIRECT runs died here instead. One restart attempt,
        // then the actionable error.
        //
        // #250: the restart kills and relaunches the APPLIER's debug
        // profile, whatever URL failed. An attach to a different browser
        // (the dedicated outreach Chrome, #233) must never reach it — a
        // wedged Gmail window would otherwise kill a live fill mid-form.
        const restartable = cdpUrl === getConfig().agentCdpUrl;
        try {
          if (!restartable) throw err;
          const { restartCdpChrome } = await import(
            "../automation/cdpChrome.js"
          );
          const restart = await restartCdpChrome({});
          if (restart.reachable) {
            this.browser = await chromium.connectOverCDP(cdpUrl, {
              timeout: 20_000,
            });
          }
        } catch {
          // fall through to the actionable error below
        }
        if (!this.browser) {
          const raw = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Debug Chrome at ${cdpUrl} is unresponsive (port answers but the CDP session won't attach). ` +
              (restartable
                ? `Close ALL Chrome windows, re-run chrome:debug:jobright, and retry. `
                : `Restart that browser (chrome:debug:gmail for the outreach Chrome) and retry. `) +
              `[${raw.slice(0, 120)}]`,
          );
        }
      }
      this.context =
        this.browser.contexts()[0] ?? (await this.browser.newContext());
    } else if (this.mode === "PERSISTENT_CONTEXT") {
      fs.mkdirSync(cfg.persistentProfilePath, { recursive: true });
      this.context = await chromium.launchPersistentContext(cfg.persistentProfilePath, {
        ...launch,
        viewport: cfg.viewport,
        acceptDownloads: this.acceptDownloads,
      });
      this.browser = null;
    } else {
      requireStorageState(cfg.storageStatePath);
      this.browser = await chromium.launch(launch);
      this.context = await this.browser.newContext({
        storageState: cfg.storageStatePath,
        viewport: cfg.viewport,
        acceptDownloads: this.acceptDownloads,
      });
    }

    // #205: a site dialog must never become an unhandled rejection.
    this.detachDialogGuard = attachDialogGuard(this.context, this.service);
    this.opened = true;
    if (!this.skipAuthValidation) {
      const validation = await this.validate();
      if (!validation.ok) {
        await this.close();
        throw new Error(
          `${this.service} session invalid (${validation.status}): ${validation.reason}. Re-run npm run login:${this.service}.`,
        );
      }
      logger.info("service session opened", {
        service: this.service,
        action: "session_open",
        metadata: { mode: this.mode, status: validation.status },
      });
    }
  }

  /** Advanced: context listeners (recorder). Prefer newPage() for normal work. */
  getContext(): BrowserContext {
    this.assertOpen();
    return this.context!;
  }

  async newPage(options?: { purpose?: string }): Promise<Page> {
    this.assertOpen();
    const page = await this.context!.newPage();
    if (this.mode === "CDP_ATTACH") this.trackOwned(page);
    const cooldown = this.service === "jobright" ? jobRightCooldownActive() : null;
    if (cooldown) {
      // Installed BEFORE the page is handed out: the first goto already
      // meets it. Aborting (not fulfilling) keeps the failure visible to
      // the caller as a navigation error naming the client block.
      await page.route(JOBRIGHT_REQUEST_PATTERN, (route) => route.abort("blockedbyclient"));
      if (!this.cooldownWarned) {
        this.cooldownWarned = true;
        logger.warn("jobright.ai requests blocked on this session's pages", {
          service: this.service,
          action: "jobright_cooldown_route_guard",
          metadata: { reason: cooldown, purpose: options?.purpose ?? null },
        });
      }
    }
    if (options?.purpose) {
      logger.debug("page created", {
        service: this.service,
        action: "new_page",
        metadata: { purpose: options.purpose },
      });
    }
    return page;
  }

  async validate(): Promise<AuthValidationResult> {
    this.assertOpen();
    const cfg = getServiceAuthConfig(this.service);
    const cooldown = this.service === "jobright" ? jobRightCooldownActive() : null;
    if (cooldown) {
      // Validation itself loads jobright.ai. During the cooldown the
      // answer is UNKNOWN, and the session stays usable for the employer
      // pages and Gmail reads that share this Chrome; the route guard in
      // newPage() keeps its pages off jobright.ai.
      return {
        ok: true,
        status: "UNKNOWN",
        url: cfg.validateUrl,
        reason: `validation skipped: ${cooldown}`,
        checkedAt: new Date().toISOString(),
      };
    }
    const page = await this.context!.newPage();
    try {
      await page.goto(cfg.validateUrl, {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      await page.waitForTimeout(1000);
      return await validateAuthFromPage(page, cfg);
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    const ctx = this.context;
    const browser = this.browser;
    this.context = null;
    this.browser = null;
    this.opened = false;
    // Leave the operator's context exactly as we found it (CDP_ATTACH).
    try {
      this.detachDialogGuard?.();
    } catch {
      // detaching from an already-closed context is not an error
    }
    this.detachDialogGuard = null;
    if (this.mode === "CDP_ATTACH") {
      // #258 (night30, OOM): disconnecting alone left every page this
      // session opened — 13 stale application tabs in the applier Chrome
      // and 9 in the outreach Chrome after four hours, until the box ran
      // out of memory and the loop was killed. Close OUR pages (bounded:
      // a wedged tab must not hold the cycle — #208), then disconnect.
      const owned = [...this.ownedPages];
      this.ownedPages.clear();
      if (owned.length > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled(owned.map((p) => p.close())),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5_000);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      }
      // Disconnect only. The context belongs to the operator's Chrome —
      // closing it would close their real tabs. browser.close() on a
      // connected browser disconnects without terminating the process.
      if (browser) await browser.close().catch(() => undefined);
      return;
    }
    if (ctx) await ctx.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
  }

  /** A page we opened, and — recursively — any popup it opens (Apply → new tab). */
  private trackOwned(page: Page): void {
    this.ownedPages.add(page);
    page.on("popup", (popup) => this.trackOwned(popup));
    page.once("close", () => this.ownedPages.delete(page));
  }

  private assertOpen(): void {
    if (!this.opened || !this.context) {
      throw new Error(`ServiceSession not open for ${this.service}`);
    }
  }
}

export function describeSessionReadiness(
  service: ServiceName,
  mode: SessionPersistenceMode,
): {
  ready: boolean;
  detail: string;
} {
  const cfg = getServiceAuthConfig(service);
  if (mode === "STORAGE_STATE") {
    if (!storageStateExists(cfg.storageStatePath)) {
      return {
        ready: false,
        detail: `Missing ${cfg.storageStatePath}`,
      };
    }
    return { ready: true, detail: `storageState present at ${cfg.storageStatePath}` };
  }
  if (!fs.existsSync(cfg.persistentProfilePath)) {
    return {
      ready: false,
      detail: `Missing persistent profile ${cfg.persistentProfilePath}`,
    };
  }
  return { ready: true, detail: `persistent profile at ${cfg.persistentProfilePath}` };
}
