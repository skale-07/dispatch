# House rules

Mirror of `.cursor/rules/house-rules.mdc` — keep both files identical when editing.

## Safety invariants (never negotiable)

- Every mutation capability is behind a fail-closed env flag (see `.env.example`):
  `FORM_FILL_ENABLED`, `SUBMIT_ENABLED`, `DRY_RUN`, `OUTLOOK_DRAFTS_ENABLED`, `GMAIL_DRAFTS_ENABLED`,
  `EMAIL_GENERATION_ENABLED`, `AGENT_AUTHORING_ENABLED`, `AGENT_FALLBACK_ENABLED`,
  `NATIVE_AUTOFILL_ENABLED`, `JOBRIGHT_AUTOFILL_ENABLED`, `JOBRIGHT_MARK_APPLIED_ENABLED`,
  `MATERIALS_DOWNLOAD_ENABLED`,
  `LINKEDIN_ENRICHMENT_ENABLED`, `NAVIGATION_ENABLED`, `GMAIL_VERIFICATION_ENABLED`,
  `SCREENER_LLM_MATCH_ENABLED`, `SCREENER_PREDICT_LLM_ENABLED`, `ESSAY_DRAFT_ENABLED`,
  `ESSAY_AUTOFILL_ENABLED`,
  `ARTIFACT_AUTOPUSH_ENABLED`, `CDP_AUTOLAUNCH_ENABLED`,
  `OUTLOOK_VERIFICATION_ENABLED`, `ATS_DISCOVERY_ENABLED`, `AUTOMATION_ENABLED`,
  `SUPABASE_SYNC_ENABLED`, `CONSOLE_HOSTED_MODE_ENABLED`,
  `TRIAGE_LLM_ENABLED`, `TRIAGE_ACT_ENABLED`, `NAV_LLM_ASSIST_ENABLED`, `JEV_ENABLED`,
  `TENANT_ENGINE_ENABLED`, `REMOTE_BROWSER_ENABLED`,
  `BROWSER_USE_ENABLED`, `BROWSER_USE_AGENT_ENABLED`, `SITEMAP_CRAWL_ENABLED`.
  Flags are enabled in the operator's `.env` (copy `.env.example`) for a
  guarded run — never hardcoded, never defaulted on, never enabled inside
  tests. The process loads that file as the source of truth; do not require
  per-shell `$env:` exports.
- Never write Outlook send-style APIs. `scripts/check-forbidden.ts` bans the identifiers
  (source list: `src/outlook/sendGuards.ts`); do not extend its allowlist to make code compile.
- Never weaken `assertExecutableApprovedEntry` or the submit gating (submit requires an
  approved plan entry + `SUBMIT_ENABLED` + explicit operator confirmation).
- Form values come only from the approved plan. Two paths may put generated/stored text
  into a field, both operator opt-in and both fail-closed:
  - Demographic (EEO/self-ID) fields fill ONLY from the candidate's OWN encrypted
    sensitive profile: the operator's local `sensitive-profile.enc`, or — for a
    hosted user — their opt-in `user_sensitive_profiles` row (RPC-only, per-field
    "prefer not to answer", decision 2026-09-11 reversing 2026-09-01) re-encrypted
    into that tenant's workspace. Never on the profile row, never aggregated.
    Nothing is ever inferred or defaulted; no value on file ⇒ skipped.
  - Essays: generated from `private/candidate/about-me.md` and filled when
    `ESSAY_AUTOFILL_ENABLED` or `SCREENER_PREDICT_LLM_ENABLED` is on (operator
    directive 2026-08-15). Requires that file and an LLM key. Output must
    pass `validateDraft`. Recorded on the plan entry. Context missing, no
    key, or draft rejected ⇒ skip with the real reason. `ESSAY_DRAFT_ENABLED`
    still writes a review suggestion when autofill did not fill.
  Screener answers may be placed onto a page's option list by the model
  (`SCREENER_LLM_MATCH_ENABLED`), but only by CHOOSING from that page's own options,
  validated verbatim. `SCREENER_PREDICT_LLM_ENABLED` may fill a previously-unmapped
  screener at plan time when `validatePrediction` passes: option answers must match
  the page verbatim (or the form's own Other); free-text the model returns is
  filled and remembered as a custom bank entry so a later verbatim question is
  deterministic. Demographic / EEO / pronoun fields never take this path.
- `chromium.launch` is allowed only in session infrastructure
  (`src/auth/serviceSession.ts`, `src/auth/loginFlow.ts`, `src/browser/fixtureSession.ts`).
  Everything else enters the browser through those seams.
- Never commit `private/`, `.env*` (except `.env.example`), `.history/`, real resumes/PDFs,
  or stored browser state. The pre-commit hook enforces this — install it once with
  `npm run hooks:install` and never bypass with `--no-verify` on a true positive.

## Verify gate (run before every commit)

```
npm run typecheck && npm run test:gate -- <the paths you are committing> && npm run check:forbidden && npm run check:secrets
```

All four must pass. The suite is two vitest projects (`scripts/testSplit.ts`,
membership derived from what each test references, drift-tested): `fast` —
pure tests — always runs; `heavy` — anything driving a real Chromium, the
CDP port, a spawned process, or an engine loop end to end; ~10 min, must run
SOLO (never alongside a live headed run: the overlap fakes 8–13 timeouts and
the CDP probes touch the loop's Chrome) — runs only when a committed path can
reach the engine: anything outside `frontend/`, `docs/`, `supabase/`,
`design/`, `site/`, `deploy/`, `src/cloud/`, root markdown and fast tests, or
a heavy test itself, `tests/helpers|fixtures`, or the tool config. Force it
with `--heavy always` (nightly, release, any engine-core change you are unsure
about); `npm run test` is still the whole suite. Tests must not require live
network or enabled flags (`tests/helpers/fillEnvIsolation.ts` guards
fill-related env).

## Validation ladder

Every "it works" claim states its level — `UNIT_CONFIRMED`, `FIXTURE_CONFIRMED`,
`LIVE_READ_ONLY_CONFIRMED`, `LIVE_MUTATION_CONFIRMED`, or `UNVERIFIED`
(see `docs/validation-levels.md`). A lower level never promotes a capability.
An agent's self-report (including a healer's) carries no level until independently
verified by a deterministic read-back. Demote claims on counter-evidence.

## Working protocol

- One milestone = one commit; the message says what changed and why.
- Author ≠ verifier: nontrivial diffs get a review pass (fresh eyes or `/code-review`)
  before merge.
- SQLite (`data/`) is the source of truth for application state; state transitions go
  through the state machine (`docs/state-machine.md`), never ad-hoc status writes.
- Selectors live in versioned registries, not inline in flow code.
- `docs/operator-guide.md` is the operator contract — update it when CLI behavior changes.
- `docs/knowledge-graph/` is the agent map of the codebase (graph.json + README).
  It is VALIDATED by `tests/unit/knowledge-graph.test.ts` — adding a subsystem,
  renaming a listed export, or adding a flag fails the gate until the graph is updated.
- Attempt caps on every retry loop; no unbounded polling or healing loops.
- `docs/jobright-sitemap/` is the verified map of the logged-in jobright.ai app (routes, controls with
  click policy, stable selectors, pitfalls, what the engine already does per page). Answer JobRight
  page-structure questions from it (`/jobright-page <route>`) before any live read; `npm run sitemap:drift`
  compares it with the selector registry.

# Frontend aesthetics

Avoid generic AI aesthetics. Make creative, distinctive choices.

## Typography
- Never use Inter, Roboto, Open Sans, Lato, Arial, or system fonts.
- Body: Bricolage Grotesque. Display: Fraunces. Mono: JetBrains Mono.
- Use weight extremes: 200 vs 800, not 400 vs 600.
- Size jumps of 3x+, not 1.5x.

## Color & theme
- Commit to a single dominant color with one sharp accent.
- All colors live in CSS variables in `app/globals.css`.
- Forbidden: purple-to-blue gradients on white backgrounds.

## Backgrounds
- Layered CSS gradients or geometric patterns over solid colors.
- Hero sections must have atmospheric depth.

## Motion
- CSS-only for non-React. Motion (formerly Framer Motion) for React.
- One well-orchestrated page-load reveal beats scattered micro-interactions.

## Components
- Always use shadcn/ui primitives where they exist (Button, Card, Dialog, Form).
- Never hand-roll a component that exists in the shadcn registry.
- Tailwind classes only. No inline styles. No CSS modules.

Repo mapping: this app is Vite, not Next — the CSS-variable home is
`frontend/src/styles/tokens.css` (mirrored in `design/tokens.json`,
drift-tested by `tests/unit/design-tokens.test.ts`). Where `DESIGN.md`
still says Inter / system fonts, this section wins; update `DESIGN.md`
in the same PR that changes the fonts.
