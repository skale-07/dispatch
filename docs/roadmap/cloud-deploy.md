# Cloud deployment roadmap — split-plane architecture

Status: PLANNED (v0 targets the September recruiting rush).
Owner: operator. Engine plane invariants in this document defer to
`CLAUDE.md` house rules — nothing here weakens a fail-closed flag.

> **SUPERSEDED 2026-09-23, in part.** The engine now ships inside a
> desktop app and runs on each user's own machine; AWS hosts only a
> control plane. The AWS row of the cost table and "Phase v1" below are
> rewritten to say so. Elsewhere in this document, read "Vercel" as the
> static hosting on AWS, "per-user AWS container (v1)" in the diagram as
> the user's own device, and the hosted-console and tenant milestones
> (8, 25-34) as history: they were built for the hosted design and are
> being retired. The Supabase contract and the data-flow rule stand.

## The one architectural decision (approved)

**Split-plane.** The engine plane (this repo as it runs today —
Playwright, the operator's debug Chrome, `private/` contents, the SQLite
source of truth in `data/`) stays on the operator's machine. The cloud
plane is a **real public web app** (operator direction 2026-09-01):
users visit the domain, redeem an invite (Supabase Auth magic link),
complete an onboarding wizard, and get a dashboard of their
applications, screenshot receipts, and remaining quota. Nothing
localhost-shaped ever reaches a user; the operator console remains
internal tooling.

```
┌────────────────────── CLOUD PLANE ──────────────────────┐
│  operator domain (Vercel Hobby, free) — the PUBLIC APP  │
│    marketing + waitlist + invite redemption             │
│    onboarding wizard, 13 steps at /onboarding/:step      │
│      (autosave per step; server-side completion)        │
│    dashboard (applications · receipts · quota)          │
│    SPA → Supabase directly (anon key + RLS); no API     │
│                                                         │
│  Supabase (free tier + $300 YC credit)                  │
│    auth.users · app_users · invites · waitlist          │
│    user_profiles · application_status_mirror ·          │
│    application_receipts · storage: resumes/, receipts/  │
└───────▲──────────────────────────────┬──────────────────┘
        │ PUSH status + receipts       │ PULL onboarded
        │ (service-role key,           │ profiles/prefs
        │  SUPABASE_SYNC_ENABLED,      │ (same flag, into
        │  fail-closed)                │  private/cloud/)
┌───────┴──────────────────────────────▼────── ENGINE ────┐
│  operator machine (today) / per-user AWS container (v1) │
│  Playwright + debug Chrome · SQLite (data/) · private/  │
│  Operator console = INTERNAL tooling (loopback-only)    │
│  The OPERATOR'S private/ contents, ATS credentials,     │
│  vault entries, LLM keys — never go to the cloud        │
└─────────────────────────────────────────────────────────┘
```

**Data-flow rule (non-negotiable):** the cloud plane holds
**user-submitted** data (their own profile, resume, preferences, and —
since 2026-09-11 — their OPT-IN self-identification answers, encrypted
and RPC-only) and **their own application evidence** (status rows,
screenshot receipts) — that is correct and expected. What never crosses upward is the
OPERATOR'S local `private/` contents, ATS/portal credentials, vault
entries, and LLM keys. Every engine→cloud write goes through the
whitelist mappers in `src/cloud/syncMapping.ts`; every cloud table and
bucket is under RLS so a user sees only their own rows/objects.

## Cost posture (per coordinator directive 2026-09-01)

v0 cash cost target: **the domain only (~$10/yr)**. Everything else
rides free tiers plus the operator's YC Startup School credits:

| Credit | Amount | Use |
| --- | --- | --- |
| Supabase | $300 / 12 mo | v0 entirely — auth, tables, storage buckets (free tier likely suffices; credits are headroom) |
| AWS | $10,000 | The credits fund the control plane: the LLM proxy (metering + quota), static hosting for the web dashboard (S3 + CloudFront), and update hosting for the desktop app. Not per-user engines — there are none. (SUPERSEDED 2026-09-23: this row was "RESERVED for v1 per-user containerized engines".) |
| Anthropic | $500 | Pipeline LLM calls (screeners, essays, nav sidecar) — not infra |
| OpenAI | $1,000 | Same — fallback provider spend |
| Langfuse (optional) | $100/mo × 6 | Optional LLM observability once multiple users generate LLM traffic |

v0 hosting: **Vercel Hobby (free)**. Note Vercel Hobby is licensed for
non-commercial/hobby use — fine for an invite-only test cohort; revisit
(Vercel Pro $20/mo or Fly.io) if this becomes commercial before v1.

---

## Phase v0 — the public app (waitlist + invites + onboarding + dashboard)

Goal: a real product on the operator's domain. A visitor joins the
waitlist; an invited tester redeems a code (Supabase Auth magic link),
completes the 13-step onboarding wizard (identity through review — every
step autosaves; completion is checked server-side), and lands on a dashboard
showing their applications, screenshot receipts, and remaining quota.
**Engine capacity is still operator-provisioned** — the engine pulls
onboarded profiles (`cloud:sync --pull`), the operator runs their queue,
and pushes status + receipts back up. The old "hosted console mirror"
idea is dead: the operator console is internal tooling only, and nothing
localhost-shaped ever reaches a user.

### Hosting recommendation: Vercel (Hobby), with reasoning

- The frontend is a Vite/React SPA (`frontend/` builds with
  `npm run frontend:build`); Vercel serves static Vite output natively
  with zero servers to operate, free SSL, and one-click custom domain.
- v0 needs **no backend of our own**: waitlist insert and invite
  redemption both go straight to Supabase (anon key + RLS + a
  `security definer` RPC — see `supabase/migrations/`). A platform with
  long-running servers (Fly, Render) buys nothing yet.
- Alternative considered — **Fly.io**: better once we want the console
  server itself hosted (long-running Node process, Dockerfile in
  `deploy/` already works for it). Chosen for v1 engine experiments or
  a hosted API if the SPA's direct-to-Supabase reads ever prove
  insufficient; overkill for a static SPA.

### v0 scope

1. The public SPA (storefront agent owns `frontend/**`; the full
   Supabase contract is below): marketing + waitlist, invite redemption,
   onboarding wizard, dashboard.
2. Supabase project with `supabase/migrations/` applied: `app_users`,
   `invites`, `waitlist`, `user_profiles`, `application_status_mirror`,
   `application_receipts`, the `resumes`/`receipts` storage buckets, RLS
   throughout.
3. Invite minting on the engine machine:
   `npm run invites:mint -- --count N --quota M --base-url https://<domain>`
   generates codes + shareable links, stores them in local SQLite, and
   emits SQL/CSV under `private/cloud/invites/` to paste into Supabase
   until keys exist.
4. Engine sync, both directions behind the one fail-closed flag
   (`SUPABASE_SYNC_ENABLED`): `npm run cloud:sync` pushes status +
   screenshot receipts; `--pull` brings onboarded users' profiles and
   preferences down into `private/cloud/users/` for operator-run engine
   sessions.

### Frontend ⇄ Supabase contract (for the storefront agent)

All calls are `@supabase/supabase-js` against the operator's Supabase
project with the **anon key** (safe to ship in the bundle; RLS is the
guard). No custom API server exists in v0.

```ts
// 0. OPEN SIGNUP (20260911000100, operator decision 2026-09-11). After
//    sign-in the SPA calls ensure_member() once per session: idempotent
//    app_users row with invite_id null. Every member starts with
//    referral_settings().free_signup_quota (5) completed applications;
//    an invite redeemed later ADDS its quota (one invite per account,
//    unchanged). The waitlist table remains but the page no longer
//    offers it.
const { data: me } = await supabase.rpc("ensure_member");
// me: { user_id, created: boolean, invite_id: string | null, free_signup_quota: number }

// 1. Waitlist (no auth required; insert-only policy) — retired from the UI
await supabase.from("waitlist").insert({ email });

// 2. Sign-up / sign-in (Supabase Auth, email OTP or magic link)
await supabase.auth.signInWithOtp({ email });

// 3. Redeem an invite (after auth). Atomic, once-only, server-side.
const { data, error } = await supabase.rpc("redeem_invite", {
  invite_code: codeFromUrl, // e.g. /redeem?code=JRA-XXXX-XXXX
});
// data: { invite_id: string; max_completed_applications: number }
// error.message on failure is one of:
//   "invalid invite code" | "invite already redeemed" | "not authenticated"
//   | "cannot redeem your own invite" | "already a member"   (20260902000300)

// 4. Own account + quota (RLS: only your rows)
const { data: me } = await supabase.from("app_users").select("*").single();
const { data: quota } = await supabase
  .from("user_quota_status")           // view: used vs max
  .select("*").single();
// quota columns (20260902000400 appended 5-6, 20260911000100 appended
// 7-8; names/types/order of earlier columns never change):
//   user_id: string
//   max_completed_applications: number   // EFFECTIVE quota = free + invite + bonus
//   completed_applications: number
//   remaining: number                     // greatest(max - completed, 0)
//   base_max_completed_applications: number   // the invite's own quota (0 without one)
//   bonus_completed_applications: number      // earned via referrals
//   free_completed_applications: number       // referral_settings().free_signup_quota
//   has_invite: boolean                       // an invite has been redeemed on this account

// 5. Onboarding wizard — one user_profiles row, upsert as steps complete
//    (saveProfileStep in frontend/src/public/data.ts never touches
//    onboarding_completed_at). Columns:
//      20260902000100: full_name, phone, location_city/region/country,
//        linkedin_url, github_url, portfolio_url, work_authorization
//        ('us_citizen'|'permanent_resident'|'visa_holder'|
//        'needs_sponsorship'|'other'), needs_sponsorship, education
//        (jsonb array — index 0 is the PRIMARY school: {school, degree,
//        field, start_year, end_year, gpa?, start_month?, end_month?,
//        additional_fields?}), job_preferences (jsonb {titles[],
//        locations[], remote, employment_types[], min_salary_usd?,
//        max_posting_age_days?, industries?, target_employer_types?,
//        early_graduation?}), resume_*/transcript_* (legacy pointers,
//        kept one release as a read fallback).
//      20260903000100: about_me (≤8000), current_company, open_to_relocation.
//      20260911000200: legal_first/middle/last_name, preferred_name,
//        contact_email, address_line1/2, postal_code, how_heard,
//        how_heard_fallbacks text[], restrictive_covenants ('yes'|'no'|null),
//        skills text[], employment_history jsonb[] ({company, title,
//        location?, start_month?, start_year?, end_month?, end_year?,
//        current?, summary?}), onboarding_progress ({step, updated_at}).
//    Still NO EEO column — see 20260911000500.
//    Routes: /onboarding/:step — 13 slugs registered in
//    frontend/src/public/onboarding/steps.ts (which step asks which draft
//    field / screener key; gated by tests/unit/onboarding-steps.test.ts and
//    onboarding-field-coverage.test.ts). Bare /onboarding resumes at
//    onboarding_progress.step. Each step's Next validates its strict zod
//    schema and writes ONLY its own columns via stepPatch(); autosave uses
//    the lenient (shape-only) schema. Steps 9–11 (self-ID, persona,
//    integrations) are placeholders until plan M10.
await supabase.from("user_profiles").upsert({
  user_id: session.user.id, legal_first_name, phone, /* ...step fields */
});

// 5b. Completion is SERVER-side (20260911000300): returns what is
//     missing; stamps onboarding_completed_at only when nothing is —
//     that stamp is the engine's "act on this profile" gate.
const { data: done } = await supabase.rpc("complete_my_onboarding");
// done: { complete: boolean, missing: string[] }  e.g. ["resume","about_me"]

// 5c. Per-store tables (own rows under RLS; names in contract.ts):
//   user_documents        resume variants ('general','ds_ai',…) + transcript;
//                         object_path MUST start with the uid; one default per kind
//   user_screener_answers { key, kind:'registry'|'custom', answer, labels[] } —
//                         registry keys = screener_registry_keys() (22, drift-tested
//                         against the engine's SCREENER_REGISTRY); blank ⇒ delete row
//   user_personas         { headline, education, projects[], skills[], interests[] } —
//                         the only source of outreach project claims
//   my_integrations       read model over user_integrations WITHOUT secret columns:
//                         provider jobright|gmail, status, account_email, premium,
//                         scopes, connected_at, expires_at, last_checked_at, last_error
//   set_my_integration(p_provider, p_patch) — only {premium} and {disconnect}
//   Secrets (JobRight session, Gmail refresh token) are pgcrypto ciphertext under a
//   Vault-held KEK (20260911000450), reachable only through engine_* RPCs
//   (service role): engine_store_integration_secret / engine_read_integration_secret /
//   engine_set_integration_status.

// 6. Resume upload — private `resumes` bucket, path MUST start with the
//    user's own uid (storage RLS enforces it), then record it:
const objectPath = `${session.user.id}/${file.name}`;
await supabase.storage.from("resumes").upload(objectPath, file, { upsert: true });
await supabase.from("user_profiles").upsert({
  user_id: session.user.id,
  resume_object_path: objectPath,
  resume_filename: file.name,
  resume_uploaded_at: new Date().toISOString(),
});

// 7. Dashboard — own applications with the latest receipt attached
//    (my_applications view: id, company, role, status, route, source_ats,
//     engine_updated_at, submitted_at, receipt_path)
const { data: apps } = await supabase
  .from("my_applications")
  .select("*")
  .order("engine_updated_at", { ascending: false });

// 8. Dashboard — screenshot receipts (rows + signed image URLs).
//    Receipts are engine-written; users are read-only by design.
const { data: receipts } = await supabase
  .from("application_receipts")
  .select("engine_application_id, submission_attempt, object_path, submitted_at, confirmation_url, application_identifier")
  .order("created_at", { ascending: false });
const { data: signed } = await supabase.storage
  .from("receipts")
  .createSignedUrl(receipts[0].object_path, 3600);

// 9. Referrals (migrations 20260902000300/400; frontend/src/public/referral.ts).
//    View: own issued codes only (RLS "own issued invites"; operator-minted
//    codes have issued_by = null and never appear here).
//      my_referral_invites: { code: string; max_completed_applications: number;
//                             redeemed_at: string | null; created_at: string }
const { data: mine } = await supabase
  .from("my_referral_invites")
  .select("code, max_completed_applications, redeemed_at")
  .order("redeemed_at", { ascending: true, nullsFirst: true });
//    RPC: mint one code for the caller (issuer = auth.uid(), quota =
//    referral_code_quota). No arguments.
const { data: minted, error: mintErr } = await supabase.rpc("mint_referral_invite");
// minted: { code: string; max_completed_applications: number;
//           redeemed_at: null; created_at: string;
//           active_unredeemed: number; max_active_referral_codes: number }
// mintErr.message is one of:
//   "not authenticated" | "not a member yet" | "referral cap reached"
//    Constants (anon-callable, immutable; render "3 codes, 5 apps each,
//    +10 for you when a friend completes 5, up to +100" from these, never
//    hardcode them):
const { data: settings } = await supabase.rpc("referral_settings");
// settings: { max_active_referral_codes: 3; referral_code_quota: 5;
//             activation_completed_applications: 5;
//             inviter_bonus_per_activation: 10; inviter_bonus_cap: 100 }
//    Bonus ledger (RLS: rows where you are the inviter; read-only):
//      referral_bonuses: { invitee_user_id: string; inviter_user_id: string;
//                          invite_id: string | null; bonus: number; granted_at: string }
//    The bonus itself is already folded into user_quota_status (above);
//    the ledger is for "you earned +10 from a friend on <date>" copy.

// 10. Engine heartbeat (20260902000500). One row per user, written by the
//     engine's sync worker every tick; RLS: own row, read-only.
//       engine_status: { user_id: string; last_seen_at: string;
//                        engine_version: string | null;
//                        last_sync_attempted: number; last_sync_upserted: number;
//                        last_sync_duration_ms: number; last_error: string | null }
const { data: engine } = await supabase.from("engine_status").select("*").maybeSingle();
// "engine running" = engine !== null &&
//   Date.now() - Date.parse(engine.last_seen_at) < 2 * SYNC_INTERVAL_MS
// (the operator runs cloud:sync after each session / alongside auto:cycle;
//  no row yet = "not connected", stale row = "offline since <last_seen_at>",
//  fresh row with last_error = "running, last push failed").
```

Invite link shape minted by the CLI: `<base-url>/redeem?code=<CODE>`,
code format `JRA-` + 2×4 crockford-base32 groups (e.g.
`JRA-7K2M-9QXF`), unambiguous and phone-dictatable.

**Quota semantics:** every member holds `free_signup_quota` (5, open
signup 2026-09-11); an invite's `max_completed_applications` (default 5,
minted range 5–10) is added on top for the redeeming user. Quota counts
**applications that reach state `COMPLETED`**, as reflected in
`application_status_mirror`. The `user_quota_status` view computes
used/remaining; enforcement in v0 is operational (the operator stops
running that user's queue at quota), becomes automatic in v1.

**Referral loop (college-launch §4, built 2026-09-02):** a member holds
at most 3 unredeemed referral codes (quota 5 each); one redemption per
account (`already a member`); when an invitee's COMPLETED count reaches
5 an AFTER trigger on `application_status_mirror` grants the inviter
+10 (`app_users.bonus_completed_applications`), keyed on the invitee so
it happens once ever, lifetime cap +100, never for self-referral or
operator-minted codes (`issued_by` null). Activation is a receipt-backed
COMPLETED row the engine wrote, so the loop is not farmable from the
browser.

**`invites.redeemed_by` ON DELETE — decided: CASCADE**
(`20260902000600_invites_redeemed_by_cascade.sql`). The original
schema left it NO ACTION, and because `app_users.invite_id -> invites`
is also NO ACTION while `app_users.id -> auth.users` cascades, no
deletion order could remove a member — the user delete tripped on the
invite, the invite delete tripped on `app_users`. Options weighed:
(a) SET NULL on `redeemed_by` — violates the
`(redeemed_by is null) = (redeemed_at is null)` check unless a trigger
nulls `redeemed_at` too, and then the code is redeemable again, i.e. a
quota reset by deleting and recreating an account; (b) a
`delete_account()` procedure that nulls both columns first — same
replay problem plus a second code path the dashboard's Delete button
would bypass; (c) CASCADE — the invite row leaves with the account, the
code can never be replayed, the inviter's banked bonus is untouched
(`referral_bonuses.invite_id` is SET NULL, the bonus is a counter on
`app_users`), and the inviter's `my_referral_invites` drops that one
row, which is the honest state. (c) is one `alter table` pair and is
what shipped. `issued_by` stays SET NULL so an issuer leaving does not
revoke codes already handed out.

## The engine sync — two-way, one flag, whitelisted both directions

`npm run cloud:sync` (`src/cloud/syncSupabase.ts`), gated by
`SUPABASE_SYNC_ENABLED` (fail-closed, `.env.example`), refusing loudly
without `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` +
`SUPABASE_SYNC_USER_ID`. The service-role key never leaves the engine
machine.

- **PUSH status:** the same aggregate queries the local console read
  models use (`src/console/readModels.ts` discipline: SELECTs only),
  mapped through pure, unit-tested whitelist functions
  (`MIRROR_COLUMNS` in `src/cloud/syncMapping.ts`), upserted in bounded
  batches to `application_status_mirror`.
- **PUSH receipts:** each submitted application's screenshot + metadata
  (attempt, confirmation URL, application identifier) — the user's own
  evidence — uploaded to the private `receipts` bucket at
  `{uid}/{app}/attempt-N.png` and upserted into `application_receipts`.
  Idempotent; missing files are counted and skipped, never fatal.
- **PULL profiles (`--pull`):** onboarded users' wizard data
  (`onboarding_completed_at` non-null only — half-finished onboarding is
  never acted on) joined to invite quota, snapshotted into
  `private/cloud/users/onboarded-<ts>.json`. User PII lives under
  `private/` on the engine, never `artifacts/`. Cloud rows never
  mutate engine pipeline state directly — the operator runs sessions
  from the snapshot.
- Cadence: on-demand CLI; any future loop gets a bounded interval and
  attempt caps (house rule: no unbounded polling).

### The operator console is internal tooling — repositioned explicitly

The console (`npm run console`) is for the OPERATOR only. Its security
model (`src/console/security.ts` localhost Host-header pin + per-boot
bearer token, `CONSOLE_HOST` 127.0.0.1 assertion in
`src/config/env.ts`) is untouched in every phase, and no user-facing
surface is ever built on it. Users get the public SPA + Supabase under
RLS; nothing localhost-shaped reaches them.

### Hosted-auth design (BUILT 2026-09-02 — `src/console/hostedAuth.ts`)

- Fail-closed flag `CONSOLE_HOSTED_MODE_ENABLED=false`. Off ⇒ today's
  behavior byte-for-byte (Host pin, per-boot token, loopback bind
  assertion) — `src/console/security.ts` is untouched and the local
  handler path in `server.ts` is unchanged.
- On ⇒ the server may bind `0.0.0.0` and a SEPARATE handler path
  (`handleHosted`) runs: the Host header must match
  `CONSOLE_HOSTED_ALLOWED_HOSTS` (config, not code); every `/api`
  request (GET included — no "reads are safe because loopback"
  assumption) must carry a Supabase Auth JWT verified against the
  project JWKS (ES256/RS256 via `node:crypto`, no dependency; issuer
  `<SUPABASE_URL>/auth/v1`, audience `authenticated`, `exp` with 30 s
  leeway; JWKS cached 10 min with a rate-limited refetch on unknown
  `kid`), and its `sub` must be in `CONSOLE_HOSTED_ALLOWED_USER_IDS`
  (the engine DB is single-tenant: the operator's own cloud account).
- v0 hosted console is **read-only**: every `POST /api` is refused
  (403) regardless of credential. An operator-role claim for hosted
  mutations is a later, separate milestone.
- CSRF stays impossible: bearer-only, no cookies. The static bundle is
  public (a navigation cannot attach a bearer; it holds no data).
- Boot is fail-closed: `loadConfig` refuses when the flag is on
  without `SUPABASE_URL` + both allowlists.
- Validation: UNIT_CONFIRMED (`tests/unit/console-hosted-auth.test.ts`
  — throwaway ES256 keypair; both modes through `createConsoleHandler`);
  LIVE_READ_ONLY_CONFIRMED against the operator's real project
  (2026-09-02: a real Supabase session JWT for a throwaway auth user
  verified against the live JWKS; wrong user ⇒ 403, service key or
  tampered signature ⇒ 401; user deleted afterwards).

## Phase v1 — the engine on the user's device, a control plane on AWS

> **SUPERSEDED 2026-09-23 (operator decision).** This section replaced
> "Phase v1 — per-user containerized engines": one ECS Fargate container
> per active user with bundled Chromium, a per-user encrypted volume, a
> noVNC/CDP tunnel for login walls, and the candidate-data key moved
> from DPAPI to AWS KMS + Secrets Manager. Why it was dropped: cloud
> address ranges get challenged (captchas, Google sign-in refusals), the
> user's sessions already exist on their own machine, and a hosted
> engine costs a browser-hour per application. The approved plan is
> `valiant-orbiting-torvalds.md`.

Goal: users stop riding operator capacity because each one runs the
engine themselves.

- **Shape:** no per-user containers. The engine ships inside a desktop
  app (Windows first, then macOS) and runs on the user's machine,
  driving the user's own Chrome. One install serves one user. The
  operator's checkout keeps running the same engine from the repo.
- **What AWS hosts (the control plane):**
  - the LLM proxy at `api.<domain>` — holds the operator's model key
    server-side, verifies the user's Supabase session, meters every
    call, enforces the quota;
  - the web dashboard at `app.<domain>` — static files, S3 +
    CloudFront;
  - the update bucket at `updates.<domain>` — installers and update
    manifests for the desktop app.
  Supabase stays for auth and the user database. Azure and remote
  browsers are dropped.
- **Secrets: the device holds the key.** The candidate-data key never
  leaves the user's machine and nothing in the cloud can decrypt the
  self-ID file. On Windows the key is wrapped by DPAPI, as it is on the
  operator's machine now. Later, on both platforms, the desktop shell
  keeps it in the OS keychain and hands it to the engine at start. The
  Supabase service-role key and the model key never ship in the app;
  the app writes to the cloud with the user's own session under RLS.
- **Quota enforcement is at the proxy.** Every application needs model
  calls, so the proxy is the one place a user cannot route around: it
  admits a call only while `user_quota_status.remaining > 0` and refuses
  with "quota exhausted" otherwise. The client is never trusted to
  count.
- **Cost model.** Monthly AWS infrastructure, estimated:

  | Users | AWS per month |
  | --- | --- |
  | 10 | about $5 |
  | 100 | $12-15 |
  | 1000 | $50-70 |

  Add the database tier on top: Supabase Pro, $25 per month, once the
  free tier is outgrown. At these rates the $10k of credits covers the
  infrastructure for years.

  Model spend, not infrastructure, is what can exhaust money. A form
  costs about $0.17 in model calls today and about $0.10 after the
  planned caching and routing changes; a free user costs roughly
  $0.80-1.40 over their 5 applications, a heavy user $150-260 per
  month. The AWS credits do not pay for that unless the proxy's
  upstream is switched to Bedrock, which is a spike, not a decision.
  Hence the per-user daily cap and the global daily kill switch on the
  proxy.

## The `.env` override fix (PaaS-breaking behavior, fixed additively)

Today `src/config/env.ts` runs
`dotenv.config({ path: <repo>/.env, override: true })` — the repo
`.env` file **overwrites already-set process env**. Correct locally
(leftover PowerShell `$env:` values must not mask the switchboard), but
fatal on any PaaS/container platform, where configuration arrives *as*
process env and a stray baked-in `.env` would silently override it.

Additive fix (shipped with the sync-worker milestone): a
`DOTENV_OVERRIDE` escape hatch read from raw process env *before*
dotenv runs. Unset/`true` ⇒ today's behavior, unchanged. Hosted
deployments set `DOTENV_OVERRIDE=false` ⇒ platform-injected env always
wins and `.env` (normally absent in images anyway) only fills gaps.
`deploy/Dockerfile` sets it in the image.

## Operator inputs — blocking checklist

Nothing below can be guessed or defaulted; each unblocks the phase in
parentheses.

1. **Redeem YC Startup School credits** at deals.ycombinator.com:
   Supabase ($300/12mo), Anthropic ($500), OpenAI ($1,000), AWS
   ($10,000 — reserve for v1). Optional: Langfuse ($100/mo × 6). (v0)
2. **Create the Supabase org + project** (region near users), apply
   `supabase/migrations/`, then hand over the **project URL + anon
   key** for the frontend. The **service-role key stays on the engine
   machine only** — it goes in the engine `.env`, never in frontend
   config, never in this repo. (v0) — DONE 2026-09-02: project exists,
   all 9 migrations applied and read back, 10 cohort codes loaded.
   Still needed from this item: **`SUPABASE_SYNC_USER_ID`** (your own
   `auth.users` uuid, after your first sign-in) for `cloud:sync`.
3. **Buy/choose the domain** and report the name — invite links bake
   the base URL (`invites:mint --base-url`). (~$10/yr, the only v0
   cash) (v0)
4. **Create a free Vercel account** (Hobby) and connect the domain. (v0)
5. AWS account with the credits applied — for the control plane (LLM
   proxy, static dashboard, update bucket). (v1; SUPERSEDED 2026-09-23:
   this item was "v1 only, no earlier spend", written for per-user
   engines.)

## Milestone sequence in this repo

| # | Deliverable | Validation |
| --- | --- | --- |
| 1 | This roadmap | n/a (doc) |
| 2 | `supabase/` SQL migrations (users, invites, waitlist, mirror, RLS, `redeem_invite`, quota view) | LIVE_MUTATION_CONFIRMED 2026-09-02: applied by `cloud:schema -- apply`, `verify` → `complete: true` |
| 3 | `invites:mint` CLI + local `cloud_invites` table + SQL/CSV export to `private/cloud/invites/` | UNIT_CONFIRMED (code gen, link building, SQL/CSV emit) |
| 4 | `src/cloud/syncSupabase.ts` behind `SUPABASE_SYNC_ENABLED` + `DOTENV_OVERRIDE` fix | UNIT_CONFIRMED (pure mapping); live sync is LIVE_MUTATION (cloud-only) once keys exist |
| 5 | `deploy/` Dockerfile + first-deploy runbook; `npm run build` (tsc → dist, no tsx at runtime) | image builds + console serves locally (docker available on this box) |
| 6 | v0 public-app schema (`user_profiles`, storage buckets + policies, `application_receipts`) + two-way sync (receipts push, profiles pull) + this roadmap's v0 reframe | UNIT_CONFIRMED (mappers/joins); schema LIVE_MUTATION_CONFIRMED (applied + read back 2026-09-02); sync itself still blocked on `SUPABASE_SYNC_USER_ID` |
| 7 | `cloud:schema` — apply `supabase/migrations/` via the Management API (`SUPABASE_ACCESS_TOKEN`, behind `SUPABASE_SYNC_ENABLED`) + deterministic REST/Storage read-back | LIVE_MUTATION_CONFIRMED 2026-09-02: `apply` ran all 9 migrations (`failed: null`), independent `verify` → 8 tables / 3 views / 4 RPCs / 2 buckets `present` |
| 8 | Hosted console auth behind `CONSOLE_HOSTED_MODE_ENABLED` (Supabase JWT via JWKS on every `/api`, host + user allowlists, read-only; local mode unchanged) | UNIT_CONFIRMED; LIVE_READ_ONLY_CONFIRMED (real user JWT accepted, stranger 403, service key 401, tampered 401) |
| 9 | `invites:roundtrip` live proof + `invites:mint --load` | LIVE_MUTATION_CONFIRMED 2026-09-02: 23/23 steps + 5/5 cleanups on the real project, nothing left behind; 10 cohort codes loaded and read back (`docs/roadmap/invite-round-trip-2026-09-02.md`) |
| 10 | Referral invites: `referral_settings()`, `invites.issued_by`, `my_referral_invites`, `mint_referral_invite()`, `redeem_invite` self/second-redemption refusals (`20260902000300`) | LIVE_MUTATION_CONFIRMED 2026-09-02: round-trip steps `referral_settings`, `referral_mint_as_a`, `referral_view_as_a`, `referral_view_hidden_from_b`, `referral_self_redeem_refused`, `referral_redeem_as_b`, `referral_view_shows_redeemed`, `referral_cap_enforced` all `ok` |
| 11 | Two-sided quota bonus: `referral_bonuses`, `app_users.bonus_completed_applications`, `user_quota_status` = base + bonus, AFTER trigger on COMPLETED mirror rows (`20260902000400`) | LIVE_MUTATION_CONFIRMED 2026-09-02: `referral_bonus_granted_to_inviter` (A max 2 → 12), `referral_bonus_idempotent` (stays 12), `referral_bonus_row_visible_to_inviter` (`[{bonus:10}]`) |
| 12 | `engine_status` heartbeat table + `cloud:sync` writes it every tick (`20260902000500`, `toEngineStatusRow`) | table + RLS LIVE_MUTATION_CONFIRMED (`engine_status_own_row_only`: A 1 row, B 0); the worker's write is still BLOCKED on `SUPABASE_SYNC_USER_ID` (refuses by name) |
| 13 | `invites.redeemed_by` ON DELETE CASCADE (`20260902000600`) — resolves the FK cycle that made members undeletable | LIVE_MUTATION_CONFIRMED 2026-09-02: `delete_user` ×2 succeeded with redeemed invites still pointing at them; `invites`/`app_users` `*/0` afterwards |
| 16 | Opt-in encrypted self-identification (`20260911000500`, reverses 2026-09-01): `user_sensitive_profiles` (ciphertext + `answered_keys` names only; no client policy, no view), `sensitive_profile_fields()` drift-tested vs `sensitiveProfileSchema`, `save/get/clear_my_sensitive_profile()` (consent required; per-field answer / prefer_not / skip), `engine_read_sensitive_profile()` (service role, feeds the tenant's encrypted file only); CLAUDE.md line updated; `selfId.ts` + `SENSITIVE_FIELDS` in the contract; coverage gate flipped to "EEO only in the sensitive draft, opt-in" | UNIT_CONFIRMED (`cloud-onboarding-schema`, `onboarding-field-coverage`); LIVE_MUTATION_CONFIRMED 2026-09-12: `cloud:schema -- apply` ran all ten `20260911*` migrations (`failed: null`), read-back `complete: true` (23 tables / 7 views / 30 RPCs / 3 buckets); the project had auto-paused (INACTIVE) and was restored via the Management API first |
| 15 | Onboarding data model (`20260911000200`–`000700`): profile expansion (legal names, address, how-heard + fallbacks, covenants, skills, employment_history, onboarding_progress), `user_documents` (variants + transcript, backfilled), `user_screener_answers` (22 registry keys drift-tested vs the engine), in-DB Vault KEK + `_dispatch_encrypt/_decrypt`, `user_personas`, `user_integrations` + `my_integrations` + `set_my_integration` + `engine_*` secret RPCs, `complete_my_onboarding()`; pull carries the per-store rows (never secrets) | UNIT_CONFIRMED (`cloud-onboarding-schema.test.ts`, `cloud-sync-mapping`, `cloud-schema`); LIVE_MUTATION_CONFIRMED 2026-09-12: `cloud:schema -- apply` ran all ten `20260911*` migrations (`failed: null`), read-back `complete: true` (23 tables / 7 views / 30 RPCs / 3 buckets); the project had auto-paused (INACTIVE) and was restored via the Management API first |
| 14 | Open signup (`20260911000100`): `ensure_member()`, `referral_settings().free_signup_quota`, `user_quota_status` left-joins invites (free + invite + bonus; `free_completed_applications`, `has_invite` appended); SPA calls `ensure_member` once per session; landing/signup copy from server constants | UNIT_CONFIRMED (`cloud-open-signup.test.ts`, round-trip fake with steps `open_signup_ensure_member_as_b`, `ensure_member_idempotent`, `free_quota_without_invite`, `redeem_after_free_signup_adds_quota`); LIVE_MUTATION_CONFIRMED 2026-09-12: `cloud:schema -- apply` ran all ten `20260911*` migrations (`failed: null`), read-back `complete: true` (23 tables / 7 views / 30 RPCs / 3 buckets); the project had auto-paused (INACTIVE) and was restored via the Management API first; `invites:roundtrip` for the open-signup steps still to run |
| 17 | Engine queue (`20260911000800`): `engine_jobs` + `lease_engine_jobs` (`FOR UPDATE SKIP LOCKED`, one active job per (user, kind)), `complete_engine_job` (backoff, `dead` at `max_attempts`), `reap_engine_job_leases`; `handoff_tasks` (human sign-in/captcha steps, one live per (user, kind), `provider_session_id` never granted to a client) + `handoff_task_request/user_done/cancel`; `request_engine_job` limited to `feed_sample`; `jobright_feed_samples` (title/company/location only), `outreach_drafts` (no bodies), `user_engine_controls` (the stop button); `engine_status` += `state`/`paused_reason`/`current_job_id`; `src/cloud/engineQueue.ts` client + mappers | UNIT_CONFIRMED (`cloud-engine-queue.test.ts`, 32 tests); LIVE_MUTATION_CONFIRMED 2026-09-12: `cloud:schema -- apply` ran all ten `20260911*` migrations (`failed: null`), read-back `complete: true` (23 tables / 7 views / 30 RPCs / 3 buckets); the project had auto-paused (INACTIVE) and was restored via the Management API first |
| 18 | Field-surfacing intelligence (`20260911000900`): `tenant_field_signals` (service-role only, NO client policy) aggregated through the owner-rights `field_signals` view (tenant ids summed away); `admin_field_pins`, `user_field_events` (own rows, deduped per application), seeded `field_rules` (13, predicate DSL over `status.*`) + `signal_targets` (every canonical + registry key; mirrored screener keys point at the profile column); `canonical_field_keys()` / `field_signal_key_allowed()` whitelist and `field_label_is_sensitive()` backstop (drift-tested against `isDemographicsField` + `SENSITIVE_QUESTION`) enforced by CHECKs and inside `engine_upsert_field_signals/events`; `field_suggestion_inputs()` hands the client-side ranker signals + pins + own events + rules + targets + answered-ness in one call; `src/cloud/fieldSignalKeys.ts` mirror | UNIT_CONFIRMED (`cloud-field-signals.test.ts`, 21 tests); LIVE_MUTATION_CONFIRMED 2026-09-12: `cloud:schema -- apply` ran all ten `20260911*` migrations (`failed: null`), read-back `complete: true` (23 tables / 7 views / 30 RPCs / 3 buckets); the project had auto-paused (INACTIVE) and was restored via the Management API first |
| 19 | Design tokens (plan M6): Bricolage Grotesque / Fraunces (opsz) / JetBrains Mono self-hosted via `@fontsource-variable/*@5.3.0` (Inter removed); `--weight-light/regular/heavy` 200/400/800 with every numeric `font-weight` in `base.css` + `site/dispatch.css` swept to tokens; display rungs `--text-4xl` 3rem / `--text-5xl` 4.5rem; `--duration-slow` 600ms + `--stagger` 70ms mirrored in `Animated.tsx`; bone/ink neutrals + ultramarine accent in both themes (`tokens.css`, `design/tokens.json`, `site/dispatch.css`, `src/dashboard/server.ts`, six brand SVGs + favicon remapped); `color-scheme` per theme; Tailwind bridge wipes `--font-*`/`--font-weight-*` and exposes the tokens; site pages link the three families; DESIGN.md §1.2/§2.2/§2.3 rewritten | UNIT_CONFIRMED (`design-tokens.test.ts` 21 tests incl. computed WCAG AA for both themes, banned-family regex, no purple→accent gradient) + `frontend:typecheck`/`frontend:build` green; screenshots in `artifacts/qa-frontend/2026-09-12/` |
| 20 | shadcn foundation (plan M7): `base.css` moved into a `console` cascade layer below utilities (order `theme, base, console, components, utilities`; imported from `tailwind.css`, no longer from `main.tsx`); breakpoints wiped to `sm` 640 / `lg` 960; `--color-accent-brand`; `bg-atmosphere` / `bg-track-grid` utilities from tokens only; 21 registry primitives pulled (`button card dialog form input label select textarea radio-group checkbox progress badge tabs sheet sonner separator skeleton tooltip alert dropdown-menu table`) + `react-hook-form zod @hookform/resolvers lucide-react class-variance-authority`, stamped by `registry:pragma`, `cn` import repointed, `next-themes` dropped (sonner themed by tokens); restyles limited to phone inputs / heavy button / mono badge; `<Reveal>`/`<RevealItem>` in `Animated.tsx`; 8 public glyphs in `Icon.tsx`; composites `PublicShell Eyebrow Display+Heavy StatTile QuotaMeter PanelState LiveView LockedPanel FieldHint CopyButton Atmosphere`; the 15 inline `style={{…}}` in the public pages replaced by utilities (possible only after the layer flip); DESIGN.md §2.4 | UNIT_CONFIRMED (`public-surface.test.ts` hygiene: no inline styles / arbitrary values / hex / middle weights / dark:, iframes titled+sandboxed, one seam per library, layer order) + `frontend:typecheck`/`frontend:build`; screenshots re-walked |
| 21 | Landing + open signup (plan M8): landing recomposed from composites — `Atmosphere` hero with the one `<Reveal>` (Eyebrow → Fraunces `Display` light with one `Heavy` phrase → lede → "Start free — N applications" with N from `referral_settings().free_signup_quota`, fail-closed when unconfigured), the ritual, the four-station loop (`LOOP_STATIONS`), receipts (`StatTile` 7 / 20–40 min — the real 2026-09-01 run only), what-it-never-does, the offer; story copy moved to data arrays in `components/story/StoryCards.tsx` so console splash and landing cannot drift; signup page rebuilt on Card/Input/Label/Button/Alert/Separator + `FieldHint` with identical logic and strings; `visual-qa.mjs` fixtures now answer `free_signup_quota`, `rpc/referral_settings` when signed out and `rpc/ensure_member` (the M6 follow-up), error wait retargeted to `[role=alert]`; `og.png` regenerated (self-hosted faces, open-signup footer) | UNIT_CONFIRMED (`public-surface` hygiene passes on the new pages, a11y literals intact) + FIXTURE_CONFIRMED (walk `artifacts/qa-frontend/2026-09-12-m8`) |
| 22 | Onboarding wizard shell + steps (plan M9): `/onboarding/:step` (13 slugs; bare route resumes at `onboarding_progress.step`); `onboarding/steps.ts` registry (fields / columns / screener keys per step — every draft field asked by exactly one step, every registry screener asked once or mirrored from a profile field); `schema.ts` per-step zod lenient (autosave, shape) + strict (Next, what `complete_my_onboarding()` demands), no defaults; `useStepForm` (RHF onBlur, 900 ms autosave, serialized saves, leave guard: an invalid edit is shown and navigation refused, never dropped); `stepPatch()` writes only the step's own columns; screener answers verbatim to `user_screener_answers` (blank ⇒ row deleted); documents step on `user_documents` (variants, default, transcript); Review calls `complete_my_onboarding()` and renders `missing[]` verbatim — nothing client-side stamps completion (the old `saveMyProfile` + legacy uploaders deleted); `ImportPromptDialog` merges into the draft only; steps 9–11 are placeholders until M10; `profileMapping.ts` = the pure row⇄draft mapping extracted from `data.ts`; vendored Input/Textarea `forwardRef` for focus-on-error | UNIT_CONFIRMED (`onboarding-steps.test.ts`, coverage gate rewritten to require a step per engine fact + registry key) + FIXTURE_CONFIRMED (walk `artifacts/qa-frontend/2026-09-12-m9`, 104 scenes, 0 errors / 0 overflow after the step-rail `sr-only` overflow fix) |
| 23 | Onboarding steps 9–11 (plan M10): **self-ID** (`SelfIdStep`) — opt-in checkbox off by default, per field a verbatim option / "Prefer not to answer" (an answer) / "ask me per application", `allowCustom` verbatim input, `multi` checkboxes, saved only on Next through `save_my_sensitive_profile` (server refuses without consent, shown verbatim), consent withdrawn ⇒ `clear_my_sensitive_profile`; **persona** (`PersonaStep`, pure `persona.ts`) — headline/education/projects/skills/interests written explicitly on Next to `user_personas`, blank ⇒ no row (deleted if one existed, "no drafts"), `REPLACE_*` names refused like the engine loader, prefill from the profile only when no row, JobRight Premium self-report via `set_my_integration`; **integrations** (`IntegrationsStep`, pure `handoff.ts`) — JobRight connect as the handoff lifecycle (`handoff_task_request` → provisioning → `LiveView` + checklist → `handoff_task_user_done` → verifying; the browser never marks connected), cancel, failed/expired reason verbatim + retry, feed sample via `request_engine_job('feed_sample')` + `jobright_feed_samples` (titles only), bounded poll 5 s × 180 then "refresh later" (no realtime publication exists yet — M11 adds one), Gmail = `LockedPanel` naming M19 (the compose scope is banned repo-wide until that milestone's guard change; no scope string appears in the frontend); contract row types + data-layer calls for handoff tasks / engine jobs / feed samples / outreach drafts / engine controls | UNIT_CONFIRMED (`onboarding-persona-handoff.test.ts`: prefill never invents, round-trip, placeholder refusal, strict paths, phase mapping, poll bounds) + FIXTURE_CONFIRMED (walk `artifacts/qa-frontend/2026-09-12-m10`, 120 scenes, 0/0). Engine side of the handoff (provisioning, capture, verify) is M16–17 — the connect flow is UNVERIFIED live until then |
| 24 | Dashboard + settings (plan M11): `fieldSuggestions.ts` pure ranker over `field_suggestion_inputs()` (k-anonymity floor 3 tenants, `log1p(tenants)·unanswered/forms`, own events 3/app cap 5, pins `priority/10`, seeded rules `2 + priority/10` via the predicate DSL, `label:` signals need a pin or own event ⇒ custom screener `q_<fp12>`, answered targets excluded, dedupe by target, templated why-lines); `dashboard/applySuggestion.ts` (inline only for plain profile text + screener answers, everything else deep-links; blank never writes; self-ID never inline); `SuggestedPanel`, `NeedsYouPanel` (realtime `postgres_changes` on `handoff_tasks` + manual refresh; migration `20260912000100` publishes `handoff_tasks`/`engine_status`/`engine_jobs` idempotently), `ApplicationsPanel` + `ApplicationSheet` (`lib/appStatus.ts` vocabulary, tabs, table/cards, receipt Dialog from a signed URL, `/dashboard/applications/:id`), `ReferralDrafterPanel` (`LockedPanel` naming the refusing gate; unlocked lists `outreach_drafts`), `EngineLine` + pause, `SettingsPage` (`/settings`: pause via `user_engine_controls` update-then-insert, disconnect JobRight, clear self-ID, two-click confirms), `InvitePanel` restyled; migration `20260912000200_field_suggestion_inputs_v2` fixes the applied RPC's `cardinality(jsonb)` call and its empty-container answered-ness and adds `answered_preferences` | UNIT_CONFIRMED (`field-suggestions.test.ts` 12 cases incl. the v2-migration text pin, `apply-suggestion.test.ts`) + FIXTURE_CONFIRMED (walk `artifacts/qa-frontend/2026-09-12-m11`, 134 scenes, 0/0). Both new migrations UNAPPLIED (`SUPABASE_SYNC_ENABLED` off) — `field_suggestion_inputs()` live is UNVERIFIED and known-broken until v2 lands; realtime falls back to manual refresh |
| 25 | Tenancy flags (plan M12): `TENANT_ENGINE_ENABLED` (needs `SUPABASE_URL` + service key; `TENANTS_ROOT`, `TENANT_MAX_CONCURRENT` 1–8) and `REMOTE_BROWSER_ENABLED` (needs `BROWSERBASE_API_KEY` + project id), both fail-closed and refusing to boot without their inputs; `assertSyncConfigured(config, {userId?})`, `runSupabaseSync` / `runReceiptsPush` take the user the rows belong to (the operator's `SUPABASE_SYNC_USER_ID` is needed only when none is passed); registered in CLAUDE.md + mirror, `.env.example`, operator guide, knowledge-graph flags, `fillEnvIsolation` | UNIT_CONFIRMED (`config-tenant-flags.test.ts`: defaults, refusals, bound, registry presence, user-id override, fake-client sync carries the passed id and never the operator's) |
| 26 | Tenant crypto (plan M13): `src/tenants/paths.ts` (`assertTenantId` canonical-uuid-or-refuse, `tenantPaths` — every path under `<TENANTS_ROOT>/<uuid>/`, `isInsideTenant`), `keys.ts` (`deriveTenantKey` = HKDF-SHA256(master, salt uuid, info `dispatch/tenant-candidate-key/v1`) → 32 bytes), `secrets.ts` (`sealSecret`/`unsealSecret` AES-GCM under the tenant key, closed name shape; `writeUnsealed`/`wipeUnsealed` for run-time plaintext); `sensitiveCrypto.ts` key-provider seam `CANDIDATE_KEY_PROVIDER=dpapi\|env\|tenant` (absent ⇒ the pre-M13 path byte-for-byte; `tenant` needs `TENANT_USER_ID` and derives from the DPAPI-wrapped master under `TENANTS_ROOT`, `resolveTenantMasterKey`); the two env names added to `fillEnvIsolation` | UNIT_CONFIRMED (`tenant-crypto.test.ts` 9 tests: uuid guard, path containment, HKDF determinism/distinctness/one-way, cross-tenant blob refused, provider selection + refusals, seal/unseal round-trip, unsealed wipe) |
| 27 | Tenant materializer (plan M14): `src/cloud/tenantMaterializer.ts` (pure cloud rows → the engine's own files: public profile validated by its schema with nothing invented, screener bank + unambiguous profile mirrors, about-me + generated facts, persona or reason, self-ID plaintext → `answer`/`Decline to self-identify`/`""`, own-uid documents in the kind's bucket, education policy, manifest with `outreach_eligible = premium && gmail connected`); `src/tenants/workspace.ts` `materializeWorkspace` (behind `TENANT_ENGINE_ENABLED`, idempotent, documents once per upload, self-ID written ONLY as `sensitive-profile.enc` under the tenant key, consent withdrawn ⇒ removed) + `inspectWorkspace` / `listWorkspaces`; `npm run tenant:materialize` / `tenant:status` (`src/tenants/cli.ts`); `makeSyncClient` exported from `syncSupabase.ts` | UNIT_CONFIRMED (`tenant-materializer.test.ts` 11, `tenant-workspace.test.ts` 4: the engine's loaders accept every written file, no plaintext file carries a self-ID value, wrong tenant key refused, flag-off refusal). LIVE_READ_ONLY against a throwaway onboarded user still UNVERIFIED (flags off) |
| 28 | `tenant:run` (plan M15): `src/tenants/run.ts` `runTenantJob` — gate → materialize → quota budget (`quota.ts`: cloud `user_quota_status` minus local COMPLETED rows the mirror has not counted; missing row ⇒ 0) → sealed JobRight state required, else a `jobright_connect` handoff and a parked heartbeat (no login page is ever opened) → unseal to `private/auth/jobright.storage.json` → spawn `auto:cycle --no-update --defer-gmail --duration --max-apps --max-submits --app-deadline` as a child (`childEnv.ts`: the console ceiling narrowed — autopush / agent leg / CDP autolaunch / extension fill / Outlook / triage act / board discovery / Gmail drafting+verification forced off until M19, operator secrets + tenancy switches + session-mode overrides stripped, workspace paths, `CANDIDATE_KEY_PROVIDER=tenant`, unattended submits = the budget), hard timeout + `taskkill /T /F` → every plaintext wiped in `finally` → status + receipts sync for the tenant's own id → `deriveHandoffsFromRun` (`handoff.ts`, from the tenant's review items + run codes) → `runs/<job>/result.json` → `complete_engine_job`; `context.ts` `currentTenant()`; `npm run tenant:run` | UNIT_CONFIRMED (`tenant-run.test.ts` 9 tests: flag-off refusal, quota-missing ⇒ no child, no sealed session ⇒ handoff + failed-retryable, happy path with the exact child spec — plaintext present only during the child, env below the ceiling with every forced-off and strip, completion counts, ats_login + jobright_reconnect handoffs — timeout path, unsupported kinds dead, ceiling property over every gated key, budget arithmetic, currentTenant). LIVE_READ_ONLY (operator as tenant zero, `SUBMIT_ENABLED=false`) UNVERIFIED: needs a sealed JobRight state (M17 capture) and the flags on |
| 29 | Spike (plan M16): can a hosted user sign in to JobRight inside a browser we host? Harness built — `src/browser/remoteBrowser.ts` provider seam, `src/auth/cdpPolicy.ts`, `npm run remote:probe` (create → LIVE VIEW → sign in → attach through the session seam → validate → capture to `private/cloud/spike/` → release, JSON evidence); report with the results table and the three hedges in `docs/roadmap/browserbase-spike-2026-09-14.md` | UNIT_CONFIRMED (provider against a fake fetch, policy); the live questions (Google challenge, headless validity of the captured state, proxy need, session lifetime) are UNVERIFIED — no Browserbase account on this box; the report says exactly how to fill them in |
| 30 | Handoff engine side (plan M17): `assertCdpUrlAllowed` in `PlaywrightServiceSession`'s CDP_ATTACH path (loopback always; remote only behind `REMOTE_BROWSER_ENABLED`, refused by name); `src/tenants/capture.ts` `provisionHandoff` / `captureHandoff` / `resolveJobrightAuthParks` / `assessPremiumText`; `src/tenants/reconnect.ts` `runReconnectVerify` wired as `tenant:run --kind reconnect_verify --task <id>` (task must be the tenant's own user_done jobright_connect/reconnect; connect URL derived from the provider session id, never stored; capture ⇒ sealed `secrets/jobright.storage.enc` + `engine_set_integration_status connected` (premium promoted only on evidence) + parks resolved and requeued through the legal edge; otherwise the task reopens with the reason while attempts < 3, then fails). `ats_login` / `captcha` tasks are created and shown (M15) — their remote-browser resolution is a later milestone | UNIT_CONFIRMED (`tenant-handoff.test.ts` 9, `tenant-run.test.ts` +2: the end-to-end reconnect through `runTenantJob` with fake provider + session, the refusal without a browser; both service-session seam tests green with the policy in place). LIVE_READ_ONLY (own storageState captured via the provider; headless open validates) UNVERIFIED — needs the Browserbase account and `REMOTE_BROWSER_ENABLED` |
| 31 | `tenant:scheduler` (plan M18): `src/tenants/scheduler.ts` — `planApplyJobs` (pure; connected JobRight + quota remaining + not paused + no blocking JobRight handoff + no active apply + none in the last 60 min ⇒ one apply job, ≤ 5 per tick, every refusal named), `schedulerTick` (reap expired leases → handoff poller: `requested` JobRight tasks provisioned on the remote browser, `live` past `expires_at` expired + provider session released, `user_done` ⇒ a `reconnect_verify` job with the task id, other kinds left visible → planner → lease ≤ `TENANT_MAX_CONCURRENT` of `apply`/`reconnect_verify` → `runTenantJob` each), `makeSchedulerIo` (every cloud query in one seam; the planner inserts `engine_jobs` rows directly and reads the partial-unique-index refusal as "already active"), `runTenantScheduler` (bounded by duration AND a tick cap; SIGINT stops leasing after the current tick); `npm run tenant:scheduler -- [--duration] [--interval] [--max-concurrent] [--once]` | UNIT_CONFIRMED (`tenant-scheduler.test.ts` 6 tests: planner refusals + cap, a full tick against a fake io/provider/runner, idempotent enqueue + a throwing job recorded, flag-off refusal, `--once` and the tick cap with a frozen clock). LIVE_MUTATION (tenant zero: one apply job, `max-submits 1`, receipt lands) UNVERIFIED — needs the flags on and a sealed JobRight state |
| 32 | Per-user Gmail, drafts only (plan M19): `readonlyGuards.ts` admits the compose scope deliberately (decision 2026-09-11) and bans every send endpoint (messages/drafts, dotted/slashed) + send/modify scopes; `tokenStore.ts` v2 `scopes[]` (readonly required, v1 parses); `accessToken.ts` shared refresh + scope assertion; `oauthExchange.ts` (PKCE code exchange with the engine's Web client — refuses wider / readonly-less / offline-less grants); `draftsApi.ts` (exactly `POST users/me/drafts` + `GET users/me/drafts/{id}`, asserted per request; RFC 822 with attachments; DRAFT-label read-back, SENT refused); migration `20260914000100_gmail_oauth` (`gmail_oauth_requests`, RPC-insert only + `submit_gmail_oauth_code` enqueuing `gmail_exchange`); `src/tenants/gmailExchange.ts` wired as `tenant:run --kind gmail_exchange` (cloud ciphertext without the client secret, sealed workspace copy, request deleted, stale ⇒ disconnected with reason) and leased by the scheduler; `outreachMirror.ts` → `outreach_drafts` after each run; `candidateIdentity()` replaces the name/LinkedIn literals in outreach validation; SPA: `gmailOauth.ts` (PKCE S256, scopes drift-tested vs the guard), `/gmail/callback`, IntegrationsStep Gmail card (refuses by name without `VITE_GMAIL_OAUTH_CLIENT_ID`), `submitGmailOauthCode`; `GMAIL_OAUTH_*` settings; operator guide §28 | UNIT_CONFIRMED (`gmail-drafts-api.test.ts` 11, `gmail-oauth-pkce.test.ts` 2, `tenant-run.test.ts` +1; the existing Gmail/broker/guard tests green with the widened set) + `frontend:typecheck`/`frontend:build`. Migration UNAPPLIED (flags off); LIVE_MUTATION (one API draft in a test mailbox, read back, never sent) UNVERIFIED — needs the Web OAuth client (restricted scopes: Testing mode, 7-day tokens) and the outreach pipeline's transport switch for tenant children (follow-up; `gmailDrafts.ts` untouched this session) |
| 33 | Field-signals push + pins CLI (plan M21): `src/cloud/fieldSignals.ts` — `selectTenantFieldSignals` (fill_field_outcomes ⋈ fill_runs + screener_predictions, grouped by (signal_key, ats): canonical keys or 12-hex label fingerprints; forms seen / unanswered / required / first+last seen), `selectUserFieldEvents` (one per (field, application, kind) from skip rows + "Answer needed:" review items), `usableSignalLabel` (isDemographicsField + SENSITIVE_QUESTION + page widgets + unusable + < 8 chars), exact `FIELD_SIGNAL_COLUMNS` / `FIELD_EVENT_COLUMNS` whitelists, `runFieldSignalsPush` (absolute upserts through `engine_upsert_field_signals/events` in batches of 200) — inside `cloud:sync` (`--no-signals`) with the operator's id and after every tenant run with the tenant's; `npm run cloud:field-pins -- list\|add\|disable` (`src/cloud/fieldPinsCli.ts`, service role behind `SUPABASE_SYNC_ENABLED`, keys/stores validated against the vocabulary) | UNIT_CONFIRMED (`cloud-field-signals-push.test.ts` 3 tests: the label gate, aggregation with the exact column sets and no value-bearing key — `expected_*`, `observed_*`, `value_fingerprint`, `selected_option`, `options_sample_json`, `prediction_json` never appear —, events one per (field, app, kind), the push through the two RPCs with the tenant id + the sync-gate refusal). LIVE_MUTATION (signals visible in `field_signals`; the `runProfilesPull` snapshot stays EEO-free) UNVERIFIED — flags off |
| 34 | Feed sample + auth-expiry → handoff → resume (plan M20): `src/tenants/feedSample.ts` `runFeedSample` (sealed session required, else `jobright_connect`; unseal → `feedSampleCli.ts` child with every gated flag off + `DRY_RUN` → wipe → titles/companies/locations only to `jobright_feed_samples`; auth wall ⇒ `jobright_reconnect` + `engine_set_integration_status(jobright, expired)`), wired as `tenant:run --kind feed_sample` and leased by the scheduler (the user's `request_engine_job('feed_sample')` reaches it); after any apply run that derives `jobright_reconnect` the integration is marked `expired`, the scheduler stops planning for that user (blocking handoff), `reconnect_verify` seals a new session, resolves the parks and requeues — the resume | UNIT_CONFIRMED (`tenant-feed-sample.test.ts` 3: handoff without a session, the exact child spec with every flag off and plaintext only during the child, titles-only rows, the auth-wall path). FIXTURE (a real headless open of a recorded feed) and LIVE_READ_ONLY UNVERIFIED — needs a sealed tenant session |
| 35 | **v1 platform scope: Greenhouse, Lever, Ashby and Workday only** (operator 2026-10-03, restated 2026-10-10). The first release applies to jobs on these four ATS families and nothing else: the desktop build sets `ATS_ALLOWLIST=greenhouse,lever,ashby,workday` (`DESKTOP_ATS_ALLOWLIST`, `src/ats/shared/atsAllowlist.ts`), and a posting on any other platform is marked `UNSUPPORTED_ATS` when its URL is recognised — before a page is opened or a model call is paid for, with no review item. Every v1 milestone (fill, submit, receipts, outreach, the JobRight feed touch-ups in 36) is judged on these four only. Built out 2026-10-10: `discover:ats` no longer sweeps a board whose family is outside the list (it is skipped by name, not fetched); the app's "can't fill this site" copy names the four (`frontend/src/lib/supportedPlatforms.ts`, drift-tested against the engine list); the public site and pricing page name all four. Expanding to other platforms (Workable, company-hosted/generic forms, anything new) is a separate, later milestone per family: a family joins the list only after its own filler is proven on fixtures and then on a live form, and widening the list needs the operator's word | UNIT_CONFIRMED (`ats-allowlist.test.ts`, `desktop-env.test.ts`: the list, the refusal of unknown names, the desktop env carrying it); `v1-platform-scope.test.ts`: engine list = app wording = site wording; `ats-board-discovery.test.ts`: an out-of-list board is never fetched). Live from the desktop build: Greenhouse LIVE_MUTATION_CONFIRMED (one verified submission, first desktop run 2026-10-03); Lever, Ashby and Workday UNVERIFIED from the desktop build — each needs one verified desktop submission before v1 ships |
| 36 | JobRight feed touch-ups (2026-10-10): **cached feed** — the loop's fresh discovery keeps one feed scrape as an ordered queue (`src/jobright/feedQueue.ts`, table `jobright_feed_queue`, migration 012) and takes cards off the front, reloading when it runs dry or is older than `JOBRIGHT_FEED_QUEUE_TTL_HOURS` (default 8; 0 = every cycle); a one-off `discover` always reads the feed. **Already Applied** — behind `JOBRIGHT_MARK_APPLIED_ENABLED` (fail-closed, needs `DRY_RUN=false`), a job with a VERIFIED submission has its own card's "…" → "Already Applied" clicked in the recommend feed (`src/jobright/markApplied.ts`), recorded as marked only after the card is seen to leave; exact item name only, three attempts at most, never a stop. Built out 2026-10-10: desktop Settings switch "Mark applied jobs in JobRight" (`FLAG_LABELS`), opted into by the one automation-run request so the ceiling alone decides, `jobright:mark-applied` (catch-up sweep by hand) and `jobright:feed-queue [--clear]`. Applies to JobRight-sourced jobs on the four v1 platforms (35); a board-discovered job has no JobRight card and is left alone | UNIT_CONFIRMED (`jobright-feed-queue.test.ts`: order, expiry, no feed read on a cached run, one reload when dry, pending/attempt bookkeeping, gate closed ⇒ no browser) + FIXTURE_CONFIRMED (`jobright-mark-applied.test.ts`, synthetic feed). Selectors LIVE_READ_ONLY_CONFIRMED 2026-10-10 (one card's menu opened on the live feed, exactly one "Already Applied" item matched, menu closed, nothing clicked). The click itself UNVERIFIED live: a live sweep on 2026-10-10 found none of 48 pending jobs still in the feed, so nothing was clicked. Cached feed LIVE_READ_ONLY_CONFIRMED for discovery (2026-10-10, one sample: feed-loading run 16 s, the next run served from the queue 4 s, each queued one new job) |

## Status — 2026-09-02 (launcher agent, deterministic read-backs only)

| Item | Status | Level | Exact operator input to unblock |
| --- | --- | --- | --- |
| Supabase project reachable with the engine `.env` keys | DONE | LIVE_READ_ONLY_CONFIRMED | — |
| Schema applied on the project | DONE (2026-09-02 ~14:19 UTC) | LIVE_MUTATION_CONFIRMED — `apply`: 9 applied, `failed: null`; `verify`: `complete: true` | — (future migrations: same command; already-applied ones are skipped via the CLI ledger) |
| Invite lifecycle proof (redeem → decrement → exhausted → refused → referral → bonus → cap → heartbeat) | DONE | LIVE_MUTATION_CONFIRMED — 23/23 steps, 5/5 cleanups, 0 rows / 0 users left | — (re-run any time; self-cleaning) |
| Referral loop + engine heartbeat schema (`20260902000300`–`000600`) | DONE | LIVE_MUTATION_CONFIRMED (every RPC/view/trigger/RLS rule exercised by the round trip; see milestones 10–13) | — |
| 10 invite codes for the cohort | DONE (loaded) | LIVE_MUTATION_CONFIRMED — `inserted 10, read_back_ok true`; read-back: 10 live, unredeemed, operator-issued | Links in `private/invites-2026-09-02.csv` still carry the placeholder base `https://<domain>`; the codes are final. Report the domain, then `sed` it into the CSV (no reload needed) |
| Status-mirror sync + `engine_status` heartbeat (`cloud:sync`) live | **BLOCKED on user id** | refusal verbatim: `Supabase sync is enabled but unconfigured — missing SUPABASE_SYNC_USER_ID. All three live in the engine .env; the service-role key must never be deployed anywhere else.` (exit 1, before any DB/network access) | Sign into the app once (needs the Vercel deploy below, or a magic link from the dashboard), then Authentication → Users → copy your uuid into the engine `.env` as `SUPABASE_SYNC_USER_ID`, then `npm run cloud:sync`. Dry evidence: a read-only snapshot of the engine DB has 335 applications the worker would attempt |
| Vercel deploy of `frontend/` | **BLOCKED** | no Vercel login / token on this box | Vercel → New Project → import repo, root `frontend/`, preset Vite, env `VITE_SUPABASE_URL` + `VITE_SUPABASE_ANON_KEY` (publishable key), Domains → add — `deploy/first-deploy.md` A2. Or `vercel login` here and tell the queen |
| Console Docker image | BUILT, image BLOCKED | Dockerfile unchanged; daemon not running | Start Docker Desktop, then `docker build -f deploy/Dockerfile -t dispatch-console .` (C1). Not started by the agent: this box runs the live browser pipeline |
| Console artifacts (`dist/` + `frontend/dist/`) run as the image's CMD | DONE | LIVE_READ_ONLY_CONFIRMED (native, snapshot DB) | — (transcript in `deploy/first-deploy.md` C1: local 200/403/200; hosted 401/401/403/403/200; boot refusal without allowlists) |
| Hosted console on Fly.io | optional, not v0 | — | `deploy/first-deploy.md` C2 |
| Storefront contract for hosted mode | request filed | — | SPA sends `Authorization: Bearer <supabase access_token>` on every `/api` call when hosted; console is read-only there |
