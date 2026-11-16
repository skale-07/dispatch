# Operator guide — end to end

The single walkthrough for driving one application from discovery to a
verified submission and an outreach draft. Every step lists the exact
command, the flags it needs, what success looks like, the common failure
modes, and the validation level the step ships at.

**Validation-level discipline** ([validation-levels.md](./validation-levels.md)):
every feature below ships at `UNIT_CONFIRMED` / `FIXTURE_CONFIRMED`. Live
levels are earned by *you* running the live steps — nothing here promotes
itself.

**The safety model in one paragraph.** Everything mutating is fail-closed
behind env flags and refuses loudly with the flag named in the message.
Submission additionally requires a per-submission human confirmation
(`SUBMIT_REQUIRES_LOCAL_CONFIRMATION=true`, the default) and is blocked
forever after a verified — or unresolved uncertain — submission for that
application. Outreach uses an LLM for exactly one thing (email text), the
output is deterministically re-validated, and mail can never be dispatched:
drafts only, enforced by CI-level banned-identifier checks.

## Fresh one-job cycles and application navigation

`npm run auto:cycle -- --max-apps 1` discovers one new eligible job in the
current JobRight feed order. It scans at most 40 cards, skips jobs already
represented in the database, reads the selected posting's requirements,
then runs its application pipeline. Discovery failure or an exhausted
feed ends with `no_fresh_candidate`; historical queued applications are
not substituted. Feed order follows JobRight's current ordering; this
does not certify that JobRight has sorted by posting date. Use
`--backlog` explicitly to process previously queued work.

**US postings only** (operator directive 2026-09-07). Every discovery path
— the JobRight feed's eligibility check (`location_us`) and the
`discover:ats` board sweep — refuses a posting whose location names a
non-US country or a well-known non-US city (Dublin, Toronto, London,
Bengaluru, …). A US signal always wins ("Paris, TX", "Dublin, OH" are US).
A location the classifier cannot place (empty, bare "Remote", a city with
no state) is NOT refused; it passes with a warning in `eligibility.json`
so you can see it. Dedupe stays per posting: several distinct roles at one
company are all fair game; the same posting is never applied to twice.

After a verified submission, `GMAIL_DRAFTS_ENABLED=true` selects the Gmail
tail for that exact application before another feed read. Its own
enrichment and generation flags still apply. No contacts means zero
drafts with a recorded reason. Resume a tail with
`npm run cli -- outreach --application <uuid>`; this requires a verified
submission and never re-enqueues the job or changes its application state.
Drafts are never sent; saved and read-back-verified draft counts are separate.

On a posting or application-entry screen, the navigation supervisor first
tries one unambiguous Apply control. If that does not reach the form, the
LLM chooses from current observed controls, frames, authentication, back,
or wait. It receives masked screenshots, page context, job identity, and
the outcomes of preceding actions. It can change strategy without a code
patch. `NAV_AGENT_MODEL` overrides the provider's configured model;
reasoning effort is high. `NAV_SUPERVISOR_MAX_STEPS` (20) and
`NAV_SUPERVISOR_TIMEOUT_MS` (180000) bound the attempt. Existing navigation,
LLM-assist and agent flags are required. Deterministic checks verify the
control, form readiness, approved fill plan, field read-back, and submission
receipt. The navigation model cannot fill fields or submit applications.
Failure evidence is under `artifacts/navigation/supervisor-*/`.

## Conditional graduation policy

An operator may provide `private/candidate/application-education-policy.json`
with `version: 1`, `graduation_year`, `graduation_month`, `academic_standing`,
`statement`, and `resumes: { general, ds_ai }` containing local PDF paths.
For the approved 2028 policy, a posting requiring graduation in 2028 selects
the corresponding 2028 resume, May 2028 graduation, and Sophomore standing.
Essay/prediction context includes “I am a sophomore graduating early in
May 2028.” Data science, AI and ML roles use `ds_ai`; other roles use
`general`. A posting year alone, an optional preference, or a graduation
range including the baseline year does not activate the policy.

These are application-specific facts: the baseline public profile and
global learned answer bank are not rewritten. Keep availability in its
own approved screener entry (`Available start date`), separate from
graduation. Wrapped date widgets retain their field label even when they
share a generic “Pick date…” placeholder.

## Contents

0. [One-time setup](#0-one-time-setup)
1. [Login (JobRight via CDP, Outlook)](#1-login)
2. [Discover jobs](#2-discover)
3. [Inspect (JobRight detail + ATS form: greenhouse/lever/ashby/workable)](#3-inspect)
4. [Register a domain resume](#4-materials)
5. [Rehearse the fill](#5-fill)
6. [Essays (ATS-form questions — human-written)](#6-essays)
7. [Submit (gated, human-approved)](#7-submit)
8. [Review queue + uncertain submissions](#8-review)
9. [Contacts + persona setup](#9-contacts-and-personas)
10. [Generate the outreach email (LLM)](#10-email-generation)
    - [Apply-yourself outreach (console)](#apply-yourself-outreach-console)
11. [Outlook draft (create + verify)](#11-outlook-drafts)
12. [Dashboard](#12-dashboard)
13. [Pipeline driver + retry](#13-pipeline)
14. [Agent-assisted adapter authoring (Phase 6 J1)](#14-agent-authoring)
15. [Navigation (autonomous employer-URL resolution)](#15-navigation)
16. [Operator console (web UI)](#16-operator-console-web-ui)
17. [When Submit stays greyed out](#17-when-submit-stays-greyed-out)
18. [L3 — armed unattended sessions (contract)](#18-l3--armed-unattended-sessions-contract)
19. [Hands-off schedule (auto:cycle)](#19-hands-off-schedule-autocycle)

Essays (§6) vs outreach emails (§10) are different things: essays are
free-text questions **on the employer's application form**, always written
by you; outreach emails are **networking messages to contacts**, generated
by the LLM from your template and persona, reviewed by you in the Drafts
folder.

---

## 0. One-time setup

> **Guided version:** the console ships this section as a splash +
> onboarding flow — run `npm run console` (§16) and open `/welcome`.
> It shows the same commands and verifies the results with read-only
> checks (profile parses, storage state on disk, DB migrated,
> `/api/onboarding/status`); a check it cannot run reports `unknown`,
> never ok. It never collects credentials — this section remains the
> source of truth the UI links to.

```powershell
cd C:\dev\jobright-application-agent
npm install
npx playwright install chromium
npm run hooks:install      # REQUIRED: makes check:secrets a pre-commit hook
npm run migrate
npm run verify:phase5      # full local gate; expect "verify:phase5: ok"
```

Put your real resume PDFs in `private\candidate\resumes\` (gitignored) —
never at the repo root. The pre-commit hook blocks commits containing
resumes, `.env` copies, editor Local History snapshots, or non-example
profile JSON.

Put flags in `.env` (copy `.env.example`). Every `npm run` command loads
that file; you do not need `$env:` in PowerShell. Defaults are fail-closed
until you flip a key in `.env`.

Candidate data:

```powershell
copy private\candidate\public-profile.example.json private\candidate\public-profile.json
copy private\candidate\answer-aliases.example.json private\candidate\answer-aliases.json
# edit both with your real values (gitignored)
```

**Work and education history (2026-09-14).** Workday's "My Experience"
page (and any board with per-job rows) fills from STRUCTURED entries in
`public-profile.json`: `employment_history` is a list of
`{company, title, location:{city,state,country}, start:{month,year},
end:{month,year}|null, current, description}` and `education_history` of
`{school, degree, field_of_study, start, end, current, gpa}`. Plain-string
entries still parse but answer nothing — a row with no structured entry is
left empty, never invented. The engine clicks "Add" for an empty section
and "Add Another" once per further entry (capped), fills the rows first
row = most recent, and treats a Role Description as the resume's own text,
not an essay. Location unknown ⇒ put the home city.

Hosted users get the same rows (M23, 2026-09-14): the onboarding wizard's
experience step offers **Fill from resume** — the PDF is read in the
browser and either the user's own assistant (prompt with the resume text
and the exact fields pre-filled) or the on-device reader proposes one
editable card per role, every school and the skills list; nothing saves
until the user continues. The desktop app's profile pull maps those rows
to the structured entries above (`toEngineEmployment` / `toEngineEducation` in
`src/cloud/tenantMaterializer.ts`): a blank or "Remote" location becomes
the profile's home city, a year without a month keeps the year with a
blank month (a Month/Year widget is then left as a to-do, never filled
with January), and a row without both company and title is dropped.

**Failure modes:** `check:secrets` refusing a commit means you staged
something private — unstage it, never force. Red `verify:phase5` before you
changed anything means environment drift; fix before proceeding.

## 1. Login

JobRight uses Google OAuth, which blocks automated browsers — attach to a
Chrome you started instead:

```powershell
npm run chrome:debug:jobright     # starts Chrome with CDP on 127.0.0.1:9222
# sign into JobRight with Google in THAT window, then:
npm run login:jobright:cdp
```

Expected: `Authenticated. Saved storageState: private\auth\jobright.storage.json`.

Outlook (needed only for §11):

```powershell
npm run login:outlook
```

**Failure modes:** validation failing with a checkpoint URL means finish
the sign-in in the window first. If discovery later reports
`AUTH_REQUIRED`, re-run login — sessions expire. If the saved state doesn't
carry auth into fresh contexts (a known open question, see
[current-state-and-phase56.md](./current-state-and-phase56.md) §2.6b), run
the diagnostic: `npx tsx scripts/diag-jobright-feed.ts`.

### JobRight extension (extension-first fill)

The extension-first fill strategy drives **JobRight's browser extension**
as the primary form filler, so the extension must be installed in the
Chrome that Dispatch attaches to over CDP. Two workable setups:

- **Option A (recommended): the debug profile.** Chrome 136+ refuses
  `--remote-debugging-port` on your default profile, so "attach to my
  everyday Chrome" is not something modern Chrome allows. Instead, treat
  the `jobright-cdp` debug profile as your *application Chrome*: in the
  `npm run chrome:debug:jobright` window, install the JobRight extension
  from the Web Store and sign it in once. The profile persists, so this is
  one-time setup. Everything else (logins, sessions) already lives there.
- **Option B: your own Chrome on a separate data dir.** Launch any Chrome
  yourself with `--remote-debugging-port=9222 --user-data-dir=<non-default
  dir>` and point `AGENT_CDP_URL` at it. Dispatch will attach but will
  NEVER manage that browser: autolaunch/restart/kill are hard-restricted
  to the `jobright-cdp` profile and refuse anything else.

Check what Dispatch can see:

```powershell
npm run jobright:ext-check                       # CDP target scan
npm run jobright:ext-check -- --url <ats-url>    # + on-page DOM probe
```

The verdict is `present` or `unknown` — never a confident absent (an
idle extension worker and a closed shadow root are both invisible).
Extension-first filling requires `present`; anything else falls back to
the native deterministic fill. Optionally pin `JOBRIGHT_EXTENSION_ID` in
`.env` for exact-id matching.

**Turning extension-first filling on** (after the one-time setup):

1. `npm run jobright:ext-check` must say `present`.
2. Run one capture per ATS you care about:
   `npm run jobright:ext-capture -- --url <a real ATS application URL>`,
   activate the extension's autofill by hand when prompted, and promote
   the working trigger selector from `selector-candidates.json` into
   `src/jobright/extension/selectors.ts` (`autofillTrigger`). Until that
   list has entries, activation reports "no promoted trigger selectors"
   and every run stays native — that is the fail-closed default.
3. Set `JOBRIGHT_AUTOFILL_ENABLED=true` in `.env`.

Pipeline behavior with all three done: inspection routes the app through
`JOBRIGHT_AUTOFILL_RUNNING` — one CDP session activates the extension,
reads the form back, fills only the gap the extension left, and verifies
the WHOLE form. A failed verify parks with an operator brief exactly like
a native miss; greenhouse apps, fixture runs, and `--submit`-held runs
always use the native path. Every run records `strategy`, a
`fill-trace-*.jsonl` step artifact, and per-field `filled_by`
(extension/native/skipped) — the training corpus for the long-run
autonomous filler.

## 2. Discover

```powershell
npm run discover -- --max-jobs 10        # live feed → SQLite
npm run discover -- --fixture --max-jobs 5   # offline sanity check
npm run report                            # applications_by_state should show QUEUED
```

Expected: `jobs_inspected > 0` and application rows in `QUEUED`. An empty
live feed **fails loud** with artifacts under `artifacts/discovery/` and a
review item — read `meta.json`'s `cards_selector_attached` to tell parser
drift (true) from auth/render trouble (false).

Level: fixture `FIXTURE_CONFIRMED`; live discovery currently `UNVERIFIED`
(§2.6b).

### 2b. The ATS allowlist is applied at discovery (2026-10-11)

With `ATS_ALLOWLIST` set (the desktop build's four families, or the
loop's command line), the JobRight discovery reads the external apply
links off the detail page it already opens for the requirements and judges
them the way the navigation's phase A does (`src/jobright/discoveryAllowlist.ts`).
A card whose best apply-shaped link is a family the build refuses is
`FILTERED_OUT` right there, with an `ats_allowlist` check in its
`eligibility.json` naming the host and family and a note in the discovery
report ("… is generic — not in this build's ATS allowlist (…) — filtered at
discovery"); `job.json` carries `apply_href_hint` / `apply_ats_hint`. A
page with no apply-shaped link is left to the navigation, as before.
Why: on night35 five of the first seven loop cycles discovered a card,
navigated to a company-hosted form and only then refused it — about 100 s
each. Unset (a checkout with every family) nothing changes.
`FIXTURE_CONFIRMED`; live `UNVERIFIED` until a discovery pass shows the note.

### 2a. The loop's cached feed

A one-off `npm run discover` always loads the feed. The automation loop
does not: its fresh discovery keeps one feed scrape as an ordered queue
(`jobright_feed_queue` in SQLite) and each cycle takes cards off the front,
reading only the detail page it needs. The feed is loaded again when the
queue runs out or is older than `JOBRIGHT_FEED_QUEUE_TTL_HOURS` (default
`8`), whichever comes first; the old queue is cleared and replaced.

- The discovery line in the session notes and the `jobright discovery
  complete` log carry `feed_source` (`queue` = no feed load) and
  `feed_queue_remaining`.
- A posting that appears in your stream after a scrape is not seen until
  the next one. Lower the hours if that matters more than speed;
  `JOBRIGHT_FEED_QUEUE_TTL_HOURS=0` restores a feed load on every cycle.
- `npm run cli -- jobright:feed-queue` shows what is cached, when it was
  scraped and the next ten cards; add `--clear` to drop it and force a
  reload on the next cycle. It is a read cache — clearing it costs one feed
  load, nothing else.

Level: `UNIT_CONFIRMED` (queue order, expiry, no feed read on a cached
run) and `LIVE_READ_ONLY_CONFIRMED` for discovery (2026-10-10, one sample:
the run that loaded the feed took 16 s, the next one served from the queue
took 4 s; each queued one new job).

### 2b. Taking applied jobs out of your JobRight stream

With `JOBRIGHT_MARK_APPLIED_ENABLED=true` (and `DRY_RUN=false`), a job
with a **verified** submission is marked in JobRight itself: the agent
opens the job card's "…" menu in the recommend feed and clicks **Already
Applied**, then waits for the card to leave the feed. It happens right
after the submit (one feed visit), and again for any still-unmarked job
whose card is on screen whenever discovery loads the feed.

- Only that one menu item is ever clicked. If the menu has no "Already
  Applied", nothing is clicked — "Remove From List" is never a fallback.
- "Marked" is recorded (`jobs.jobright_marked_applied_at`) only when the
  card was seen to leave. A click that did not confirm is retried on later
  feed visits, three times at most.
- A job whose card is not in the feed (already gone, or discovered from an
  ATS board with no JobRight id) is left alone.
- A failure never stops the loop; it is a line in the session notes
  (`jobright <app>: already-applied <id>=<status>`).
- `npm run cli -- jobright:mark-applied` runs the same sweep by hand for
  every verified submission still pending — the way to catch up on jobs
  submitted before the flag was on. With the flag off it opens no browser
  and prints why.
- In the desktop app the flag is the Settings switch "Mark applied jobs in
  JobRight"; a session started from the app asks for it, and it is granted
  only when that switch is on.

Level: the click is `FIXTURE_CONFIRMED` against a synthetic feed. The
selectors are `LIVE_READ_ONLY_CONFIRMED` (2026-10-10: one card's menu
opened on the live feed, exactly one "Already Applied" item matched, the
menu was closed again, nothing clicked). The click itself is
`UNVERIFIED` live until one session note reads `=marked`.

### 2b′. Human pacing on JobRight and the bot-block cooldown (2026-10-19)

JobRight banned the operator's account for seven days after fixed-interval,
zero-dwell page loads. Every JobRight page the engine opens now behaves
like a person reading it: a jittered pause of `JOBRIGHT_PACE_MIN_MS`–
`JOBRIGHT_PACE_MAX_MS` (4–11 s) before each navigation, the page scrolled
in three to five smooth steps with short pauses and a little mouse drift,
one lookup at a time, and at most `JOBRIGHT_PACE_MAX_PAGES_PER_HOUR` (40)
page loads per hour across every cycle process
(`artifacts/jobright-pace.json`). A spent cap is a skip (the card or the
feed waits for a later cycle), never a long sleep. The site-map crawl runs
one tab under the same rules. `JOBRIGHT_PACE_ENABLED=false` turns it off;
do not.

A page that reads as a bot block (unusual / suspicious / automated
activity, temporarily restricted, verify you are human, too many
requests — `navigation.botBlockMarkers` in the registry) sets
`artifacts/jobright-cooldown.json` for `JOBRIGHT_BLOCK_COOLDOWN_HOURS`
(168) and every JobRight entry point refuses until it lapses; ATS-board
discovery and employer fills continue. Set or lift it by hand:

```text
npm run jobright:cooldown                                  # status + loads in the last hour
npm run jobright:cooldown -- --hours 168 --reason "7-day ban 2026-10-19"
npm run jobright:cooldown -- --clear                       # once JobRight has lifted the block
```

### 2b″. Worker lanes (2026-11-05; three arms since 2026-11-16)

Loop processes share the one queue. `WORKER_LANE=workday` works every
Workday employer form (operator 2026-11-16: "one arm focused on applying to
workday jobs"); `WORKER_LANE=ats` works the one-page vendor forms
(Greenhouse, Lever, Ashby) and resolves every fresh JobRight row through
navigation; `WORKER_LANE=portal` works every other employer form
(company-hosted, Workable, bespoke portals). Unset = the single-lane loop,
unchanged. A row's lane is the family of its known employer URL or board;
only an UNRESOLVED row follows its hand-off tag (`versions_json.worker_lane`),
and an untagged unresolved row goes to the ats lane. JobRight discovery tags
the lane from the apply link's family up front. When a lane's navigation
lands on a form that belongs to another lane the pipeline stops with
`handoff`: the row is tagged for that lane, its claim and #279 stamp
dropped, and that lane takes it on its next pick — decided by the page
reached, never by a regex on the posting.

The picker stamps an exclusive claim (`picked_by` / `picked_until`, 30 min)
in the same transaction as the pick, so two processes never work one row.
Each lane arms its own session (`l3_session`, `l3_session:portal`,
`l3_session:workday`) and drives its own applier Chrome: the portal and
workday lanes' profiles are `jobright-portal-cdp` / `jobright-workday-cdp`
and each must set `AGENT_CDP_URL` / `CDP_URL` to its own port (9224 / 9225).
All lanes share the Gmail Chrome on `OUTREACH_CDP_URL`. Run discovery and the
outreach worker from ONE lane's loop only; leave `ATS_ALLOWLIST` unset so
discovery admits every family.

```text
WORKER_LANE=ats     npm run auto:cycle -- --backlog --headed --max-apps 1 --max-submits 1 --app-deadline 300 --defer-gmail
WORKER_LANE=portal  AGENT_CDP_URL=http://127.0.0.1:9224 CDP_URL=http://127.0.0.1:9224 npm run auto:cycle -- --backlog --headed --max-apps 1 --max-submits 1 --app-deadline 600 --defer-gmail
WORKER_LANE=workday AGENT_CDP_URL=http://127.0.0.1:9225 CDP_URL=http://127.0.0.1:9225 npm run auto:cycle -- --backlog --headed --max-apps 1 --max-submits 1 --app-deadline 600 --defer-gmail
```

Level: `UNIT_CONFIRMED` (tests/unit/worker-lanes.test.ts: lane membership,
claims, hand-off, per-lane arms and profiles); the two-process loop is
`UNVERIFIED` until a lane run reads `lane_handoff` in the log.

### 2c. The JobRight site map (`sitemap:*`)

A deterministic, read-only map of the logged-in jobright.ai app, kept
under `docs/jobright-sitemap/` so that no model (the phase-C browser
agent, the navigation supervisor, or an agent working in this repo) has
to re-explore or re-read a JobRight page to know what is on it. Routes
are templates (`/jobs/info/{id}`); each carries a structural digest that
is the same for every instance and changes when the page's shape does,
its visible controls with a click-policy verdict, the stable hashed-class
prefixes, the menus / panels the crawl opened and closed, and the page
SCHEMA every instance shares (`src/sitemap/sections.ts`: on a job page the
title, company, location, metadata chips, Apply CTA, requirements text,
skills, resume and cover-letter tools and the Insider Connection panels in
page order; on the feed the card fields), each with the stable prefix that
carried it, so a consumer knows where the description or the contacts live
without reading the page again.

```text
SITEMAP_CRAWL_ENABLED=true   # in .env; the crawl drives tabs in YOUR session
npm run sitemap:crawl -- --cdp --max-pages 25 --concurrency 2 --dry-run   # plan only
npm run sitemap:crawl -- --cdp --max-pages 25 --concurrency 2             # DRY_RUN=true: capture, zero clicks
npm run sitemap:crawl -- --cdp --refresh                                  # DRY_RUN=false: also open/close allowlisted menus
npm run sitemap:export                                                    # docs/jobright-sitemap/{sitemap.json,routes.md,README.md}
npm run sitemap:diff -- --fail-on-drift                                   # latest two crawls; exit 3 when a route's shape changed
```

- Read-only by construction: `src/sitemap/selectors/v1.ts` is the click
  policy as data. A denied name (Apply, Autofill, Already Applied, Remove
  From List, Start Email, Connect, Save, Submit, Share, Report, Sign out,
  …) or a denied shape (submit input, new-tab or outbound link) is never
  clicked, in any mode; only the allowlisted triggers (a feed card's "…"
  menu, the Insider Connection panel expander, an unselected tab, the
  account menu) are opened, and their items are inventoried, never
  clicked. The one click call in `src/sitemap/` is pinned by a test.
- `DRY_RUN=true` (the default) captures only; `DRY_RUN=false` adds the
  open-and-close exploration. `--dry-run` prints the plan and opens nothing.
- Prefer `--cdp`: a launched browser is throttled by JobRight's anti-bot
  layer; the tabs appear in your debug Chrome and are closed afterwards.
- Caps: 4 tabs, 150 pages, 30 minutes, 2 attempts per URL, 6 triggers per
  page, 1.5 s between navigations. A login wall or checkpoint stops the
  crawl without storing the page.
- The store is SQLite (`jobright_sitemap_crawls`, `jobright_sitemap_routes`,
  migration 013); a route older than `SITEMAP_TTL_HOURS` (72) is still
  served but flagged stale and re-crawled unless `--refresh` is off.
  Each crawl writes `artifacts/sitemap/crawl-<id>.json`.
- Commit the export: `docs/jobright-sitemap/` is what the engine and the
  `/jobright-page` command read; `routes.md` renders the reviewed notes
  from `annotations.json` under each route.

Level: the crawl loop is `FIXTURE_CONFIRMED` (synthetic pages, forbidden
controls proven unclicked); live selectors stay `UNVERIFIED_SELECTOR`
until a crawl of your own session promotes them.

**Annotation, consumers and measurement.** `/sitemap-annotate` (a Claude
Code command) partitions the export into route families, briefs one
subagent per slice and merges only what `npm run sitemap:check` accepts
(`sitemap:partition`, `sitemap:merge`). With a committed map the engine
uses it in three places, each inert without it: phase A2 reads the href
behind the map's apply control by its stable selector before the Apply
click; phase C starts the agent on the ATS-known employer link when the
map proves the job page holds no form, and otherwise sends the reviewed
`site_hints` with the task; the navigation supervisor's first cached
context block is the map's JobRight handoff. `npm run sitemap:drift
[--review]` compares the selector registry with the latest crawl and
proposes (never applies) fixes; `npm run sitemap:savings -- --split-at
<iso>` scores the before/after predictions from `navigation_attempts`
(migration 014) and the LLM ledger. `/jobright-page <route>` answers
page-structure questions from `docs/jobright-sitemap/routes.md`.

## 3. Inspect

Read-only, safe-env. JobRight detail (from SQLite, no feed search):

```powershell
npm run inspect -- --job <jobright_job_id>
```

ATS form (field inventory + proposed plan, **no values**). Greenhouse,
Lever, and Ashby URLs all dispatch automatically:

```powershell
npm run ats:inspect -- --url https://boards.greenhouse.io/<board>/jobs/<id> --headed
npm run ats:inspect -- --url https://jobs.lever.co/<company>/<posting-uuid>/apply
npm run ats:inspect -- --url https://jobs.ashbyhq.com/<org>/<job-uuid>/application
```

Expected (greenhouse): report with `identity_verification.passed: true`, a
`proposed_fill_plan`, and `captcha_detected: false` on a normal board page
(dormant CAPTCHA assets are listed under `dormant_markers` and never abort).
Lever/Ashby run the shared read-only inspector on the rendered DOM (no
identity verification exists for them — see
`docs/ats-adapters-lever-ashby.md`) and write an
`artifacts/ats-inspect/<ats>-live/` report. Store the employer URL for the
pipeline while you're at it (any supported ATS URL is accepted and
normalized):

```powershell
npm run run -- --pipeline --app <application_uuid> --url <ATS_APPLICATION_URL>
```

**Failure modes:** landing on the employer's own careers host is not a
refuse — Greenhouse boards do that (`?gh_jid=` on `*.com`). `FORM_NOT_FOUND`
= the page has no application form; `LOGIN_WALL`/`CAPTCHA` = park it, human
gate; unsafe flags error = your shell has fill flags on — this step wants
the safe env.

## 4. Materials

Live resume generation was descoped — you keep 4–5 pre-written domain
resumes and register the right one per application:

```powershell
npm run materials:register -- --application <uuid> --file private\candidate\resumes\swe.pdf --label swe
```

Expected: JSON with `sha256` and a path under `artifacts/`; the same
verified persistence (magic bytes, size, atomic write, re-verify) as every
material. Re-registering replaces the single resume slot.

**Failure modes:** `Missing %PDF-` = not a real PDF (export, don't rename);
`Unknown application` = run discovery first. Level: `UNIT_CONFIRMED`.

## 5. Fill

Plan first, always — read what would be typed before enabling mutation:

```powershell
npm run ats:fill -- --url $ATS_URL                     # plan only, safe env — greenhouse|lever|ashby
```

Then deliberately:

```powershell
$env:FORM_FILL_ENABLED="true"; $env:DRY_RUN="false"; $env:SUBMIT_ENABLED="false"
npm run ats:fill -- --url $ATS_URL --execute --headed --resume private\candidate\resumes\swe.pdf
```

Expected: `verify.passed: true` with per-field read-back results, and
`submit_attempted: false`. This command does not submit employer URLs.
Sandbox/loopback is the exception — see §20. Essays and demographics
are skipped by policy unless the operator opted into those flags;
sponsorship is never invented.

**Failure modes:** refusal naming a flag = working as designed; a failed
`verify` on specific fields = custom widgets; `validation_level` stays
`UNVERIFIED` and nothing downstream will submit it.

#### Workday apply-method route (#275, experiment)

On a Workday tenant, `ats:fill` normally clicks **Apply Manually** and fills
an empty form. `--workday-route autofill` instead clicks Workday's own
**Autofill with Resume**, uploads `--resume`, and lets the tenant's parser
pre-populate the wizard — after which the approved plan fills and `verify`
reads back exactly as on the manual route, so a parsed value that disagrees
with the profile is corrected, never accepted. Work authorization /
sponsorship / EEO are never taken from the parse, and submit gating is
unchanged.

```powershell
npm run ats:fill -- --url $WORKDAY_URL --execute --headed --resume private\candidate\resumes\swe.pdf --workday-route autofill
```

`manual` is the default everywhere, including the `auto:cycle` loop — the
route is reachable only through this flag, so nothing changes until you pass
it. It degrades back to Apply Manually and says why (no resume on disk, no
autofill control on that tenant, parse did not settle in 45s), so a tenant
that does not offer the method is not a failure.

**What to compare per job** (all of it lands in the run's
`artifacts/ats-fill/workday-live/live-*.json`): the `workday apply route:`
note, `timing:` (plan / fill / verify ms), how many fields the fill actually
touched vs. how many the parse had already filled correctly, the `verify`
mismatch list, and whether the submit gate passed. Run both routes on the
same posting where the tenant allows re-application, or on two postings in
the same tenant, and compare per tenant — Workday parse quality is a tenant
configuration, not a Workday-wide constant.

**Selector healing (automatic):** when read-back fails on a field, a
deterministic heal pass rescans the page by label evidence and retries once
— the report's `heal` block shows what recovered. With
`AGENT_FALLBACK_ENABLED=true` a failed heuristic additionally consults the
sidecar (`locate_field`, HTML-based, budgeted); candidates are still
retried and re-verified deterministically. Values always come from the
approved plan — healing relocates fields, never chooses answers.

## 6. Essays

**By default the pipeline does not park for essays** (`ESSAY_REQUIRED_GATE_ENABLED=false`).
Heuristics still classify fields for the proposed plan (textareas never auto-fill),
but EEO/combobox false positives must not block fill. Set
`ESSAY_REQUIRED_GATE_ENABLED=true` only for the human `resume-essay` workflow.

If the gate is on and inspection flagged essay questions, the application parks in
`ESSAY_REQUIRED` with an `ESSAY` review item listing every question.

```powershell
npm run resume:essay                      # list what needs writing
# write your answer into a text file, then per field:
npm run resume:essay -- --application <uuid> --field <field_id> --file C:\essays\why-acme.txt
```

Expected: after the last required field, `review_resolved: true` and state
`FIELD_VERIFICATION`. Your text is stored with `source='human'` and
re-checked from the database at fill time — machine-written essay text is
structurally rejected, not just discouraged.

**Failure modes:** `Refusing to save an empty essay answer`;
`unanswered_fields` in the output tells you what's left.

## 7. Submit

The policy line here is *gated*, not casual. Three flags **and** a
confirmation:

```powershell
$env:FORM_FILL_ENABLED="true"; $env:DRY_RUN="false"; $env:SUBMIT_ENABLED="true"
npm run submit -- --application <uuid> --headed
```

What happens, in order: prior-submission guard → registered-resume check →
lease → PENDING submissions row → per-ATS page gate (greenhouse: wait for
the SPA/Apply shell, then full identity verification incl. job-id match;
lever/ashby: trusted host + login wall + CAPTCHA + form-present —
deliberately weaker, see `docs/ats-adapters-lever-ashby.md`) → fill +
essays + upload + read-back verification (**must** pass or it refuses to
click) → the confirmation prompt naming company, role, URL, attempt,
resume sha256, and plan counts → one click → deterministic receipt
verification (explicit confirmation text + screenshot).

Submit always opens a **new** browser on the stored employer URL **unless**
this pipeline run just filled the same app with `--submit`. Then the click
is on that filled page: resume upload, completeness, confirmation. A
successful fill without `--submit` still does not leave the form sitting
there for a later `submit` command.
Greenhouse company-domain boards (Jump Trading, Datadog, …) first-paint as
a posting or an empty shell with the real form in a Greenhouse `embed/job_app`
iframe. Fill and submit share the same recovery before the identity gate:
wait for a form / Apply / iframe, hop the embed even if its document is
not readable yet, then click Apply. Listing-page search chrome does not
block that hop. The pre-click completeness scan treats Greenhouse
React-select comboboxes as answered when `.select__single-value` is set —
the filter input stays empty after a pick and is not an unanswered text
field. Without `--yes` when
`SUBMIT_REQUIRES_LOCAL_CONFIRMATION=false`, the click is still refused
after that gate.

Lever/Ashby differences: essay answers on file for those ATSes fail closed
BEFORE any page mutation (`FAILED_BEFORE_CLICK` + MANUAL review item — the
essay filler isn't wired for them yet), and the selector healer is
greenhouse-only.

Expected outcomes:

| Outcome | Meaning | Exit |
| --- | --- | --- |
| `SUBMITTED_VERIFIED` | Receipt captured; state `SUBMITTED`; resubmission now impossible | 0 |
| `UNCERTAIN` | Clicked but unverifiable; review item; auto-resubmit blocked | 3 |
| `FAILED_BEFORE_CLICK` | Refused before clicking; state `FAILED_RETRYABLE` | 1 |
| `REJECTED_AFTER_CLICK` | Clicked, and the ATS refused it ON THE PAGE — an explicit refusal banner (Ashby "flagged as possible spam"), or the form still rendered with a visible validation error ("Missing entry for required field: X"); definitive not-submitted; state `FAILED_RETRYABLE`; refusal text in the reason; a validation error additionally opens a MANUAL "Answer needed" item naming the field | 1 |
| `REFUSED` | A guard fired; nothing happened | 1 |

Live fill/submit pages open as a new tab in the operator's debug Chrome
(`AGENT_CDP_URL`, the same signed-in profile navigation uses) whenever
`NAVIGATION_ENABLED` is on and the endpoint attaches; otherwise they launch
the operator's `BROWSER_CHANNEL` (default `chrome`). Offline fixtures keep
the bundled Chromium. Why: invisible reCAPTCHAs score a profile-less,
automation-launched browser as a bot — Ashby refused a real submission as
"possible spam" twice on 2026-08-30 (headless bundled Chromium, then headed
installed Chrome). The tab is closed and the session detaches afterwards;
the operator's Chrome is never closed.

Receipts land in `artifacts/applications/<uuid>/submission/`.

`--yes` is honored **only** when `SUBMIT_REQUIRES_LOCAL_CONFIRMATION=false`;
it cannot bypass the interactive prompt. Unattended submission additionally
requires `MAX_UNATTENDED_SUBMISSIONS_PER_RUN > 0` — the cap is persisted per
run in SQLite, and 0 (default) always refuses.

Level: `FIXTURE_CONFIRMED` (fill+submit+receipt against the confirmation
fixture). Live submission is yours to run — start with the sandbox board in
[current-state-and-phase56.md](./current-state-and-phase56.md) §4.2.

## 8. Review

```powershell
npm run review                            # all open items
```

Uncertain submission — check your email / the board first, then:

```powershell
npm run review:resolve -- --id <item_id> --outcome submitted        # receipt exists
npm run review:resolve -- --id <item_id> --outcome not-submitted --requeue  # nothing went through
```

`submitted` marks the row VERIFIED and moves to `SUBMITTED`;
`not-submitted --requeue` fails the attempt's idempotency key and re-queues.
Nothing automatic ever resolves an uncertain submission.

## 9. Contacts and personas

Contacts (after a verified submission):

```powershell
npm run contacts:extract -- --application <uuid> --headed
```

Expected: contact rows with `source_category` (`school` = alum → alum
subject line later). Zero contacts is valid and completes the application.
**Caveat:** contact selectors are built from a synthetic fixture and are
live-`UNVERIFIED` — if extraction finds nothing on a page that clearly shows
contacts, capture it with the recorder and promote real selectors.

**Insider Connection email triage** (needs `LINKEDIN_ENRICHMENT_ENABLED=true`
— each lookup spends a JobRight contact credit):

> Console-first: the whole outreach pipeline is three buttons on the
> application's page in the console (Outreach card: Find insider emails →
> Write outreach emails → Save Gmail drafts) — no command needed. The
> CLI below remains for scripting.

```powershell
npm run contacts:insider -- --application <uuid> --headed
```

Walks the job page's Insider Connection area, opening ONLY the
**From Your School** and **Beyond Your Network** panels (never From Your
Previous Company), clicks each person's email icon, and on
"Contact Info Found!" clicks **Connect Now** and scrapes the email address
ONLY out of the Connect Via Email modal — JobRight's drafted subject/body
is never captured, and **Start Email is never clicked** (nothing sends).
"Contact Info Not Found!" people are skipped. A leftover
"Contact Info Found!" toast after Cancel is dismissed before the next
lookup — otherwise later people short-circuit on the first popup and
never open a new modal. Jobs with no insider panels
skip cleanly. The person's **display name** is also captured — from their
public row card in the panel (never from the modal) — so generated
outreach greets "Hi Alex," instead of "Hi there,"; a card whose text does
not read unambiguously as a name stores null and the email falls back to
"Hi there,". Output: the deduped email list on stdout, contact rows
(name + email + source) for the outreach step, and a REDACTED artifact
under `artifacts/contacts/` (full addresses and full names never enter
the pushed repo — names redact to "Alex Y.").
Selector basis is the operator's 2026-08-18 screenshots and stays
live-`UNVERIFIED` until a real run confirms it.

Personas — the only legal source of project claims in outreach:

```powershell
copy private\candidate\personas\default.example.json private\candidate\personas\default.json
# edit: put your REAL projects in (name, summary, tools, relevance_tags)
```

Add more personas (`ml.json`, `quant.json`, …) as you learn which domains
you email most; pick one per generation with `--persona <id>`.

## 10. Email generation

An LLM boundary (shared client: Anthropic preferred, then OpenAI, then
Kimi/Moonshot; `LLM_PROVIDER=anthropic|openai|kimi` forces one — a forced
provider with a missing key refuses loudly instead of silently swapping).
It is a spend surface, so it is fail-closed:

```powershell
# .env:  EMAIL_GENERATION_ENABLED=true, plus an LLM key — ANTHROPIC_API_KEY=sk-ant-… (preferred;
#         model via ANTHROPIC_LLM_MODEL, default claude-opus-5. The applier's screener/essay
#         surfaces run ANTHROPIC_APPLIER_MODEL — UNSET it inherits ANTHROPIC_LLM_MODEL; set it
#         to a cheaper tier only if you accept that tradeoff on real application answers),
#         OPENAI_API_KEY=sk-… (EMAIL_LLM_MODEL),
#         or MOONSHOT_API_KEY=sk-… (Kimi K3 via api.moonshot.ai; model via KIMI_LLM_MODEL, default kimi-k3)
npm run email:generate -- --application <uuid> --persona swe
```

What the model gets: your template (`prompts/outreach-email.v3.md` — your
2026-08-25 version), the persona JSON, the contact, and the job context
including the posting description. What it cannot do: every rule is
deterministically re-checked after generation — subject must start
`Hopkins sophomore interested in ` and name the company, every project
bullet must name a real persona project that appears in the body, no claim
that someone referred you (asking *for* a referral is required), no school
ties for non-alums, no unfilled `[bracket]` placeholders, signature +
LinkedIn URL (`https://www.linkedin.com/in/shubham-kale-8ab044288/`) plus
the three signature lines, and an email-only contact (from
`contacts:insider`) must be greeted exactly `Hi there,` — a guessed name
counts as an invented fact. Any violation → `REJECTED`: row recorded,
review item opened, **no draft possible**, exit 3.

Expected: `validation_status: "VALIDATED"` with the full email printed for
your inspection. If the application is still in the outreach states it
advances to `EMAIL_GENERATED`; a `COMPLETED` app (pipeline skipped
generation because the flag was off) stays `COMPLETED` — the email row
is enough for `gmail:draft`.

**Failure modes:** flag/key refusals name what's missing; persona missing →
copy the example first; repeated `REJECTED` for the same rule usually means
the persona projects don't fit the contact — improve the persona, not the
validator.

### Gmail drafts (the triage → template → draft pipeline)

The full Insider-Connection pipeline, end to end:

```powershell
# .env: LINKEDIN_ENRICHMENT_ENABLED=true, EMAIL_GENERATION_ENABLED=true,
#       GMAIL_DRAFTS_ENABLED=true, plus an LLM key
npm run contacts:insider -- --application <uuid> --headed   # 1. emails
npm run email:generate  -- --application <uuid> --contact <contact_id>  # 2. filled template
npm run gmail:draft     -- --application <uuid> --contact <contact_id> --headed  # 3. draft
```

`gmail:draft` opens your signed-in session (CDP debug Chrome preferred,
saved storage state otherwise), clicks **Compose**, fills To / Subject from
the VALIDATED generation, inserts the body as HTML so **Shubham Kale** is a
hyperlink to your LinkedIn, and clicks **Save & close** — Gmail autosaves
the draft. **Send is a forbidden selector and is never clicked;
nothing in this repo can dispatch mail.** The run then verifies by opening
Drafts search (`in:draft to:<address>`) and checking the subject appears;
the result row lands in `gmail_drafts` (one per application+recipient —
re-running a verified draft is a no-op). You review and hit Send yourself,
from your own Gmail. Selector basis is live-`UNVERIFIED` until your first
headed run.

### Apply-yourself outreach (console)

You apply on JobRight. Dispatch only drafts the emails. One prompted click,
not an autonomous worker — paste a JobRight link on **Outreach** (primary
nav) and it enqueues the job, finds insider emails, writes the template,
and saves Gmail drafts. The application stays `QUEUED` (apply state is
untouched) and is excluded from auto-apply so an armed session cannot
submit it.

```powershell
# .env: LINKEDIN_ENRICHMENT_ENABLED=true, EMAIL_GENERATION_ENABLED=true,
#       GMAIL_DRAFTS_ENABLED=true, plus an LLM key
npm run console
# then: Outreach → paste https://jobright.ai/jobs/info/<id> → Run outreach
# or:
npm run outreach -- --jobright https://jobright.ai/jobs/info/<hex> --headed
# attach the exact file you submitted:
npm run outreach -- --jobright https://jobright.ai/jobs/info/<hex> --resume private/candidate/resumes/general.pdf --headed
```

**Every draft carries your resume** (operator directive 2026-09-13). With
`--resume <pdf>` that file is registered as the application's resume and
attached. Without it, the role's policy resume
(`application-education-policy.json`, the file the loop would have
submitted) is registered after the job's role is read, and the run's notes
name it (`resume for drafts: role policy resume general.pdf …`), so pass
`--resume` if you applied with something else. A resume already registered
is only replaced by an explicit `--resume`. The recipient sees
`First_Last_Resume.pdf` (from `public-profile.json`), never the sha-named
artifact.

Debug Chrome must be signed into JobRight
**and** Gmail (`npm run chrome:debug:jobright`, or the dedicated
`chrome:debug:gmail` on 9223 when `OUTREACH_CDP_URL` is set). Nothing sends.
Review the Drafts folder yourself.

The three buttons on an application's Outreach card remain for retries.

### Rewriting drafts in place — `outreach:rewrite` (prompt v4, 2026-09-18)

The outreach template moved to `prompts/outreach-email.v4.md` after an
OpenGov PM called the v3 bullets "technical buzzword soup". v4 bullets say
who had the problem and what changed, name at most one tool, and are
enforced by `readabilityViolations` (word, sentence and tool-density caps;
the hard word ceiling sits ABOVE the prompt's target on purpose — see the
comment on `BULLET_MAX_WORDS`). New drafts use it automatically. Existing
unsent v3 drafts can be rewritten in place — body text only; recipient,
subject and the attached resume are untouched, nothing is sent, nothing is
deleted:

```powershell
npm run outreach:rewrite -- --since 2026-09-16              # dry run: lists drafts + whether v4 text exists
npm run outreach:rewrite -- --since 2026-09-16 --email a@b.com --apply   # one draft, for proof
npm run outreach:rewrite -- --since 2026-09-16 --company Acme --apply    # then batch
```

`--apply` generates a v4 body where none is VALIDATED yet, then drives the
open draft in the Gmail debug Chrome (`resolveGmailCdpUrl()`; stop
`outreach:worker` first — two writers on one Gmail lose drafts). Status:
the dry run and generation are proven; opening an existing draft
programmatically is still being worked (state and next steps in
`docs/roadmap/outreach-v4-rewrite-2026-09-18.md`). Treat `--apply` as
UNVERIFIED until that doc says otherwise.

## 11. Outlook drafts

Nothing in this repo can dispatch mail — banned identifiers are enforced by
`npm run check:forbidden` over code *and* docs. Drafts only:

```powershell
$env:OUTLOOK_DRAFTS_ENABLED="true"; $env:DRY_RUN="false"
npm run draft:create -- --application <uuid> --contact <contact_id> --headed
npm run draft:verify -- --draft <draft_id> --headed
```

Expected: `status: "SAVED"`, then `verified: true` after re-opening the
Drafts folder and matching subject/recipient (+ body-hash comparison).
**The Drafts folder is the review surface**: read the email there, edit it,
or delete it — sending is your manual decision in Outlook, never the tool's.

**Failure modes:** contact without an email address can't be drafted
(connect on the platform instead); duplicate recipient per application is
refused by a unique index; Outlook's DOM churns — if compose selectors
miss, run `--headed`, fix `src/outlook/selectors.ts`, and rely on
`draft:verify` as the acceptance check. Level: composer/gates
`UNIT_CONFIRMED`; live Outlook flow `UNVERIFIED`.

## 12. Dashboard

```powershell
npm run dashboard        # → http://127.0.0.1:8788/
```

Read-only over SQLite: summary, applications (filter `?state=`), review
items, submissions, drafts. Binds 127.0.0.1 only (config rejects anything
else); every non-GET method is 405 — mutation routes don't exist.

## 13. Pipeline

The sequential driver that chains §3–§7 with all the same gates:

```powershell
npm run run -- --pipeline --app <uuid> --headed              # advances until a gate/review
npm run run -- --pipeline --app <uuid> --headed --submit     # includes gated submission
npm run retry -- --app <uuid>                                # one FAILED_RETRYABLE → QUEUED (requeues even at cap 3)
npm run retry                                                # every FAILED_RETRYABLE app (finalizes at cap 3)
```

It stops — with a review item where human input is what unblocks — on:
missing resume, missing employer URL, unsupported ATS, CAPTCHA, login wall,
essays, failed fill verification, and **always** at `READY_TO_SUBMIT`
unless you passed `--submit` (which still runs the §7 confirmation).
Anything with an open review item is yours until resolved.

## 14. Agent authoring

Phase 6 J1: a browser-use sidecar that reads an application page through
your debug Chrome and proposes selector candidates for **you** to review —
it never fills, never submits, never touches application state.

One-time (deliberate — it is inert until you do this):

```powershell
cd agent
python -m venv .venv
.venv\Scripts\pip install -e .        # pins browser-use==0.13.7
cd ..
```

Run:

```powershell
npm run chrome:debug:jobright          # sidecar attaches to this Chrome
$env:AGENT_AUTHORING_ENABLED="true"
npm run agent:author -- --url $GREENHOUSE_URL
```

Expected: `status: "ok"` and a candidate map under
`artifacts/agent-authoring/<runId>/candidate-map.json` marked "Human review
required". Promote what you accept into fixtures deliberately — raw agent
output never becomes runtime selectors.

**Failure modes:** flag refusal (by design); `browser-use not installed` =
skip the venv step above; malformed sidecar output is rejected by the zod
contract rather than trusted.

---

## Flag reference

| Flag | Default | Gates |
| --- | --- | --- |
| `DRY_RUN` | `true` | Every mutation (fill, submit, resume download, drafts) |
| `FORM_FILL_ENABLED` | `false` | Fill + submit |
| `SUBMIT_ENABLED` | `false` | Submit only |
| `SUBMIT_REQUIRES_LOCAL_CONFIRMATION` | `true` | Per-submission human prompt |
| `MAX_UNATTENDED_SUBMISSIONS_PER_RUN` | `0` | Unattended cap (0 = never) |
| `MATERIALS_DOWNLOAD_ENABLED` | `false` | Descoped live resume generation |
| `EMAIL_GENERATION_ENABLED` | `false` | The LLM spend surface |
| `OUTLOOK_DRAFTS_ENABLED` | `false` | Draft creation |
| `AGENT_AUTHORING_ENABLED` | `false` | Phase 6 J1 sidecar |
| `AGENT_FALLBACK_ENABLED` | `false` | Sidecar escalation in the fill healer (6a′) + nav agent phase |
| `NAVIGATION_ENABLED` | `false` | Navigation: clicking Apply on JobRight (mutates applied-state) |
| `JOBRIGHT_MARK_APPLIED_ENABLED` | `false` | After a verified submission, click the job card's "Already Applied" in the JobRight feed (§2b) |
| `SITEMAP_CRAWL_ENABLED` | `false` | Read-only crawl of the logged-in JobRight app into the site map (`sitemap:crawl`, §2c); opens/closes allowlisted menus only with `DRY_RUN=false`, never Apply / Already Applied / Start Email |
| `GMAIL_VERIFICATION_ENABLED` | `false` | Gmail verification retrieval during nav — browser mailbox scan primary (no token); REST only if a token exists |
| `ESSAY_REQUIRED_GATE_ENABLED` | `false` | Hard-stop on heuristic essay detection (`ESSAY_REQUIRED`); off until heuristics are better |
| `OUTLOOK_VERIFICATION_ENABLED` | `false` | Read-only Outlook mailbox scan for submit verification codes (§17) |
| `ATS_DISCOVERY_ENABLED` | `false` | Enqueue from public ATS board APIs (`discover:ats`, §21) — creates jobs + applications |
| `OUTREACH_CDP_URL` | *(empty)* | Run the Gmail tail (drafts + verification-code reads) in its OWN debug Chrome so it never competes with the applier for the browser a live fill is typing into. Start it with `npm run chrome:debug:gmail`, then point this at it (e.g. `http://127.0.0.1:9223`) and sign into Gmail once in that window. Empty, unreachable, or not signed in ⇒ the Gmail tail uses `AGENT_CDP_URL` exactly as before — a second browser is an optimisation, never a precondition for drafting. |
| `SUPABASE_SYNC_ENABLED` | `false` | One-way aggregate status mirror to Supabase (`cloud:sync`, §25) — never PII, never read back; also gates `cloud:schema -- apply` (§26), `invites:mint --load` and `invites:roundtrip` (§24) |


Console-only (not capability flags): `CONSOLE_HOST` (`127.0.0.1`,
validated unless hosted mode is on) and `CONSOLE_PORT` (`8899`). The
console process `.env` is the ceiling for every flag above — see §16.

The banned send-style APIs have no flag — they are impossible, enforced by
`npm run check:forbidden` (Outlook send identifiers AND every Gmail send
endpoint — messages and drafts, dotted and slashed — plus the send/modify
scopes). Gmail is readonly + compose at most (drafts only, §28); your own
`gmail:auth` grant stays readonly-only.

## 14a. Answering everything (the autonomy unblockers)

Measured across the live fill reports, the things stopping applications
were not the safety gates — they were three plumbing failures that sent
answers you already had to a human.

**Advisory notes no longer freeze an application.** The pipeline halts on
any open review item, which is right for "sign in" or "solve the captcha"
and wrong for "we could not map one dropdown". One Lever form produced 20
of the latter. Field-level notes (`Answer needed:`, `New question
learned:`, `Submit selector proposal`) are now advisory: they stay in the
queue, but the application keeps going and the submit-side completeness
scan still refuses anything genuinely incomplete.

**A held answer is now placed onto the page's options** when the literal
matcher can't (`SCREENER_LLM_MATCH_ENABLED` — the same flag as label
mapping). "JobRight" against 13 options, "Remote" against Yes/No. The
model may only CHOOSE from the page's own list and its choice is checked
verbatim before filling; it can never author a value, and abstention parks
exactly as before.

**Healing is on for every ATS.** It was Greenhouse-only, so on Lever,
Ashby, Workable and Workday a single read-back miss was terminal. The
healer's locator is vendor-free label similarity that re-verifies
deterministically.

**Machine-named fields get a real question.** `cards[<uuid>][field0]`,
`Type your response`, `field_33` are recognised as non-questions and
resolved from the nearest legend/heading instead of being skipped as
unmapped.

**Budget walls are visible.** A navigation budget wall used to set
`FAILED_RETRYABLE` and leave nothing in the queue; 21 accumulated unnoticed.
It now writes an advisory note (so it is countable without freezing anything).

**`agent_unavailable` is not a budget wall.** If the deterministic phases do
not resolve and the agent phase cannot start, the report says
`wall: "agent_unavailable"` — nothing was spent, nothing was tried. The trace
names the cause, usually `CDP Chrome unreachable at http://127.0.0.1:9222`.
Fix it by starting Chrome with `--remote-debugging-port=9222` before the run,
or by granting `CDP_AUTOLAUNCH_ENABLED` to the session. Until then every app
the deterministic phases miss ends here, and none of them are retryable by
waiting.

**JobRight's Apply tab opens blank.** The autofill CTA opens an empty tab and
assigns its location afterwards — often only once the customize-resume
interstitial is answered. Navigation now waits for that tab to leave
`about:blank` before reading it, and leaves an unread tab OPEN rather than
closing the only link to the posting.

### EEO / demographics

These already fill — from your own encrypted sensitive profile, and from
nothing else. If they are being skipped, one of three things is true:

1. no sensitive profile on disk (`npm run cli -- candidate:encrypt-sensitive`),
2. the field carries no canonical mapping, or
3. the value for that canonical key is empty.

The rule that never changes: a demographic answer is never inferred,
defaulted, or generated. No value on file ⇒ the field is left blank.

### Essays (`ESSAY_AUTOFILL_ENABLED` or `SCREENER_PREDICT_LLM_ENABLED`)

```ini
ESSAY_AUTOFILL_ENABLED=true
# or SCREENER_PREDICT_LLM_ENABLED=true — same generate-and-fill path
```

Generates essay answers from `private/candidate/about-me.md` and fills
them. Requires that file and an LLM key. Generated text must pass the
same validation a review draft does (length bounds, no placeholder
brackets, no model self-reference), and each answer is recorded on its
plan entry, so the run artifact shows exactly what an employer received.

**Worth knowing once:** essay prose is the part a human reads, and unlike
a dropdown it cannot be verified by read-back. A model writing from your
about-me can still phrase a claim more strongly than the source supports.
Check the first few in the artifacts. Both flags off, or context missing,
or the draft rejected ⇒ the essay parks with the real reason.

## 14b. Company-hosted forms (generic adapter — always on)

Most employers do not use Greenhouse, Lever, Ashby, Workable or Workday.
In the live corpus, 10 of 41 resolved URLs had no supported ATS — and every
one was a **different** host (tesla.com, careers.ibm.com, jobs.gusto.com,
jobs.jobvite.com, citadel.com, ycombinator.com). Adding vendors one at a
time never catches up with a tail like that, so those applications used to
dead-end at `UNSUPPORTED_ATS`.

The generic adapter has **no flag of its own** (operator directive
2026-08-14 — the old `GENERIC_ATS_ENABLED` gate parked the whole long tail,
and the console never granted it, so armed sessions could not use the
adapter at all). Detection and planning are read-only; mutation requires
`FORM_FILL_ENABLED` / `DRY_RUN=false` / `SUBMIT_ENABLED` exactly like every
other adapter. An armed session's revival sweep re-opens apps previously
parked `UNSUPPORTED_ATS` whose URL an adapter now claims (once per app,
capped per sweep).

If no vendor adapter claims the page, fill uses generic. That includes
SPA shells with inputs and no `<form>` tag (Paylocity, 2026-08-19) and
hosts that used to be a hard skip (iCIMS, Oracle/Taleo). A vendor
allowlist throw at plan time is a bug; the real blockers are login,
captcha, completeness, and submit gates. `UNSUPPORTED_ATS` remains only
for URLs that fail transport (non-https) or are JobRight itself.

A company-hosted form is filled, verified, resume-uploaded and
submitted through **the same path as any vendor** — same approved plan,
same completeness scan, same submit gates.

**Trust comes from provenance, not from a host allowlist.** The URL was
resolved from a JobRight posting you queued and passed the employer
congruence check, so there is no second allowlist to maintain. Two things
still refuse: non-https, and jobright.ai itself. A URL on a *vendor's* host
that the vendor's own validator rejected stays rejected — it is never
downgraded to heuristics.

**What is different from a vendor adapter, honestly:**

- **Confirmation is stricter, not looser.** A vendor proves "submitted" with
  a product DOM marker. Here, confirmation requires the confirmation text
  *and* the form's fields to be structurally gone (a fingerprint taken
  immediately before the click). A page still showing the same inputs is
  never confirmed, whatever the footer says. Ambiguity routes to the
  existing uncertain-submission review item, exactly as on Lever.
- **No essay fill.** Essay execution is Greenhouse-bound, so an application
  carrying essay answers is refused before the submit gate rather than
  submitted incomplete.
- **No form reset.** Reload the page to start over.

## 15. Navigation (autonomous employer-URL resolution)

`APPLICATION_OPENING` can resolve the employer application URL itself
instead of dead-ending on a MANUAL review item. If an application is
already at fill (`NATIVE_AUTOFILL_RUNNING`) with no stored employer URL
— enqueue reused a mid-fill row, or the URL was wiped — and
`NAVIGATION_ENABLED` is on, the pipeline returns it to
`APPLICATION_OPENING` rather than parking. A leftover "Employer
application URL missing" review does not halt that recovery.

Three phases, each gated:

1. **Deterministic (`NAVIGATION_ENABLED=true`)** — open the JobRight job
   page, read external apply hrefs (zero mutation), else click the
   standard Apply control and capture the popup/same-tab URL (2-click
   cap). JobRight's "Customize Your Resume" modal is skipped immediately
   via **Apply Without Customizing** (never Fix My Resume, never the X).
   A captured URL that lands on a login wall is never stored — it
   becomes the agent's starting point.
2. **Agent (`+ AGENT_FALLBACK_ENABLED=true` + debug Chrome running)** —
   browser-use sidecar attached to your CDP Chrome
   (`npm run chrome:debug:jobright`). Hard rules: never fills application
   fields, never clicks submit, stays on allowed domains, stops on
   captcha/phone walls. Account walls use the vault
   (`private/ats-accounts/`, created on demand); caps: 3 spawns × 25
   steps × 180s, 8-minute total.
3. **Gmail micro-turn (`+ GMAIL_VERIFICATION_ENABLED=true`)** — when a
   site emails a verification code/link, the orchestrator polls your
   mailbox readonly (10 × 6s), parses deterministically, and re-invokes
   the agent with the code. One-time setup:

```powershell
npm run gmail:auth -- --email <mailbox> --client-id <id> --client-secret <secret>
$env:GMAIL_VERIFICATION_ENABLED = "true"   # gmail:check reads the mailbox, so the flag gates it too
npm run gmail:check       # read-only smoke
Remove-Item Env:GMAIL_VERIFICATION_ENABLED
```

(Desktop-app OAuth client, scope `gmail.readonly` only — a token carrying
any wider scope is refused before it is stored.)

Run it standalone or let the pipeline call it:

```powershell
npm run nav:resolve -- --app <application_uuid>
npm run run -- --pipeline --app <application_uuid>
```

**Employer congruence gate.** Every candidate URL — anchor, click
capture, or agent answer — must belong to the job's own company before it
is stored: the org slug embedded in every supported-ATS URL is checked
against the company name (tokens, initials, parenthetical aliases). A
wrong-employer answer from the agent gets one corrective retry (the goal
names the company explicitly), then parks as a `mismatch` wall with a
review item naming both companies. A URL already held by another live
application parks as `duplicate_url` naming the sibling. This exists
because a live session returned one company's application page for three
unrelated jobs — host-only acceptance let it through. Armed sessions also
run an **employer-URL audit** at start: pre-submit apps holding a
wrong-company URL are repaired automatically (URL cleared, app
re-navigates); anything past submit parks for you.

A placeholder company name from manual enqueue
(`Unknown company (manual enqueue)`) is uncheckable — it cannot produce a
mismatch, and fill will not refuse a nav-resolved URL on that basis.

Walls route to existing states: employer login/phone → MANUAL review;
captcha → `CAPTCHA_REQUIRED`; budget → `FAILED_RETRYABLE`; wrong-employer
`mismatch` and `duplicate_url` → `FAILED_RETRYABLE` with a named review
item; JobRight auth loss → `AUTH_REQUIRED` (re-login and retry). Artifacts under
`artifacts/navigation/<runId>/` never contain credentials, codes, or
magic-link URLs. When nav ran in your CDP Chrome, inspection and fill
re-attach to the same Chrome so employer cookies survive
(`nav_session: cdp` on the job row); unreachable CDP falls back to the
ephemeral browser.

Level: everything here ships `UNIT_CONFIRMED`/`FIXTURE_CONFIRMED` (fake
sidecars, routed fixtures, injected fetch). The first live nav run is
yours — success is only claimed from the deterministic read-back (URL
stored + ATS validation), never from the agent's self-report.

---

## 16. Operator console (web UI)

A local web console for everything above: browse applications and their
timelines, resolve review items, launch pipeline/nav/submit runs with live
output, and confirm submissions in the browser instead of the terminal.

The console opens on **Home** — the non-technical front door. One button
("Start applying") arms a default two-hour session and launches the
worker; while running, the same card shows time left, applications
worked, and submissions in plain words, plus a Stop button. Below it,
**Needs you** turns every open review item into a to-do in normal
language ("Answer 1 written question — Cohere — a draft is ready for
you"), each linking straight to the application. Submitted applications
and a setup checklist (JobRight login, Outlook, applying on/off) fill the
rest of the page. The sidebar shows Home / Needs you / Applications / **Outreach** /
Settings; Overview, Insights (charts over the run history — fills per
day, pipeline states, jobs by source, CAPTCHA walls), Runs, Enqueue, and
Fill outcomes — the
operator-grade pages — live under a collapsed **advanced**
group. Custom session limits (duration/caps, arm-only) remain on
Overview's arm card. **Outreach** is the apply-yourself email pipeline
(paste a JobRight link; drafts only) — see §10.

```powershell
npm run frontend:install     # once
npm run frontend:build       # after any frontend change
npm run console
```

The console prints a URL with a `#token=` fragment — **open that exact
URL**. The fragment never reaches the server (so it cannot appear in logs);
the page stores it for the tab and strips it from the address bar. A fresh
tab without it can still read, but every mutation returns 401 until you
paste the token into Settings.

Two security properties hold on every request: the server binds
`127.0.0.1` only (`CONSOLE_HOST` is validated like `DASHBOARD_HOST`), and a
`Host` header naming anything but localhost is refused 403 — that is what
stops a hostile page in your browser from reaching the API by DNS
rebinding.

There is no other mode. The hosted console — a public bind behind a
Supabase token — was removed on 2026-09-28 with the hosted engine;
`CONSOLE_HOSTED_MODE_ENABLED` is no longer read, and `CONSOLE_HOST`
accepts loopback only whatever else is set.

The read-only dashboard (§12) is unchanged and still GET-only. The console
is a separate server; run either or both.

### The capability ceiling

**The shell that starts the console decides what any run can do.** The UI
can only narrow that, never widen it — a flag reaches a child run only if
the shell had it *and* you opt into it in the launch dialog. Start the
console with exactly the capability you intend to use that session:

```powershell
# read-only session (browse, resolve reviews, enqueue)
npm run console

# a session that may fill and submit
$env:FORM_FILL_ENABLED="true"; $env:DRY_RUN="false"; $env:SUBMIT_ENABLED="true"
npm run console
```

Settings shows the live ceiling. Two values are **forced** on every
console-launched run regardless of your shell:
`SUBMIT_REQUIRES_LOCAL_CONFIRMATION=true` and
`MAX_UNATTENDED_SUBMISSIONS_PER_RUN=0` — the unattended submit branch is
unreachable from the console, so a click always requires your explicit
confirmation.

### Runs

Runs execute as child processes (`src/console/runner.ts`), one at a time.
They call the same functions the CLI calls, so a console run and a CLI run
do the same thing; the console adds a live log stream (SSE, falling back to
polling), the flags the child actually received, cancel, and a persisted
history under `artifacts/console/runs/<id>/`.

### Submitting from the browser

When a submit run reaches the confirmation point, the terminal prompt is
replaced by a modal showing the same facts it printed — company, role, URL,
attempt, resume sha256, plan counts. Type the company name to arm the
button. Everything else about submission is unchanged: same env triple,
same approved-plan policy, same pre-click verification, same single click.

It fails closed in every direction: no answer within five minutes, a closed
tab, a dropped stream, or a stopped console all count as *declined*, and a
decline refuses before the `SUBMITTING` transition, so the application stays
`READY_TO_SUBMIT` and can be retried.

### Review queue

Every review kind is resolvable here, including the ones with no CLI
resolver: uncertain submissions (submitted / nothing-was-submitted, with
optional requeue), essay answers (typed by you — never machine-written),
requeue after clearing an auth or captcha wall, requeue an unsupported-ATS
item with a corrected employer URL, abandon, and dismiss. The server
re-checks the kind/action matrix and the application's current state, so a
stale page cannot force an illegal transition — if the application has
moved on, the item resolves without a transition and the response says so.

### Gmail setup

Settings drives the same one-time OAuth flow as `npm run gmail:auth`: start
it, open the consent URL, paste the localhost URL you land on. Scope is
pinned to `gmail.readonly`, and a grant carrying anything wider is refused
before it is stored. `gmail:check` needs `GMAIL_VERIFICATION_ENABLED` in
the console's own shell (it runs in-process).

### Dev mode

```powershell
npm run console        # API on 8899
npm run frontend:dev   # vite on 5173, proxying /api
```

Paste the token into Settings in dev mode — the `#token=` URL points at
8899.

Level: the server, run protocol, flag ceiling, and confirmation transport
are `UNIT_CONFIRMED`; the review resolvers and submit seam are
`FIXTURE_CONFIRMED`. **The browser UI itself is `UNVERIFIED`** — it builds
and serves, but no page has been exercised in a real browser. Your first
session is the promotion event.

## 17. When Submit stays greyed out

Some employers gate the submit button behind an emailed verification code.
The form still looks normal, so the login-wall detector does not fire and
field verification passes (the code input is not in the approved plan) —
the only symptom is a disabled button.

The submit path now diagnoses that before giving up, and the refusal names
the cause: a verification prompt (with the address it was sent to), the
required fields that are still invalid, or the visible validation errors.

To let it recover automatically, enable a mailbox reader in the shell:

```powershell
$env:OUTLOOK_VERIFICATION_ENABLED="true"   # reads your Outlook web session
# or
$env:GMAIL_VERIFICATION_ENABLED="true"     # browser mailbox scan (no token needed); REST only if gmail:auth token exists
```

The run then fetches the code, types it in, waits for the button to enable,
and clicks once. Codes are transient: held in memory, typed once, never
written to SQLite, artifacts, or logs. With no reader enabled the run fails
before the click and opens an `AUTH_REQUIRED` review item naming the wall.

Both readers are read-only. The Outlook path navigates and reads DOM in
your existing session — compose and send remain banned by
`src/outlook/sendGuards.ts` and the forbidden-identifier check.

Level: `FIXTURE_CONFIRMED` against a fixture form that disables Submit
until a six-digit code is entered. The Outlook mailbox selectors are
synthetic and `UNVERIFIED` against a real inbox; the Gmail path reuses the
parser already used by navigation.

## 17b. Stage-1 self-improvement loop

The analyze→fix→PR cycle that has driven this repo's recent fixes, with the
human courier steps removed. Three pieces:

1. **Artifact autopush** (`ARTIFACT_AUTOPUSH_ENABLED=true`): after an armed
   session ends, the worker commits `artifacts/` and pushes to the current
   branch. Only `artifacts/` is ever staged — pre-staged code changes are
   set aside, never swept along — and the pre-commit secret gate runs
   normally (`--no-verify` is never used; a hook refusal aborts the push
   loudly). Session reports gain `artifact_autopush`.
2. **`/improve`** (`.claude/commands/improve.md`): one bounded improvement
   cycle for any Claude agent — analyze the newest run artifacts, score the
   previous cycle's prediction, fix at most three things with regression
   tests, run the full gate, open a PR whose body states a falsifiable
   prediction for the next session. A protected-paths list (guards, secret
   checks, house rules) is off-limits to the loop by construction.
3. **Standing wake**: a scheduled Claude session polls master for new
   artifact pushes and runs `/improve` when it finds them.

You keep exactly two touches per cycle: **merge the PR** and **arm the next
session**. Arming stays human by contract; nothing in this loop can widen a
capability, weaken a gate, or submit anything.

## 18. L3 — armed unattended sessions (contract)

L3 lets the console click Submit **without a per-application confirmation**,
but only inside a **timed, capped, operator-armed session**. This section
is the contract; §18.1 below is the runbook.

**Arming.** From the console you arm a session: a duration (clamped 15–240
minutes, default 120) and caps — max submits (default 10) and max apps
attempted (default 25). Arming is bearer-token-gated like every console
mutation. The armed session is a single `automation_runs` row (stage
`l3_session`); its unattended-submission budget is that row's persisted,
atomically-consumed counter, so **disarming makes further submission
structurally impossible** and a crash cannot reset the count.

**Disarm is the default.** A console **restart is always disarmed** (stale
sessions are swept on boot), the session **auto-disarms at its expiry**, and
you can disarm at any time. Only one session may be armed at once — arming
while armed is refused; disarm first.

**What arming does and does not change.** Arming removes exactly one thing:
the human-confirmation *transport* for submits made by the armed worker.
Every other gate is unchanged — the env triple (`FORM_FILL_ENABLED`,
`SUBMIT_ENABLED`, `DRY_RUN=false`), the prior-submission check, the ATS page
identity gate, the approved-plan policy (essays and demographics are still
never auto-filled), and the pre-click fill/upload/verify check all still
run. Nothing is force-clicked.

**Walls still park, the queue still moves.** CAPTCHA, phone OTP,
unrecoverable auth, unsupported ATS, and missing materials park the
application (review item) and the session moves to the next one — exactly as
today, just unattended.

**Outreach stays drafts-only.** Nothing in L3 sends mail. Contacts
extraction, email *generation*, and Outlook *draft* creation may run after a
verified submit when their flags are set, and never send — the send bans in
`src/outlook/sendGuards.ts` and the forbidden-identifier check are untouched.

**Kill switch.** `AUTOMATION_ENABLED=false` (fail-closed, default) refuses
the automation worker regardless of any arm.

Hard-stop codes that park an app and continue the queue: `CAPTCHA_REQUIRED`,
`AUTH_REQUIRED` (non-OTP / no mailbox recovery), phone OTP, `UNSUPPORTED_ATS`,
missing materials, and budget/attempt exhaustion.

### 18.1 Runbook

**Prerequisites (before the first armed session):**

1. **JobRight session** ready (`npm run auth:login -- --service jobright`;
   the Overview "Session readiness" card must show jobright ready) — needed
   for discovery and contacts extraction.
2. **Default resume** uploaded (Settings → "Upload default resume", or place
   the PDF at `DEFAULT_RESUME_PATH`). Apps without a registered resume
   auto-attach this; if it is missing they park at materials review.
3. **Gmail verification** authorized (`npm run gmail:auth`) if you want the
   worker to recover ATS email-verification codes unattended
   (`GMAIL_VERIFICATION_ENABLED`).
4. Start the console from a shell that carries the capabilities you intend
   to grant — at minimum `AUTOMATION_ENABLED=true FORM_FILL_ENABLED=true
   SUBMIT_ENABLED=true DRY_RUN=false` plus whatever else you want in the
   ceiling (navigation, native autofill, materials download, gmail
   verification; email generation + outlook drafts for the outreach tail).
   The shell is the ceiling: anything not exported there can never reach a
   child run, whatever the UI asks for.

**Starting a session:** on Overview, set duration/caps on the arm card and
press **Start L3 session** (arm + launch in one action), or **Arm only** and
launch the `automation` kind from Runs yourself. The worker discovers (per
the arm's `discover_max`/`rediscover_every`), then walks the queue oldest
first, skipping apps with open review items and apps you've excluded
(Applications → include/exclude toggle).

**Watch the first hour.** Keep the run view (SSE) open for the first armed
session: confirm the first unattended submit looks right in the ATS tab, the
arm card counters climb (`submits x/y`, `apps x/y`), and walls park with
review items instead of retrying. The first verified live submit is what
promotes this path to `LIVE_MUTATION_CONFIRMED` — treat everything before
that as unverified.

**While armed you can always:**
- **Disarm** (arm card) — soft stop: the in-flight app finishes, nothing
  else starts, and the budget can never be consumed again.
- **Cancel the run** (run view) — SIGTERM the worker child; the arm stays
  armed until you disarm or it expires.
- **Kill switch**: unset/`false` `AUTOMATION_ENABLED` in the console shell
  and restart the console — restart also always disarms.

**After the session:** the run report lists per-app outcomes
(`per_app[].end_state` / `stopped` / `submitted`), discovery runs, outreach
tail counts (`emails_generated`, `drafts_saved`), and why the session
stopped (`disarmed` / `expired` / `apps_cap` / `queue_drained` /
`cdp_unrecoverable` — the debug Chrome would not attach and the bounded
in-session restarts failed or ran out; the remaining queue is left untouched
for the next cycle instead of failing every app in turn /
`network_unreachable` — the box has no internet: a bounded probe (8 tries
over ~2 min) before the first pick, and again when an app dies of a
transport error, came back empty; no further app is touched and the queue
waits for the next cycle). Leftover
apps sit at `READY_TO_SUBMIT` (budget spent) or in review (walls). Review
items are the worklist; Outlook Drafts is the outreach review surface —
nothing has been sent.

**Where the evidence lives.** "What did automation just do?" →
`artifacts/console/runs/<newest>/logs.jsonl` (the worker and pipeline log
every step, stop, and error there). "Did this app actually submit?" →
`artifacts/applications/<uuid>/submission/` (report + screenshot) plus the
SQLite state — never the console terminal alone. A submit that failed to
find its control now writes a CTA inventory into the submission report
notes, and a failed resume upload writes a file-input inventory into the
fill/submit evidence — a failure without its inventory is a bug.
Every navigation and submit attempt also lands as a SQLite telemetry row
(`navigation_attempts` / `submit_attempts`, joined to fill outcomes) —
`npm run training:export` dumps all three corpora as JSONL; see
`docs/telemetry-training.md` for the schema, the PII policy, and the
`*_rates` views to read first after a session.

**Screener answers.** `npm run screeners:init` creates
`private/candidate/screeners.json` — your verbatim answers to the common
"Additional Questions" (availability, education level, closest location,
how-did-you-hear, …). Matched questions fill from this bank (option
answers must literally match a page option or they park);
`SCREENER_LLM_MATCH_ENABLED` adds an LLM label→key mapping assist (labels
only — your answers never reach a model); `npm run screeners:suggest`
lists verified predictions ready to paste into the bank. Full set +
policies: `docs/screener-questions.md`.

**Blank fields ask you directly ("Answer needed").** Whenever a live fill
meets a question NOTHING could answer (no registry key, no custom entry,
no profile rule), Dispatch leaves the field blank on the form and
immediately opens an **Answer needed** to-do showing the company, the
exact question, and — for choice questions — the page's real options. It
appears near the top of the Home "Needs you" list and expands in place:
pick or type the answer, hit **Save answer**, and it joins
`screeners.json` as a `custom` entry keyed to that exact question — every
future form asking it fills deterministically with zero AI involvement.
No flag needed; this works even with all LLM features off.

**New-question predictions (one-click promote).** With
`SCREENER_PREDICT_LLM_ENABLED=true` (plus an LLM key), two things happen:

- **At fill time**, previously-unmapped screeners may be filled when the
  proposal survives `validatePrediction`: a choice must match the page's
  options verbatim (or the form's own Other). Free-text the model returns
  is filled. Every accepted prediction is written into `screeners.json`
  as a `custom` entry (first write wins). The next form asking the same
  question — exact wording or a high-overlap paraphrase — fills from
  the bank with no model call. Only stored pairs that overlap the
  current questions are sent as `learned_answers` when predict still
  runs; the whole bank is not dumped into every call.
- **After the session**, parked questions still get a suggested answer
  in the review item. **Approve & save** (or edit first) joins the bank
  if plan-time did not already write that label. A dismissed question
  never comes back.

Major-option checkboxes ("Electrical Engineering"), inspector
placeholders (`field_12`), UUID labels, and terms/privacy checkboxes are
not queued as questions — terms auto-check; majors check only when they
match your profile. Pronouns / EEO stay on the sensitive-profile path.

Long-form essays fill from `private/candidate/about-me.md` when
`ESSAY_AUTOFILL_ENABLED` or `SCREENER_PREDICT_LLM_ENABLED` is on.

**Essay drafts (automatic suggestions).** Copy `about-me.example.md` to
`private/candidate/about-me.md` and write your context once. With
`ESSAY_DRAFT_ENABLED=true`, **armed sessions draft automatically**: after
the session loop, every open essay question on the session's apps gets a
draft — grounded ONLY in your about-me + the posting, validated (length,
no placeholders), landing as UNVERIFIED suggestions inside the essay
review item and under `artifacts/applications/<id>/essays/`. The review
UI pre-fills the answer box with the draft; you edit-or-approve, and only
approved text ever fills. Manual per-app run:
`npm run essay:draft -- --application <uuid>`. Missing flag/key/about-me
degrades to a named note in the session report, never a failure.

**Pre-click completeness.** Immediately before any submit click, the page
is scanned for required-but-unanswered controls (native and ARIA widgets).
Any hit refuses BEFORE the click — no unattended budget spent — and names
every unanswered question. The review item is advisory: retry/`--pipeline`
is not frozen by it (the next click re-scans). A leftover false miss from
a prior attempt is dismissed on `npm run retry`. Real gaps still block
the click.

**Bulk review triage.** `npm run review:bulk -- --action dismiss|requeue-wall
[--kind KIND] [--limit N] [--apply]` — dry-run by default; `requeue-wall`
re-queues AUTH/CAPTCHA items after you cleared the wall by hand. Use this
when the queue clogs (the run data showed armed sessions draining after a
single pick because everything held an open item).

**LLM failure triage.** With `TRIAGE_LLM_ENABLED=true`, every armed
session ends with a triage batch: each app the session left parked/failed
gets ONE remediation decision chosen by the model from a fixed action set
(requeue / regenerate materials / reopen navigation / park / abandon /
engage agent leg). The choice is re-validated deterministically — verbatim
set membership, the signature's forbidden history (an action never repeats
for the same failure signature; refuted pairs are forbidden forever), and
state-machine preconditions — and with `TRIAGE_ACT_ENABLED=true` the
actions execute through the ordinary primitives (same attempt cap as
`retry`, max 3 triage acts per app; abandon-class was promoted to acting
2026-09-06 after the read-back sweep validated live — its executors still
require duplicate evidence / repeated host failures and pass
`abandonApplication`'s own edge guard). Session start runs the read-back sweep that
confirms/refutes prior decisions purely from `application_events`.
Manual: `npm run triage:llm -- [--app <uuid>] [--act]`; history + sweep:
`npm run triage:report`. Decisions land in the `triage_decisions` table
and `artifacts/triage/<decision_id>/decision.json` — the rationale text
is UNVERIFIED model output; only the sweep upgrades a decision.

**Navigation LLM assist.** With `NAV_LLM_ASSIST_ENABLED=true`, two extra
decision points light up inside navigation. (1) When neither deterministic
phase resolves an application URL (no congruent anchor, Apply click came
up empty, not a login wall), the model may promote ONE of the page's own
harvested candidate links — the choice must match a candidate verbatim,
and the promoted URL still passes every downstream gate (congruence
evidence, duplicate guard, URL store policy); the nav report records
`method: "anchor_llm"`. (2) On a `duplicate_url` park where the holder's
company/role text differs (aggregator double-attribution), the report
gains a `dup_adjudication` same-job/different-job verdict as evidence —
verdicts never unblock anything; `same_job` feeds the (shadow-first)
`abandon_duplicate` triage action. Separately, a triage
`engage_agent_leg` decision grants ONE agent-phase run past a
host-policy park; consuming the marker is what makes it one-shot.

**Aggregator → employer board.** When the Apply click lands on a consumer
aggregator's job page (LinkedIn / Indeed / Glassdoor repost — LinkedIn
"Easy Apply" is the aggregator's form, not the employer's), or when
neither deterministic phase resolves anything, navigation looks the
posting up on the employer's own public Greenhouse / Lever / Ashby board
(the same JSON APIs `discover:ats` reads): board slugs come from the
company name, the posting must match the job's role title (exact, or a
unique containment; several exact matches are tie-broken by location and
otherwise refused), and the board URL must not name a different company.
Read-only, at most 9 requests, no model. A hit records
`method: "employer_board"` and the phase trace `B_board_hop`; a miss
leaves the aggregator URL as the fallback with the reasons on the report.

**Wrong-employer gate reads the page.** The fill gate still refuses a
stored URL whose slug names a different company, but only after one
read-only look at the page itself (title, headings, first few KB of
text, in the debug Chrome when it is up). A page that names the
company — `jobs.polymer.co/lendica/…` titled "at Daylit (Formerly
Lendica)" — clears the gate and the log records `fill_gate_page_identity`
with the hit; a page that does not, or cannot be read, parks with the
page evidence on the review item as before.

**Nav agent while armed.** The ArmCard shows `nav agent:
available/unavailable` before you arm. Available means the shell exported
`AGENT_FALLBACK_ENABLED=true` AND your CDP Chrome
(`chrome:debug:jobright`) is answering — armed navigation then runs the
agent phase on walls instead of parking them as `budget`. Leave that
Chrome open for the session's duration; without it, wall'd apps park
with the reason named in the trace.

**Escape hatch:** the CLI one-shot submit
(`npm run submit -- --application <id>` with `--yes` for unattended) is
unchanged and still available; the console one-shot submit keeps its
confirmation modal regardless of arm.

## 19. Hands-off schedule (auto:cycle)

For when you cannot be at this machine: one command runs an entire session
cycle — self-update from master, deterministic preflight, arm with the
standard caps, run the SAME autonomous worker the console button runs,
disarm, and let the post-session batches (essays, predictions, artifact
autopush) feed the improvement loop.

```powershell
npm run auto:cycle                       # one full cycle now
npm run auto:cycle -- --no-update        # skip the git pull (offline)
npm run auto:cycle -- --duration 60 --max-submits 5 --max-apps 10
npm run auto:cycle -- --no-update --max-apps 1 --app-deadline 180   # one job, 3-minute budget
```

Standing behavior (operator directive 2026-09-01):

- **Discovery is one job per cycle** (`discover_max` defaults to 1) —
  postings churn too fast for a batch queue; each cycle pulls the current
  top recommendation fresh and attempts it on ANY board — proven or not.
  Every unproven-board attempt is a chance to generalize the platform;
  there is no time-of-day gating.

**Project names in drafts (2026-10-03).** The template's own example tells
the writer "I built the SAC Nexus system…", while the check behind it wanted
the whole segment "SAC Nexus Anomaly Detection System" verbatim; a model
that follows examples lost every draft (first live desktop run: 5 of 5
rejected on Sonnet, 0 drafts, 5 "Needs you" items). The check now also
accepts a segment's first two words ("SAC Nexus", "Summer Atlantic"), the
template says the same, and single words still do not count. Re-run
offline on Sonnet: 2 of 2 valid.

**The draft step is a Gmail session (2026-10-04).** It opened the Gmail
window as a JobRight-typed session, which first checks for a JobRight
sign-in there — true of the operator's own Gmail Chrome by accident,
false of the desktop app's Gmail window, where every draft failed with
"jobright session invalid" after its email had been generated (second
live run: 5 of 5 generated, 0 drafted). It now opens a Gmail session,
which checks for the inbox: the one thing drafting needs.

### Post-submit Gmail tail in parallel (`--defer-gmail` + `outreach:worker`)

Operator directive 2026-09-09: the Gmail tail (insider triage → generate →
Gmail draft, never send) ALWAYS runs after a verified submit, and it runs
in its own process so an armed window is spent on applications, not on
drafting between them.

```powershell
npm run auto:cycle -- --backlog --no-update --headed --max-apps 1 --defer-gmail   # submit only
npm run cli -- outreach:worker --headed --loop --duration 480 --interval 60        # parallel tail
npm run cli -- outreach:worker --headed --since 6                                  # one pass, last 6h
```

- `--defer-gmail` makes the worker note `gmail <id>: deferred to
  outreach:worker` instead of running the tail inline. Without it the
  inline behavior is unchanged.
- `outreach:worker` picks every VERIFIED submission newer than `--since`
  hours (default 12) whose tail is not done, newest first, and runs the
  same `runPostSubmitGmail` the inline path runs. The outcome is recorded
  on the application (`versions_json.gmail_tail`: attempts, ok, done,
  drafted, error); a done tail is never re-run, so drafts are never
  duplicated. Transient failures retry on a later pass up to 3 attempts;
  a row with no JobRight job (board-discovered) is terminal at once with
  that reason. `--loop` is bounded by `--duration` minutes.
- **Failures of the browser or the model provider are counted separately
  (2026-09-28)** — the Gmail browser not accepting a session, a refused
  connection, the provider overloaded (529/503). They add to
  `gmail_tail.infra_failures`, not to `attempts`, and have their own cap
  of 20 (about half an hour at the 90-second interval). On the night of
  2026-09-28 one 529 and a wedged browser used up the three attempts of a
  submission that had five validated emails ready; its drafts were only
  saved by hand afterwards. If a tail does stop on this cap its
  `terminal_reason` says the submission was not at fault: restart the
  Gmail browser (`npm run chrome:debug:gmail`), then save the drafts with
  `gmail:draft --application <id> --contact <id> --headed` for each
  contact whose email is `VALIDATED` — idempotent per recipient.
- **"pending 0" is not "drafted".** Read `generated` against `drafted` on
  the worker's line for each submission. The Gmail browser's port can
  answer while no session can attach to it; the loop's watchdog checks
  the port only.
- The two processes never touch the same application row: the apply loop
  picks non-terminal rows, the outreach worker rows with a verified
  submission. Both need `GMAIL_DRAFTS_ENABLED`; drafts open in the debug
  Chrome (CDP) as before.
- Each draft attaches the resume that application submitted (its verified
  `materials` row, byte-checked against the recorded sha256) through
  compose's own attachment input, and waits for Gmail's attachment chip and
  for the upload to finish before Save & close. The outcome is on the
  `gmail_drafts` row (`metadata_json.attachment.outcome`: `attached`,
  `not_confirmed`, or null when the application has no resume). A
  `not_confirmed` draft still saves — attach the file by hand in Drafts.
  Drafts created before 2026-09-13 have no attachment and are not redone.
- Restart a running `outreach:worker` after changing `src/outreach`,
  `src/contacts` or `src/auth`; it does not reload code.

**READY_TO_SUBMIT first (2026-09-14).** An application that is one click
from done is handed out before any QUEUED row (a Workday wizard cut at the
per-app deadline in READY_TO_SUBMIT used to wait behind the whole backlog).

**Re-pick cooldown (#279, 2026-09-14).** The picker stamps
`versions_json.last_picked_at` on every hand-out; an in-flight application
(any non-QUEUED state except READY_TO_SUBMIT) picked inside the last 45
minutes is not handed out again, whatever state an automated requeue put
it in (a row that failed FORM_NOT_REACHED was requeued and re-handed three
minutes later before this). Without it, a row that failed behind a
sign-in wall refreshed its own recency and re-selected itself every cycle
(Guardian Life ×12, First Internet Bank ×9 overnight) while newer rows
starved. Fresh rows carry no stamp; `npm run retry` and the console's
review resolutions clear it, so a deliberate requeue runs on the next
cycle. A backlog whose every row is cooling reads as `queue_drained` for
that cycle, and the loop's discovery refill fills the gap.

`--app-deadline <sec>` is a per-application wall-clock budget. It is checked
at pipeline step boundaries (the same cooperative seam as the console Skip
button — never mid-click), so a job that is still in flight past the budget
stops at its next boundary, keeps the state it reached, and the session note
names it `deadline <id>: Ns > Ms budget — stopped in <STATE>`. Use it to turn
a stuck job into a diagnosis item instead of grinding on it.

### Standing live environment (set once, never again)

Every entry point (CLI, console, auto:cycle) loads a local `.env` at the
repo root via dotenv. Put the live-run flags there ONCE and stop exporting
them per shell — the file is gitignored and the pre-commit hook blocks it
from ever being committed. **This file IS the standing authorization**:
deleting it (or flipping `AUTOMATION_ENABLED=false` in it) is the kill
switch, exactly like the scheduled task itself.

```ini
# C:\dev\jobright-application-agent\.env   (gitignored — NEVER commit)
AUTOMATION_ENABLED=true
FORM_FILL_ENABLED=true
SUBMIT_ENABLED=true
DRY_RUN=false
NAVIGATION_ENABLED=true
NATIVE_AUTOFILL_ENABLED=true
GMAIL_VERIFICATION_ENABLED=true
AGENT_FALLBACK_ENABLED=true
CDP_AUTOLAUNCH_ENABLED=true
SCREENER_LLM_MATCH_ENABLED=true
SCREENER_PREDICT_LLM_ENABLED=true
ESSAY_DRAFT_ENABLED=true
ARTIFACT_AUTOPUSH_ENABLED=true
SUBMIT_REQUIRES_LOCAL_CONFIRMATION=false
MAX_UNATTENDED_SUBMISSIONS_PER_RUN=10
ANTHROPIC_API_KEY=sk-ant-...
# Your ONE portal login (see "Employer-portal logins" below)
PORTAL_LOGIN_EMAIL=you@example.com
PORTAL_LOGIN_PASSWORD=your-standing-portal-password
# Point this at your REAL resume — apps with no registered resume park
# here otherwise. auto:cycle preflight reports whether the file exists.
DEFAULT_RESUME_PATH=private/candidate/resumes/default.pdf
```

Code defaults stay fail-closed — a fresh clone without this file can
mutate nothing. Delete or rename the file any time you want a machine
that is read-only again.

**Preferring one ATS — `ATS_FOCUS`** (a setting, not a capability flag).
`ATS_FOCUS=workday` makes the picker hand out rows of that ATS first,
ACROSS the state groups (`READY_TO_SUBMIT`, `QUEUED`, then anything
advanceable) — not just inside them, which was the 2026-09-16 mistake where
a fresh Ashby row still outranked twelve requeued Workday forms. The ATS of
a row is read from `source_ats`, then the newest `fill_runs.ats`, then the
employer URL host, so JobRight rows with no stored ATS still qualify once
they have been filled once. A miss falls through to the normal order, so
the loop never idles on an empty focus. Eligibility, the 24h policy and
the review gates are untouched. Leave it empty (`ATS_FOCUS=`) to apply to
anything.

**Applying through some ATS families only — `ATS_ALLOWLIST`** (2026-10-03,
a setting, not a capability flag). A comma list of `greenhouse | lever |
ashby | workable | workday | generic`. A posting whose employer URL is any
other family is marked `UNSUPPORTED_ATS` the moment the URL is recognised,
before a page is opened or a model call is paid for, and raises no review
item. Unset = every family (a checkout). The desktop app sets
`greenhouse,lever,ashby,workday` for its first release (operator: only the
families it fills comfortably); the list lives in
`src/ats/shared/atsAllowlist.ts`. A name that is not a family refuses to
start. In the first live desktop run a Citadel posting went to the generic
filler, which found the posting's "Start Application" control and declined
to fill the listing page; with the allowlist it is never attempted.

**Three field fixes from the first desktop runs (2026-10-10).** Each
came from a form that was filled and then held by its own read-back:

- *Ashby, phone (Ramp):* the Phone question's wrapper holds the `tel`
  input and the texting-consent radio pair, so the live probe called it a
  radio group and skipped the planned phone as "free text on a group"
  (#246). A wrapper whose own control is a text-like input or textarea
  is that input, whatever else it contains.
- *Workday, year-only dates (Devon Energy):* the education block's From
  and To are date widgets with a Year section only; the writer demanded a
  Month section and threw. A Year-only widget takes the year of whatever
  the answer was ("2023", "August 2023"), reads back as the year, and
  is verified in place on a second pass.
- *Combobox candidates (Devon Energy skills):* "Python" was refused as
  ambiguous among 16 rows because the tenant's list repeats "Python
  (Programming Language)" and pads with "Python IDLE" and friends. The
  same label twice is one candidate, and exactly one distinct row that is
  the answer plus a parenthetical qualifier is the answer. Two different
  qualified rows are still a refusal.

All three `FIXTURE_CONFIRMED` on pages rebuilt from the saved DOM; live
`UNVERIFIED` until a run reaches those forms again.

**Workday pages read before they painted (RTX, 2026-10-10).** After
Create Account the tenant redirected to the apply wizard, and the page
was read while the wizard was still an empty shell: classified unknown,
zero fields, parked "nothing to fill" (the refusal screenshot shows a
blank bordered box). After portal auth the fill now waits, bounded at
12 s, for anything the Workday classifier can name before reading the
page, and notes how long it waited. `FIXTURE_CONFIRMED`; live
`UNVERIFIED`.

### Debug Chrome starts itself

With `CDP_AUTOLAUNCH_ENABLED=true`, the cycle launches the debug Chrome
on its own whenever the CDP endpoint is down — same executable and same
persistent profile as `npm run chrome:debug:jobright`, so the
JobRight/Google logins you did once in that window survive every
relaunch. You only ever intervene if a session actually expires (the nav
reports will say so). The cycle report's `preflight.agent_leg` line tells
you the agent phase's exact status every run.

Autolaunch starts Chrome on the port in `AGENT_CDP_URL` — the same URL it
probes — and refuses a URL that is not loopback. `CDP_URL` only steers the
`chrome:debug:*` scripts; when it is set to something different, the cycle
notes say so. (Until 2026-09-27 autolaunch spawned on `CDP_URL`'s port and
polled `AGENT_CDP_URL`'s, so a mismatch burned the whole readiness budget.)

### Employer-portal logins — one email + password, set once

Employers (ByteDance careers, Workday tenants, …) gate applications behind
their own accounts. Put the ONE login you use everywhere in `.env` and
every portal wall is answered automatically — no per-site setup:

```ini
PORTAL_LOGIN_EMAIL=you@example.com
PORTAL_LOGIN_PASSWORD=your-standing-portal-password
```

Use the same mailbox the verification scanner reads (Gmail/Outlook), so
emailed codes and links land where Dispatch can find them. Setting these
authorizes portal sign-in on any **https** employer host the apply flow
reaches; jobright.ai is never credentialed (that's your own session), and
a real sign-in form must be on the page. Passwords stay out of logs,
artifacts, and SQLite; `.env` is gitignored and hook-enforced.

Rare exception — a portal forces its own password rotation:

```powershell
npm run cli -- accounts:set --host portal.example.com --email you@example.com --password "the-forced-one"
npm run cli -- accounts:list     # hosts + usernames only, never passwords
```

A stored per-host password overrides the standing one for that host only.
With no `PORTAL_LOGIN_PASSWORD` set at all, portal auth falls back to
vault-seeded hosts plus recognized Workday tenants and refuses everything
else (fail-closed by absence).

**What happens at a wall.** Navigation reads the wall's shape first
(`login_wall` in the nav report: which inputs exist, which submit control,
which federated buttons, whether a create-account route is offered, and
any error text), then:

1. cookie/consent banners are accepted so they can't swallow the click;
2. on Workday job postings it clicks **Apply**, then **Apply Manually**
   on the chooser (never Autofill with Resume). Create Account pages
   with standing credentials flip to **Sign In** first. Inspection does
   **not** park Sign In headers as `AUTH_REQUIRED` when
   `NAVIGATION_ENABLED` is on — fill owns that wall on every recognized
   ATS host (Greenhouse/Lever/Ashby included), not Workday only;
3. it **signs in** with the standing credentials;
4. only if the portal **rejects** those credentials *and* offers a
   create-account route does it follow that route and create the account
   with the same email + password (the Amazon case);
5. the mailbox is opened only when the page actually asks for a code or a
   confirmation link — never on spec.
6. required **terms / privacy / "I certify this is true"** checkboxes are
   auto-checked. Marketing opt-ins (`consent[marketing]`) and unlabeled
   checkboxes are not.

A wall that survives all of that parks the application as `wall: auth`
with the diagnosis in the report, so the next fix is driven by the real
DOM rather than a screenshot.

### Seeing what happened — `viz:timeline`

```powershell
npm run viz:timeline            # writes artifacts\console\run-timeline.html
npm run viz:timeline -- --limit 60
```

One self-contained page (no network, no DB, no browser — it only reads
`artifacts/`): the latest cycle's frame at the top, then one expandable
row per navigation run, colour-coded — green resolved, amber auth/CAPTCHA
wall, red unresolved, grey closed posting — each carrying its phase trace,
notes, and the hosts the agent visited. `auto:cycle` renders it at the end
of every run, so a pushed artifact bundle already contains the page.

### What the LLM cost — `artifacts/llm/calls-YYYY-MM-DD.jsonl`

One line per model call: provider, model, the surface (our own system
prompt's first 72 characters — never your about-me or answer bank),
sizes, duration, outcome, and `usage` when the provider reports it.
`usage` is the invoice; the char counts are only an estimate. Three
numbers there answer the "is this configured right" question:

- `cache_read_input_tokens` — the operator context (about-me, answer
  bank, screener registry) is sent as a cacheable prefix block, so a
  run's second and later calls on a surface should read most of their
  input from cache. **Zero across a whole run means it is not caching**
  — most likely the prefix fell under the provider's minimum cacheable
  length (model-dependent, on the order of 1–4K tokens), which is
  silent, not an error. A thin or missing
  `private/candidate/about-me.md` does that.
- `thinking_tokens` — reasoning, billed as output. Large on a
  pick-an-option task means the effort setting is too high for it.
- `model` — confirms which tier actually ran. Outreach email shows
  `ANTHROPIC_LLM_MODEL`; screener and essay calls show
  `ANTHROPIC_APPLIER_MODEL` (the same id unless you set the split).

Whether a cheaper tier is holding is answered by each surface's own
rejection counters, not by reading the prose: predictions rejected for
matching no page option, essays the model abstained on, screener labels
mapped to an unknown key. Change one thing, run a night, compare those
counts to the night before.

### "skipped_already_armed" — and when a cycle sweeps it

An arm row is a budget ledger held by a live worker, not a lock. While a
session is genuinely running, the next scheduled cycle skips (correctly)
and now says who holds it: `arm 60a3693f, 15/25 apps, 24 min left`.

A killed session used to leave that row `RUNNING` forever, and every
later cycle skipped silently — on 2026-08-12 three consecutive firings
did nothing while the schedule looked healthy. The worker now writes a
heartbeat each iteration, and a cycle completes any arm that has gone
quiet for 15 minutes, logging it:

```
swept abandoned arm 60a3693f — no worker heartbeat for 34 min (a killed session left it RUNNING)
```

Sweeping only ever *removes* unattended-submit budget — a completed row
can never fund a submit — so it cannot loosen anything. To clear one by
hand instead: `curl -X POST .../api/automation/disarm` or the console's
Disarm button.

### Stopping a cycle by hand

`Ctrl+C` during `npm run auto:cycle` pushes the artifacts collected so far
before exiting (needs `ARTIFACT_AUTOPUSH_ENABLED=true`); press it a second
time to skip the push and exit immediately.

### Gating while the loop is paused (the heavy window)

The heavy vitest project must run SOLO — beside a live headed run it fakes
8–13 timeouts and its CDP probes touch the loop's Chrome (memory
"This box cannot run two suites"). The day32 loop script honours a pause
file, so a gate window is:

1. `touch artifacts/console/day32.pause` — the loop finishes the in-flight
   cycle and then waits between cycles (the outreach worker keeps running).
2. Wait for the `cycle N rc=` line in `artifacts/console/day32-loop-stdout.log`
   with no `== cycle N+1` after it.
3. Stop the outreach worker (`artifacts/console/day32-outreach.pid`, or the
   node processes whose command line contains `outreach:worker`) and the
   two debug Chromes (only the `chrome.exe` processes whose command line
   contains `browser-profiles`) — the watchdog relaunches both on resume.
4. Run the gate(s) and commit(s). Several prepared commits fit one window.
5. `rm artifacts/console/day32.pause` — the loop resumes on its next check.

Never commit `day32.pause`, `day32-outreach.pid` or `day32-status.jsonl`.

### Schedule it

```powershell
# 1. Create private\auto-cycle.cmd (gitignored) — with .env in place it is just:
#    @echo off
#    cd /d C:\dev\jobright-application-agent
#    npm run auto:cycle >> artifacts\console\auto-cycle.log 2>&1

# 2. Schedule it (every 4 hours while the machine is on):
schtasks /Create /TN "DispatchAutoCycle" /TR "C:\dev\jobright-application-agent\private\auto-cycle.cmd" /SC HOURLY /MO 4

# Pause / resume / kill:
schtasks /Change /TN "DispatchAutoCycle" /DISABLE
schtasks /Change /TN "DispatchAutoCycle" /ENABLE
schtasks /Delete /TN "DispatchAutoCycle" /F
```

What the cycle refuses to do, loudly and by name: run with any capability
flag missing, run when `SUBMIT_REQUIRES_LOCAL_CONFIRMATION` is still true,
run after a failed typecheck, or double-arm over a session you started
from the console (yours is left untouched). Every in-run gate — the arm
row's submit/app budget, page identity, verification, walls, caps — is
exactly the console path's. The nav agent phase needs the debug Chrome —
with `CDP_AUTOLAUNCH_ENABLED=true` the cycle starts it itself; without
that flag, keep `chrome:debug:jobright` running yourself or wall'd apps
park with the reason named, same as always.

Full-autonomy loop with this installed: scheduled cycle runs → artifacts
autopush → the cloud analysis agent scores its last prediction, fixes,
opens AND (by standing operator grant) merges the gated loop PR → the next
scheduled cycle pulls that merge before running. The human watches from
anywhere via GitHub and the pushed run reports; disabling the task or the
`AUTOMATION_ENABLED` line stops the world.

### Congruence is evidence, not a gate (2026-08-14)

Every posting reaches this system through JobRight, and the URL comes from
that posting's own Apply path. So the employer name decoded from a hostname
no longer decides whether a run proceeds — it is recorded on the report and
on the stored row, and nothing refuses on it.

What changed:

- A captured Apply URL is kept even when the host names something else.
  `secure7.saashr.com` (TRG) and `paycomonline.net` (Union Home Mortgage)
  were both correct and both discarded under the old rule.
- The agent no longer burns a corrective turn re-finding a page it already
  reached because the hostname disagreed with the company name.
- A supported ATS host is an acceptable landing place even when the JobRight
  page linked no vendor at all.
- Phase A still PREFERS a company-name match when choosing among the many
  links on a JobRight page — that is ordering among candidates, not a gate.

What still refuses: the adapter's own URL validation (shape and host family),
the duplicate-employer-URL guard, and `nav:audit`, the offline sweep that
repairs a stored URL before a human submits against it. Every report carries
`congruence.verdict` — `mismatch` there now means "worth a look", not
"discarded".

### Answer spaces: what a field can accept (2026-08-14)

Every question on a form is one of two kinds, and the system now names
which before it answers:

- **CLOSED** — a dropdown, listbox or radio group. The only valid answers
  are the options that control offers. Typing anything else leaves the
  field empty.
- **OPEN** — a plain text box or textarea. Anything typeable is valid.

This mattered because planning used to read the page's HTML only, and no
modern job board ships a plain `<select>` — Greenhouse, Lever, Ashby and
Workday all render dropdowns whose option list does not exist until the
control is opened. So every dropdown reached the planner looking like it
had no options at all, and the system fell back to typing a stored string
into it. On a live Appian form that produced "Summer Atlantic Capital" in
a dropdown whose only honest answer was "Other"; the control showed "No
options" and the field stayed blank.

Now, before anything is planned, each control is opened, its real option
list is read, and the control is closed again without selecting anything.
That list is what the matcher and the model both answer from, and a model
answer is still accepted only if it matches an option character for
character.

**When your real answer is not on the list**: if the form offers its own
"Other" (or "None of the above" / "Not listed"), the system chooses it and
then types your real answer into the "please specify" box the form reveals
next. "Prefer not to say" is deliberately NOT treated this way — declining
is a different answer, and it is yours to give, not the system's.

Every run report now carries `harvested_options`: each control, its answer
space, and the options that were actually on the page. When an answer
looks wrong, that field tells you whether the system chose badly or never
saw the choices.

### Wrong page: Apply gets clicked first (2026-08-14)

A landing page that has text inputs is not necessarily an application. A
job listing carries the site's own search chrome — "Search by job title,
ID, or keyword", "City, state, or country/region" — and the old field
counter read those as an application form. On `microsoft.eightfold.ai`
the system mapped the location *search box* to your country and spent 100
seconds timing out on it while a plain "Apply now" button sat unclicked.

The discriminator is now what the fields ARE: every real application asks
who you are (name, email, phone, resume). An Apply button plus no identity
field means you are on the posting, so fill **and submit** click Apply and
look again — up to twice, for any ATS on fill, and for Greenhouse on
submit. Greenhouse also hops a late `embed/job_app` iframe after an Apply
miss (submit used to skip that hop when no Apply control was visible). If
it is still on a posting after that, the application parks with
`FORM_NOT_REACHED` / `FORM_NOT_FOUND` rather than filling a listing page's
search widgets.

That leftover-Apply rule does **not** apply once the URL path is already
the form (`/Jobs/Apply/…`, `/apply`, `/application`). Paylocity
(2026-08-19) clicked Apply, landed on `/Recruiting/Jobs/Apply/4429441`
with 32 fields, and still parked because the wizard header said Apply and
the field names were opaque ASP.NET ids. The click worked; the classifier
was wrong.

### Skip a job the agent is stuck on

Applications list → **skip ⏭** on any row.

The include/exclude toggle next to it is only read when the worker picks
its *next* job. Skip also interrupts a job already running: the pipeline
checks for it between steps and moves on. It lands at a step boundary, so
a form is never left half-filled and a submit in flight is never abandoned
mid-click.

Skipping does not change the application's state — it stays exactly where
it got to, so you can look at what went wrong, fix it, and put the job
back in the queue with the **included ✓** toggle. A skipped job is
excluded from automation until you do.

`POST /api/applications/:id/skip` is the same action from a script;
`{"undo": true}` re-includes it.

### Where option lists come from

Two sources, best first:

1. **The board's own API.** Greenhouse publishes each posting's questions
   and their complete option lists as public JSON. When the application
   URL is a Greenhouse board, Dispatch asks for that first: one request
   instead of opening every dropdown, and the list is complete — a browser
   read of a long menu can be cut short by how far it has scrolled (the
   Appian form's "How did you hear about Appian?" has 22 options).
2. **Opening the controls.** Everything else, and anything the API did not
   cover, is read from the page itself.

Both feed the same place, and a model answer is accepted only if it matches
an option exactly, so neither source can widen what the system is willing
to fill.

## 20. Employer sandbox — test Dispatch yourself, locally

`npm run sandbox` starts a fake employer on your machine
(`http://localhost:4599`). It exists so you can WATCH the real system —
your real profile, your real flags, your real LLM key — work a form whose
right answers you know, without touching a real employer.

Two obstacle courses:

- **`/gauntlet`** — an application whose screener questions no
  deterministic rule can answer (kitchen-appliance identity, COBOL
  history), plus the exact odd questions real boards asked in your own
  runs — university organizations Yes/No, the CS/CE majors Yes/No, GPA
  bands, graduation season, "Where is your hometown?", "Tell us something
  about yourself that we can't find on your resume", "Ideal start date in
  office" — in both classes: CLOSED (dropdowns, one of which only renders
  its options after opening, like a real board) and OPEN (free text). If a
  gauntlet dropdown fills correctly, the predictive tier did it with your
  context; there is no other path.
- **`/portal`** — a job posting with an Apply button and search chrome
  (the system must recognize it is NOT the form), behind it an
  email/password wall (Create Account / Sign In — exercises your
  `PORTAL_LOGIN_EMAIL`/`PORTAL_LOGIN_PASSWORD` exactly like Workday and
  Paycom walls), and only then the application form. Accounts live in
  memory: restart the sandbox and account creation is testable again.
  `/portal` is not a form URL. `--execute` is what clicks Apply;
  `NAVIGATION_ENABLED=true` plus standing `PORTAL_LOGIN_*` credentials
  are what sign in after that. Plan-only on `/portal` still refuses
  (`NO_APPLICATION_FORM`) — that is the posting, not a command bug.
  Execute recovery is `classifyPage`: password → sign in, Apply without
  applicant identity → click Apply, identity fields → fill, anything else
  → park as `UNKNOWN_LANDING` instead of a generic `NO_APPLICATION_FORM`.

Drive it (second terminal, with your usual flags in the shell):

```
npm run ats:fill -- --url http://localhost:4599/gauntlet --execute --headed --resume "C:\dev\jobright-application-agent\private\candidate\resumes\Shubham_Kale_Citadel_NeurIPS_Resume.pdf"
npm run ats:fill -- --url http://localhost:4599/gauntlet --execute --submit --yes --headed --resume "C:\dev\jobright-application-agent\private\candidate\resumes\Shubham_Kale_Citadel_NeurIPS_Resume.pdf"
npm run ats:fill -- --url http://localhost:4599/portal   --execute --headed --resume "C:\dev\jobright-application-agent\private\candidate\resumes\Shubham_Kale_Citadel_NeurIPS_Resume.pdf"
npm run ats:fill -- --url http://localhost:4599/navhard  --execute --headed --resume "C:\dev\jobright-application-agent\private\candidate\resumes\Shubham_Kale_Citadel_NeurIPS_Resume.pdf"
npm run ats:fill -- --url http://localhost:4599/fillhard --execute --headed --resume "C:\dev\jobright-application-agent\private\candidate\resumes\Shubham_Kale_Citadel_NeurIPS_Resume.pdf"
```

The portal command also needs `NAVIGATION_ENABLED=true`,
`GMAIL_VERIFICATION_ENABLED=true`, and `PORTAL_LOGIN_EMAIL` /
`PORTAL_LOGIN_PASSWORD` in `.env`. Without navigation + standing
credentials, Apply lands on the account wall and the run refuses
`LOGIN_WALL` instead of filling the auth form. Without the Gmail flag,
account creation still happens but the emailed-code wall parks —
Dispatch will not open your inbox. The wall shows Create Account and Sign
In on one page: standing credentials sign in first, and if that miss means
there is no account yet, the same run creates it. Sandbox accounts reset
when you restart `npm run sandbox`.

`/navhard` is also a posting: `--execute` clicks Apply through the cookie
banner, decoys, and late-settling popup, then fill answers the lead-capture
identity modal from your profile. After that page verifies, fill clicks
**Continue To Application** (a page advance, not `--submit`) and fills the
real application. `--submit` clicks **Submit application**. `/fillhard` is a
form whose fields live in an iframe — `--execute` is what hops in. Neither
needs `PORTAL_LOGIN_*`.
Details of what each course is testing are in §20.1.

`--resume` is the upload path. The planner always SKIPs `type=file`; the
adapter attaches the PDF after field fill. On loopback, omitting the flag
uses `DEFAULT_RESUME_PATH` when that file exists. A real employer URL
never gets a silent attach — pass `--resume` explicitly.

`--submit` is loopback-only. It still requires `SUBMIT_ENABLED=true`,
`FORM_FILL_ENABLED=true`, `DRY_RUN=false`, a passing verify, no unanswered
required controls, and the same confirmation prompt as §7 (Enter to click,
or `--yes` when `SUBMIT_REQUIRES_LOCAL_CONFIRMATION=false`). A Greenhouse
or Lever URL with `--submit` is refused before any click. Employer
submits stay on `npm run submit -- --application <uuid>`.

`--headed` opens the browser so you can watch every click. The **sandbox
terminal** (`npm run sandbox`) is the live transcript: page hits, the
full LLM request and response (`── llm predict ──`), the fill plan with
each field's action/value and the model's basis, then what the fake
employer actually received. The same dumps are written to
`artifacts/sandbox/` (including `llm-predict-*.json`) so they survive a
stale sandbox process.

Restart the sandbox after pulling code that adds `/trace`. Before a
fresh gauntlet run, wipe learned question/answer pairs so the model
does not reuse the last run:

```
npm run screeners:forget
```

That clears `screeners.json` **custom** entries and the
`screener_predictions` queue. Registry answers (`how_heard`, etc.) stay.

Safety shape: the sandbox binds 127.0.0.1 only — it is unreachable from
any other machine. The generic adapter and portal auth accept loopback
URLs precisely because a loopback page can only be your own sandbox; every
non-loopback URL keeps the https-only rule unchanged, and every fill/
submit flag behaves exactly as it does against a real employer.

### 20.1 The HARD courses and the emailed-code wall (2026-08-16)

Three additions for tuning against the failures the artifacts actually
show, all under `npm run sandbox`:

- **`/navhard`** — navigation on hard mode. A cookie banner overlays the
  page, "Apply filters" and "How to apply" decoys sit next to the one real
  "Apply now", the real Apply opens a popup that stays `about:blank` for a
  beat before settling, and the popup lands on a Paycom-style "Getting You
  Started" modal asking legal name, email, phone and an SMS-consent radio.
  That modal is intentionally a FORM: the fill machinery answers it from
  your profile — navigation does not carry its own copy of your identity.
  Behind it, the real application, then a confirmation.
- **`/fillhard`** — fill on hard mode. The outer page has zero fields (the
  form lives in an iframe, forcing the frame hop); inside is a two-step
  wizard whose Next throws an error banner on missing required fields, an
  email PRE-FILLED with the wrong value that must be replaced, a combobox
  that renders only 8 of its 22 options until filtered, a multi-select
  chips control, and an Other→specify reveal.
- **`/portal` now has an emailed-code wall.** Creating an account (or
  signing in unverified) generates a random 6-digit code. It always prints
  in the sandbox terminal; set `RESEND_API_KEY` (and optionally
  `SANDBOX_VERIFY_TO` — defaults to your `PORTAL_LOGIN_EMAIL`) and the
  code is ALSO emailed to your real inbox via Resend. That closes the last
  loop: the system must notice the wall, open your mailbox, find the most
  recent verification email, read the code, and type it back — exactly
  like a real Workday/Paycom tenant. Re-issuing always invalidates the old
  code, so only the NEWEST email works, which is precisely the
  most-recent-email discipline the scanner must have.

Drive them the same way as everything else:

```
npm run ats:fill -- --url http://localhost:4599/navhard  --execute --headed
npm run ats:fill -- --url http://localhost:4599/fillhard --execute --headed
npm run ats:fill -- --url http://localhost:4599/portal   --execute --headed
```

## 21. Multi-source discovery — `discover:ats`

JobRight is one lens on the market. Every Tier-1 ATS also publishes a
company's open postings as unauthenticated public JSON — the same data
their career pages render from. `discover:ats` reads those board APIs
directly and enqueues matching roles into the normal queue, so the
pipeline (materials → fill → confirm → submit) picks them up exactly like
a JobRight job. No browser, no scraping, one GET per board.

Requires `ATS_DISCOVERY_ENABLED=true` in `.env` (it creates jobs +
applications; fail-closed like every capability).

```
# One-off sweep of a board you care about:
npm run cli -- discover:ats --board greenhouse:appian --company Appian --match intern,new grad --limit 10

# Several boards at once (board URLs work too):
npm run cli -- discover:ats --board greenhouse:appian,lever:ramp,ashby:notion --match intern

# Standing registry (operator-reviewed, lives in private/ — not committed):
npm run cli -- discover:ats --registry private/discovery/boards.json
```

`private/discovery/boards.json`:

```json
{
  "boards": [
    { "ref": "greenhouse:appian", "company": "Appian",
      "include": ["intern", "new grad"], "exclude": ["senior", "staff"] },
    { "ref": "workable:acme", "company": "Acme" }
  ]
}
```

What it does per board: fetch the board's own API (greenhouse
`boards-api.greenhouse.io`, lever `api.lever.co`, ashby
`api.ashbyhq.com/posting-api`, workable `apply.workable.com/api/v1/widget`),
apply the title filter (`exclude` wins; empty `include` keeps all), then
enqueue each kept role through the same fingerprint dedupe and legal
state edges as manual `enqueue`. The board's apply URL must re-validate
as that same ATS or the row is refused (`rejected_url`). Re-running a
sweep is idempotent — existing applications are `reused`, jobs with a
verified or uncertain submission are `blocked`, and a run stops creating
new applications at `--limit` (default 25), marking the overflow `capped`.

Discovered jobs carry `employer_application_url` from ingestion, so they
skip the JobRight navigation leg entirely — `run --pipeline` goes straight
to the form. Boards are swept at most 150 per run, one request per board,
throttled per host; `--limit` (new applications) is the real spend cap.

### Keeping the registry current — `npm run boards:refresh` (#230)

A hand-maintained registry goes stale, and you cannot guess a board token
from a company name (`greenhouse:snowflake`, `lever:netflix`, `ashby:xai`
are all 404). The community internship trackers publish every posting they
have seen as `listings.json`, and each row carries the posting's REAL apply
URL — which names its board token exactly.

```
npm run boards:refresh                   # report what it would add
npm run boards:refresh -- --write        # merge into the registry
npm run boards:refresh -- --registry <path> --lookback-hours 168
```

It keeps rows that are active, visible, recent, role-fitting (your
registry's own `role_terms` / `exclude_terms`) and not confidently non-US,
extracts the Tier-1 board token from each apply URL, and prepends the new
boards to `boards.json` (newly-productive ones first, since `--limit` caps
what a sweep may enqueue). Nothing downstream changes — the sweep still
applies role terms, the US gate, the 24h posting policy and the per-board
cap. The lookback is for registry MEMBERSHIP only; the 24h rule on what
you actually apply to is untouched.

Night29: 47 → 115 boards, and the next sweep enqueued 20 applications
(all Lever/Ashby/Greenhouse) where the stale registry had managed 2.

## 22. CAPTCHAs — the human-in-the-loop contract

Dispatch never uses CAPTCHA solvers: challenges exist to be answered by a
person, and defeating them is both against the sites' rules and the wrong
product. What Dispatch does instead is make YOUR solve as cheap as
possible:

- **Headed run (you're watching):** when a blocking challenge appears, the
  run pauses in place for up to 90 seconds — a terminal bell + message
  names the page. Solve it in the open browser window and the run
  continues by itself; do nothing and it parks exactly as before.
- **Headless / unattended run:** unchanged — immediate park
  (`CAPTCHA_REQUIRED` + review item), never a wait.
- **Parked items:** the console's review panel now offers "Open the page
  to solve it ↗" on CAPTCHA and auth walls whose park recorded the URL,
  then "Captcha solved — requeue". Several at once clear in bulk with
  `review:bulk --action requeue-wall`.
- **Telemetry:** every blocking hit is recorded on the fill report as a
  classed incident — host, provider (recaptcha / hcaptcha / turnstile /
  interstitial), whether the run paused and whether you cleared it. No
  candidate data. The improvement loop uses this to answer "where do we
  actually hit CAPTCHAs" instead of guessing.

## 23. Handing a parked wall to your browser agent

Some parks are fastest to finish by driving the page yourself with a
browser-embedded agent (e.g. Claude in Chrome) — you're signed in as
yourself, on your own cookies, and the agent works the live form while
you watch. On `AUTH_REQUIRED`, `UNSUPPORTED_ATS`, and manual
required-questions parks, the console's review panel offers **Copy brief
for a browser agent**: one paste gives the agent the page, the blocker,
the still-unanswered questions (labels only — never your answers), and
the house rules — ask before inventing anything, leave demographic /
self-ID questions alone, report CAPTCHAs instead of attempting them, and
stop before Submit so you review.

Deliberately absent on `CAPTCHA_REQUIRED`: a challenge is yours to solve,
not any agent's — that park keeps only "Open the page to solve it" and
the requeue action (§22).

## 24. Cloud invites — mint test-user codes locally

Split-plane v0 (`docs/roadmap/cloud-deploy.md`): invite codes for cloud
test users are minted **on this machine** and loaded into Supabase by
you. Nothing here talks to the network.

```
npm run invites:mint -- --count 5 --quota 5 --base-url https://your-domain.example
```

- `--count N` — how many codes (1–200). Required.
- `--quota M` — completed applications allowed per invite (default 5;
  mint 5–10 for the September cohort).
- `--base-url` — your domain; links come out as
  `<base-url>/redeem?code=JRA-XXXX-XXXX`. Or set `CLOUD_BASE_URL` in
  `.env` once.
- `--issuer`, `--note` — optional bookkeeping.

Output: rows in the local `cloud_invites` table (the ledger), plus a
SQL file and a CSV under `private/cloud/invites/` (gitignored — codes
are secrets until redeemed; they are deliberately NOT written to
`artifacts/`, which autopush may publish). Paste the SQL into the
Supabase SQL editor to make the codes redeemable; share the printed
links. Redemption, once-only enforcement, and quota accounting are
cloud-side (`supabase/migrations/`).

- `--load` — skip the paste: POST the codes straight into
  `public.invites` (idempotent on `code`) and read them back. This is a
  cloud write, so it is fail-closed behind `SUPABASE_SYNC_ENABLED=true`
  + `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`; the gate is checked
  BEFORE minting, so a refusal leaves no orphaned codes. Needs the
  schema applied (§26) — otherwise it names `public.invites` as missing.

Members mint their own referral codes in the app (no CLI involved):
`mint_referral_invite()` (migration `20260902000300`) issues a
`JRA-XXXX-XXXX` code with quota `referral_code_quota` (5) to the
calling user, at most `max_active_referral_codes` (3) unredeemed at a
time, and `my_referral_invites` shows a user only the codes they
issued. Operator-minted codes have `issued_by = null`. When an invitee
reaches `activation_completed_applications` (5) COMPLETED applications,
the inviter's quota grows by `inviter_bonus_per_activation` (10), once
per invitee, lifetime cap `inviter_bonus_cap` (100) — the two-sided
loop from `docs/marketing/college-launch.md` §4. All five constants
live in `referral_settings()` (migration `20260902000300`); change them
there, nowhere else. Deleting an account (dashboard → Authentication →
Users → Delete) deletes the invite it redeemed — a spent code never
comes back (`20260902000600`).

### 24.1 Live proof — `invites:roundtrip`

```
npm run invites:roundtrip [-- --quota N]     # default quota 2
```

Self-cleaning end-to-end check on the real project (same gate as
`--load`): mints ONE throwaway invite, loads it, creates two throwaway
auth users (`invite-roundtrip-*@example.com`, no email is sent), redeems
with the first user's real session JWT (so RLS and the SECURITY DEFINER
RPC run exactly as the app would), inserts COMPLETED status-mirror rows
one at a time and reads `user_quota_status` after each (decrement),
adds one more (clamps at 0 — exhausted), re-redeems as the same user
(idempotent), tries the second user (`invite already redeemed`), checks
the second user can see neither the invite nor the quota row (RLS),
then walks the referral loop: the first user mints a referral code
(`mint_referral_invite`), sees it in `my_referral_invites` while the
second user sees nothing, is refused on their own code (`cannot redeem
your own invite`), the second user redeems it, five COMPLETED rows for
the second user grow the first user's quota by the bonus exactly once,
the inviter sees their `referral_bonuses` row, minting past the cap is
refused (`referral cap reached`), and an `engine_status` heartbeat row
is visible only to its owner. Cleanup deletes the users' unredeemed
codes, both users (cascades everything they redeemed or earned), then
the loaded invite. Prints JSON: one `steps[]` entry
per read-back plus `cleanup[]`; `validation_level` is
`LIVE_MUTATION_CONFIRMED` only when every step and every cleanup
succeeded, else `UNVERIFIED` with the failing step named. Exit 1 unless
fully confirmed. Never touches the local SQLite database. Evidence log:
`docs/roadmap/invite-round-trip-2026-09-02.md`.

Open signup (`20260911000100`): the same run also proves the free path — the second user calls `ensure_member()` (steps `open_signup_ensure_member_as_b`, `ensure_member_idempotent`, `free_quota_without_invite`: a quota row with `free_completed_applications` and `has_invite=false`, no invite involved) and, after redeeming the first user's referral code, `redeem_after_free_signup_adds_quota` shows the invite ADDING to the free allowance. Every member's effective quota is free + invite + bonus; the decrement steps count down from that total.

## 25. Cloud sync — `cloud:sync` (status + receipts up, profiles down)

One bounded pass per invocation, all behind the same fail-closed gate:

```
npm run cloud:sync                 # push status mirror + receipts
npm run cloud:sync -- --pull       # also pull onboarded user profiles
npm run cloud:sync -- --no-receipts  # status only
```

- **Status push:** aggregate application rows (company, role, state,
  route, source ATS, timestamps — nothing else; the whitelist is
  `MIRROR_COLUMNS` in `src/cloud/syncMapping.ts`) upserted into
  `application_status_mirror` for the user's dashboard.
- **Receipts push:** each submitted application's screenshot + attempt
  metadata uploaded to the private `receipts` bucket
  (`{uid}/{app}/attempt-N.png`) + `application_receipts`. Idempotent;
  missing screenshot files are counted and skipped.
- **Profiles pull (`--pull`):** users who FINISHED onboarding, joined
  to their invite quota, snapshotted to
  `private/cloud/users/onboarded-<ts>.json` (user PII ⇒ `private/`,
  never `artifacts/`). Half-finished onboarding never comes down.
- **Heartbeat:** every status push ends by upserting ONE row into
  `engine_status` for `SUPABASE_SYNC_USER_ID` — `last_seen_at`, the
  engine's git short-sha, how many rows the tick attempted/upserted,
  its duration, and the push error text if the push failed (the
  heartbeat is still written so the dashboard shows "running, but
  erroring" rather than "offline"). Whitelist: `ENGINE_STATUS_COLUMNS`
  in `src/cloud/syncMapping.ts` — no hostnames, paths, or candidate
  data. The dashboard's "engine running" indicator is
  `now - last_seen_at` under about twice your sync interval; the result
  JSON reports `heartbeat: true` once the row landed.

Fail-closed: requires all of

```
SUPABASE_SYNC_ENABLED=true
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=...   # engine machine ONLY, never frontend
SUPABASE_SYNC_USER_ID=<auth.users uuid the pushed rows belong to>
```

in `.env`, and refuses loudly naming whichever is missing. Run it after
a session (or alongside `auto:cycle`); there is no polling loop. Cloud
rows never mutate pipeline state directly — you act on the pulled
snapshot deliberately. Your own `private/` candidate data, vault
entries, and ATS credentials never go up.

## 26. Cloud schema — `cloud:schema` (apply migrations, read back)

```
npm run cloud:schema -- verify     # read-only: which expected objects exist
npm run cloud:schema -- apply      # run supabase/migrations/ then verify
```

- **verify** needs only `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`.
  It lists every table / view / RPC / storage bucket the migrations
  create (13 tables, 4 views, 17 RPCs, 3 buckets as of `20260911000700`;
  the list is `EXPECTED_*` in `src/cloud/schema.ts`) as `present` /
  `absent` / `error` and exits 1 unless all are present. RPCs are
  probed with harmless arguments (`RPC_PROBE_ARGS`): an unauthenticated
  call that answers "not authenticated" or "invalid invite code" proves
  the function exists without minting or redeeming anything. This
  read-back IS the evidence: `LIVE_MUTATION_CONFIRMED` for the schema
  means this command printed `complete: true`.
- **apply** additionally needs `SUPABASE_SYNC_ENABLED=true` (cloud DDL
  is a mutation) and `SUPABASE_ACCESS_TOKEN` (supabase.com → Account →
  Access Tokens; a personal token, engine `.env` only). It runs each
  `supabase/migrations/*.sql` not yet recorded in
  `supabase_migrations.schema_migrations` (the Supabase CLI's own
  ledger, so `supabase db push` later agrees), in filename order,
  stopping at the first failure — then runs the same read-back.
- No token? Paste the files into the dashboard SQL Editor in filename
  order, then run `verify`.

## 27. The hosted engine — removed 2026-09-28

This section described running applications for other people on a
server: tenant workspaces (`tenant:materialize`, `tenant:status`,
`tenant:run`, `tenant:scheduler`), the remote sign-in browser
(`remote:probe`, Browserbase) and Browser Use Cloud (`browseruse`).
The product is now a desktop app (§29): each person's engine runs on
their own machine, in their own browser, with their own session.

What that removal means when operating:

- The commands above no longer exist.
- `TENANT_ENGINE_ENABLED`, `REMOTE_BROWSER_ENABLED`,
  `BROWSER_USE_ENABLED`, `BROWSER_USE_AGENT_ENABLED` and
  `CONSOLE_HOSTED_MODE_ENABLED` are no longer read. Left in an env
  file they change nothing.
- The engine attaches over CDP to a browser on this machine and no
  other (`src/auth/cdpPolicy.ts`). No setting widens that.
- `CANDIDATE_KEY_PROVIDER=tenant` is refused like any unknown name.
- `private/tenants/` is no longer read or written. If the folder
  exists it holds sealed sessions of people who used the hosted
  engine; nothing here deletes it.
- The database objects the hosted engine used stay in the migration
  history (`engine_jobs`, `handoff_tasks`, `jobright_feed_samples`,
  `gmail_oauth_requests`). Nothing leases from the queue now, so a job
  the web app enqueues stays `queued`.
- Kept: `src/cloud/tenantMaterializer.ts` (the desktop app's profile
  pull uses it) and `src/cloud/outreachDrafts.ts` (the one mirror a
  desktop user may write; nothing calls it yet).

The code is in the history before the commit that removed it.

## 28. Per-user Gmail — drafts only

The engine (a) reads verification codes job portals send and (b) writes
referral emails into **Drafts** for the person to review and send. Two
scopes, pinned in
`src/gmail/readonlyGuards.ts`: `gmail.readonly` and the compose scope
(operator decision 2026-09-11 — it is the one scope that lets an app
create a draft). Nothing in this repo can send: every Gmail send endpoint
(messages and drafts, dotted and slashed) and the send/modify scopes are
banned identifiers checked by `npm run check:forbidden`, the API
transport (`src/gmail/draftsApi.ts`) admits exactly `POST users/me/drafts`
and `GET users/me/drafts/{id}` and asserts that per request, and a
draft is only reported as created after a read-back shows it carrying the
`DRAFT` label.

**Connecting through the web app does not work today.** The web app's
integrations step still runs the consent and `submit_gmail_oauth_code`
still enqueues a `gmail_exchange` job, but the job ran in the hosted
engine, which was removed on 2026-09-28. Nothing exchanges the code.
The exchange itself (`src/gmail/oauthExchange.ts`) and the drafts-only
transport (`createDraftViaApi`) are kept and unit-tested; neither has a
caller.

What works: in a checkout and in the desktop app, drafting runs in the
person's own signed-in browser (`GMAIL_DRAFTS_ENABLED`, §10–11), and
your own `npm run gmail:auth` grant stays readonly-only.

### Field signals (plan M21) — what `cloud:sync` also pushes

By default every `cloud:sync` pass pushes **field signals**: for each question the engine met on
a form — a canonical field key or a 12-hex fingerprint of the label — the
ATS, how many forms showed it and how often it went unanswered, plus
per-application events (`unanswered_required`, `skip_unmapped`,
`skip_empty_profile`, `transcript_required`, `essay_required`,
`review_item`). Never an answer, a value, or a chosen option: the column
sets are exact whitelists (`src/cloud/fieldSignals.ts`), demographic and
sensitive labels are filtered by the engine's own rules and refused again
by the database, and labels under 8 characters are dropped. `--no-signals`
opts out. The dashboard's "Suggested for you" ranks these (k-anonymity
floor 3 tenants) together with admin pins:

```
npm run cloud:field-pins -- list
npm run cloud:field-pins -- add --key screener:security_clearance --store screener --reason "asked on most defense forms" --priority 7
npm run cloud:field-pins -- disable --key screener:security_clearance
```

Pins are a cloud write (behind `SUPABASE_SYNC_ENABLED`); a pin says "surface
this question, the answer lives in <store>" and never carries an answer.

## 29. Desktop mode and the model proxy (2026-09-27)

Everything above describes a **repo checkout**: you run the engine with
`npm run ...`, configuration comes from the repo's `.env`, and state lives
under the working directory. That mode is unchanged and remains how the
operator runs their own applications.

The product ships differently: the same engine packaged inside a desktop
app that runs on the user's own machine and drives their own Chrome. The
reasons are in `docs/roadmap/launch-checklist-2026-09-14.md` — residential
IP, sessions that already exist, and no metered browser-hours. AWS hosts
only a control plane.

### What decides where files live — `src/config/paths.ts`

| Variable | Meaning | Unset (checkout) |
| --- | --- | --- |
| `DISPATCH_INSTALL_MODE` | `packaged` under the desktop shell | `checkout` |
| `DISPATCH_DATA_ROOT` | what the user owns: `data/`, `private/`, `artifacts/`, settings | the working directory |
| `DISPATCH_RESOURCE_ROOT` | code-side assets: `prompts/`, `frontend/dist`, `agent/` | the working directory |
| `DISPATCH_RUNNER_ENTRY_DIR` | directory holding `console/runner.js` and `cli/index.js` | `tsx` + `src/` |
| `DOTENV_PATH` | an explicit env file | the repo's `.env` |

**Leave all five unset in a checkout.** With none set, every path is
exactly what it was before the module existed; `tests/unit/config-paths.test.ts`
pins that, and also freezes how many places in `src/` read the working
directory, so a new one fails the gate.

To see the relocation without the desktop app:

```powershell
$env:DISPATCH_DATA_ROOT = "$env:TEMP\dispatch-try"; npm run console
# data\app.sqlite is created under that folder; the repo's .env is NOT
# loaded, so every flag is off (fail-closed) and the console is read-only
```

### What the desktop app may turn on — `src/console/desktopEnv.ts`

The desktop app has no env file. The user's settings are turned into the
same flag ceiling an operator's `.env` provides, and used the same way:
the console can only narrow it. Flags the desktop build cannot support are
forced off with a stated reason (`ARTIFACT_AUTOPUSH_ENABLED`, the two
`AGENT_*` flags, `JOBRIGHT_AUTOFILL_ENABLED`, the two `OUTLOOK_*` flags,
`TRIAGE_ACT_ENABLED`, `ATS_DISCOVERY_ENABLED`), and server-side keys are
removed from the environment even when the user's own shell exports them.
There is no new capability flag: the shell is a runtime mode.

### The two browser windows — `src/automation/debugChromeManager.ts`

The engine drives the browser the user already has; it never bundles or
downloads one. `src/browser/chromeLocator.ts` finds Chrome, else Edge, on
Windows, macOS and Linux (`CHROME_PATH` / `EDGE_PATH` override; a path
that does not exist is passed over). macOS and Linux paths are
`UNVERIFIED` against a real machine.

| Window | Setting | Default port | Profile |
| --- | --- | --- | --- |
| `jobright` — the applier | `AGENT_CDP_URL` | 9222 | `private/browser-profiles/jobright-cdp` |
| `gmail` — the Gmail tail | `OUTREACH_CDP_URL` | 9223 | `private/browser-profiles/gmail-cdp` |

Two ways a window gets started, differing only in who asked:

- **A person asked** (`launchDebugChrome`, the desktop app's "open"
  button): not gated. Opens on the sign-in page.
- **Nobody is there** (`ensureDebugChrome`, the unattended loop): refused
  unless `CDP_AUTOLAUNCH_ENABLED`.

Both refuse a URL that is not loopback, make one spawn, and poll ten
times. Listing and killing processes is confined to the two dedicated
profiles; any other directory is refused by name. `npm run
chrome:debug:jobright` / `chrome:debug:gmail` and the loop's
`ensureCdpChrome` / `restartCdpChrome` behave as before.

In a checkout nothing changes except that a machine with Edge and no
Chrome now finds a browser.

### Desktop routes — `src/console/desktopRoutes.ts`

Mounted only by the desktop shell; `npm run console` does not serve them.

| Route | What it does |
| --- | --- |
| `GET /api/desktop/settings` | settings, problems, one row per flag (`on` / `off` / `forced_off` + reason) |
| `POST /api/desktop/settings` | partial update; a flag this build cannot grant is a 400 and nothing is written |
| `GET /api/desktop/chrome/:kind/status` | URL, whether it answers, which browser would be used |
| `POST /api/desktop/chrome/:kind/open` | start that window on its sign-in page |
| `POST /api/desktop/chrome/:kind/verify` | start a `login_verify` run; 409 when the window is not open |
| `POST /api/desktop/chrome/:kind/show` | bring that window to the front (minimised → normal, page activated); 409 when it is not open |
| `POST /api/desktop/chrome/:kind/hide` | minimise it |
| `GET /api/desktop/profile/status` | which candidate files are on the device, and when the profile was last copied |
| `POST /api/desktop/profile/pull` | copy the signed-in user's own profile from the web app; 409 while a run is active or the profile is unfinished, 401 when nobody is signed in |
| `GET /api/desktop/session/token` | the signed-in user's access token, for the engine's children |
| `POST /api/desktop/session/refresh` | renew it (the shell is the only refresher) |

The console's other GET routes need no bearer token. The two session
routes check it themselves, on GET as well, and return exactly
`access_token` and `expires_at` — the refresh token never leaves the
shell.

**The profile pull** (`src/cloud/materializeLocal.ts`) uses the user's own
session and nothing else — there is no service-role key on a user's
machine. It reads six relations a user may read, each filtered to their
own id, and stops before writing anything if a row comes back that is not
theirs. Files land in `private/candidate/`, where the engine already
reads. Two things it deliberately does not do: it does not overwrite a
`screeners.json` that is already on the device, because the engine adds
learned answers to that file; and it does not fetch a document that is
outside the user's own folder or is not a PDF.

**Self-identification** comes with the pull when the device has a key
(`UNIT_CONFIRMED`; not yet pulled from the live service). It is read
through `get_my_sensitive_profile()`, which answers for its caller only,
and written only as `private/candidate/sensitive-profile.enc`, sealed
under the device key. The report says `sealed`, `none`, `kept` or
`not_pulled` and never a value. No key ⇒ not asked for. Nothing on file ⇒
no file, and those fields are skipped on forms. Consent withdrawn ⇒ the
next pull removes the copy.

The device key is the device's, not a person's, so a copy pulled for one
account is removed when that account signs out, when another signs in,
and when another pulls. Only a copy a pull wrote is ever removed or
replaced: `sensitive-profile.state.json` holds the account and the hash
of the sealed bytes, and a file that does not match it is left exactly
as it is (`kept`).

`login_verify` is a run kind like the others (`POST /api/runs` with
`params.service` = `jobright` or `gmail`). It attaches to the window,
confirms the session, and waits for nothing: the person has already
signed in. It needs no capability flag — it fills and submits nothing.
JobRight's session is also saved for the headless feed reader; Gmail's
cookies are not written to disk, because Gmail is only ever driven
through the open window.

### The shell — `desktop/`

An Electron host around the same engine, console server and console UI.
How to build it, where it keeps files, and what it guarantees are in
`desktop/README.md`. The points that matter when operating:

- **Build in a separate worktree.** Packaging rebuilds `better-sqlite3`
  for Electron and breaks `npm run console` in the same checkout until
  `npm rebuild better-sqlite3`. Installing the `electron` package does not.
- **No env file.** Capabilities come from Settings inside the app
  (`settings.json` in the user's data folder). Everything starts off, and
  "Real applications" off means `DRY_RUN` stays on.
- **The console inside the app** listens on a loopback port the OS picks,
  not 8899, so it never collides with a checkout's console.
- **Sign-in** is an emailed code. The session is sealed by the operating
  system and held by the app's main process; no secure storage, no sign-in.
- **Logs:** `logs/main.log` in the user's data folder.

The console UI has a desktop mode (`npm run frontend:build:desktop`,
output `frontend/dist-desktop`): a Setup page in place of the operator
setup guide, a settings card in place of the token card, and the operator
pages behind developer mode. `npm run frontend:build` is unchanged.

**First run (2026-10-03).** A first launch opens on a setup tour: eight
steps, one card beside the control it is about, each task ticked when the
app can see it was done. It observes capability flags and never sets one.
"Skip the tour" ends it; "replay the tour" in the sidebar brings it back;
`tour_done` in the desktop settings file records that it was seen. The
profile wizard (the web onboarding's thirteen steps) now runs inside the
app at `/onboarding`, on a short-lived access token the shell hands the
window; finishing it returns to Setup, which copies the profile to the
device. Sign-in gained "I already have a code" (no second email). Detail,
and the two live scripts that check a build
(`scripts/desktop-smoke.ts`, `scripts/desktop-onboarding-e2e.ts`):
`desktop/README.md`.

**The browser windows stay out of the way (2026-10-03).** Before each
cycle the loop minimises the JobRight and Gmail windows over their own
debugging ports (`src/browser/cdpWindowState.ts`: `Browser.setWindowBounds`,
nothing else), when the setting `windows_out_of_the_way` is on — the
desktop default. Setup's "Show the window" brings one back for a sign-in, a
CAPTCHA or a code. Never headless, deliberately: employer sites and JobRight
look for headless browsers, the window holds the person's sign-in, and a
hidden page pauses the scripts forms run on. A checkout is unaffected.
`UNIT_CONFIRMED` through an injected DevTools session; a real window is
`UNVERIFIED` until the next attended run.

**Uploaded files are stored under a plain key (2026-10-03).** A resume
named with an accent, a long dash or a `#` was refused by storage or
stored under a cut-short key. The key is now a plain rendering of the
name (`frontend/src/public/storageName.ts`); the document's row keeps the
name as the person wrote it, and everything downstream reads the row's
`object_path`.

`startConsole` accepts a `token` so the shell can mint the per-boot token
before the server exists; without it the token is minted as before.

### The app's own loop — `src/console/supervisor.ts`

A checkout repeats `auto:cycle` from a scheduler or a shell loop. A
desktop user has neither, so the app does it, one cycle at a time. It
adds no capability: each cycle is an ordinary armed session followed by
an ordinary `automation` run, exactly what the Arm card and Start do by
hand, and the arm row is still the authority on unattended submits.

| Route | What it does |
| --- | --- |
| `GET /api/supervisor/status` | state, limits, what each recent cycle did |
| `POST /api/supervisor/start` | `{ hours, max_submits }` and optional `apps_per_cycle`, `discover_per_cycle`, `interval_seconds`, `app_deadline_seconds`, `tail` |
| `POST /api/supervisor/pause` | finish the cycle that is running; start no other |
| `POST /api/supervisor/resume` | continue, with the failure count cleared |
| `POST /api/supervisor/stop` | cancel what is running, disarm, end |

- **Nothing starts it but a person.** Not boot, not a schedule. Closing
  the app stops it.
- **Start is refused** (403, naming what is off) unless
  `AUTOMATION_ENABLED`, `NAVIGATION_ENABLED`, `FORM_FILL_ENABLED` and
  `SUBMIT_ENABLED` are on and practice mode is off. It opts in to the
  flags the user turned on and no others. Turning one of the four off
  while it runs pauses it.
- **Bounds:** at most 12 hours and 50 submits per start; at most 5
  applications per cycle; five failed cycles in a row pause it with the
  last failure as the reason.
- **It never arms over a session that is already armed**, and never
  starts a run while another is active. Those cycles are recorded as
  skipped, with the reason.
- **The Gmail step** runs after a cycle that submitted, as an
  `outreach_tail` run on a run manager of its own, so drafting never
  waits behind the next application. Its failure does not fail the
  cycle. With outreach off in Settings it is not started, and the cycle
  does not defer to it.

`outreach_tail` is also a run kind of its own (`POST /api/runs`): one pass
of the outreach worker over verified submissions of the last
`params.since_hours` (default 12, at most 72). The `automation` kind takes
two more parameters, `defer_gmail` and `app_deadline_seconds`.

### The device key — `desktop/main/candidateKey.ts`

`CANDIDATE_KEY_PROVIDER` has a fourth value, `desktop`, set only by the
desktop app. A checkout is unchanged (`dpapi`, or `env` in tests).

- The key is `DISPATCH_CANDIDATE_KEY`: 64 hex characters or 44-character
  base64 of exactly 32 bytes. Anything else is refused by name; the value
  is never echoed and a passphrase is never turned into a key.
- The app makes it once, seals it with the operating system's store
  (`private/candidate/master.key.safestorage`) and opens it in the main
  process only.
- **No fallback.** A device with no secure storage, or with a key file
  it cannot open, runs with `CANDIDATE_KEY_PROVIDER=none`: every read and
  write of protected data refuses, and nothing in the environment or in
  an env file can supply a key.
- **A key that cannot be opened is never overwritten or deleted.** One
  exception strands nothing: with a working store and nothing sealed
  under the key, it is moved to `set-aside.master.key.safestorage` and
  a new one is made (2026-10-03; an app ended by force in the first
  seconds of its first launch left exactly this). Detail:
  `desktop/README.md`.
- **Browsers get no secrets.** Any browser the engine starts — the debug
  Chrome, or a Playwright launch — is given the environment minus every
  variable whose name contains KEY, TOKEN, SECRET, PASSWORD or
  CREDENTIAL (`browserProcessEnv`, `src/browser/launchOptions.ts`). This
  applies to a checkout too. The rule goes by name: a secret under a name
  that says nothing is not caught.
- A Windows device that already has `master.key.dpapi` stays on `dpapi`.
- `UNIT_CONFIRMED` for the rules; making and reopening the key is
  `LIVE_MUTATION_CONFIRMED` on Windows (2026-09-28, packaged build, scratch
  data folder). macOS is `UNVERIFIED`.

### The mirror — `src/cloud/syncUser.ts`, `desktop/main/mirror.ts`

`UNIT_CONFIRMED`; not yet run against the live service. The web app that
would show these rows is not published (the public site is the waitlist),
so today the mirror has no reader.

The desktop app can send a person's application statuses to their own
account. It is not `cloud:sync`: that is the operator's, needs the
service-role key, and stays off in the desktop app
(`SUPABASE_SYNC_ENABLED` is pinned false there).

- **Off by default.** Settings → "Show my applications on the web"
  (`share_status`). While it is off nothing is read and nothing is sent.
- **What is sent:** per application, company, role, state, route, ATS and
  dates; and a heartbeat (time, version, counts, last failure, running or
  idle). **Never** an answer, a profile field, an email address, a
  screenshot or a credential — and nothing about outreach drafts or
  contacts: a draft's subject is generated text and a contact's name is
  someone else's, so neither is sent. After the first pass, only
  applications that changed since the last pass that went through.
- **With what:** the signed-in person's own session. The database allows
  own rows only, insert and update, never delete
  (`20260924000100_desktop_user_writes.sql`).
- **For whom:** the local database has no account in it, so the device
  keeps a record of who has signed in
  (`private/cloud/device-accounts.json`). The first account to sign in
  is the device's. The moment a second account signs in, the device is
  marked shared and mirrors for nobody, permanently: its database may
  hold two people's applications and nothing can tell them apart.
  Settings shows "Not available" and why. Deleting that file lets the
  next sign-in claim the device — do it only when the device has changed
  hands and its data was cleared.
- **The switch belongs to the account that set it.** It is switched off
  at sign-out and when a different account signs in.
- **When:** every 5 minutes while Dispatch is applying, and after it
  stops until one pass goes through. One pass at a time, no retry inside
  a pass. Five failed passes in a row stop it until the setting is
  switched, the account changes, or the app restarts. A refusal (not this
  device's account) sends nothing and is not counted as a failure.
- **A pass ends** if the account or the setting changes while it runs.
- It runs in the app's main process. No engine child ever syncs.
- Found in review before release (2026-09-29): the first version bound
  the device to the first account to *mirror*, so an account that never
  switched it on could have had its applications sent to the next one.

### Updates — `desktop/main/updater.ts`

`UNIT_CONFIRMED` only: no build has yet downloaded or installed an update.

- **Where from:** the build's `updatesUrl` (`desktop/app-config.json`), a
  plain https path. A checkout or an unpackaged run never updates.
- **When:** 30 seconds after start, then every 6 hours, or "Check now" in
  Settings. One check at a time.
- **Installing:** when the app is closed. The app never restarts by
  itself. "Restart and install" is refused while a run, the Gmail step or
  the loop is active, and says which.
- **Publishing** is a separate, deliberate act:
  `deploy/aws/deploy.sh updates-push <release dir> stable` uploads
  installers first and the manifest (`latest.yml`) last. Every installed
  app on that channel takes what is published within 6 hours, so publish
  only a build that was installed and tried by hand.

### The model proxy

The desktop app holds no provider key. It sends the same request a
checkout sends to the provider, but to a proxy, identified by the
signed-in user's own session. The proxy meters the call, enforces the free
quota and the spending ceilings, chooses the model, and passes the
provider's answer back untouched.

**The proxy chooses the model, by surface (2026-10-03).**
`SURFACE_MODEL_MAP` in `src/cloud/llmProxyPolicy.ts` names every surface,
so the model a client asks for is ignored and nothing proxied can run on
a dearer one.

| Tier | Surfaces | Why |
| --- | --- | --- |
| Haiku | navigation, triage, screener mapping, the pick-from-a-list calls, the link chooser | they choose; the answer is checked against the page's own options or a closed list of actions before anything acts on it |
| Sonnet | essays, outreach emails, screener prediction, the healer | they write in the candidate's name |

Per verified submission in model calls, on the operator's own ledger
(2026-09-03..28, 136 verified submissions): all Opus $0.61-0.67, all
Sonnet $0.36-0.41, this routing $0.26-0.29. Answer quality on the
cheaper models is `UNVERIFIED`: if Haiku chooses worse, fewer
applications finish, and a failed attempt is paid for too — watch the
success rate. A checkout with its own key is not affected
(`ANTHROPIC_LLM_MODEL`). To move a surface, change its line in the map,
then `proxy-push` and `proxy-stack`.

**The proxy runs on OpenAI (operator directive 2026-10-10).** The
secret's `UPSTREAM=openai` with `OPENAI_API_KEY` (the same key the
checkout's `.env` carries) selects `src/cloud/llmProxy/openaiUpstream.ts`:
the admitted Anthropic-shaped request becomes one chat completion (system
blocks folded into one system message, the one image as a data URL,
`response_format: json_object`, `reasoning_effort` from the client's
effort or `low`), and the completion comes back as an Anthropic-shaped
Message, cached tokens taken out of `input_tokens`, so the desktop SDK,
its ledger and the proxy's meter are unchanged. The two tiers above map
to `OPENAI_MODEL_CHOOSE` / `OPENAI_MODEL_WRITE` (default `gpt-5-mini`,
the checkout's `EMAIL_LLM_MODEL`); the model that ran is what
`x-dispatch-model`, the ledger and `proxy_record_usage` carry, priced
from `OPENAI_MODEL_PRICES` (list prices as of 2026-10 — check the
invoice). `UPSTREAM=anthropic` (or unset) with `ANTHROPIC_API_KEY` is the
previous behaviour. Why: the proxy's Anthropic key died on 2026-10-10
(every desktop call answered 503, upstream 401) while the checkout had
already moved to OpenAI.

| Setting | Meaning |
| --- | --- |
| `LLM_PROVIDER=proxy` | use the proxy; never chosen by key presence |
| `LLM_PROXY_URL` | the proxy's https base URL (http only for 127.0.0.1 / localhost) |
| `SUPABASE_ANON_KEY` | the publishable key, used only to renew the user's own session |
| `LLM_CACHE_TTL_APPLIER` | `1h` keeps the applier's about-me and answer-bank blocks cached across forms; unset = 5 minutes. The desktop app sets `1h` itself (2026-10-03): on the 5-minute default, four cold essay and prediction calls in five had simply outlived the cache between forms |

A refused call is one of two named errors, and every model surface parks
its work on either — a form is never crashed by the proxy:

- **quota exhausted** — the free applications or a ceiling are used up.
  Retrying cannot help, so nothing retries.
- **proxy unavailable** — the proxy or the provider is down, or the
  session could not be renewed. Three bounded attempts happened first.

`LLM_CACHE_TTL_APPLIER` works in a checkout too and needs no proxy.

The ledger (`artifacts/llm/calls-YYYY-MM-DD.jsonl`) gains two optional
fields: `proxy_surface`, the name the call is metered under, and
`application_id`, the application the pipeline was working.

**Emergency stop for model spend:** set
`public.llm_proxy_limits.global_daily_microusd` to `0` in Supabase. Every
call is refused from the next request. The infrastructure runbook is
`deploy/aws/README.md`.
