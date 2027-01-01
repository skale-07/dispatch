# Product vision & technical direction — jobright-application-agent + tSearch

Mirror of `docs/product-vision-and-direction.md` in `skale-07/tSearch` — keep
both files identical when editing. This is a **living document**,
refreshed by a scheduled review. It is not a proof log or a phase-status doc
(those already exist per-repo — see the "Deeper detail" links below) — it
exists so both projects' vision, architecture, and direction stay legible
from one place, and so risks that only show up when you look at *both* repos
together (shared lineage, shared operator, shared data-handling posture)
don't get missed.

| Field | Value |
| --- | --- |
| Last reviewed | 2027-01-01 |
| Reviewed by | Scheduled agent review (automated) |
| Repos covered | `skale-07/jobright-application-agent` (**PUBLIC — discovered 2026-12-15**; every earlier review recorded it private, see the new Critical row in §4; renamed on GitHub to `skale-07/dispatch`, old name redirects for git — noticed 2026-11-11; by 2026-11-21 the GitHub *search* API accepts only the new name; by 2026-12-01 REST calls under the old name also fail through proxied sessions (intermittent — the 2026-12-29 run's proxy served old-name REST again) — attach/reference `skale-07/dispatch` for API access when the old name 403s, git clone/fetch via the old name still redirects), `skale-07/tSearch` (**public**) |

---

## 1. jobright-application-agent

### 1.1 Vision

A **local, deterministic, operator-controlled** Playwright agent that automates
the mechanical parts of *your own* job-application workflow — JobRight.ai
discovery → employer ATS form fill → gated submit → outreach → Outlook
drafts — while keeping every judgment call (essays, demographics, uncertain
submissions) with a human. It is explicitly **not** trying to be a general
autonomous browser agent. The product bet is that determinism + fail-closed
gating + an honest validation ladder beats an LLM-driven agent for a task
where a wrong click (an accidental real submission, a leaked credential, an
invented EEO answer) is expensive and hard to undo.

> **Update 2026-11-03.** The scope above is the original vision. Since August the
> repo has grown a hosted/multi-tenant layer ("Dispatch": Supabase auth + DB,
> `frontend/`, tenant engine, Browserbase remote-browser spike, AWS control plane)
> and then, on 2026-09-23, an operator decision moved the engine into a **desktop
> app running on the user's own machine/Chrome** (AWS keeps only the LLM-metering
> proxy, static dashboard, update bucket; Azure and remote browsers dropped —
> `docs/roadmap/launch-checklist-2026-09-14.md`). Workday native autofill, screener
> banks, and opt-in essay/demographic fill (own encrypted profile only) now exist
> behind flags; see the repo `CLAUDE.md` (~35 fail-closed flags). The bullets in
> §1.2 that say "Greenhouse only" and "essays/demographics architecturally
> incapable of auto-fill" are **superseded** — essays fill when
> `ESSAY_AUTOFILL_ENABLED`/`SCREENER_PREDICT_LLM_ENABLED` is on, demographics only
> from the candidate's own encrypted sensitive profile.

### 1.2 Core technical details

- **Stack:** TypeScript / Node 20 / Playwright / better-sqlite3 / Zod / OpenAI (one narrow call site only — August; now also LLM screener/essay/triage call sites, each flag-gated). Frontend: Vite + shadcn.
- **Source of truth:** SQLite (`data/app.sqlite`) — queue state, transitions, leases, idempotency, review items. `state.json` is a read-only export, never a write target.
- **State machine:** `DISCOVERED → ELIGIBILITY_CHECK → QUEUED → inspect → fill → READY_TO_SUBMIT → SUBMITTING → SUBMITTED/SUBMISSION_VERIFICATION_FAILED → contacts/outreach → COMPLETED`, with `FAILED_RETRYABLE`/`FAILED_FINAL` terminals. Every transition is a DB event; uncertain submissions require a human `review:resolve` (three exits only — submitted / requeue / abandon — never automated).
- **Safety architecture:** every mutation capability sits behind a named fail-closed env flag (`FORM_FILL_ENABLED`, `SUBMIT_ENABLED`, `DRY_RUN`, etc. — full list in that repo's `CLAUDE.md`). `chromium.launch` is confined to three session-infra files. `check:forbidden` CI-fails the build if Outlook send APIs appear anywhere. Free-text/essay and demographic fields are architecturally incapable of being auto-filled — they route to `review_items`.
- **Validation ladder:** `UNIT_CONFIRMED → FIXTURE_CONFIRMED → LIVE_READ_ONLY_CONFIRMED → LIVE_MUTATION_CONFIRMED`, with `UNVERIFIED` as the honest default. A capability's self-reported success (including the fill-healer's) carries no level until independently verified. This ladder is the project's main defense against "fixture green" being mistaken for "live green."
- **ATS coverage today:** Greenhouse only (inspect + fill, live-path shipped, submit gated off). Workday/iCIMS/Oracle are detected and skipped. Lever/Ashby deferred. An "inert" Phase 6a agent-authoring sidecar exists to help *write* new adapters offline; it never drives a live page.
- **Lineage:** the session/storage layer was deliberately hardened from tSearch (see §3) — atomic JSON patterns and the lazy-session-open concept were ported and re-verified; tSearch's product logic (scoring, GitHub graph, olympiad data) was explicitly **not** ported.

### 1.3 Technical direction

Current state (2026-11-03): the project is well past "Phase 5.6" in practice — the
apply loop has run live (Workday applications, 125-cycle loops observed, ~600
loop cycles by 2026-09-23) and the latest merged work (PR #70, 2026-10-26) is the
**JobRight site map** (`docs/jobright-sitemap/`, `SITEMAP_CRAWL_ENABLED`, drift
check), human pacing + bot-block cooldown, picker fairness, and email
verification. Direction: desktop-app distribution, tenant-zero soak, launch
checklist. The Phase-5.6 text below is retained for history but
`docs/current-state-and-phase56.md` and `docs/known-limitations.md` have **not**
been updated to match (still say "zero live evidence" / C′ failing).

> **Update 2026-11-27.** Development resumed — the `jobright-sitemap` branch
> carries **40 unmerged commits (author dates 2026-11-06 → 2026-11-26,
> +6,106/−316 over 112 files)**, first observed by this review on 2026-11-27;
> `master` is still at PR #70 (2026-10-26). The work, in the operator's own
> commit style and heavily unit-tested (~2,600 test lines added):
> - **Three worker lanes** (`WORKER_LANE=ats|portal|workday`): parallel loop
>   processes share the SQLite queue with exclusive 30-min `picked_by`/
>   `picked_until` claims, per-lane Chrome profiles/CDP ports and sessions,
>   and page-decided hand-offs between lanes. `UNIT_CONFIRMED`; the
>   multi-process loop itself is `UNVERIFIED` per the operator guide.
> - **Portal account creation** (`src/verification/createAccountProfile.ts`):
>   create-account forms (seen live on SAP SuccessFactors) are completed from
>   the public profile — empty controls only, nothing inferred; a consent box
>   naming terms/privacy is checked, marketing boxes never. Behind
>   `NAVIGATION_ENABLED`.
> - **Emailed-code verification walls**: split-box code widgets detected and
>   filled from Gmail (per-cell typing, paste fallback, used-code wait-past),
>   plus submit-verification recovery (`recoverSubmitVerification.ts` +198).
> - **Oracle HCM form mapping begins** (typeahead commit via Enter, resume
>   upload, phone/school/name controls) — §1.2's "Oracle detected and
>   skipped" is superseded on this branch.
> - Hardening across the fill path: screener age fence (names the age, not
>   the word), self-ID option polarity, sensitive-mapping survival across
>   release, sign-in wall classification, Workday listbox proximity.
> Only one new env var (`WORKER_LANE` — a lane selector, not a mutation
> flag); the fail-closed flag list is unchanged.

> **Update 2026-12-05.** First public distribution. Commit `5f6e262`
> (author date 2026-12-03, on `jobright-sitemap` — the branch is now **41
> commits / +6,293/−329** ahead of `master`) puts a "Download for Windows"
> link on the public waitlist page serving `Dispatch-Setup-0.1.1.exe`
> (96 MB, **unsigned** — the page itself warns that Windows will object)
> from the desktop updater's own feed (`updates.dispatch-co.com/stable`),
> per operator directive 2026-12-03 ("put the desktop exe on the
> dispatch-co site for initial testers"). The installer was built at
> `9789890` — the tip of the still-unreviewed 40-commit batch. Release
> metadata is pinned in one file (`frontend/src/public/desktopRelease.ts`)
> with unit tests tying the page to `package.json`'s version and
> electron-builder's feed URL, so the page cannot name a build that isn't
> on the feed. See the escalated risk row in §4.

> **Update 2026-12-25.** One new operator commit (`df659a92`, author date
> 2026-12-24 — the first non-routine push in either repo since 2026-12-03;
> the branch is now **42 commits / +6,394/−344** ahead of `master`). Two
> changes: the cold-READY livelock guard now counts a gate-refused round as
> "no progress" (previously only deadline stops), and a new
> `congruenceAllowedByBoardRef` lets a board-registry row's own board slug
> pass the employer-URL submit refusal (the slug need not resemble the
> display name — `lever:esrtreit` is Empire State Realty Trust). The commit
> message documents the motive with live evidence: on the nights of
> 2026-12-20..24 the ATS lane burned ~1000 cycles a night re-picking one
> READY_TO_SUBMIT row that a congruence false-positive refused in ten
> seconds each time — i.e. the engine is running live nightly, and the §4
> livelock row recurred in a new form. Still no recorded review on the
> branch; the tester build (0.1.1, built at `9789890`) predates the fix
> (release metadata unchanged).

Original (August) framing — Phase **5.6 — live validation of already-built Phase 0–13 machinery.**
Nothing in 5.6 adds new capability surface; it exists to move already-shipped
code from `FIXTURE_CONFIRMED` to `LIVE_*_CONFIRMED` under an operator's hand.

- **Immediate blocker (workstream C′):** live JobRight feed discovery returns
  `jobs_inspected: 0` against a real session, while the identical parser
  handles the fixture capture fine. This is the single blocking defect for
  the whole product — every application in SQLite today is fixture-derived,
  so there is no live closed loop yet. Leading hypothesis: `storageState()`
  doesn't capture IndexedDB, and Google OAuth session state for JobRight may
  live there (see §5 for a concrete fix).
- **Next after C′:** re-confirm the (code-complete) CAPTCHA false-positive
  fix on a live Greenhouse board, then guarded live fill with submit still
  off.
- **Deliberately not in scope right now:** employer submit going live, essay
  generation, Outlook send (permanently out of scope, not just "not yet"),
  silent multi-ATS expansion, restoring the Phase 6 `autofillCompare` stash,
  or replacing the Greenhouse adapter with an LLM agent as the default path.
- **Longer arc (post-5.6):** Phase 6 constrained-agent fallback — *only* as a
  fill-assist for unsupported ATS (Workday first candidate), gated behind
  `AGENT_FALLBACK_ENABLED`, still passing through the same approved-plan +
  read-back verification gates. Not a replacement for the deterministic
  Greenhouse path, which stays the default.

Deeper detail (in `skale-07/jobright-application-agent`, not this repo):
`docs/architecture.md` · `docs/current-state-and-phase56.md` ·
`docs/known-limitations.md` · `docs/validation-levels.md`

---

## 2. tSearch

### 2.1 Vision

"Unseen talent discovery": find people whose ability shows up in public
artifacts (GitHub repos, technical writing) rather than credentials — starting
from named seeds (olympiad medalists, referrals), expanding outward through
their real collaboration graph (GitHub collaborators/followers, Substack),
scoring on evidence of building + thinking + pedigree, then running LLM
"judges" over their actual public work to produce a defensible, evidence-cited
priority score for a recruiter digest. The stated non-negotiable design
principle (`implementation-prompt.md`) is that every judgment must be
evidence-grounded and that missing evidence maps to `insufficient_public_evidence`,
never to a negative capability judgment — the system is built to avoid
confidently ranking someone down for something it simply couldn't see.

### 2.2 Core technical details

- **Stack:** TypeScript / Node / Playwright (headed, LinkedIn only) / Express + Vite (radial-graph UI) / OpenAI / Resend.
- **Pipeline:** `resolve identity (LinkedIn + website) → expand graph hop-1 (GitHub collaborators/followers, Substack) → optional hop-2 (UI-driven only) → score (final_score heuristic) → persist (candidates.json, profiles/, data/people/) → assess (LLM judges, priority_score) → digest email`.
- **Discovery/Assessment/Presentation separation is load-bearing:** assessment reads only the frozen `output/candidates.json` — it never re-runs LinkedIn discovery or corrects a wrong identity match. `final_score` (discovery) and `priority_score` (assessment) are deliberately never collapsed into one number.
- **Judge system:** rubric-YAML-driven (`rubrics/`), technical + writing judges running in parallel where both apply, then a cross-artifact/synthesis pass. Judges are instructed to coerce (demote/backfill) rather than hard-fail on missing evidence IDs.
- **Safety posture (updated 2026-11-03).** tSearch now has a `CLAUDE.md` (hard boundaries: no PII in git, frozen-input assessment, `--dry-run` default for digests, paced LinkedIn, mock-LLM default), a `LinkedInAuthError` fail-loud on session expiry, and `profiles/`/`backup/` are gitignored. Still no mechanical forbidden-API / pre-commit PII check equivalent to jobright's `check:forbidden` + `check:secrets`.
- **Added since August:** award registry + seed-source refresh, obscurity multiplier / age-relative impressiveness, youth wildcards, experience-distinctiveness judge, LLM tiered recruiter labels, digest sending from the UI (configurable from/to), reviewer feedback loop reordering digests, Supabase migrations, `tsearch-oracle` MCP + generated system brief.

### 2.3 Technical direction

- Digest feedback capture/ranking refinement (Phases 3–4 in
  `email-digest-implementation-context.md`) were "designed but not built" in
  August; per the system brief they now exist (reviewer feedback reorders
  digests, never rewrites `priority_score`). **Not re-verified this run.** Last
  tSearch commit is 2026-08-24 — the repo has been idle ~10 weeks.
- Per `all-agents-wiring-verification.md` (the most recent audit pass), the
  blog/writing/cross-artifact/Cory judge wiring that an earlier self-report
  had claimed as complete is now genuinely wired end-to-end and passes an
  offline 4-candidate smoke test — but the docs are explicit that this has
  **not** been proven safe for a full-size (~39 candidate) live run: GitHub +
  blog rate-limit and OpenAI cost exposure at that scale is untested.
  Phase-D GitHub helpers (PR files/reviews/CODEOWNERS/workflows) remain
  unwired. Priority-v2 scoring and the "Cory" persona calibration are both
  flagged `requires_calibration` — not yet trustworthy as a ranking signal
  on their own.
- Open product question the docs flag as unresolved: whether digest emails
  should surface global top-N candidates or per-seed neighbors, and whether
  Substack-only (no GitHub) candidates should be filtered out of the digest
  at all.

Deeper detail: [`docs/implementation-prompt.md`](./implementation-prompt.md) ·
[`docs/all-agents-wiring-verification.md`](./all-agents-wiring-verification.md) ·
[`docs/email-digest-implementation-context.md`](./email-digest-implementation-context.md)

---

## 3. How the two projects relate

jobright-application-agent is a **hardened descendant** of tSearch's session/
scraping infrastructure, not an unrelated project. That repo's
`docs/tsearch-reuse-map.md` records the original reuse plan: tSearch's
`saveSession.ts` / `linkedinBrowser.ts` concepts (manual storageState login,
lazy session open/validate) and atomic-JSON-store pattern were the seed for
jobright's `ServiceSession` and `src/storage/` layers, explicitly rebuilt
with more hardening (coverage statuses, mid-run auth checks,
traces/screenshots, no committed profile artifacts — a design choice that,
per §4 below, tSearch itself does not currently follow). tSearch's product
logic — olympiad scoring, GitHub graph expansion, the seed-tree UI — was
deliberately **not** ported; the two products solve different problems
(apply vs. discover) and share only the "safely drive a browser session
against a third-party site" substrate.

One document is now stale on this point: jobright's `docs/tsearch-reuse-map.md`
still describes porting `linkedinExtract.ts` into a `packages/linkedin-enrichment`
module "in Phase 10," but jobright's `current-state-and-phase56.md` records
that LinkedIn enrichment was **dropped by decision** for the MVP (JobRight
contact context only). Low-severity, but worth a one-line update to the
reuse map so a future reader doesn't plan around a decision that was already
reversed.

---

## 4. Risk triage

Severity reflects blast radius and reversibility, not effort to fix.

| Severity | Repo | Risk | Why it matters |
| --- | --- | --- | --- |
| **Critical** | jobright | **New 2026-12-15: the repo is PUBLIC with the operator's real PII tracked at `master` tip.** `gh api repos/skale-07/dispatch` returns `visibility: public` (the repo's event feed shows a `PublicEvent` timestamped 2026-07-18, the same second as repo creation — so it may have been public the entire time while every review since 2026-08-07 recorded it "private"; either way it is public **now**). Tracked at tip: ~64,000 files under `artifacts/applications/`, including **3,693 real-size resume PDFs** (one opened and text-extracted: real resume with email, phone, education, experience; the rest of the ~17k PDF paths are 45-byte stubs), **4,835 `page.png` form screenshots** and **1,234 `receipt-attempt-*.png` submission receipts** (re-counted 2027-01-01; receipts at tip are screenshots — no `submission-receipt.json` is tracked, correcting the 2026-12-15 wording), and live form-snapshot HTML embedding ATS session JWTs (the one decoded — UKG issuer — is expired; future snapshots pushed while public may not be). Root cause: `.gitignore` has `artifacts/` **commented out** — committed live-run artifacts are deliberate. No live API keys found at tip (`.env.example` holds placeholders; `service_role` hits are code references). | This is the exact failure the repo's own house rules ban ("never commit real resumes/PDFs") and the exact hardening claim (§3: "no committed profile artifacts") made over tSearch — now inverted: the "hardened descendant" has the larger public PII exposure of the two. It is also the tester-facing product's own trust story. Remediation is an operator decision, same playbook as the tSearch row: (1) **take the repo private immediately** (one click / `gh repo edit --visibility private` — instantly stops new exposure, reversible); (2) decide whether `artifacts/` should ever be tracked (uncomment the ignore, untrack); (3) history purge (`git filter-repo`/BFG) + GitHub support request for cached views **before** ever re-publicizing; (4) run a secret scanner (gitleaks/trufflehog) over full history — this run's scan covered the tip and a 62-commit shallow window only; (5) **new 2027-01-01 — fix `src/security/artifactScan.ts` before any purge** (see the next row): the guard that is supposed to prevent exactly this still returns ok over the current tree, so a purged history gets re-polluted by the next live run. Not done by this routine. |
| **High** | jobright | **New 2027-01-01: the repo's own PII guard is structurally blind to the exposure it exists to prevent.** Replaying the pattern list of `src/security/artifactScan.ts` (what `npm run check:secrets` runs, via `scripts/check-secrets-staged.ts`) over `git ls-tree -r origin/master` yields **0 hits across all 65,383 tracked files** — including every resume PDF and screenshot in the Critical row. Three independent gaps, each verified directly: **(a)** `checkGitignoreContents` asserts the required `artifacts/` ignore entry with a bare `gitignoreText.includes("artifacts/")`, and the only line in `.gitignore` containing that substring is the **commented-out** `# artifacts/` (line 20) — the guard is satisfied by the disabled rule it is meant to catch; **(b)** the forbidden-name pattern is `/resume\.pdf$/i`, but the fill path writes hash-suffixed names (`resume-aeb31421.pdf`), so **none** of the 3,693 real-size resume PDFs match; **(c)** no pattern covers captures at all — 4,835 `page.png` form snapshots and 1,234 `receipt-attempt-*.png` receipts are invisible to it. | This is *why* the Critical row happened silently. The house rules state “never commit `private/`, … real resumes/PDFs … The pre-commit hook enforces this” — the hook is not bypassed, it runs and reports clean, so the operator's evidence of safety is a false negative rather than a missing check. Two consequences: the guard must be fixed **before** the history purge (otherwise the next live run re-commits the same classes), and this is the only Critical/High row on this table that is **not** blocked on an operator decision — it is three narrow, unit-testable code changes (§5). |
| **High** (was Critical) | tSearch | **Partially remediated.** `profiles/` and `backup/` were untracked and gitignored (commit `f5ad384`) and are absent at `main` tip, but **history was not purged**: 349 `rev-list --all` entries covering 345 unique `profiles/`/`backup/` paths remain reachable, and the repo is public. Accounting note (2027-01-01): of those paths only **164 are data-file blobs**; the remainder are directory tree objects, which earlier runs' headline counts (“347 objects”) conflated with files. The exposure is unchanged — 164 scraped-profile files are still clonable — but the number to quote is 164. | Scraped real-person LinkedIn data (names, URLs, photos, education) is still clonable from history. Needs `git filter-repo`/BFG + force-push (and cache-clear/GitHub support request for orphaned commits), or take the repo private. Operator decision required; not done by this routine. |
| **High** | jobright | Docs drift on the core claim: `known-limitations.md` / `current-state-and-phase56.md` still say live discovery returns 0 cards and "no live evidence for anything", while roadmap docs show weeks of live loop runs. Either C′ was resolved without the ladder being updated, or the docs are right and the loop runs on something else. | The repo's central discipline is the validation ladder; stale levels in both directions (under- and over-claiming) undermine it. Reconcile with a `sandbox-retest` pass and update levels. |
| **High** | jobright | READY_TO_SUBMIT livelock (2026-09-23): cold Workday rows re-fill for ~630s against a 300s deadline, are cooldown-exempt, and outrank everything, starving the queue. Picker-side fix landed, **live read-back pending** per the doc. **Recurred 2026-12-20..24 in a gate-refusal variant:** the guard only counted deadline stops, so a row that a submit gate refused in ten seconds (a congruence false-positive on a board-slug row) kept its cooldown exemption and was re-picked ~1000×/night for five nights. Fixed on the branch 2026-12-24 (`df659a92`: guard extended to gate-refused rounds + board-slug allowance) — the fix is itself unreviewed and its live read-back is pending. | Burns browser time and essay LLM spend with zero submits; has now recurred live in a second form, which argues the guard needs a regression test enumerating every no-progress stop class, not per-incident patches. |
| **Medium** | jobright | Scope/architecture pivot (hosted engine → desktop app, 2026-09-23) leaves hosted-era code and docs (tenant engine, Browserbase, Azure) partly superseded; tenant-zero soak and Browserbase spike remain `UNVERIFIED`. | Dead-weight surface behind flags, and a launch checklist that mixes superseded and current steps. Mark/retire superseded milestones. |
| **Medium** | jobright | **New 2026-11-27:** portal account creation auto-checks consent boxes that name terms/privacy (`createAccountProfile.ts`). Scoped (empty controls only, marketing never, behind `NAVIGATION_ENABLED`), but it automates a legal consent act and creates durable accounts holding candidate PII on third-party portals. | Accepting ToS is the one click that binds the candidate contractually; a mis-matched checkbox label (regex `CONSENT_RE` includes the broad words "agree/acknowledge") could tick something that isn't a pure ToS box. Worth a read-back log of exactly which box was checked, per application. |
| **High** (was Medium) | jobright | **Escalated 2026-12-05:** the unmerged `jobright-sitemap` batch (first flagged 2026-11-27; now 42 commits, +6,394/−344, `master` two months stale) still has no recorded review — and it now **ships**: `Dispatch-Setup-0.1.1.exe`, built at the batch tip `9789890`, is publicly downloadable from the waitlist page for initial testers (operator directive 2026-12-03). Worker-lane claims (`picked_by`/`picked_until`) remain unfenced (see §5 amendment). The batch keeps absorbing safety-relevant changes without review: the 2026-12-24 commit (`df659a92`) **relaxes the employer-URL submit refusal** (board-slug allowance — scoped to the exact registry slug and consistent with how the employer-URL audit already treats board rows, but it is a submit-gate change with no second pair of eyes). | Blast radius moved from "the operator's own machine" to "outside testers' machines and their real job applications": testers run engine code whose multi-lane loop is `UNVERIFIED` and which never got the house-rule "author ≠ verifier" review pass. The installer is also unsigned, so the very first-run experience trains testers to click through Windows SmartScreen warnings — a habit that cuts against the product's own safety story (see §5 code-signing amendment). **Config-confirmed 2026-12-13:** the branch's `desktop/electron-builder.yml` has no signing configuration at all, on electron-builder 26.15.3 — on this version line update signature verification only runs when the installed app embeds a `publisherName` from a signing certificate, so the tester build's auto-update from the self-hosted feed applies updates with **no signature check** (no longer an inference; see §5). |
| **Medium** | jobright | Vision doc "never auto-fill essays/demographics" is no longer true (opt-in, flag-gated). Safety rests on flags + `validateDraft` + own-encrypted-profile rule rather than architectural impossibility. | Acceptable by operator directive, but it is a weaker guarantee than August's framing; ensure tests keep flags off and the sensitive-profile path stays tenant-isolated. |
| **Medium** | tSearch | Ownership-share denominator bias (`assessment-rubric-architecture-audit.md`) — no evidence of a fix since August (no assessment commits after 2026-08-24; the system brief says ownership share is now omitted when no unfiltered sample exists, which mitigates but is not verified). | Silent scoring-correctness risk in `priority_score`. |
| **Medium** | tSearch | LinkedIn audit items: zero LinkedIn tests, no trace/screenshot on scrape failure, country not used to reject homonyms. Mid-run auth detection now exists (`LinkedInAuthError`). | Wrong-person matches and hard-to-diagnose live failures. |
| **Low** | jobright | CAPTCHA false-positive fix and live Greenhouse fill still not marked live-confirmed in docs. | Ladder discipline. |
| **Low** | tSearch | Open product questions (global vs per-seed top-N, Substack-only filtering) and Phase-D GitHub helpers remain unresolved; repo idle since 2026-08-24. | Drift risk; confirm whether tSearch is paused or active. |
| **Low** | both | `docs/tsearch-reuse-map.md` in jobright still describes a dropped LinkedIn-enrichment port. Mirror-sync of *this* doc is fragile: the jobright copy silently sat at the 2026-08-07 revision while every refresh since 2026-11-03 landed only in tSearch (caught and re-synced 2026-11-13). The review routine must diff both copies each run. | Doc drift; a stale mirror misinforms whichever repo a reader starts from. |

---

## 5. Amendments worth considering (external scan)

**jobright-application-agent**

- **`storageState({ indexedDB: true })`** (Playwright ≥1.51) — directly targets
  the live-discovery blocker in §1.3/§4: Google OAuth session state for
  JobRight plausibly lives in IndexedDB, which default `storageState()`
  silently drops. Worth trying before deeper SPA-hydration-timing debugging.
  https://playwright.dev/docs/auth
- **Stagehand** (`browserbase/stagehand`) — a pattern more than a dependency
  recommendation: mixes deterministic Playwright code with narrow, *cached*
  LLM calls for one step (e.g. "find the equivalent field on this Workday
  form"), replaying deterministically once resolved instead of calling an
  LLM on every run. Closer architectural fit for the planned Phase 6
  constrained-fallback than a full autonomous agent. https://github.com/browserbase/stagehand
  *Caution noted 2026-11-13:* Stagehand v3 has an open issue that
  storage-state persistence is broken (`userDataDir` ignored, `storageState()`
  missing — browserbase/stagehand#1250); if the pattern is ever trialed, verify
  session persistence first.
- **Playwright 1.65 — official release notes reviewed 2026-11-17, correcting
  the 2026-11-13 third-party claim:** Node 20 is not dropped outright; Playwright
  "no longer tests on Node.js 20" and lists Node 22/24/26 as system requirements.
  There is no "Breaking changes" section; a "Notable Changes ⚠️" list includes
  behavior changes (class-field initializers reading constructor parameter
  properties now fail, proxy credentials no longer sent to websites, cookie
  matching now follows RFC 6265). v1.65.1 patch shipped 2026-11-13. The
  practical guidance stands: jobright is Node 20 (now untested upstream), so
  pin Playwright below 1.65 until a Node 22+ bump is planned, and review the
  notable-changes list at that time; the 2026-11-11 caution about 1.64's
  behavior-changing updates still applies to both repos.
  **1.66.0 went stable 2026-12-10** (official release notes reviewed
  2026-12-11): npm `engines` still says `node >=20`, but the untested-on-20
  status from 1.65 is unchanged, so the pin-below-1.65 guidance holds.
  Behavior changes to review before any future bump: `locator.waitForFunction()`
  now awaits promises from its predicate (rejected promises fail the call);
  aria snapshots add `[required]` and `<option>`/`<optgroup>` names prefer the
  `label` attribute (snapshot expectations may need updates); cookies added
  with a `url` take the RFC 6265 default path without a trailing slash
  (`/api/login` → path `/api`, not `/api/`). Features worth noting for a
  post-bump world: `locateOnlyVisible` (visible-only locator resolution —
  relevant to jobright's fill path, which fights hidden duplicate controls),
  error-message-conditioned `retries`, and `connectOverCDP()` accepting
  `extension://` / `remote-debugging://` URLs plus `allowedHosts` (relevant
  to the desktop app's CDP seam).
- **Lease fencing tokens for worker lanes** (pattern, not a dependency —
  noted 2026-11-27, directly applicable to the new `picked_by`/`picked_until`
  claims): give each claim a random token and require every later queue write
  to match it (`WHERE id = ? AND picked_token = ?`), treating zero affected
  rows as a lost lease; optionally heartbeat-renew long fills instead of
  sizing one 30-min timeout for both one-page Greenhouse forms and 600s
  Workday walks. Closes the race where a stalled lane finishes after its
  claim expired and overwrites the reclaiming lane's state — at-least-once
  pickup is fine only if the row writes are fenced. (General guidance:
  https://webdock.io/en/docs/how-guides/programming-guides/handling-worker-crashes-with-heartbeat-based-leases)
  Second reference (noted 2026-12-25): OneUptime, "Stop Overlapping Cloud
  Jobs with Leases and Fencing Tokens" (2026-11-20) — the fence must be
  enforced by the destination write itself, in the same transaction as the
  protected write; a lease check followed by a separate write leaves the
  gap open. Renewed relevance after `df659a92`: the livelock guard's
  stamp/skip queue writes are exactly the class of writes a fencing token
  should cover once multiple lanes run.
  https://oneuptime.com/blog/post/2026-11-20-stop-overlapping-cloud-jobs-leases-fencing-tokens/view
- **Windows code signing for the tester build** (noted 2026-12-05, directly
  applicable now that the unsigned `Dispatch-Setup-0.1.1.exe` is publicly
  downloadable): Microsoft's Azure Trusted Signing (being renamed Artifact
  Signing) is the cheap managed route but enrolls *individuals* only in the
  US/Canada, and Microsoft's own docs say signing does **not** grant instant
  SmartScreen trust — reputation accrues per file-hash over weeks (Electron's
  docs claim it "gets rid of" warnings; trust Microsoft's version). SignPath
  Foundation's free signing is OSS-only, so it doesn't fit a private product;
  the fallback is an OV certificate. Signing won't silence the first-run
  warning immediately, but it gives testers a stable publisher identity to
  verify instead of normalizing click-through of unsigned-binary warnings,
  and electron-builder supports both routes natively. Two additions
  (2026-12-09): EV certificates no longer bypass SmartScreen (Microsoft now
  treats EV and OV the same), so an EV cert is not a shortcut; and signing
  matters beyond first-run UX — electron-builder's updater
  signature-verifies downloaded updates against the installed app's
  publisher only when the app is signed, so an unsigned build auto-updating
  from the self-hosted `updates.dispatch-co.com` feed applies updates with
  no signature check at all (verify against electron-updater source before
  relying on the exact behavior, but the supply-chain exposure of an
  unsigned self-hosted update loop is real either way).
  **Config-read confirmation (2026-12-13), resolving the "verify first" caveat
  above:** the branch's `desktop/electron-builder.yml` contains no signing
  configuration and no `win.verifyUpdateCodeSignature` key, pins
  electron-builder 26.15.3 + electron-updater 6.8.9, and publishes to a
  generic feed (`updates.dispatch-co.com/stable`). On this version line,
  update signature verification runs only when the installed app carries a
  `publisherName` derived from a signing certificate at build time — the
  unsigned build has none, so its auto-update path verifies nothing.
  electron-builder's current (v27+) security docs describe a fail-closed
  guard that refuses to build an auto-updating unsigned app without an
  explicit opt-out; 26.15.3 predates that guard, so nothing in the current
  build flags the gap. Precedent that this exact channel gets attacked:
  the 2020 Doyensec electron-updater signature-bypass RCE
  (blog.doyensec.com/2020/02/24/electron-updater-update-signature-bypass.html)
  and CVE-2024-39698. Practical order of operations: sign the build (which
  both restores update verification and gives testers a publisher identity),
  or at minimum treat the update feed's integrity (bucket/CDN write access,
  TLS) as part of the product's trusted computing base and say so in the
  launch checklist.
  https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options
  Design reference for whenever signing lands (noted 2026-12-17): Doyensec,
  "Building a Secure Electron Auto-Updater" (2026-02-16) — beyond
  CVE-2024-39698, documents a verify/apply race (TOCTOU): if signature
  verification and installation read the update file separately, swapping
  the file between the two steps defeats even a signed pipeline, so
  verification and apply must bind to the same bytes/file descriptor.
  https://blog.doyensec.com/2026/02/16/electron-safe-updater.html
  Two 2026 CVEs in this exact stack (noted 2026-12-19; attribution
  corrected 2026-12-23) confirm the updater is an actively attacked
  surface: CVE-2026-54673 — `builder-util-runtime` (electron-updater's
  transport dependency) keeps credential headers across redirects when the
  header key has mixed casing; fix referenced in electron-builder 26.15.0,
  which the branch's 26.15.3 is past (the 2026-12-19 note's "fixed in
  electron-updater 9.7.0" named a version that doesn't exist — latest
  electron-updater is 6.8.11 vs the branch's pinned 6.8.9), though
  exposure requires a token-authenticated feed, which the generic
  `updates.dispatch-co.com` feed is not — and CVE-2026-54672 —
  AppImage launch-wrapper code execution in app-builder-lib, fixed in
  electron-builder 26.15.0; the branch's 26.15.3 is past it and the tester
  build is Windows NSIS, so not exposed. Neither changes a severity today,
  but both argue for tracking the updater dependency line actively once
  outside testers depend on it.
  Platform transition note (2026-12-29): Microsoft's next-generation
  code-signing rollout (support.microsoft.com/help/5125813 — the Windows
  Production PCA 2011 root expired 2026-10-19; Windows is moving to
  RSA-3072/SHA-384 signing by end of 2026, and Microsoft warns that apps
  hard-coding expected signing configurations may break during the
  transition) means any signing setup adopted for Dispatch should be
  current-generation from the start — Azure Artifact Signing already is;
  a legacy OV certificate chain may need re-issuing under the new roots.
  Timeliness check (2027-01-01): the RSA-3072/SHA-384 step was targeted for
  *end of 2026*, which is now past, and Microsoft's published plan moves
  Windows Production signing to **post-quantum** signing during 2027. Its
  developer guidance is explicitly not to hard-code an algorithm pair
  (SHA-256 + RSA-2048) or pin certificates, and to test against the
  replacement hierarchy and SHA-384 signatures ahead of time — so whatever
  route Dispatch adopts should be picked on that basis rather than on
  today's defaults. Microsoft has not published confirmation that the 2026
  step completed on schedule; treat the dates as plan, not fact.
- **Fix the artifact guard's three blind spots** (noted 2027-01-01 — a code
  change, not a dependency; the concrete close for the new High row in §4, and
  the cheapest safety win currently on the table):
  1. Parse `.gitignore` into real rules before asserting `REQUIRED_GITIGNORE_ENTRIES`
     — split on newlines, trim, drop `#` comments and blanks, then compare
     whole lines. Today a commented-out rule satisfies a raw `includes()`.
  2. Match the resume names the code actually writes. The narrow fix is a
     pattern like `/(^|\/)resume[-_][0-9a-f]{6,}\.pdf$/i`; the robust fix is to
     deny `/\.pdf$/i` outright and keep the synthetic Greenhouse fixture as the
     sole allowlist entry — the repo has exactly one legitimate committed PDF,
     so a deny-all rule costs nothing and survives the next naming change.
  3. Cover the capture formats the live run emits (`page.png`,
     `receipt-attempt-*.png`, form-snapshot `.html`). Better still, invert the
     rule for `artifacts/`: deny the whole subtree and allowlist by exception,
     so a new artifact kind is closed by default instead of open by default.
  Each is independently unit-testable, and a regression test should assert the
  guard *fails* on a tree resembling today's `master` tip — a guard that has
  never been tested against a known-bad tree is the reason this went unnoticed.
  External scan found nothing adoptable off the shelf for this class: gitleaks,
  trufflehog, Private AI's pre-commit hook and git-shield all scan staged
  *text*, and are blind to PDFs and PNGs by construction, so a path/extension
  rule in the repo's own guard is the only thing that would have caught it.
- **History-hygiene tooling for the PII exposures** (noted 2026-12-15, applies
  to both repos' Critical/High PII rows): `gitleaks` or `trufflehog` for a
  full-history secret audit (this run's scan was tip + shallow window only);
  `git-filter-repo` (maintained successor to BFG) for the purge;
  GitHub's "Removing sensitive data" doc is explicit that a force-push alone
  leaves objects reachable via cached views/forks until Support garbage-collects
  them — the same reason the tSearch purge row has stayed open since August.
  https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository
- **browser-use** — the concrete, widely-adopted library already named in
  that repo's own `browser-use-evaluation.md` as the Phase 6 candidate;
  external validation that it's a reasonable choice *scoped strictly to
  fill-assist*, with its output still required to pass through the existing
  approved-plan + `SUBMIT_ENABLED` + read-back-verify gates.

**tSearch**

- **Autorubric** (arXiv; now also an installable Python library, PyPI
  `autorubric` v1.0.0, 100+ providers via LiteLLM, few-shot calibration with
  verdict-balanced sampling and multi-judge ensembles — noted 2026-11-11, which
  turns this from "paper to read" into "dependency to trial" for the
  `requires_calibration` judges) — formalizes rubric-based LLM-judge design
  using psychometric/education-testing principles (decomposing criteria to
  avoid halo effects, per-criterion reliability measurement). Directly
  applicable to hardening the existing rubric YAML system and to actually
  measuring which judge dimensions are noisy, rather than assuming the
  rubric is well-calibrated. https://arxiv.org/html/2603.00077v2
- **Prometheus 2 / GLIDER** — open-source judge models purpose-trained for
  rubric-conditioned evaluation; GLIDER adds span-level explainability
  (which part of a repo or post triggered a score), which would let the
  recruiter digest show *why* a candidate scored well, not just the number.
- **Microsoft LLM-RUBRIC** (ACL 2024, code at github.com/microsoft/llm-rubric —
  noted 2026-11-13) — a learned calibration network that maps an LLM judge's
  per-criterion ratings onto a human judge's score distribution. Unlike
  Autorubric/SAJA (prompting/ensemble-side), it is a trained post-hoc
  corrector; a concrete, code-available option for the `requires_calibration`
  priority-v2 and Cory judges once any human-labeled calibration set exists.
  Practitioner sizing reference for building that set (MLflow judge-calibration
  guide, noted 2026-11-15): 50–200 human-labeled examples per rubric, hold-out
  set kept separate from the tuning set, re-calibrate whenever the judge model,
  prompt, or task changes. https://mlflow.org/articles/llm-judge-calibration/
- **juryrig** (PyPI, noted 2026-12-05) — a small "audit your LLM judges
  before you trust them" package: Brier score, reliability tables, and
  expected calibration error against human labels. The lightest-weight
  concrete option yet for *measuring* the `requires_calibration` judges once
  any labeled set exists, complementing Autorubric (prompting-side) and
  LLM-RUBRIC (trained corrector). Method reference for the multi-rubric
  case: cross-query IRT calibration of LLM judgments (arXiv 2609.35739).
  Related (noted 2026-12-17): `eval-ai-library` — a judge-calibration
  workflow that starts from just 10–30 expert-labeled pass/fail cases,
  measures judge agreement against them, diagnoses disagreements, and
  proposes candidate judge configurations for human sign-off; an even
  lighter on-ramp than the MLflow 50–200 sizing for a first calibration
  pass over the `requires_calibration` judges.
- **GitHub-graph-first identity resolution** (pattern: `theArjun/github-social-graph`,
  GitHub GraphQL API over followers/stargazers/forks + NetworkX for
  community detection) — a ToS-compliant complement that could shift weight
  away from LinkedIn scraping as the primary signal. Worth noting: Proxycurl,
  a major LinkedIn-data API provider, was sued by LinkedIn and shut down in
  July 2025 — concrete, recent evidence that the ban/legal risk this repo's
  own README already flags under "LinkedIn caveats" is real and escalating,
  which strengthens the case for treating LinkedIn as a low-volume
  confirmation step rather than the primary discovery mechanism.

---

## Changelog

- **2026-08-07** — Initial creation. Full read of both repos' docs trees,
  git history, and current GitHub issue/PR state (both repos: zero open
  issues, zero open PRs at time of review). Verified the critical PII/public-repo
  finding directly (`git ls-files`, file content, repo visibility) rather
  than relying solely on subagent report.
- **2026-11-03** — Refresh. Open issues/PRs: zero in both repos. jobright:
  62 commits since August (hosted "Dispatch" layer → desktop-app pivot,
  site map, Workday native autofill, livelock fix); tSearch: 20+ commits, all
  by 2026-08-24, then idle. PII risk downgraded Critical → High (untracked,
  history not purged — verified `git rev-list --all`, 349 objects). §5
  external scan was **not re-run** this refresh (amendments carried over from
  August); rescan next run, particularly Playwright `indexedDB` storageState
  relevance now that C′ status is unclear. §1 text was amended with a dated
  update block rather than rewritten.
- **2026-11-05** — No-change check. Zero open issues/PRs in both repos; no new
  commits on tSearch `main` (last 2026-08-24) or jobright `master` (last
  2026-10-26) since the 2026-11-03 refresh. Risk table unchanged (PII history
  purge still pending — High). External scan refreshed: added RULERS (frozen,
  evidence-anchored rubric judge; arXiv 2601.08654) as a calibration approach for
  tSearch's `requires_calibration` judges, and re-confirmed Playwright
  `storageState({ indexedDB: true })` (v1.51+) as a fallback if jobright live
  auth regresses.
- **2026-11-07** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787 (2026-10-26).
  Risk table and amendments unchanged from 2026-11-05 (PII history purge still
  pending — High).
- **2026-11-09** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787 (2026-10-26).
  Risk table and amendments unchanged (PII history purge still pending — High;
  `profiles/`/`backup/` remain absent at `main` tip). No new risks surfaced.
- **2026-11-11** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787 (2026-10-26).
  PII finding re-verified directly: 349 `profiles/`/`backup/` objects still
  reachable in public history, 0 tracked at tip — High, purge still pending.
  Risk table otherwise unchanged. External scan (light): Autorubric has shipped
  as a PyPI library (v1.0.0) — §5 note updated; SAJA (ACL 2026 industry) adds a
  lightweight calibration head over judge outputs (reported 9B+SAJA ρ=0.70 vs
  raw GPT-4.1 ρ=0.60), a candidate approach for the `requires_calibration`
  judges; Playwright 1.64 (Oct 2026) is reported to include behavior-changing
  (non-additive) updates — check release notes before any Playwright bump in
  either repo. One new fact surfaced at push time: the jobright repo has been
  renamed on GitHub to `skale-07/dispatch` (old name still redirects) —
  consistent with the hosted-"Dispatch" naming in §1.1; local remotes, docs,
  and CI references should migrate to the new name at some point, but the
  redirect means nothing is broken today.
- **2026-11-13** — No-change check on repo state: zero open issues/PRs in both
  repos; tSearch `main` still a52881b (2026-08-24), jobright `master` still
  51008787 (2026-10-26). PII finding re-verified directly: 349 `profiles/`/
  `backup/` objects still reachable in public history, 0 tracked at tip —
  High, purge still pending. **New finding: mirror drift.** The jobright copy
  of this doc was stale at the 2026-08-07 revision (plus the 2026-11-11
  rename note, which retitled that copy to "Dispatch") — refreshes since
  2026-11-03 had landed only in tSearch. Re-synced this run from the tSearch
  copy (canonical content; the retitle is superseded); both copies are now
  identical except the mirror-pointer line, and the Low doc-drift risk row
  was extended. External scan (light): Playwright 1.65 (2026-11-05)
  reportedly drops Node 20 and ships ~10 breaking changes — pin before any
  bump in either repo (jobright is Node 20); Stagehand v3 storage-state
  persistence reported broken (stagehand#1250); added Microsoft LLM-RUBRIC
  (learned judge-calibration network) to §5 for tSearch.
- **2026-11-15** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). PII finding re-verified directly: 349 `profiles/`/`backup/`
  objects still reachable in public history, 0 tracked at tip — High, purge
  still pending. Mirror copies verified identical except the pointer line (the
  2026-11-13 re-sync held). External scan (light): Playwright 1.65's Node-20
  drop and ~10 breaking changes remain confirmed only by third-party coverage
  (official release-notes pages still not reviewed in full) — the pin-below-1.65
  caution for jobright stands unchanged; judge-calibration scan surfaced nothing
  new beyond §5 (Autorubric/LLM-RUBRIC still the concrete options) — added the
  MLflow practitioner sizing guidance (50–200 labeled examples per rubric) to
  the LLM-RUBRIC note as a reference for any future calibration set. No new
  risks; risk table unchanged.
- **2026-11-17** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). PII finding re-verified directly: 349 `profiles/`/`backup/`
  objects still reachable in public history, 0 tracked at tip — High, purge
  still pending. Mirror copies verified identical except the pointer line.
  External scan: the open Playwright-1.65 question was resolved against the
  official GitHub releases page — Node 20 is "no longer tested" (not dropped),
  the breaking-changes list is officially "Notable Changes" (class-field
  initializers, proxy credentials, RFC 6265 cookies), and v1.65.1 shipped
  2026-11-13; §5 bullet rewritten accordingly, pin-below-1.65 guidance for
  jobright unchanged (untested ≠ supported). Judge-calibration scan surfaced
  nothing new beyond §5 (Autorubric / LLM-RUBRIC / MLflow sizing remain the
  concrete options). No new risks; risk table unchanged.
- **2026-11-19** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). PII finding re-verified directly: 349 `profiles/`/`backup/`
  objects still reachable in public history, 0 tracked at tip — High, purge
  still pending (operator decision; this is the 7th consecutive run flagging
  it). Mirror copies verified identical except the pointer line. External
  scan (light): no Playwright release newer than 1.65.1; third-party coverage
  still lags the official notes reviewed 2026-11-17 (e.g. claims of "10–11
  breaking changes" and "no 1.65.1 patch"), reinforcing the standing rule to
  trust only the official releases page before any bump — pin-below-1.65
  guidance for jobright (Node 20) unchanged. Judge-calibration scan surfaced
  nothing beyond §5 (Autorubric / LLM-RUBRIC / MLflow sizing remain the
  concrete options). No new risks; risk table and amendments unchanged.
- **2026-11-21** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). PII finding re-verified directly: 349 `profiles/`/`backup/`
  objects still reachable in public history, 0 tracked at tip — High, purge
  still pending (operator decision; 8th consecutive run flagging it). Mirror
  copies verified identical except the pointer line. New (minor): the GitHub
  search API now rejects `repo:skale-07/jobright-application-agent` with a
  validation error and answers only under `repo:skale-07/dispatch` — the
  2026-11-11 rename has propagated beyond the git redirect, so any tooling
  that *searches* by the old name breaks silently even though clones/fetches
  still redirect; migrate stored references (remotes, CI, scripts) when
  convenient. External scan (light): Playwright 1.65.1 (2026-11-13) is still
  the newest release per the official releases feed — pin-below-1.65 guidance
  for jobright (Node 20) unchanged; judge-calibration scan surfaced nothing
  beyond §5 (Autorubric / LLM-RUBRIC / MLflow sizing remain the concrete
  options). No new risks; risk table and amendments unchanged.
- **2026-11-23** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). PII finding re-verified directly: 349 `profiles/`/`backup/`
  objects still reachable in public history, 0 tracked at tip — High, purge
  still pending (operator decision; 9th consecutive run flagging it). Mirror
  copies (freshest 2026-11-21 refresh branches) verified identical except the
  pointer line; the copies on `main`/`master` remain at their older merged
  revisions, as expected while refreshes stay on unmerged review branches.
  External scan (light): npm registry checked directly — `playwright@1.65.1`
  is still the newest release; third-party coverage continues to repeat the
  already-corrected claims ("11 breaking changes", "no 1.65.1 patch"), so the
  official-sources-only rule and the pin-below-1.65 guidance for jobright
  (Node 20) stand unchanged. Judge-calibration scan surfaced nothing beyond
  §5 (Autorubric / LLM-RUBRIC / MLflow sizing remain the concrete options).
  No new risks; risk table and amendments unchanged.
- **2026-11-25** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). PII finding re-verified directly: 349 `profiles/`/`backup/`
  objects still reachable in public history, 0 tracked at tip — High, purge
  still pending (operator decision; 10th consecutive run flagging it). Mirror
  copies (freshest 2026-11-23 refresh branches) verified identical except the
  pointer line. External scan (light): npm registry checked directly —
  `playwright@1.65.1` is still the newest stable, but `1.66.0-alpha` builds
  are now publishing daily (latest 2026-11-25), so a 1.66 stable is likely
  imminent — when it lands, review its official notes before any bump; the
  pin-below-1.65 guidance for jobright (Node 20) stands unchanged.
  Judge-calibration scan surfaced nothing beyond §5 (Autorubric / LLM-RUBRIC /
  MLflow sizing remain the concrete options); noted the Attest framework's
  judge-calibration guide (CLI scoring of a judge against human labels via
  Cohen's κ / agreement / ROC-AUC, with rubric versioning so calibration data
  isn't reused across prompt changes) as a lightweight tooling complement to
  the MLflow sizing reference. No new risks; risk table and amendments
  unchanged.
- **2026-11-27** — **Change detected: jobright development resumed.** The
  `jobright-sitemap` branch holds 40 unmerged commits (author dates
  2026-11-06 → 2026-11-26; +6,106/−316 over 112 files; branch tip pushed by
  2026-11-26): three worker lanes over the shared SQLite queue, portal
  account creation (SuccessFactors live case), emailed-code verification
  walls filled from Gmail, submit-verification recovery, the start of an
  Oracle HCM form mapping, and broad fill-path hardening with ~2,600 new
  unit-test lines. §1.3 gained a dated update block; two new Medium risk
  rows (automated terms/privacy consent on account creation; unreviewed
  6k-line batch + unfenced worker-lane claims); §5 gained the lease-fencing
  amendment. **Routine note:** earlier author dates in the batch overlap
  runs that reported "no repo changes" — those checks watched `master`/`main`
  tips only, so either the push was recent or side-branch work was missed;
  this run adds an all-branch sweep and future runs must keep it.
  Standing items: zero open issues/PRs in both repos; tSearch `main` still
  a52881b (2026-08-24); jobright `master` still 51008787 (2026-10-26). PII
  finding re-verified directly: 349 `profiles/`/`backup/` objects still
  reachable in public tSearch history, 0 tracked at tip — High, purge still
  pending (operator decision; 11th consecutive run flagging it). Only new
  env var in the jobright batch is `WORKER_LANE` (lane selector, not a
  mutation flag); fail-closed flag list unchanged. External scan: npm checked
  directly — `playwright@1.65.1` still newest stable (1.66 not out);
  judge-calibration scan surfaced nothing beyond §5.
- **2026-11-29** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26). The `jobright-sitemap` branch tip is unchanged since the
  2026-11-27 run (9789890, 2026-11-26; still 40 commits / +6,106/−316 ahead of
  `master`, unmerged, no review recorded — the two Medium risks from
  2026-11-27 stand as written). All-branch sweep (kept per the 2026-11-27
  routine note): no other branch in either repo moved. PII finding re-verified
  directly: 349 `profiles/`/`backup/` objects still reachable in public
  tSearch history, 0 tracked at tip — High, purge still pending (operator
  decision; 12th consecutive run flagging it). Mirror copies verified
  identical except the pointer lines. External scan (light): npm checked
  directly — `playwright@1.65.1` still newest stable (1.66 not out;
  third-party coverage still repeats the already-corrected "11 breaking
  changes" claim); judge-calibration scan surfaced nothing beyond §5
  (Autorubric / LLM-RUBRIC / MLflow sizing / Attest remain the concrete
  options). No new risks; risk table and amendments unchanged.
- **2026-12-01** — No-change check. Zero open issues/PRs in both repos; tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26), `jobright-sitemap` tip unchanged (9789890, 2026-11-26 — the 40
  unmerged commits still carry no recorded review; both 2026-11-27 Medium
  risks stand as written). All-branch sweep: no branch moved in either repo.
  PII finding re-verified directly: 349 `profiles/`/`backup/` objects still
  reachable in public tSearch history, 0 tracked at tip — High, purge still
  pending (operator decision; 13th consecutive run flagging it). Mirror copies
  verified identical except the pointer lines. New (operational, extends the
  2026-11-21 rename note): GitHub REST under the old repo name now fails
  through proxied sessions — the rename redirect resolves to a numeric-ID
  path the session proxy rejects — where previously only the *search* API had
  broken; API access needs the repo attached/addressed as `skale-07/dispatch`
  (done for this routine this run), while git clone/fetch via the old name
  still redirects fine. Repos-covered line updated accordingly. External scan
  (light): npm checked directly — `playwright@1.65.1` still newest stable
  (1.66.0-alpha dailies continue through 2026-12-01); judge-calibration scan
  surfaced nothing beyond §5 (Autorubric / LLM-RUBRIC / MLflow sizing / Attest
  remain the concrete options). No new risks; risk table and amendments
  unchanged.
- **2026-12-03** — No-change check. Zero open issues/PRs in both repos (jobright
  queried as `skale-07/dispatch`, re-attached for API access this run per the
  2026-12-01 rename note). tSearch `main` still a52881b (2026-08-24), jobright
  `master` still 51008787 (2026-10-26), `jobright-sitemap` tip unchanged
  (9789890, 2026-11-26 — the 40 unmerged commits still carry no recorded
  review; both 2026-11-27 Medium risks stand as written). All-branch sweep: no
  branch moved in either repo since 2026-12-01. PII finding re-verified
  directly, with the counting method pinned down this run: **164 blobs across
  348 unique `profiles/`/`backup/` paths** remain reachable in public tSearch
  history (the "349 objects" figure earlier runs reported was a raw
  `rev-list --objects` line count, which also includes trees and commits —
  today's raw count is 363; the difference is counting method, not new data).
  0 tracked at tip — High, purge still pending (operator decision; 14th
  consecutive run flagging it). Mirror copies verified identical except the
  pointer lines. External scan (light): npm checked directly —
  `playwright@1.65.2` published 2026-12-01 (patch; 1.66 still alpha-only
  dailies), pin-below-1.65 guidance for jobright (Node 20) unchanged;
  judge-calibration scan surfaced nothing beyond §5 (Autorubric / LLM-RUBRIC /
  MLflow sizing / Attest remain the concrete options), and third-party
  Playwright coverage still repeats the already-corrected "11 breaking
  changes" claim. No new risks; risk table and amendments unchanged.
- **2026-12-05** — **Change detected: first public distribution of the desktop
  build.** `jobright-sitemap` gained one commit (`5f6e262`, author date
  2026-12-03; the branch is now 41 commits / +6,293/−329 ahead of `master`):
  per operator directive 2026-12-03, the public waitlist page now serves
  `Dispatch-Setup-0.1.1.exe` (96 MB, unsigned, built at the previous batch
  tip `9789890`) from the desktop updater's own feed
  (`updates.dispatch-co.com/stable`), release metadata pinned in
  `frontend/src/public/desktopRelease.ts` with tests tying page, version and
  feed together. The unreviewed-batch risk row escalated **Medium → High**:
  outside testers now run the unreviewed batch with its `UNVERIFIED`
  multi-lane loop, and the unsigned installer trains them to click through
  SmartScreen. §5 gained a jobright code-signing amendment (Azure
  Trusted/Artifact Signing enrolls individuals US/Canada-only; SmartScreen
  reputation is per-file-hash and builds over weeks even when signed;
  SignPath is OSS-only; OV cert is the fallback) and a tSearch judge-audit
  note (juryrig — Brier/ECE against human labels; IRT cross-query
  calibration, arXiv 2609.35739). Standing items: zero open issues/PRs in
  both repos (jobright queried as `skale-07/dispatch`, re-attached for API
  access this run); tSearch `main` still a52881b (2026-08-24), jobright
  `master` still 51008787 (2026-10-26); all-branch sweep: no other branch
  moved in either repo. PII finding re-verified directly: 164 blobs across
  347 unique `profiles/`/`backup/` paths reachable in public tSearch history
  (same data as 2026-12-03's 164/348 — the ±1 path is counting method, not
  new content), 0 tracked at tip — High, purge still pending (operator
  decision; 15th consecutive run flagging it). Mirror copies verified
  identical except the pointer lines. External scan: npm checked directly —
  `playwright@1.65.2` still newest stable (1.66.0-alpha dailies continue
  through 2026-12-05); pin-below-1.65 guidance for jobright (Node 20)
  unchanged.
- **2026-12-07** — No-change check. Zero open issues/PRs in both repos
  (jobright queried as `skale-07/dispatch`, re-attached for API access this
  run per the 2026-12-01 rename note). tSearch `main` still a52881b
  (2026-08-24), jobright `master` still 51008787 (2026-10-26),
  `jobright-sitemap` tip unchanged (5f6e262, 2026-12-03 — the 41 unmerged
  commits still carry no recorded review; the 2026-12-05 High escalation and
  both 2026-11-27 rows stand as written, and the unsigned
  `Dispatch-Setup-0.1.1.exe` remains publicly downloadable from the waitlist
  page). All-branch sweep: no branch moved in either repo since 2026-12-05.
  PII finding re-verified directly: 164 blobs across ~345 unique
  `profiles/`/`backup/` paths reachable in public tSearch history (same data
  as 2026-12-03/05; the path count varies ±3 with counting method), 0 tracked
  at tip — High, purge still pending (operator decision; 16th consecutive run
  flagging it). Mirror copies verified identical except the pointer lines.
  External scan (light): npm checked directly — `playwright@1.65.2` still
  newest stable (1.66.0-alpha dailies continue through 2026-12-07);
  pin-below-1.65 guidance for jobright (Node 20) unchanged. Code-signing
  scan adds one caution to the 2026-12-05 §5 note: community threads
  (Apr–Jun 2026, a Microsoft moderator acknowledging the reports) describe
  SmartScreen warnings persisting even on binaries signed via Azure
  Trusted/Artifact Signing — signing remains the right move for a stable
  publisher identity, but expect first-run warnings to continue while
  per-file-hash reputation accrues, and don't promise testers a warning-free
  install. Judge-calibration scan surfaced nothing beyond §5 (Autorubric /
  LLM-RUBRIC / MLflow sizing / Attest / juryrig remain the concrete options).
  No new risks; risk table and amendments unchanged.
- **2026-12-09** — No-change check. Zero open issues/PRs in both repos
  (jobright queried as `skale-07/dispatch`, re-attached for API access this
  run per the 2026-12-01 rename note). tSearch `main` still a52881b
  (2026-08-24), jobright `master` still 51008787 (2026-10-26),
  `jobright-sitemap` tip unchanged (5f6e262, 2026-12-03 — the 41 unmerged
  commits still carry no recorded review; the 2026-12-05 High escalation and
  both 2026-11-27 rows stand as written, and the unsigned
  `Dispatch-Setup-0.1.1.exe` remains publicly downloadable from the waitlist
  page). All-branch sweep: no branch moved in either repo since 2026-12-07.
  PII finding re-verified directly: 347 unique `profiles/`/`backup/` paths
  (363 raw rev-list objects) reachable in public tSearch history, 0 tracked
  at tip — High, purge still pending (operator decision; 17th consecutive
  run flagging it). Mirror copies verified identical except the pointer
  lines. External scan (light): npm checked directly — `playwright@1.65.2`
  still newest stable (1.66.0-alpha dailies continue through 2026-12-09);
  pin-below-1.65 guidance for jobright (Node 20) unchanged. Code-signing
  scan: Electron's docs now also use the "Azure Artifact Signing" name and
  claim it "removes" SmartScreen warnings — Microsoft's own docs and the
  community threads recorded 2026-12-07 say reputation still accrues
  per-file-hash over weeks, so the standing rule holds (trust Microsoft's
  version, don't promise testers a warning-free install). §5's code-signing
  bullet gained two points: EV no longer bypasses SmartScreen (EV/OV treated
  the same), and the unsigned build's **auto-update path** from the
  self-hosted feed runs without signature verification — signing is a
  supply-chain control, not just first-run UX. Judge-calibration scan
  surfaced nothing beyond §5. No new risks; risk table unchanged.
- **2026-12-11** — No-change check on repo state. Zero open issues/PRs in both
  repos (jobright queried as `skale-07/dispatch`, re-attached for API access
  this run per the 2026-12-01 rename note). tSearch `main` still a52881b
  (2026-08-24), jobright `master` still 51008787 (2026-10-26),
  `jobright-sitemap` tip unchanged (5f6e262, 2026-12-03 — the 41 unmerged
  commits still carry no recorded review; the 2026-12-05 High escalation and
  both 2026-11-27 rows stand as written, and the unsigned
  `Dispatch-Setup-0.1.1.exe` remains publicly downloadable from the waitlist
  page). All-branch sweep: no branch moved in either repo since 2026-12-09.
  PII finding re-verified directly: 345 unique `profiles/`/`backup/` paths
  (349 raw rev-list lines) reachable in public tSearch history, 0 tracked at
  tip — High, purge still pending (operator decision; 18th consecutive run
  flagging it). Mirror copies verified identical except the pointer lines.
  External scan: **Playwright 1.66.0 went stable 2026-12-10** (npm checked
  directly; official GitHub release notes reviewed per the standing
  official-sources-only rule) — the §5 bullet gained the notable behavior
  changes (async `waitForFunction` predicates, aria `[required]` +
  option-label naming, RFC 6265 cookie-path trailing-slash change) and the
  features relevant to jobright (`locateOnlyVisible` for its
  hidden-duplicate-control fights, error-conditioned retries, `connectOverCDP`
  `extension://`/`allowedHosts` for the desktop CDP seam). npm `engines`
  still allows Node >=20 but upstream's untested-on-20 status is unchanged,
  so the pin-below-1.65 guidance for jobright stands until a Node 22+ bump.
  Judge-calibration scan surfaced nothing beyond §5 (Autorubric / LLM-RUBRIC /
  MLflow sizing / Attest / juryrig remain the concrete options). No new
  risks; risk table unchanged.
- **2026-12-13** — No-change check on repo state; one standing finding firmed
  up. Zero open issues/PRs in both repos (jobright queried as
  `skale-07/dispatch`, re-attached for API access this run per the 2026-12-01
  rename note). tSearch `main` still a52881b (2026-08-24), jobright `master`
  still 51008787 (2026-10-26), `jobright-sitemap` tip unchanged (5f6e262,
  2026-12-03 — the 41 unmerged commits still carry no recorded review; the
  2026-12-05 High escalation and both 2026-11-27 rows stand as written, and
  the unsigned `Dispatch-Setup-0.1.1.exe` remains publicly downloadable from
  the waitlist page). All-branch sweep: no branch moved in either repo since
  2026-12-11. PII finding re-verified directly: 347 unique
  `profiles/`/`backup/` paths (363 raw rev-list lines) reachable in public
  tSearch history, 0 tracked at tip — High, purge still pending (operator
  decision; 19th consecutive run flagging it). Mirror copies verified
  identical except the pointer lines. External scan: npm checked directly —
  `playwright@1.66.0` still newest stable (no patch yet; 1.67.0-alpha dailies
  began, latest 2026-12-13); pin-below-1.65 guidance for jobright unchanged
  (`engines: node >=20` confirmed on the branch). **Unsigned-update finding
  moved from inference to config-confirmed:** read
  `desktop/electron-builder.yml` on `jobright-sitemap` — no signing
  configuration, no `win.verifyUpdateCodeSignature` key, electron-builder
  26.15.3 + electron-updater 6.8.9, generic self-hosted feed. On this
  version line signature verification only runs when the installed app
  embeds a `publisherName` from a signing cert, so the tester build's
  auto-update applies updates with no signature check; electron-builder
  v27+'s fail-closed unsigned-build guard postdates the pinned version, so
  nothing in the build surfaces the gap. §4's 2026-12-05 High row and §5's
  code-signing bullet updated; severity unchanged (the fact lands inside the
  existing High row — blast radius was already assessed as if this were
  true). Judge-calibration scan surfaced nothing beyond §5. No new risks.
- **2026-12-15** — **New Critical finding: the jobright/dispatch repo is
  PUBLIC with the operator's real PII at `master` tip.** Discovered while
  attaching `skale-07/dispatch` for the standing issue/PR check: the API
  returns `visibility: public`, and the repo event feed's `PublicEvent` is
  timestamped 2026-07-18 00:46:50Z — the same second as repo creation — so
  the repo may have been public since day one while every review from
  2026-08-07 on recorded it "private" (that claim appears never to have been
  API-verified before this run; tSearch's visibility was, jobright's was
  not). Verified directly at tip: ~64,000 tracked files under
  `artifacts/applications/` — 3,693 real-size resume PDFs (one text-extracted:
  email, phone, education, experience; the other ~13k PDF paths are 45-byte
  stubs), 4,833 `page.png` form screenshots, submission receipts carrying an
  email, and live form-snapshot HTML embedding ATS session JWTs (decoded
  sample: UKG issuer, expired). `.gitignore` line 20 has `artifacts/`
  commented out, so the tracking is deliberate, and the house rules' own
  "never commit real resumes/PDFs" invariant is being violated at tip.
  Tip + 62-commit shallow-window secret scan found no live keys
  (`.env.example` placeholders, code references only, the one AWS-shaped
  string is AWS's documented example key in a test). New Critical row in §4
  (remediation: private-now → untrack → history purge → full-history secret
  scan); §5 gained a history-hygiene tooling note; repos-covered line
  updated. Everything else is a no-change check: zero open issues/PRs in
  both repos; tSearch `main` still a52881b (2026-08-24), jobright `master`
  still 51008787 (2026-10-26), `jobright-sitemap` tip unchanged (5f6e262,
  2026-12-03 — 41 unmerged commits, still no recorded review; the 2026-12-05
  High escalation and both 2026-11-27 rows stand, and the unsigned
  `Dispatch-Setup-0.1.1.exe` remains publicly downloadable — note it is now
  also **buildable-from-source by anyone**, since the repo serving it is
  public). All-branch sweep: no branch moved in either repo since
  2026-12-13. tSearch PII re-verified directly: 345 unique
  `profiles/`/`backup/` paths (349 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  20th consecutive run flagging it — and now the smaller of the two public
  PII exposures). Mirror copies verified identical except the pointer lines.
  External scan (light, pre-empted by the Critical finding):
  `playwright@1.66.0` still newest stable (1.67.0-alpha dailies continue
  through 2026-12-15); pin-below-1.65 guidance for jobright unchanged.
- **2026-12-17** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 2nd consecutive run; no pushes since the
  2026-12-15 routine's own refresh push, so the operator has not yet acted
  on the private-now → untrack → purge playbook and the PII at `master` tip
  remains world-readable). Zero open issues/PRs in both repos (dispatch
  re-attached for API access per the 2026-12-01 rename note). tSearch
  `main` still a52881b (2026-08-24), jobright `master` still 51008787
  (2026-10-26), `jobright-sitemap` tip unchanged (5f6e262, 2026-12-03 — 41
  unmerged commits, still no recorded review; the 2026-12-05 High
  escalation and both 2026-11-27 rows stand, and the unsigned
  `Dispatch-Setup-0.1.1.exe` remains publicly downloadable and
  buildable-from-source). All-branch sweep: no branch moved in either repo
  since 2026-12-15. tSearch PII re-verified directly: 347 unique
  `profiles/`/`backup/` paths (363 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  21st consecutive run flagging it). Mirror copies verified identical
  except the pointer lines. External scan (light): `playwright@1.66.0`
  still newest stable (1.67.0-alpha dailies continue through 2026-12-17);
  pin-below-1.65 guidance for jobright unchanged. Two new §5 notes:
  Doyensec's "Building a Secure Electron Auto-Updater" (2026-02-16) added
  to the code-signing bullet — documents a verify/apply TOCTOU race that
  defeats even a signed updater when verification and installation read
  the file separately; a design reference for whenever signing lands — and
  `eval-ai-library` added to the tSearch judge-audit options (calibration
  from 10–30 expert-labeled cases; lighter on-ramp than the MLflow
  50–200 sizing). No new risks; risk table unchanged.
- **2026-12-19** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 3rd consecutive run; no pushes since the
  2026-12-17 routine's own refresh, so the operator has not yet acted on the
  private-now → untrack → purge playbook and the PII at `master` tip remains
  world-readable). Zero open issues/PRs in both repos (dispatch re-attached
  for API access per the 2026-12-01 rename note). tSearch `main` still
  a52881b (2026-08-24), jobright `master` still 51008787 (2026-10-26),
  `jobright-sitemap` tip unchanged (5f6e262, 2026-12-03 — 41 unmerged
  commits, still no recorded review; the 2026-12-05 High escalation and both
  2026-11-27 rows stand, and the unsigned `Dispatch-Setup-0.1.1.exe` remains
  publicly downloadable and buildable-from-source). All-branch sweep: no
  branch moved in either repo since 2026-12-17. tSearch PII re-verified
  directly: 347 unique `profiles/`/`backup/` paths (363 raw rev-list lines)
  reachable in public history, 0 tracked at tip — High, purge still pending
  (operator decision; 22nd consecutive run flagging it). Mirror copies
  verified identical except the pointer lines. External scan (light):
  `playwright@1.66.1` published 2026-12-17 (patch; 1.67.0-alpha dailies
  continue through 2026-12-19) — pin-below-1.65 guidance for jobright
  unchanged. §5's code-signing bullet gained a note on two 2026
  electron-updater/builder CVEs (54673: credential headers kept across
  redirects, fixed in electron-updater 9.7.0 vs. the branch's 6.8.9, but
  exposure needs a token-authenticated feed the dispatch-co feed isn't;
  54672: AppImage wrapper RCE, fixed before the pinned 26.15.3 and
  Linux-only) — neither changes a severity, both reinforce signing the
  build and treating the update feed as part of the trusted computing
  base. Judge-calibration scan surfaced nothing beyond §5 (Autorubric /
  LLM-RUBRIC / MLflow sizing / Attest / juryrig / eval-ai-library remain
  the concrete options). No new risks; risk table unchanged.
- **2026-12-21** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 4th consecutive run; last push in either
  repo is the 2026-12-19 routine's own refresh, so the operator has not yet
  acted on the private-now → untrack → purge playbook and the PII at
  `master` tip remains world-readable). Zero open issues/PRs in both repos
  (dispatch re-attached for API access per the 2026-12-01 rename note).
  tSearch `main` still a52881b (2026-08-24), jobright `master` still
  51008787 (2026-10-26), `jobright-sitemap` tip unchanged (5f6e262,
  2026-12-03 — 41 unmerged commits, still no recorded review; the
  2026-12-05 High escalation and both 2026-11-27 rows stand, and the
  unsigned `Dispatch-Setup-0.1.1.exe` remains publicly downloadable and
  buildable-from-source). All-branch sweep: no branch moved in either repo
  since 2026-12-19. tSearch PII re-verified directly: 345 unique
  `profiles/`/`backup/` paths (349 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  23rd consecutive run flagging it). Mirror copies verified identical
  except the pointer lines. External scan (light): `playwright@1.66.1`
  (2026-12-17) still newest stable (1.67.0-alpha dailies continue through
  2026-12-21) — pin-below-1.65 guidance for jobright unchanged;
  electron-updater scan surfaced nothing newer than the CVEs already noted
  2026-12-19; judge-calibration scan surfaced nothing adoptable beyond §5
  (one new arXiv entry, CalibratedRubric — task-adaptive rubric banks,
  2607.29252 — noted here for a future deeper read, not yet a §5
  amendment). No new risks; risk table and amendments unchanged.
- **2026-12-23** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 5th consecutive run; last push in either
  repo is the 2026-12-21 routine's own refresh, so the operator has not yet
  acted on the private-now → untrack → purge playbook and the PII at
  `master` tip remains world-readable). Zero open issues/PRs in both repos
  (dispatch re-attached for API access per the 2026-12-01 rename note).
  tSearch `main` still a52881b (2026-08-24), jobright `master` still
  51008787 (2026-10-26), `jobright-sitemap` tip unchanged (5f6e262,
  2026-12-03 — 41 unmerged commits, still no recorded review; the
  2026-12-05 High escalation and both 2026-11-27 rows stand, and the
  unsigned `Dispatch-Setup-0.1.1.exe` remains publicly downloadable and
  buildable-from-source). All-branch sweep: no branch moved in either repo
  since 2026-12-21. tSearch PII re-verified directly: 347 unique
  `profiles/`/`backup/` paths (363 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  24th consecutive run flagging it). Mirror copies verified identical
  except the pointer lines. External scan (light): `playwright@1.66.1`
  (2026-12-17) still newest stable (1.67.0-alpha dailies continue through
  2026-12-23) — pin-below-1.65 guidance for jobright unchanged. One
  attribution correction to the 2026-12-19 §5 CVE note: CVE-2026-54673
  lives in `builder-util-runtime` (electron-updater's transport
  dependency), fix referenced in electron-builder 26.15.0 — which the
  branch's pinned 26.15.3 is already past — not "electron-updater 9.7.0"
  (no such version; electron-updater's latest is 6.8.11 on the 6.x line vs
  the branch's 6.8.9); the exposure analysis is unchanged (requires a
  token-authenticated feed, which the generic dispatch-co feed is not).
  Judge-calibration scan surfaced nothing adoptable beyond §5 (Autorubric /
  LLM-RUBRIC / MLflow sizing / Attest / juryrig / eval-ai-library remain
  the concrete options). No new risks; risk table unchanged.
- **2026-12-25** — **Change detected: one new operator commit on
  `jobright-sitemap`** (`df659a92`, author date 2026-12-24, pushed
  2026-12-24 — the first non-routine push in either repo since 2026-12-03;
  the branch is now 42 commits / +6,394/−344 ahead of `master`). Two
  changes: the cold-READY livelock guard now counts a gate-refused round as
  no progress (previously only deadline stops), and a new
  `congruenceAllowedByBoardRef` lets a board-registry row's own board slug
  pass the employer-URL submit refusal. The commit message carries live
  evidence that the engine runs nightly: 2026-12-20..24 the ATS lane burned
  ~1000 cycles a night re-picking one READY_TO_SUBMIT row that a congruence
  false-positive refused in ten seconds each time — the §4 livelock High row
  recurred in a second form and was updated (fix landed, itself unreviewed,
  live read-back pending; the row now argues for a regression test
  enumerating every no-progress stop class). §4's unreviewed-batch High row
  updated to 42 commits and gained the submit-gate-relaxation note (the
  board-slug allowance is scoped and consistent with the employer-URL
  audit, but it is a submit-gate change with no second pair of eyes, and
  testers' 0.1.1 build still predates all of this — release metadata
  unchanged). **The Critical finding stands unremediated:
  `skale-07/dispatch` is still public** (API-verified `visibility: public`
  this run — 6th consecutive run; independently confirmed by the
  anonymous-read lane serving the repo as public). Zero open issues/PRs in
  both repos (dispatch re-attached for API access per the 2026-12-01 rename
  note). tSearch `main` still a52881b (2026-08-24), jobright `master` still
  51008787 (2026-10-26). All-branch sweep: no other branch moved in either
  repo since 2026-12-23. tSearch PII re-verified directly: 347 unique
  `profiles/`/`backup/` paths (363 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  25th consecutive run flagging it). Mirror copies verified identical except
  the pointer lines. External scan (light): `playwright@1.66.1` (2026-12-17)
  still newest stable — pin-below-1.65 guidance for jobright unchanged;
  electron-updater latest still 6.8.11 vs the branch's pinned 6.8.9, nothing
  newer than the CVEs noted 2026-12-19/23; judge-calibration scan surfaced
  nothing adoptable beyond §5. §5's lease-fencing bullet gained a
  destination-enforced-fence reference (OneUptime, 2026-11-20: the token
  check must live in the same transaction as the protected queue write),
  with renewed relevance now that the livelock guard writes stamp/skip rows
  from a lane loop.
- **2026-12-27** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 7th consecutive run; the anonymous-read
  lane also serves the repo as public, and the last push in either repo is
  the 2026-12-25 routine's own refresh, so the operator has not yet acted on
  the private-now → untrack → purge playbook and the PII at `master` tip
  remains world-readable). Zero open issues/PRs in both repos (dispatch
  re-attached for API access per the 2026-12-01 rename note). tSearch `main`
  still a52881b (2026-08-24), jobright `master` still 51008787 (2026-10-26),
  `jobright-sitemap` tip unchanged (df659a92, 2026-12-24 — 42 unmerged
  commits, still no recorded review; the 2026-12-05 High escalation and both
  2026-11-27 rows stand; the unsigned `Dispatch-Setup-0.1.1.exe` remains
  publicly downloadable and buildable-from-source, and the 2026-12-24
  livelock/gate fix remains unreviewed with live read-back pending while the
  tester build predates it). All-branch sweep: no branch moved in either
  repo since 2026-12-25. tSearch PII re-verified directly: 347 unique
  `profiles/`/`backup/` paths (363 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  26th consecutive run flagging it). Mirror copies verified identical except
  the pointer lines. External scan (light): npm checked directly —
  `playwright@1.66.1` (2026-12-17) still newest stable (1.67.0-alpha dailies
  continue through 2026-12-27), pin-below-1.65 guidance for jobright
  unchanged; electron-updater latest still 6.8.11 on the 6.x line vs the
  branch's pinned 6.8.9 (a 7.0.0-alpha line now publishes; nothing
  adoptable), and third-party CVE coverage still repeats the already-
  corrected "fixed in electron-updater 9.7.0" claim for CVE-2026-54673 —
  the official-sources-only rule stands; judge-calibration scan surfaced
  nothing adoptable beyond §5 (Autorubric / LLM-RUBRIC / MLflow sizing /
  Attest / juryrig / eval-ai-library remain the concrete options). No new
  risks; risk table and amendments unchanged.
- **2026-12-29** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 8th consecutive run; independently
  confirmed by the anonymous-read lane serving the repo as public; the last
  push in either repo is the 2026-12-27 routine's own refresh, so the
  operator has not yet acted on the private-now → untrack → purge playbook
  and the PII at `master` tip remains world-readable). Zero open issues/PRs
  in both repos. Operational note: REST under the old
  `jobright-application-agent` name **worked** through this run's session
  proxy (the API's own hint — "use the old name" — was right), so the
  2026-12-01 "old-name REST fails" behavior is session-dependent; the
  repos-covered line now says so (try the old name first, attach
  `skale-07/dispatch` when it 403s). tSearch `main` still a52881b
  (2026-08-24), jobright `master` still 51008787 (2026-10-26),
  `jobright-sitemap` tip unchanged (df659a92, 2026-12-24 — 42 unmerged
  commits, still no recorded review; the 2026-12-05 High escalation and both
  2026-11-27 rows stand; the unsigned `Dispatch-Setup-0.1.1.exe` remains
  publicly downloadable and buildable-from-source, and the 2026-12-24
  livelock/gate fix remains unreviewed with live read-back pending while the
  tester build predates it). All-branch sweep: no branch moved in either
  repo since 2026-12-27. tSearch PII re-verified directly: 347 unique
  `profiles/`/`backup/` paths (363 raw rev-list lines) reachable in public
  history, 0 tracked at tip — High, purge still pending (operator decision;
  27th consecutive run flagging it). Mirror copies verified identical except
  the pointer lines. External scan (light): npm checked directly —
  `playwright@1.66.1` (2026-12-17) still newest stable, pin-below-1.65
  guidance for jobright unchanged; electron-updater latest still 6.8.11 on
  the 6.x line vs the branch's pinned 6.8.9 (a `v26` dist-tag now points at
  6.8.12 — patch available on the branch's own line; nothing adoptable
  beyond that). One new §5 note on the code-signing bullet: Microsoft's
  next-generation code-signing transition (PCA 2011 root expired 2026-10-19;
  RSA-3072/SHA-384 by end of 2026) — any signing setup adopted for Dispatch
  should be current-generation from the start (Azure Artifact Signing
  qualifies; a legacy OV chain may need re-issuing). Judge-calibration scan
  surfaced nothing adoptable beyond §5 (Autorubric / LLM-RUBRIC / MLflow
  sizing / Attest / juryrig / eval-ai-library remain the concrete options).
  No new risks; risk table unchanged.
- **2026-12-31** — No-change check on repo state; **the Critical finding
  stands unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 9th consecutive run; the last push in
  either repo is the 2026-12-29 routine's own refresh, so the operator has
  not yet acted on the private-now → untrack → purge playbook and the PII at
  `master` tip remains world-readable). Zero open issues/PRs in both repos
  (old-name REST served both repos this run; the one new-name call tried was
  refused by the session's repo scope — consistent with the 2026-12-29
  try-old-name-first note). tSearch `main` still a52881b (2026-08-24),
  jobright `master` still 51008787 (2026-10-26), `jobright-sitemap` tip
  unchanged (df659a92, 2026-12-24 — 42 unmerged commits, still no recorded
  review; the 2026-12-05 High escalation and both 2026-11-27 rows stand; the
  unsigned `Dispatch-Setup-0.1.1.exe` remains publicly downloadable and
  buildable-from-source, and the 2026-12-24 livelock/gate fix remains
  unreviewed with live read-back pending while the tester build predates
  it). All-branch sweep: no branch moved in either repo since 2026-12-29.
  tSearch PII re-verified directly: 347 unique `profiles/`/`backup/` paths
  (363 raw rev-list lines) reachable in public history, 0 tracked at tip —
  High, purge still pending (operator decision; 28th consecutive run
  flagging it). Mirror copies verified identical except the pointer lines.
  External scan (light): npm checked directly — `playwright@1.66.1`
  (2026-12-17) still newest stable, pin-below-1.65 guidance for jobright
  unchanged; electron-updater latest still 6.8.11 on the 6.x line (`v26`
  dist-tag still 6.8.12 vs the branch's pinned 6.8.9; electron-builder
  latest is 26.18.0 vs the branch's 26.15.3 — same-major updates available,
  nothing security-driven beyond the CVEs already noted 2026-12-19/23);
  third-party CVE coverage still repeats the already-corrected "fixed in
  electron-updater 9.7.0" claim for CVE-2026-54673, so the
  official-sources-only rule stands. Judge-calibration scan surfaced nothing
  adoptable beyond §5 (Autorubric / LLM-RUBRIC / MLflow sizing / Attest /
  juryrig / eval-ai-library remain the concrete options). One standing-item
  timeliness note: §5's Microsoft signing-transition bullet says
  RSA-3072/SHA-384 lands "by end of 2026" — that is now; any signing setup
  Dispatch adopts from here should be current-generation only. No new
  risks; risk table and amendments unchanged.
- **2027-01-01** — No-change check on repo state, but **one substantive new
  finding** (see the new High row in §4). **The Critical finding stands
  unremediated: `skale-07/dispatch` is still public** (API-verified
  `visibility: public` this run — 10th consecutive run; the last push in
  either repo is the 2026-12-31 routine's own refresh, so the operator has
  not acted on the private-now → untrack → purge playbook and the PII at
  `master` tip remains world-readable; re-counted directly this run: 3,693
  real-size resume PDFs, 4,835 `page.png` form snapshots, 1,234
  `receipt-attempt-*.png` receipts, 64,179 files under `artifacts/`).
  **New this run — the repo's own guard is blind to all of it.** Replaying
  `src/security/artifactScan.ts`'s pattern list (what `npm run check:secrets`
  executes) over all 65,383 files tracked at `master` tip returns **zero
  hits**. Three verified gaps: the required-`artifacts/`-in-`.gitignore`
  assertion is a bare substring `includes()` that the commented-out
  `# artifacts/` line satisfies; the resume pattern `/resume\.pdf$/i` does not
  match the hash-suffixed names the fill path writes (`resume-aeb31421.pdf`);
  and no pattern covers `.png` captures at all. So the house rules' claim that
  "the pre-commit hook enforces this" is a false negative, not a bypass — and
  the guard must be fixed before any history purge, or the next live run
  re-pollutes the purged tree. Filed as High with a concrete three-part fix in
  §5; notably the only Critical/High row that needs no operator decision.
  Zero open issues/PRs in both repos (old-name REST served both repos this
  run). tSearch `main` still a52881b (2026-08-24), jobright `master` still
  51008787 (2026-10-26), `jobright-sitemap` tip unchanged (df659a92,
  2026-12-24 — 42 unmerged commits, still no recorded review; the 2026-12-05
  High escalation and both 2026-11-27 rows stand; the unsigned
  `Dispatch-Setup-0.1.1.exe` remains publicly downloadable and the 2026-12-24
  livelock/gate fix remains unreviewed with live read-back pending while the
  tester build predates it). All-branch sweep: no branch moved in either repo
  since 2026-12-31. tSearch PII re-verified directly and the count corrected:
  349 `rev-list --all` entries / 345 unique paths, of which **164 are actual
  data-file blobs** (earlier runs' "347 objects" counted directory trees
  alongside files) — 0 tracked at tip, High, purge still pending (operator
  decision; 29th consecutive run flagging it). Mirror copies verified
  identical except the pointer lines. External scan (light): npm checked
  directly — `playwright@1.66.1` (2026-12-17) still newest stable
  (1.67.0-alpha dailies continue into 2027-01-01), pin-below-1.65 guidance for
  jobright unchanged; electron-updater latest still 6.8.11 (`v26` 6.8.12) vs
  the branch's pinned 6.8.9, electron-builder latest 26.18.0 (`v26` 26.18.1)
  vs the branch's 26.15.3 — same-major patches available, nothing
  security-driven beyond the CVEs noted 2026-12-19/23, and an advisory sweep
  surfaced no electron-updater/electron-builder CVE newer than those. A
  PII-pre-commit-tooling scan (prompted by the new finding) confirmed the
  text-scanner gap recorded in §5. §5's signing bullet gained a timeliness
  note: the RSA-3072/SHA-384 step was planned for end-2026 (now past,
  unconfirmed) and post-quantum Windows signing is planned during 2027.
  Judge-calibration scan surfaced nothing adoptable beyond §5.
