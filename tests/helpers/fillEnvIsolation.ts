import { afterEach, beforeEach } from "vitest";
import { resetConfigCache } from "../../src/config/index.js";

/** Env keys that affect form-fill / submit / feature gates. */
export const CONTROLLED_FILL_ENV_KEYS = [
  "FORM_FILL_ENABLED",
  "DRY_RUN",
  "SUBMIT_ENABLED",
  "SUBMIT_REQUIRES_LOCAL_CONFIRMATION",
  "MAX_UNATTENDED_SUBMISSIONS_PER_RUN",
  "MATERIALS_DOWNLOAD_ENABLED",
  "OUTLOOK_DRAFTS_ENABLED",
  "GMAIL_DRAFTS_ENABLED",
  "EMAIL_GENERATION_ENABLED",
  "AGENT_AUTHORING_ENABLED",
  "SCREENER_LLM_MATCH_ENABLED",
  "SCREENER_PREDICT_LLM_ENABLED",
  "ARTIFACT_AUTOPUSH_ENABLED",
  "ESSAY_DRAFT_ENABLED",
  "ESSAY_AUTOFILL_ENABLED",
  "AGENT_FALLBACK_ENABLED",
  "CDP_AUTOLAUNCH_ENABLED",
  "NAVIGATION_ENABLED",
  "GMAIL_VERIFICATION_ENABLED",
  "OUTLOOK_VERIFICATION_ENABLED",
  "ESSAY_REQUIRED_GATE_ENABLED",
  "AUTOMATION_ENABLED",
  // D-rev: gates board-API discovery enqueue; ambient "true" would let a
  // test reach the network.
  "ATS_DISCOVERY_ENABLED",
  // X2: these gate the extension-first fill strategy; an ambient "true"
  // would flip fixture pipelines into the extension path.
  "JOBRIGHT_AUTOFILL_ENABLED",
  "NATIVE_AUTOFILL_ENABLED",
  // Clicks "Already Applied" in the operator's JobRight feed; an ambient
  // "true" would let a fixture discovery run reach for a live card menu.
  "JOBRIGHT_MARK_APPLIED_ENABLED",
  // Drives tabs in the operator's JobRight session; an ambient "true" would
  // let a test's sitemap run open the live site.
  "SITEMAP_CRAWL_ENABLED",
  // Standing portal creds: if these leak, isRecognizedAtsAuthHost treats
  // every https host as authorized (workday/vault tests then fail).
  "PORTAL_LOGIN_EMAIL",
  "PORTAL_LOGIN_PASSWORD",
  // LLM failure triage: ambient "true" would let a fixture run mutate
  // application state through triage executors.
  "TRIAGE_LLM_ENABLED",
  "TRIAGE_ACT_ENABLED",
  // Nav LLM assist: ambient "true" would let a fixture nav run call a
  // live model at the adjudication points.
  "NAV_LLM_ASSIST_ENABLED",
  // Tenancy (plan v0.5): ambient "true" would let a fixture run
  // materialize a tenant workspace or accept a non-loopback CDP URL.
  "TENANT_ENGINE_ENABLED",
  "REMOTE_BROWSER_ENABLED",
  // Browser Use Cloud: ambient "true" would let a test reach the paid API
  // or create a hosted agent run.
  "BROWSER_USE_ENABLED",
  "BROWSER_USE_AGENT_ENABLED",
  // Key-provider seam (plan M13): an ambient "tenant" would make a fixture
  // read the operator's sensitive-profile.enc with a derived tenant key
  // (a GCM failure) or, with TENANT_USER_ID, write under someone's key.
  "CANDIDATE_KEY_PROVIDER",
  "TENANT_USER_ID",
  // The desktop provider's key: ambient, it would decide which key a
  // fixture seals with.
  "DISPATCH_CANDIDATE_KEY",
  // Worker lanes: an ambient lane would filter every fixture pick.
  "WORKER_LANE",
] as const;

export type ControlledFillEnvKey = (typeof CONTROLLED_FILL_ENV_KEYS)[number];

export type ControlledFillEnv = Record<
  ControlledFillEnvKey,
  string | undefined
>;

export function snapshotControlledFillEnv(): ControlledFillEnv {
  return Object.fromEntries(
    CONTROLLED_FILL_ENV_KEYS.map((key) => [key, process.env[key]]),
  ) as ControlledFillEnv;
}

export function restoreControlledFillEnv(snapshot: ControlledFillEnv): void {
  for (const key of CONTROLLED_FILL_ENV_KEYS) {
    const original = snapshot[key];
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
  resetConfigCache();
}

export function applyControlledFillEnv(
  values: Partial<Record<ControlledFillEnvKey, string>>,
): void {
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
  resetConfigCache();
}

/** Fail-closed defaults for inspection / Phase 4. */
export function applySafeFillEnv(): void {
  // Ambient shell values for the wider gate set must not leak either;
  // deleting them falls back to each flag's fail-closed default.
  for (const key of CONTROLLED_FILL_ENV_KEYS) {
    delete process.env[key];
  }
  applyControlledFillEnv({
    FORM_FILL_ENABLED: "false",
    DRY_RUN: "true",
    SUBMIT_ENABLED: "false",
  });
}

/** Fixture-execute defaults for Phase 5 fill tests. SUBMIT stays off. */
export function applyFixtureFillEnv(): void {
  // Same ambient-leak rule as applySafeFillEnv: the operator's standing
  // .env (ESSAY_AUTOFILL_ENABLED etc.) must not reach fixture fills —
  // live 2026-08-29 the essay LLM answered a fixture textarea and broke
  // the "no textarea approved" invariant. Tests that exercise a gated
  // layer enable its flag explicitly via applyControlledFillEnv.
  for (const key of CONTROLLED_FILL_ENV_KEYS) {
    delete process.env[key];
  }
  applyControlledFillEnv({
    FORM_FILL_ENABLED: "true",
    DRY_RUN: "false",
    SUBMIT_ENABLED: "false",
  });
}

/**
 * Registers beforeEach/afterEach so ambient shell env cannot leak into assertions.
 * Call once at the top of a describe block.
 *
 * Does not redirect PRIVATE_DIR — answer aliases and the public profile live
 * there, and inspection/fill tests need them. Tests that must not see the
 * operator's encrypted sensitive profile mock tryLoadSensitiveProfile
 * (see lever-fill / lever-adapter).
 */
export function useIsolatedFillEnv(
  mode: "safe" | "fixture_fill" = "safe",
): void {
  let original: ControlledFillEnv;

  beforeEach(() => {
    original = snapshotControlledFillEnv();
    if (mode === "safe") applySafeFillEnv();
    else applyFixtureFillEnv();
  });

  afterEach(() => {
    restoreControlledFillEnv(original);
  });
}
