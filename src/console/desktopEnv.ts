import { z } from "zod";
import { DESKTOP_ATS_ALLOWLIST } from "../ats/shared/atsAllowlist.js";
import { dataRootEnv } from "../config/paths.js";
import { GATED_FLAG_KEYS, type GatedFlagKey } from "./flagCeiling.js";

/**
 * The desktop shell's environment (plan valiant-orbiting-torvalds, M8).
 *
 * In a repo checkout the operator's `.env` IS the standing authorization:
 * whatever it enables is the ceiling, and the console can only narrow it.
 * The desktop app has no env file, so this module builds the same thing
 * from the user's settings — and the result is used exactly the same way:
 * `readCeiling(env)` in the main process, `composeChildEnv(env, ...)` for
 * every child. The shell therefore cannot grant what the user did not turn
 * on, and cannot turn on what the desktop build does not support.
 *
 * No new capability flag: the shell is a runtime mode, not a mutation
 * capability. Every capability is an existing fail-closed flag.
 *
 * Pure: no I/O, no reads of `process.env`. The caller passes everything.
 */

/** Flags a desktop user may turn on in Settings. Off until they do. */
export const DESKTOP_USER_FLAGS = [
  "AUTOMATION_ENABLED",
  "FORM_FILL_ENABLED",
  "SUBMIT_ENABLED",
  "NAVIGATION_ENABLED",
  "JOBRIGHT_MARK_APPLIED_ENABLED",
  "MATERIALS_DOWNLOAD_ENABLED",
  "NATIVE_AUTOFILL_ENABLED",
  "SCREENER_LLM_MATCH_ENABLED",
  "SCREENER_PREDICT_LLM_ENABLED",
  "ESSAY_DRAFT_ENABLED",
  "ESSAY_AUTOFILL_ENABLED",
  "ESSAY_REQUIRED_GATE_ENABLED",
  "TRIAGE_LLM_ENABLED",
  "NAV_LLM_ASSIST_ENABLED",
  "GMAIL_DRAFTS_ENABLED",
  "EMAIL_GENERATION_ENABLED",
  "GMAIL_VERIFICATION_ENABLED",
  "LINKEDIN_ENRICHMENT_ENABLED",
  "CDP_AUTOLAUNCH_ENABLED",
] as const satisfies readonly GatedFlagKey[];

export type DesktopUserFlag = (typeof DESKTOP_USER_FLAGS)[number];

/** Flags the desktop build never grants, each with the reason the UI shows. */
export const DESKTOP_FORCED_OFF: Readonly<Partial<Record<GatedFlagKey, string>>> = {
  JEV_ENABLED: "Jev context refinement needs a key the model proxy does not relay yet — a checkout with JEV_API_KEY only",
  ARTIFACT_AUTOPUSH_ENABLED: "pushes run artifacts to a git remote — there is no repository on a user's machine",
  AGENT_FALLBACK_ENABLED: "needs the Python browser-agent sidecar, which the desktop build does not ship",
  AGENT_AUTHORING_ENABLED: "needs the Python browser-agent sidecar, which the desktop build does not ship",
  JOBRIGHT_AUTOFILL_ENABLED: "depends on the JobRight browser extension being installed and driven",
  OUTLOOK_DRAFTS_ENABLED: "the desktop build drafts in Gmail only",
  OUTLOOK_VERIFICATION_ENABLED: "the desktop build reads verification codes from Gmail only",
  TRIAGE_ACT_ENABLED: "acting on triage decisions is evidence-gated and operator-only",
  ATS_DISCOVERY_ENABLED: "board discovery needs an operator-maintained registry; desktop users discover from their JobRight feed",
};

/** Non-flag settings the shell pins regardless of what the process inherited. */
export const DESKTOP_FORCED_SETTINGS: Readonly<Record<string, string>> = {
  DISPATCH_INSTALL_MODE: "packaged",
  CONSOLE_HOST: "127.0.0.1",
  CONSOLE_HOSTED_MODE_ENABLED: "false",
  TENANT_ENGINE_ENABLED: "false",
  REMOTE_BROWSER_ENABLED: "false",
  BROWSER_USE_ENABLED: "false",
  BROWSER_USE_AGENT_ENABLED: "false",
  // The site-map crawl is an operator/dev tool (checkout only); the desktop
  // app ships the committed map under docs/ instead.
  SITEMAP_CRAWL_ENABLED: "false",
  // This flag gates the OPERATOR's sync, which needs the service-role key,
  // and that key never ships. The desktop app's own mirror uses the
  // person's session and is switched by their setting (share_status),
  // in the shell — no engine child ever syncs.
  SUPABASE_SYNC_ENABLED: "false",
  SUBMIT_REQUIRES_LOCAL_CONFIRMATION: "true",
  MAX_UNATTENDED_SUBMISSIONS_PER_RUN: "0",
};

/**
 * Keys that must not exist in the shell's environment or any child's, even
 * when the user's own shell happened to export them: server-side keys,
 * other providers' keys, and the insecure dev key switch.
 */
export const DESKTOP_NEVER_PRESENT: readonly string[] = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_SYNC_USER_ID",
  "BROWSERBASE_API_KEY",
  "BROWSERBASE_PROJECT_ID",
  "BROWSER_USE_API_KEY",
  "REMOTE_BROWSER_PROVIDER",
  "TENANT_MASTER_KEY",
  "TENANT_USER_ID",
  "TENANT_MAX_CONCURRENT",
  "ALLOW_INSECURE_CANDIDATE_KEY",
  "CANDIDATE_DATA_KEY",
  "OPENAI_API_KEY",
  "MOONSHOT_API_KEY",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  // Set only from `secrets`, never inherited.
  "ANTHROPIC_API_KEY",
  "PORTAL_LOGIN_PASSWORD",
  "DISPATCH_CANDIDATE_KEY",
  "LLM_PROXY_URL",
];

const port = z.number().int().min(1024).max(65535);

export const desktopSettingsSchema = z.object({
  /** Only keys in DESKTOP_USER_FLAGS are honoured; anything else is dropped. */
  flags: z.record(z.string(), z.boolean()).default({}),
  /** false ⇒ DRY_RUN stays on and nothing is submitted. */
  live_mode: z.boolean().default(false),
  ats_focus: z.string().default(""),
  browser_channel: z.enum(["chrome", "msedge"]).default("chrome"),
  portal_login_email: z.string().default(""),
  verification_mailbox: z.enum(["gmail", "outlook"]).optional(),
  agent_cdp_port: port.default(9222),
  outreach_cdp_port: port.default(9223),
  developer_mode: z.boolean().default(false),
  /**
   * Mirror application statuses (company, role, state, dates; that a
   * draft exists) to the person's own account, for the web app. Off
   * unless they switch it on.
   */
  share_status: z.boolean().default(false),
  /** The first-run tour was finished or skipped on this computer. */
  tour_done: z.boolean().default(false),
  /**
   * Minimise the JobRight and Gmail windows while the loop works, and bring
   * one back only when the person asks (operator, 2026-10-03). Never
   * headless: the sites see an ordinary browser and the sign-ins stay put.
   */
  windows_out_of_the_way: z.boolean().default(true),
});

export type DesktopSettings = z.infer<typeof desktopSettingsSchema>;

/** Defaults for a first launch: everything off, dry run, nothing connected. */
export function defaultDesktopSettings(): DesktopSettings {
  return desktopSettingsSchema.parse({});
}

/** Parse stored settings; an unreadable file is the defaults, never a crash. */
export function parseDesktopSettings(raw: unknown): { settings: DesktopSettings; problems: string[] } {
  const parsed = desktopSettingsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return {
      settings: defaultDesktopSettings(),
      problems: parsed.error.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`),
    };
  }
  const problems: string[] = [];
  const allowed = new Set<string>(DESKTOP_USER_FLAGS);
  const flags: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(parsed.data.flags)) {
    if (allowed.has(key)) flags[key] = value;
    else problems.push(`flags.${key}: not a flag the desktop build can grant — ignored`);
  }
  if (parsed.data.agent_cdp_port === parsed.data.outreach_cdp_port) {
    problems.push("outreach_cdp_port equals agent_cdp_port — the Gmail tail will share the applier's browser");
  }
  return { settings: { ...parsed.data, flags }, problems };
}

export type DesktopSecrets = {
  /** The LLM proxy's base URL. Public; present once the user is signed in. */
  llmProxyUrl?: string;
  /** Developer mode only: a direct key for testing before the proxy exists. */
  anthropicApiKey?: string;
  /** 64 hex chars, unsealed by the shell. Absent ⇒ the OS-native provider. */
  candidateKeyHex?: string;
  /** The shell has a key file it cannot open, or no OS store to seal one. */
  candidateKeyUnavailable?: boolean;
  portalLoginPassword?: string;
};

export type DesktopRoots = {
  dataRoot: string;
  resourceRoot: string;
  /** Directory holding console/runner.js and cli/index.js inside the bundle. */
  runnerEntryDir: string;
  /** The app version; stands in for the git revision a checkout would report. */
  codeVersion: string;
  consolePort: number;
};

function flagOn(settings: DesktopSettings, key: GatedFlagKey): boolean {
  return (DESKTOP_USER_FLAGS as readonly string[]).includes(key) && settings.flags[key] === true;
}

/**
 * The shell's process environment. Every gated flag is written explicitly
 * ("true" only when the user turned on a flag this build can grant), so the
 * inherited environment can never raise the ceiling.
 */
export function composeDesktopEnv(
  base: NodeJS.ProcessEnv,
  settings: DesktopSettings,
  secrets: DesktopSecrets,
  roots: DesktopRoots,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of DESKTOP_NEVER_PRESENT) delete env[key];

  Object.assign(env, dataRootEnv(roots.dataRoot));
  env["DISPATCH_RESOURCE_ROOT"] = roots.resourceRoot;
  env["DISPATCH_RUNNER_ENTRY_DIR"] = roots.runnerEntryDir;
  env["CODE_VERSION"] = roots.codeVersion;
  env["CONSOLE_PORT"] = String(roots.consolePort);

  for (const key of GATED_FLAG_KEYS) env[key] = flagOn(settings, key) ? "true" : "false";
  env["DRY_RUN"] = settings.live_mode ? "false" : "true";
  Object.assign(env, DESKTOP_FORCED_SETTINGS);

  env["AGENT_CDP_URL"] = `http://127.0.0.1:${settings.agent_cdp_port}`;
  env["OUTREACH_CDP_URL"] =
    settings.outreach_cdp_port === settings.agent_cdp_port ? "" : `http://127.0.0.1:${settings.outreach_cdp_port}`;
  env["BROWSER_CHANNEL"] = settings.browser_channel;
  env["ATS_FOCUS"] = settings.ats_focus;
  // First release: only the families it fills comfortably (operator, 2026-10-03). Never inherited.
  env["ATS_ALLOWLIST"] = DESKTOP_ATS_ALLOWLIST.join(",");
  if (settings.portal_login_email.trim() !== "") env["PORTAL_LOGIN_EMAIL"] = settings.portal_login_email.trim();
  else delete env["PORTAL_LOGIN_EMAIL"];
  if (settings.verification_mailbox) env["VERIFICATION_MAILBOX"] = settings.verification_mailbox;
  else delete env["VERIFICATION_MAILBOX"];

  // The applier's stable blocks (about-me, answer bank: ~9,000 tokens) are the same form after form,
  // and forms are 5-60 minutes apart. On the 5-minute default the cache had expired by the next form
  // on four cold calls in five (ledger 2026-09-03..28: 268 of 341 cold essay and prediction calls came
  // after a 5-60 minute gap); the one-hour lifetime costs more per write and pays for itself on the
  // first form it survives to. Never inherited: this is the app's setting, not the shell's.
  env["LLM_CACHE_TTL_APPLIER"] = "1h";

  // LLM: the proxy in production; a direct key only in developer mode.
  delete env["LLM_PROVIDER"];
  if (secrets.llmProxyUrl) {
    env["LLM_PROVIDER"] = "proxy";
    env["LLM_PROXY_URL"] = secrets.llmProxyUrl;
  } else if (settings.developer_mode && secrets.anthropicApiKey) {
    env["LLM_PROVIDER"] = "anthropic";
    env["ANTHROPIC_API_KEY"] = secrets.anthropicApiKey;
  }

  if (secrets.candidateKeyHex) {
    env["CANDIDATE_KEY_PROVIDER"] = "desktop";
    env["DISPATCH_CANDIDATE_KEY"] = secrets.candidateKeyHex;
  } else if (secrets.candidateKeyUnavailable) {
    // Fail closed: a provider that has no key and can be given none, so
    // every read or write of protected data refuses. Never a fallback to
    // another key, which would seal new data where the old key cannot follow.
    env["CANDIDATE_KEY_PROVIDER"] = "none";
  } else {
    env["CANDIDATE_KEY_PROVIDER"] = "dpapi";
  }
  if (secrets.portalLoginPassword) env["PORTAL_LOGIN_PASSWORD"] = secrets.portalLoginPassword;

  return env;
}

/** What a child additionally needs to run as plain Node under the shell. */
export function desktopChildBaseEnv(shellEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...shellEnv, ELECTRON_RUN_AS_NODE: "1" };
}

export type DesktopFlagRow = {
  key: GatedFlagKey;
  state: "on" | "off" | "forced_off";
  user_settable: boolean;
  reason: string | null;
};

/** One row per gated flag, for the Settings page. */
export function desktopFlagReport(settings: DesktopSettings): DesktopFlagRow[] {
  return GATED_FLAG_KEYS.map((key) => {
    const forced = DESKTOP_FORCED_OFF[key];
    if (forced !== undefined) return { key, state: "forced_off", user_settable: false, reason: forced };
    return { key, state: flagOn(settings, key) ? "on" : "off", user_settable: true, reason: null };
  });
}
