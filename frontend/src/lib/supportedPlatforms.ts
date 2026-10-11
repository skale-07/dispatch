/**
 * The job sites this release applies on (v1 scope, operator 2026-10-10).
 * Mirrors the engine's DESKTOP_ATS_ALLOWLIST (src/ats/shared/atsAllowlist.ts);
 * tests/unit/v1-platform-scope.test.ts fails if the two drift.
 */
export const SUPPORTED_PLATFORMS = ["Greenhouse", "Lever", "Ashby", "Workday"] as const;

export const SUPPORTED_PLATFORMS_SENTENCE = "Greenhouse, Lever, Ashby and Workday";
