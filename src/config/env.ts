import { z } from "zod";
import dotenv from "dotenv";
import { dotenvPath, resolveDataPath } from "./paths.js";
import {
  parseBrowserChannel,
  type BrowserChannel,
} from "../browser/launchOptions.js";

/**
 * Repo-root `.env` is the operator switchboard. `override: true` so a
 * leftover PowerShell `$env:NAVIGATION_ENABLED=false` cannot mask the
 * file. Flags still default off when the key is absent. Tests wipe the
 * gated keys after this load (fillEnvIsolation).
 *
 * Hosted/PaaS escape hatch (docs/roadmap/cloud-deploy.md): platforms
 * deliver configuration AS process env, so `override: true` would let a
 * stray baked-in `.env` silently beat the platform. Set
 * `DOTENV_OVERRIDE=false` there and already-set process env always wins;
 * unset (local default) keeps today's behavior exactly.
 */
export const DOTENV_PATH = dotenvPath();

const dotenvOverride =
  (process.env["DOTENV_OVERRIDE"] ?? "").trim().toLowerCase() !== "false";

dotenv.config({ path: DOTENV_PATH, override: dotenvOverride });

const boolFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((v) => {
    if (typeof v === "boolean") return v;
    const s = v.trim().toLowerCase();
    return s === "1" || s === "true" || s === "yes";
  });

const envSchema = z.object({
  NODE_ENV: z.string().default("development"),
  DATABASE_PATH: z.string().default("data/app.sqlite"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  DRY_RUN: boolFromEnv.default(true),
  FORM_FILL_ENABLED: boolFromEnv.default(false),
  SUBMIT_ENABLED: boolFromEnv.default(false),
  SUBMIT_REQUIRES_LOCAL_CONFIRMATION: boolFromEnv.default(true),
  MAX_UNATTENDED_SUBMISSIONS_PER_RUN: z.coerce.number().int().nonnegative().default(0),
  OUTLOOK_DRAFTS_ENABLED: boolFromEnv.default(false),
  LINKEDIN_ENRICHMENT_ENABLED: boolFromEnv.default(false),
  JOBRIGHT_AUTOFILL_ENABLED: boolFromEnv.default(false),
  NATIVE_AUTOFILL_ENABLED: boolFromEnv.default(false),
  /** Phase 5.6H: generating/downloading a resume mutates JobRight. Fail closed. */
  MATERIALS_DOWNLOAD_ENABLED: boolFromEnv.default(false),
  /** Nav clicks Apply on live JobRight (mutates applied-state). Fail closed. */
  NAVIGATION_ENABLED: boolFromEnv.default(false),
  /** Gmail readonly OTP/magic-link retrieval during navigation. Fail closed. */
  GMAIL_VERIFICATION_ENABLED: boolFromEnv.default(false),
  /**
   * Read-only Outlook web mailbox scan for submit verification codes.
   * Navigation + DOM reads in the operator's session only — never
   * compose/send (sendGuards). Fail closed.
   */
  OUTLOOK_VERIFICATION_ENABLED: boolFromEnv.default(false),
  /**
   * Hard-stop inspection/pipeline on heuristic essay fields (`needs_essay` /
   * `ESSAY_REQUIRED`). Default off — the label heuristics false-positive on
   * EEO/combobox copy (e.g. "describe your race"). Free-text is still never
   * auto-filled (textarea refusal in approvedFillPlan). When enabled, only
   * REQUIRED essay fields stop the pipeline — optional textareas never block.
   */
  ESSAY_REQUIRED_GATE_ENABLED: boolFromEnv.default(false),
  /** Outreach email generation calls the OpenAI API (spend). Fail closed. */
  EMAIL_GENERATION_ENABLED: boolFromEnv.default(false),
  /**
   * Create Gmail DRAFTS via the operator's signed-in web session (drafts
   * only, exactly like OUTLOOK_DRAFTS_ENABLED: the Send control is a
   * forbidden selector, never a click target — Gmail autosaves on
   * Save & close). Mailbox mutation ⇒ fail closed.
   */
  GMAIL_DRAFTS_ENABLED: boolFromEnv.default(false),
  /** OpenAI key for outreach generation only. Never logged or artifacted. */
  OPENAI_API_KEY: z.string().optional(),
  /** Operator-confirmed OpenAI model id for outreach generation. */
  EMAIL_LLM_MODEL: z.string().default("gpt-5-mini"),
  /**
   * Anthropic key. When set it is the PREFERRED provider at every LLM
   * boundary (text generation and the nav sidecar); OpenAI becomes the
   * fallback. Never logged or artifacted.
   */
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Anthropic model id used when the Anthropic provider is active. */
  ANTHROPIC_LLM_MODEL: z.string().default("claude-opus-5"),
  /**
   * Anthropic model for the APPLIER's LLM surfaces (screener classify /
   * option-map / predict, essay draft + autofill). Ledger 2026-09-03: those
   * surfaces were 97% of input tokens (338 of 349 calls), every one a
   * constrained JSON task that validatePrediction / validateDraft / the
   * option-membership gate re-checks deterministically — the mid tier
   * holds there at ~40% of the Opus rate. Outreach email (operator-facing
   * prose, 11 calls/day) stays on ANTHROPIC_LLM_MODEL.
   *
   * DEFAULTS TO ANTHROPIC_LLM_MODEL — the split is opt-in. A cheaper tier
   * here is a quality tradeoff on answers that go into real applications,
   * so it is the operator's call to make in `.env`, never ours to default
   * on (same principle as the capability flags).
   */
  ANTHROPIC_APPLIER_MODEL: z.string().optional(),
  /**
   * Moonshot AI key for the Kimi provider (OpenAI-compatible API at
   * api.moonshot.ai). Third in the default preference order; select it
   * explicitly with LLM_PROVIDER=kimi. Never logged or artifacted.
   */
  MOONSHOT_API_KEY: z.string().optional(),
  /** Kimi model id used when the Kimi provider is active. */
  KIMI_LLM_MODEL: z.string().default("kimi-k3"),
  /**
   * Explicit provider override. Unset ⇒ key-presence order (anthropic →
   * openai → kimi). Set ⇒ exactly that provider; a missing key for it is a
   * loud refusal, never a silent fallback to another provider.
   */
  LLM_PROVIDER: z.enum(["anthropic", "openai", "kimi", "proxy"]).optional(),
  /**
   * The metering proxy's base URL (plan B2). Required by LLM_PROVIDER=proxy,
   * which is how the desktop app reaches a model: it holds no provider key
   * and identifies itself with the signed-in user's session. https only;
   * http is accepted for 127.0.0.1 / localhost so the proxy can be run
   * locally. Plain setting, not a capability flag.
   */
  LLM_PROXY_URL: z.string().optional(),
  /**
   * Cache lifetime for the APPLIER's stable blocks (about-me, answer bank).
   * Unset = the provider default (5 minutes). "1h" costs 2x to write and
   * pays back when forms are more than five minutes apart — ledger
   * 2026-09-16: 306K cache-write tokens in a day against 632K reads.
   */
  LLM_CACHE_TTL_APPLIER: z.enum(["5m", "1h"]).optional(),
  /**
   * The project's PUBLISHABLE key. Used only to renew a signed-in user's
   * own session (src/cloud/session.ts); it grants nothing by itself.
   */
  SUPABASE_ANON_KEY: z.string().optional(),
  /**
   * Chrome Web Store id of the JobRight extension (optional). When set,
   * the extension preflight matches CDP targets by exact id instead of a
   * /jobright/i title heuristic. Plain setting, not a capability flag.
   */
  JOBRIGHT_EXTENSION_ID: z.string().optional(),
  /** Phase 6 J1: browser-use authoring sidecar. Fail closed. */
  AGENT_AUTHORING_ENABLED: boolFromEnv.default(false),
  SCREENER_LLM_MATCH_ENABLED: boolFromEnv.default(false),
  SCREENER_PREDICT_LLM_ENABLED: boolFromEnv.default(false),
  ARTIFACT_AUTOPUSH_ENABLED: boolFromEnv.default(false),
  ESSAY_DRAFT_ENABLED: boolFromEnv.default(false),
  ESSAY_AUTOFILL_ENABLED: boolFromEnv.default(false),
  /** Phase 6a': sidecar escalation when the in-process healer fails. Fail closed. */
  AGENT_FALLBACK_ENABLED: boolFromEnv.default(false),
  /**
   * LLM failure triage (night25): after a run fails, the model chooses ONE
   * remediation from an enumerated action set; every choice is re-validated
   * deterministically and executed only through existing state-machine
   * primitives. TRIAGE_LLM_ENABLED gates deciding+recording;
   * TRIAGE_ACT_ENABLED gates executing validated decisions (inert without
   * the first). Both fail closed.
   */
  TRIAGE_LLM_ENABLED: boolFromEnv.default(false),
  TRIAGE_ACT_ENABLED: boolFromEnv.default(false),
  /**
   * Navigation LLM assist (M6/M7): promote one already-harvested apply
   * candidate when deterministic phases miss (verbatim set membership,
   * downstream gates unchanged), and record same-job/different-job
   * evidence on duplicate parks. Fail closed.
   */
  NAV_LLM_ASSIST_ENABLED: boolFromEnv.default(false),
  NAV_AGENT_MODEL: z.string().optional(),
  NAV_SUPERVISOR_MAX_STEPS: z.coerce.number().int().min(1).max(50).default(20),
  NAV_SUPERVISOR_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(180_000),
  /**
   * D-rev: multi-source discovery from the ATSes' own PUBLIC board APIs
   * (Greenhouse/Lever/Ashby/Workable, unauthenticated GETs) into the local
   * queue. Read-only against the network, but it creates jobs +
   * applications autonomously — that queue mutation is why it is a
   * capability flag. Fail closed.
   */
  ATS_DISCOVERY_ENABLED: boolFromEnv.default(false),
  /**
   * L3 kill switch. The console automation worker (unattended apply while
   * armed) is refused unless this is set — regardless of any arm. Fail closed.
   */
  AUTOMATION_ENABLED: boolFromEnv.default(false),
  /** CDP endpoint of the operator-started debug Chrome (see chrome:debug:jobright). */
  AGENT_CDP_URL: z.string().default("http://127.0.0.1:9222"),
  /**
   * #233 (operator directive 2026-09-10): the Gmail tail may run in its OWN
   * debug Chrome so it never competes with the applier for the same browser
   * — a Compose window stealing focus, or a page dialog, used to reach the
   * tab a live fill was typing into. Empty (the default) keeps the previous
   * behaviour exactly: the Gmail tail attaches to AGENT_CDP_URL.
   *
   * A plain endpoint setting, not a capability flag — GMAIL_DRAFTS_ENABLED
   * still decides whether any draft is written at all.
   * Start the second browser with `npm run chrome:debug:gmail`.
   */
  OUTREACH_CDP_URL: z.string().default(""),
  /**
   * S-spike: which sidecar drives agent navigation turns. Plain setting,
   * not a capability flag — AGENT_FALLBACK_ENABLED still gates whether any
   * agent runs at all. "stagehand" requires `npm install` inside
   * agent/stagehand once; see docs/agent-engine-decision.md for the
   * pre-registered comparison protocol and promotion bar.
   */
  AGENT_ENGINE: z.enum(["browser_use", "stagehand"]).default("browser_use"),
  /**
   * STANDING portal credentials (operator directive 2026-08-12): the one
   * email + password the operator uses for every employer job portal, so
   * signing in is never a per-site chore. Set both and any employer login
   * wall the apply flow reaches is answered automatically; leave the
   * password unset and portal auth falls back to per-host vault entries
   * only (fail-closed by absence). SECRETS: never logged, never
   * artifacted, never persisted outside private/.
   */
  PORTAL_LOGIN_EMAIL: z.string().optional(),
  PORTAL_LOGIN_PASSWORD: z.string().optional(),
  /**
   * Which mailbox to scan FIRST for verification codes. Normally derived
   * from PORTAL_LOGIN_EMAIL's domain; set this to force it (e.g. an
   * Outlook inbox reached at a custom-domain address).
   */
  VERIFICATION_MAILBOX: z.enum(["gmail", "outlook"]).optional(),

  /**
   * Hands-off cycle may LAUNCH the debug Chrome itself when the CDP
   * endpoint is unreachable (same executable + persistent profile as
   * chrome:debug:jobright, so logins survive). Fail closed — an
   * unattended process starting a browser is a mutation capability.
   */
  CDP_AUTOLAUNCH_ENABLED: boolFromEnv.default(false),
  DASHBOARD_HOST: z.string().default("127.0.0.1"),
  DASHBOARD_PORT: z.coerce.number().int().positive().default(8788),
  /** Operator console (frontend + guarded mutation API). Localhost only. */
  CONSOLE_HOST: z.string().default("127.0.0.1"),
  CONSOLE_PORT: z.coerce.number().int().positive().default(8899),
  /**
   * Hosted console (docs/roadmap/cloud-deploy.md "Hosted-auth design").
   * Off (default): local security model byte-for-byte — loopback bind
   * assertion, Host pin, per-boot token. On: the console may bind a
   * public interface; EVERY /api request needs a Supabase Auth JWT
   * (verified against the project JWKS) whose `sub` is allowlisted, the
   * Host header must match CONSOLE_HOSTED_ALLOWED_HOSTS, and mutations
   * are refused (read-only). Requires SUPABASE_URL + both lists below;
   * refuses to boot otherwise.
   */
  CONSOLE_HOSTED_MODE_ENABLED: boolFromEnv.default(false),
  /** Comma-separated deployed hostnames accepted in the Host header (hosted mode). */
  CONSOLE_HOSTED_ALLOWED_HOSTS: z.string().default(""),
  /** Comma-separated auth.users UUIDs allowed to read this console (hosted mode). */
  CONSOLE_HOSTED_ALLOWED_USER_IDS: z.string().default(""),
  CANDIDATE_DATA_KEY_NAME: z
    .string()
    .default("jobright-application-agent/candidate-data-key"),
  ARTIFACTS_DIR: z.string().default("artifacts"),
  PRIVATE_DIR: z.string().default("private"),
  /**
   * Fallback resume auto-attached to an application that reaches the
   * materials stage with none registered (used by unattended L3 sessions
   * so a fresh discovery does not dead-end on a missing resume). Plain
   * path, not a capability flag; auto-attach is a no-op when the file is
   * absent.
   */
  DEFAULT_RESUME_PATH: z.string().default("private/candidate/resumes/default.pdf"),
  JSONL_EVENTS_PATH: z.string().default("data/events/applications.jsonl"),
  /** chrome = system Google Chrome (needed for Google OAuth). chromium = bundled. */
  BROWSER_CHANNEL: z.string().default("chrome"),
  /**
   * Cloud plane (split-plane v0.5, docs/roadmap/cloud-deploy.md): one-way
   * upsert of aggregate application status to Supabase. Network mutation
   * of the operator's cloud project ⇒ fail closed. Requires the three
   * SUPABASE_* settings below; refuses loudly without them.
   */
  SUPABASE_SYNC_ENABLED: boolFromEnv.default(false),
  /** Supabase project URL (https://<ref>.supabase.co). Plain setting. */
  SUPABASE_URL: z.string().optional(),
  /**
   * Service-role key. SECRET: never logged, never artifacted, never
   * shipped to any frontend — it exists only on the engine machine.
   */
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  /** auth.users UUID of the cloud account these engine rows belong to. */
  SUPABASE_SYNC_USER_ID: z.string().optional(),
  /**
   * Supabase personal access token (Account → Access Tokens). SECRET, used
   * only by `npm run cloud:schema -- apply` to run supabase/migrations/
   * through the Management API. Never logged; engine machine only.
   */
  SUPABASE_ACCESS_TOKEN: z.string().optional(),
  /**
   * Multi-tenant engine (plan v0.5, docs/roadmap/cloud-deploy.md): the
   * engine may materialize a HOSTED user's workspace under TENANTS_ROOT
   * and run auto:cycle for them as a child process (flags = the ceiling ∩
   * the tenant's own; several forced off; secrets stripped). Requires
   * SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY; refuses to boot otherwise.
   * SUPABASE_SYNC_USER_ID is not needed — tenants carry their own ids.
   */
  TENANT_ENGINE_ENABLED: boolFromEnv.default(false),
  /**
   * Pick applications on this ATS before every other tier (operator
   * directive 2026-09-16 "focus on workday jobs for now"). A PREFERENCE,
   * not a filter: nothing is excluded, so the loop still works the
   * ordinary #228 order when the focused ATS has nothing pickable.
   * Empty (default) = the standard ordering.
   */
  ATS_FOCUS: z.string().default(""),
  /** Where tenant workspaces live (private/tenants/<uuid>/). Plain path. */
  TENANTS_ROOT: z.string().default("private/tenants"),
  /** Bound on concurrent tenant child processes; this box carries one. */
  TENANT_MAX_CONCURRENT: z.coerce.number().int().min(1).max(8).default(1),
  /**
   * The engine may attach over CDP to a NON-loopback browser — the remote
   * session a hosted user drives during a JobRight sign-in handoff. Off:
   * only 127.0.0.1 CDP URLs are accepted anywhere (src/auth/cdpPolicy.ts).
   * Requires the provider credentials; refuses to boot otherwise.
   */
  REMOTE_BROWSER_ENABLED: boolFromEnv.default(false),
  /** SECRET: never logged, never artifacted, never in any frontend. */
  BROWSERBASE_API_KEY: z.string().optional(),
  BROWSERBASE_PROJECT_ID: z.string().optional(),
  /**
   * Which provider REMOTE_BROWSER_ENABLED selects: browserbase (default)
   * or browser_use (Browser Use Cloud managed browsers, which also needs
   * BROWSER_USE_ENABLED). The selected provider's credentials are required
   * at boot.
   */
  REMOTE_BROWSER_PROVIDER: z.enum(["browserbase", "browser_use"]).default("browserbase"),
  /**
   * Browser Use Cloud (API v4) may be called at all: managed browsers as
   * the remote-browser provider, run status / result reads, cancel and
   * stop sweeps. Requires BROWSER_USE_API_KEY or refuses to boot. Fail
   * closed.
   */
  BROWSER_USE_ENABLED: boolFromEnv.default(false),
  /**
   * Hosted agent runs may be CREATED — each one spends credits, capped per
   * run by BROWSER_USE_MAX_COST_USD. Inert without BROWSER_USE_ENABLED.
   */
  BROWSER_USE_AGENT_ENABLED: boolFromEnv.default(false),
  /** SECRET: never logged, never artifacted, never in any frontend. */
  BROWSER_USE_API_KEY: z.string().optional(),
  BROWSER_USE_MODEL: z.string().default("gpt-5.6-luna"),
  /** Per-run spend ceiling forwarded as maxCostUsd; the schema caps it at $1. */
  BROWSER_USE_MAX_COST_USD: z.coerce.number().positive().max(1).default(1),
  /** Managed-browser lifetime in minutes for a handoff (provider max 240). */
  BROWSER_USE_BROWSER_TIMEOUT_MIN: z.coerce.number().int().min(1).max(240).default(20),
  /**
   * Per-user Gmail (plan v0.5 M19): Dispatch's own Google WEB OAuth client.
   * The SPA runs the PKCE consent with the client id; only the ENGINE holds
   * the secret and exchanges the code (tenant job gmail_exchange). Plain
   * settings, not capability flags — drafts stay behind GMAIL_DRAFTS_ENABLED
   * and the scope set is pinned in src/gmail/readonlyGuards.ts. The
   * repo-root desktop client_secret_*.json remains operator-only.
   */
  GMAIL_OAUTH_CLIENT_ID: z.string().optional(),
  GMAIL_OAUTH_CLIENT_SECRET: z.string().optional(),
  GMAIL_OAUTH_REDIRECT_URI: z.string().optional(),
});

export type AppConfig = {
  nodeEnv: string;
  databasePath: string;
  logLevel: "debug" | "info" | "warn" | "error";
  dryRun: boolean;
  formFillEnabled: boolean;
  submitEnabled: boolean;
  submitRequiresLocalConfirmation: boolean;
  maxUnattendedSubmissionsPerRun: number;
  outlookDraftsEnabled: boolean;
  gmailDraftsEnabled: boolean;
  linkedinEnrichmentEnabled: boolean;
  jobrightAutofillEnabled: boolean;
  nativeAutofillEnabled: boolean;
  materialsDownloadEnabled: boolean;
  navigationEnabled: boolean;
  gmailVerificationEnabled: boolean;
  outlookVerificationEnabled: boolean;
  essayRequiredGateEnabled: boolean;
  emailGenerationEnabled: boolean;
  /** Present only when the operator configured it; consumers must not log it. */
  openaiApiKey: string | undefined;
  emailLlmModel: string;
  /** Present only when the operator configured it; consumers must not log it. */
  anthropicApiKey: string | undefined;
  anthropicLlmModel: string;
  anthropicApplierModel: string;
  /** Present only when the operator configured it; consumers must not log it. */
  moonshotApiKey: string | undefined;
  kimiLlmModel: string;
  llmProvider: "anthropic" | "openai" | "kimi" | "proxy" | undefined;
  llmProxyUrl: string | undefined;
  llmCacheTtlApplier: "5m" | "1h" | undefined;
  /** Publishable; safe to ship, grants nothing without a user session. */
  supabaseAnonKey: string | undefined;
  jobrightExtensionId: string | undefined;
  agentAuthoringEnabled: boolean;
  screenerLlmMatchEnabled: boolean;
  screenerPredictLlmEnabled: boolean;
  artifactAutopushEnabled: boolean;
  essayDraftEnabled: boolean;
  /** Generate essay answers from about-me.md and FILL them. Also unlocked by SCREENER_PREDICT_LLM_ENABLED. */
  essayAutofillEnabled: boolean;
  agentFallbackEnabled: boolean;
  /** LLM failure triage: decide+record (fail closed). */
  triageLlmEnabled: boolean;
  /** LLM failure triage: execute validated decisions (fail closed; inert without triageLlmEnabled). */
  triageActEnabled: boolean;
  /** Navigation LLM assist: anchor promotion + dup adjudication evidence (fail closed). */
  navLlmAssistEnabled: boolean;
  navAgentModel?: string | undefined;
  navSupervisorMaxSteps: number;
  navSupervisorTimeoutMs: number;
  /** Enqueue from the ATSes' own public board APIs (D-rev). Fail closed. */
  atsDiscoveryEnabled: boolean;
  automationEnabled: boolean;
  /** Pick this ATS first (preference, never a filter). Empty = standard order. */
  atsFocus: string | undefined;
  agentCdpUrl: string;
  /** #233: CDP endpoint for the Gmail tail; empty ⇒ same browser as agentCdpUrl. */
  outreachCdpUrl: string;
  agentEngine: "browser_use" | "stagehand";
  cdpAutolaunchEnabled: boolean;
  verificationMailbox?: "gmail" | "outlook" | undefined;
  portalLoginEmail?: string | undefined;
  portalLoginPassword?: string | undefined;
  dashboardHost: string;
  dashboardPort: number;
  consoleHost: string;
  consolePort: number;
  /** Hosted console: Supabase-JWT auth + host allowlist + read-only. Fail closed. */
  consoleHostedModeEnabled: boolean;
  consoleHostedAllowedHosts: string[];
  consoleHostedAllowedUserIds: string[];
  candidateDataKeyName: string;
  artifactsDir: string;
  privateDir: string;
  defaultResumePath: string;
  jsonlEventsPath: string;
  browserChannel: BrowserChannel;
  /** One-way status mirror to Supabase (cloud plane). Fail closed. */
  supabaseSyncEnabled: boolean;
  supabaseUrl: string | undefined;
  /** Present only when the operator configured it; consumers must not log it. */
  supabaseServiceRoleKey: string | undefined;
  supabaseSyncUserId: string | undefined;
  /** Present only when the operator configured it; consumers must not log it. */
  supabaseAccessToken: string | undefined;
  /** Multi-tenant engine: hosted users' workspaces + child runs. Fail closed. */
  tenantEngineEnabled: boolean;
  tenantsRoot: string;
  tenantMaxConcurrent: number;
  /** Non-loopback CDP attach (remote handoff browser). Fail closed. */
  remoteBrowserEnabled: boolean;
  /** Present only when the operator configured it; consumers must not log it. */
  browserbaseApiKey: string | undefined;
  browserbaseProjectId: string | undefined;
  /** Which provider the remote-browser seam resolves to behind REMOTE_BROWSER_ENABLED. */
  remoteBrowserProvider: "browserbase" | "browser_use";
  /** Browser Use Cloud may be called (managed browsers, run reads, sweeps). Fail closed. */
  browserUseEnabled: boolean;
  /** Browser Use hosted agent runs may be created (spend). Inert without browserUseEnabled. */
  browserUseAgentEnabled: boolean;
  /** Present only when the operator configured it; consumers must not log it. */
  browserUseApiKey: string | undefined;
  browserUseModel: string;
  browserUseMaxCostUsd: number;
  browserUseBrowserTimeoutMin: number;
  /** Per-user Gmail Web OAuth client (engine-side exchange). Secret never logged. */
  gmailOauthClientId: string | undefined;
  gmailOauthClientSecret: string | undefined;
  gmailOauthRedirectUri: string | undefined;
  /** Always false — no send capability exists. */
  emailSendEnabled: false;
};

let cached: AppConfig | undefined;

/** Comma/whitespace-separated list → trimmed, lowercased, de-duplicated. */
function splitList(raw: string): string[] {
  return [...new Set(raw.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);

  if (parsed.DASHBOARD_HOST !== "127.0.0.1" && parsed.DASHBOARD_HOST !== "localhost") {
    throw new Error(
      `DASHBOARD_HOST must be 127.0.0.1 or localhost (got ${parsed.DASHBOARD_HOST})`,
    );
  }
  const llmProxyUrl = parsed.LLM_PROXY_URL?.trim() || undefined;
  if (parsed.LLM_PROVIDER === "proxy" && !llmProxyUrl) {
    throw new Error("LLM_PROVIDER=proxy requires LLM_PROXY_URL (the model proxy's https base URL)");
  }
  if (llmProxyUrl) {
    let url: URL | null = null;
    try {
      url = new URL(llmProxyUrl);
    } catch {
      url = null;
    }
    const loopback =
      url !== null && url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    if (url === null || (url.protocol !== "https:" && !loopback)) {
      throw new Error("LLM_PROXY_URL must be an https URL (http is accepted only for 127.0.0.1 or localhost)");
    }
  }
  const hostedAllowedHosts = splitList(parsed.CONSOLE_HOSTED_ALLOWED_HOSTS);
  const hostedAllowedUserIds = splitList(parsed.CONSOLE_HOSTED_ALLOWED_USER_IDS);
  if (!parsed.CONSOLE_HOSTED_MODE_ENABLED) {
    // Local mode: the loopback assertion, unchanged.
    if (parsed.CONSOLE_HOST !== "127.0.0.1" && parsed.CONSOLE_HOST !== "localhost") {
      throw new Error(
        `CONSOLE_HOST must be 127.0.0.1 or localhost (got ${parsed.CONSOLE_HOST})`,
      );
    }
  } else {
    // Hosted mode is additive and fail-closed: a public bind with any of
    // its inputs missing must not boot at all.
    const missing: string[] = [];
    if (!parsed.SUPABASE_URL) missing.push("SUPABASE_URL");
    if (hostedAllowedHosts.length === 0) missing.push("CONSOLE_HOSTED_ALLOWED_HOSTS");
    if (hostedAllowedUserIds.length === 0) missing.push("CONSOLE_HOSTED_ALLOWED_USER_IDS");
    if (missing.length > 0) {
      throw new Error(
        `CONSOLE_HOSTED_MODE_ENABLED=true requires ${missing.join(", ")} (hosted console is fail-closed)`,
      );
    }
  }

  // Tenancy flags are additive and fail-closed like hosted mode: enabled
  // with an input missing, the process must not boot at all.
  if (parsed.TENANT_ENGINE_ENABLED) {
    const missing: string[] = [];
    if (!parsed.SUPABASE_URL) missing.push("SUPABASE_URL");
    if (!parsed.SUPABASE_SERVICE_ROLE_KEY) missing.push("SUPABASE_SERVICE_ROLE_KEY");
    if (missing.length > 0) {
      throw new Error(
        `TENANT_ENGINE_ENABLED=true requires ${missing.join(", ")} (tenant engine is fail-closed)`,
      );
    }
  }
  const browserUseKey = parsed.BROWSER_USE_API_KEY?.trim() || undefined;
  if (parsed.BROWSER_USE_ENABLED && !browserUseKey) {
    throw new Error("BROWSER_USE_ENABLED=true requires BROWSER_USE_API_KEY (Browser Use is fail-closed)");
  }
  if (parsed.REMOTE_BROWSER_ENABLED) {
    const missing: string[] = [];
    if (parsed.REMOTE_BROWSER_PROVIDER === "browser_use") {
      if (!parsed.BROWSER_USE_ENABLED) missing.push("BROWSER_USE_ENABLED");
      if (!browserUseKey) missing.push("BROWSER_USE_API_KEY");
      if (missing.length > 0) {
        throw new Error(
          `REMOTE_BROWSER_ENABLED=true with REMOTE_BROWSER_PROVIDER=browser_use requires ${missing.join(", ")} (remote browser is fail-closed)`,
        );
      }
    } else {
      if (!parsed.BROWSERBASE_API_KEY) missing.push("BROWSERBASE_API_KEY");
      if (!parsed.BROWSERBASE_PROJECT_ID) missing.push("BROWSERBASE_PROJECT_ID");
      if (missing.length > 0) {
        throw new Error(
          `REMOTE_BROWSER_ENABLED=true requires ${missing.join(", ")} (remote browser is fail-closed)`,
        );
      }
    }
  }

  const forbiddenSendFlag = ["EMAIL", "SEND", "ENABLED"].join("_");
  if (env[forbiddenSendFlag] !== undefined) {
    throw new Error(
      `${forbiddenSendFlag} is forbidden. Outlook supports drafts only.`,
    );
  }
  const forbiddenGmailFlag = ["GMAIL", "SEND", "ENABLED"].join("_");
  if (env[forbiddenGmailFlag] !== undefined) {
    throw new Error(
      `${forbiddenGmailFlag} is forbidden. Gmail is readonly verification only.`,
    );
  }

  return {
    nodeEnv: parsed.NODE_ENV,
    databasePath: resolveDataPath(parsed.DATABASE_PATH),
    logLevel: parsed.LOG_LEVEL,
    dryRun: parsed.DRY_RUN,
    formFillEnabled: parsed.FORM_FILL_ENABLED,
    submitEnabled: parsed.SUBMIT_ENABLED,
    submitRequiresLocalConfirmation: parsed.SUBMIT_REQUIRES_LOCAL_CONFIRMATION,
    maxUnattendedSubmissionsPerRun: parsed.MAX_UNATTENDED_SUBMISSIONS_PER_RUN,
    outlookDraftsEnabled: parsed.OUTLOOK_DRAFTS_ENABLED,
    gmailDraftsEnabled: parsed.GMAIL_DRAFTS_ENABLED,
    linkedinEnrichmentEnabled: parsed.LINKEDIN_ENRICHMENT_ENABLED,
    jobrightAutofillEnabled: parsed.JOBRIGHT_AUTOFILL_ENABLED,
    nativeAutofillEnabled: parsed.NATIVE_AUTOFILL_ENABLED,
    materialsDownloadEnabled: parsed.MATERIALS_DOWNLOAD_ENABLED,
    navigationEnabled: parsed.NAVIGATION_ENABLED,
    gmailVerificationEnabled: parsed.GMAIL_VERIFICATION_ENABLED,
    outlookVerificationEnabled: parsed.OUTLOOK_VERIFICATION_ENABLED,
    essayRequiredGateEnabled: parsed.ESSAY_REQUIRED_GATE_ENABLED,
    emailGenerationEnabled: parsed.EMAIL_GENERATION_ENABLED,
    openaiApiKey: parsed.OPENAI_API_KEY,
    emailLlmModel: parsed.EMAIL_LLM_MODEL,
    anthropicApiKey: parsed.ANTHROPIC_API_KEY,
    anthropicLlmModel: parsed.ANTHROPIC_LLM_MODEL,
    anthropicApplierModel:
      parsed.ANTHROPIC_APPLIER_MODEL ?? parsed.ANTHROPIC_LLM_MODEL,
    moonshotApiKey: parsed.MOONSHOT_API_KEY,
    kimiLlmModel: parsed.KIMI_LLM_MODEL,
    llmProvider: parsed.LLM_PROVIDER,
    llmProxyUrl,
    llmCacheTtlApplier: parsed.LLM_CACHE_TTL_APPLIER,
    supabaseAnonKey: parsed.SUPABASE_ANON_KEY?.trim() || undefined,
    jobrightExtensionId: parsed.JOBRIGHT_EXTENSION_ID,
    agentAuthoringEnabled: parsed.AGENT_AUTHORING_ENABLED,
    screenerLlmMatchEnabled: parsed.SCREENER_LLM_MATCH_ENABLED,
    screenerPredictLlmEnabled: parsed.SCREENER_PREDICT_LLM_ENABLED,
    artifactAutopushEnabled: parsed.ARTIFACT_AUTOPUSH_ENABLED,
    essayDraftEnabled: parsed.ESSAY_DRAFT_ENABLED,
    essayAutofillEnabled: parsed.ESSAY_AUTOFILL_ENABLED,
    agentFallbackEnabled: parsed.AGENT_FALLBACK_ENABLED,
    triageLlmEnabled: parsed.TRIAGE_LLM_ENABLED,
    triageActEnabled: parsed.TRIAGE_ACT_ENABLED,
    navLlmAssistEnabled: parsed.NAV_LLM_ASSIST_ENABLED,
    navAgentModel: parsed.NAV_AGENT_MODEL,
    navSupervisorMaxSteps: parsed.NAV_SUPERVISOR_MAX_STEPS,
    navSupervisorTimeoutMs: parsed.NAV_SUPERVISOR_TIMEOUT_MS,
    atsDiscoveryEnabled: parsed.ATS_DISCOVERY_ENABLED,
    automationEnabled: parsed.AUTOMATION_ENABLED,
    atsFocus: parsed.ATS_FOCUS.trim().toLowerCase() || undefined,
    agentCdpUrl: parsed.AGENT_CDP_URL,
    outreachCdpUrl: parsed.OUTREACH_CDP_URL.trim(),
    agentEngine: parsed.AGENT_ENGINE,
    cdpAutolaunchEnabled: parsed.CDP_AUTOLAUNCH_ENABLED,
    verificationMailbox: parsed.VERIFICATION_MAILBOX,
    portalLoginEmail: parsed.PORTAL_LOGIN_EMAIL,
    portalLoginPassword: parsed.PORTAL_LOGIN_PASSWORD,
    dashboardHost: parsed.DASHBOARD_HOST,
    dashboardPort: parsed.DASHBOARD_PORT,
    consoleHost: parsed.CONSOLE_HOST,
    consolePort: parsed.CONSOLE_PORT,
    consoleHostedModeEnabled: parsed.CONSOLE_HOSTED_MODE_ENABLED,
    consoleHostedAllowedHosts: hostedAllowedHosts,
    consoleHostedAllowedUserIds: hostedAllowedUserIds,
    candidateDataKeyName: parsed.CANDIDATE_DATA_KEY_NAME,
    artifactsDir: resolveDataPath(parsed.ARTIFACTS_DIR),
    privateDir: resolveDataPath(parsed.PRIVATE_DIR),
    defaultResumePath: resolveDataPath(parsed.DEFAULT_RESUME_PATH),
    jsonlEventsPath: resolveDataPath(parsed.JSONL_EVENTS_PATH),
    browserChannel: parseBrowserChannel(parsed.BROWSER_CHANNEL),
    supabaseSyncEnabled: parsed.SUPABASE_SYNC_ENABLED,
    supabaseUrl: parsed.SUPABASE_URL,
    supabaseServiceRoleKey: parsed.SUPABASE_SERVICE_ROLE_KEY,
    supabaseSyncUserId: parsed.SUPABASE_SYNC_USER_ID,
    supabaseAccessToken: parsed.SUPABASE_ACCESS_TOKEN,
    tenantEngineEnabled: parsed.TENANT_ENGINE_ENABLED,
    tenantsRoot: resolveDataPath(parsed.TENANTS_ROOT),
    tenantMaxConcurrent: parsed.TENANT_MAX_CONCURRENT,
    remoteBrowserEnabled: parsed.REMOTE_BROWSER_ENABLED,
    browserbaseApiKey: parsed.BROWSERBASE_API_KEY,
    browserbaseProjectId: parsed.BROWSERBASE_PROJECT_ID,
    remoteBrowserProvider: parsed.REMOTE_BROWSER_PROVIDER,
    browserUseEnabled: parsed.BROWSER_USE_ENABLED,
    browserUseAgentEnabled: parsed.BROWSER_USE_AGENT_ENABLED,
    browserUseApiKey: browserUseKey,
    browserUseModel: parsed.BROWSER_USE_MODEL.trim() || "gpt-5.6-luna",
    browserUseMaxCostUsd: parsed.BROWSER_USE_MAX_COST_USD,
    browserUseBrowserTimeoutMin: parsed.BROWSER_USE_BROWSER_TIMEOUT_MIN,
    gmailOauthClientId: parsed.GMAIL_OAUTH_CLIENT_ID?.trim() || undefined,
    gmailOauthClientSecret: parsed.GMAIL_OAUTH_CLIENT_SECRET?.trim() || undefined,
    gmailOauthRedirectUri: parsed.GMAIL_OAUTH_REDIRECT_URI?.trim() || undefined,
    emailSendEnabled: false,
  };
}

export function getConfig(): AppConfig {
  if (!cached) {
    cached = loadConfig();
  }
  return cached;
}

export function resetConfigCache(): void {
  cached = undefined;
}

export function deriveRolloutStage(config: AppConfig): 1 | 2 | 3 | 4 | 5 {
  if (!config.formFillEnabled) return 1;
  if (!config.submitEnabled) return 2;
  if (config.submitRequiresLocalConfirmation) return 3;
  if (config.maxUnattendedSubmissionsPerRun > 0) return 4;
  return 5;
}
