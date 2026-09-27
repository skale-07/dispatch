# Launch checklist — what is still needed to put Dispatch in front of users

Written 2026-09-14 after M23 (resume → cards) landed. This is the
operator's ordered to-do list from "the code is ready" to "a stranger
can sign up, onboard, and get an application submitted". Everything
here is an ACCOUNT, a KEY, or a DECISION — nothing on this list is code
the agent can write for you. `deploy/first-deploy.md` has the click-by-
click for each account; this page says what is missing and in what
order, with the check that proves each step.

> **Architecture change 2026-09-23 (operator decision).** Dispatch is no
> longer a hosted engine. The engine ships inside a desktop app (Windows
> first, macOS after) and runs on the user's own machine, driving the
> user's own Chrome. AWS hosts only a control plane: the LLM proxy that
> meters usage and enforces the free quota, the static web dashboard, and
> the update bucket for the desktop app. Supabase stays for auth and the
> user database. Azure and remote browsers are dropped. Sections 2 to 7
> below carry a dated SUPERSEDED note wherever this changed them; the
> approved plan is `valiant-orbiting-torvalds.md`.

Legend: **[blocks signup]** nobody can use the product without it ·
**[blocks applying]** signup works but no application goes out ·
**[before strangers]** fine for you and friends, needed before a public
link · **[optional]** later.

## 0. Already done (do not redo)

- Supabase project exists, all 66 schema objects applied and verified
  (`cloud:schema apply/verify`, 2026-09-14).
- Engine `.env` has `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` and the
  Gmail OAuth client id + secret.
- Frontend builds clean (`npm run build` in `frontend/`). The response
  headers (CSP and the rest) move to the AWS hosting set in step 2; the
  live-view frame origins the old CSP listed are no longer needed.

## 1. Supabase auth + email **[blocks signup]** (~20 min)

1. Authentication → Providers → **Email**: enable magic link / OTP.
2. Authentication → Providers → **Google**: needs a Google OAuth *Web*
   client (SIGN-IN client, separate from the Gmail-drafts one) whose
   redirect is `https://<ref>.supabase.co/auth/v1/callback`.
3. Authentication → **URL Configuration**: Site URL = the production
   origin; Redirect URLs = `https://<domain>/**`, `http://localhost:5173/**`,
   the Vercel preview pattern.
4. Authentication → **SMTP** **[before strangers]**: the built-in mailer
   is rate-limited to a few emails/hour. Point it at Resend (the engine
   already has `RESEND_API_KEY`) with `no-reply@<domain>` and verified
   DNS; raise Rate Limits → emails sent.

Check: open the deployed site in a private window, sign up with a
throwaway address, receive the link within a minute, land on
`/onboarding`.

Observed 2026-09-15 (read-only probe of `/auth/v1/authorize` for each
provider, project `qqcmgsoscbvcivlhtlgc`): both providers are ENABLED but
neither can complete —
- **GitHub**: Supabase forwards `client_id=skale-07's Project` — the OAuth
  app's *name* is in the provider's Client ID field. Fix: GitHub →
  Settings → Developer settings → OAuth Apps → the app → copy **Client
  ID** (an `Ov23li…` / hex string) into Supabase → Authentication →
  Providers → GitHub → Client ID; the app's **Authorization callback
  URL** must be `https://qqcmgsoscbvcivlhtlgc.supabase.co/auth/v1/callback`.
- **Google**: `Error 400: redirect_uri_mismatch` — the sign-in client
  `67523008699-…` (project `dispatch-auth-508803`) has no authorized
  redirect URI. Fix: Google Cloud → Credentials → that Web client →
  Authorized redirect URIs → add the same Supabase callback URL above
  (the client's downloaded JSON showed no `redirect_uris`, which is how
  this was missed).
- The frontend now shows a provider failure that came back in the URL
  (`authError` in AuthContext) instead of bouncing silently to /signup.
- Still to confirm in the dashboard: Authentication → URL Configuration
  lists `http://localhost:5173/**` and the production origin — a
  `redirectTo` not on that list is silently replaced by the Site URL.

## 2. Domain + static hosting on AWS **[blocks signup]** (~30 min + DNS wait)

> **SUPERSEDED 2026-09-23.** This section replaced the 2026-09-16
> decision to host the frontend on Azure (what was an Azure Static Web Apps
> site deployed by `deploy/azure/deploy.sh`), which itself replaced
> Vercel. Why: the credits that matter are the $10k on AWS, and with the
> engine on the user's device the only things left to host are static
> files and one small proxy. One cloud, one deploy script.

The web dashboard is the public SPA served as static files: a private
S3 bucket behind CloudFront at `app.<domain>`, with the SPA fallback and
the response headers set at CloudFront. It talks to Supabase directly
and holds no secret. Runbook: `deploy/aws/README.md`. The AWS commands
for this arrive with the control-plane milestone; until that lands this
step is UNVERIFIED.

1. Buy the domain at GoDaddy (the only cash item).
2. AWS account with the credits applied, and a deployer identity with
   the policy in `deploy/aws/iam-deployer-policy.json`.
3. Delegate DNS for the domain from GoDaddy to Route 53 and request the
   certificate (us-east-1) for `app.`, `api.` and `updates.`.
4. `frontend/.env.production` (gitignored): `VITE_SUPABASE_URL`,
   `VITE_SUPABASE_ANON_KEY` (publishable key only),
   `VITE_PUBLIC_URL=https://app.<domain>`. Never `VITE_CONSOLE_ENABLED`.
   No live-view origin: nothing is embedded any more.
5. Build the frontend and push `dist/` to the site bucket with the
   deploy script's site push, which also invalidates the CloudFront
   cache.
6. `CLOUD_BASE_URL=https://app.<domain>` wherever invite links are
   minted.

Check: `https://app.<domain>` renders; an `/onboarding` deep link
rewrites to the SPA (no 404); the response carries the CSP header;
Supabase → URL Configuration lists this origin.

## 3. Gmail — in the user's own local Chrome **[blocks outreach only]**

> **SUPERSEDED 2026-09-23.** This section replaced the 2026-09-14 design
> in which a hosted user signed into Gmail inside a remote Chrome shown
> as a live view, and the engine host captured, sealed and replayed that
> session. Why: Google challenges sign-ins from datacenter browsers, and
> the user is already signed into Gmail on their own machine. The rule
> itself is unchanged: one Chrome the engine drives, where the user
> signs in themselves.

The desktop app opens the user's own Chrome with a dedicated profile.
The user signs into Gmail there, once. The engine writes drafts in that
browser, the same way it does on the operator's machine today. Drafts
only: nothing is ever sent, by any path. The Gmail session never leaves
the device, and the cloud holds nothing about the mailbox except the
list of drafts the dashboard shows (no bodies).

No Google Cloud project, no consent screen and no restricted-scope
verification are needed for this path.

What remains is proof:

1. On a clean machine, the Gmail sign-in in the Chrome the desktop app
   opened completes without a "this browser may not be secure" refusal.
   UNVERIFIED until the tester run in step 6.
2. Read-back: after one submitted application, a draft with the
   submitted resume attached appears in the user's Gmail Drafts and on
   the app's Drafts page; the Sent folder is unchanged.

**Optional fallback — Google OAuth client.** Only if the local sign-in
is blocked for a user. Gmail API enabled, consent screen in *Testing*,
the read-only and compose scopes only, and — before strangers — the
restricted-scope verification process (weeks). The client secret never
ships in the desktop app.

## 4. JobRight — in the user's own local Chrome **[blocks applying]** (~5 min per user)

> **SUPERSEDED 2026-09-23.** This section replaced "Browserbase": a
> remote browser account, its keys in the engine `.env`,
> `REMOTE_BROWSER_ENABLED=true`, and a JobRight connect step that
> embedded the provider's live view and captured the session. Why:
> remote browsers run on datacenter addresses, which is the failure the
> pivot removes (captchas, Google sign-in challenges), and every
> application would have cost a metered browser-hour. There is no remote
> browser and no session capture now.

1. The desktop app's Setup page has a "Connect JobRight" step. It opens
   the user's own Chrome (or Edge) with a dedicated profile on a
   loopback-only debug port.
2. The user signs into JobRight in that window, then clicks Continue.
3. The app verifies the sign-in by reading a JobRight page back. The
   session stays in that Chrome profile on the user's disk.

Nothing to buy and no operator key to set. If neither Chrome nor Edge is
installed, the app says so and stops.

Check: Setup shows JobRight as connected after the verify step; closing
and reopening the app keeps it connected.

## 5. Engine host — there is none **[blocks applying]**

> **SUPERSEDED 2026-09-23.** This section replaced the 2026-09-16
> decision that the scheduler container was to run on one Azure VM
> (runbook `deploy/azure/README.md`), and the never-deployed AWS variant
> before it. Why: about 12 minutes of live browser and 1.35 GB of memory
> per submission makes a hosted engine cost grow with every application,
> and the engine box held every tenant's secrets. The engine is the
> desktop app; each install serves one user on that user's hardware.

What the operator provides instead of a host:

1. **The desktop build.** Windows installer first; macOS after the
   Apple Developer enrollment and notarization are in place (start the
   enrollment now, it can take days). An unsigned Windows build is
   acceptable for one tester; a signing certificate is needed before
   strangers.
2. **The LLM proxy on AWS** at `api.<domain>`. The operator's model key
   stays server-side in Secrets Manager. The desktop app calls the proxy
   with the user's Supabase session; the proxy meters each call and
   enforces the quota (step 7).
3. **The update bucket** at `updates.<domain>` (versioned, private,
   behind CloudFront) that the desktop app checks for new builds.

The operator's own checkout keeps working as it does today (npm scripts
and the repo `.env`); the desktop app is the same engine in a different
runtime mode.

Check: a proxied model call from the desktop app returns 200 and shows
in the proxy's usage ledger; a call with no session is refused.

## 6. Tester-zero install **[blocks applying]** (one evening)

> **SUPERSEDED 2026-09-23.** This section replaced the "tenant zero
> soak" (`docs/roadmap/tenant-zero-soak-2026-09-14.md`), in which the
> operator signed up as the first hosted user, connected JobRight
> through a remote browser and ran `tenant:materialize` then
> `tenant:run`. Why: there are no tenants on a shared engine any more.
> The proof that matters is a stranger's machine.

One external tester, on a Windows machine that has never seen the repo:

1. Install the Windows build.
2. Sign in (email code) with the account they created on the site and
   onboarded with. **Fill from resume** at onboarding step 4 is still
   the M23 acceptance test: one card per role, edit one, continue.
3. The app pulls their profile, resume and answers down to the device.
4. Connect JobRight (step 4), then connect Gmail (step 3).
5. Run one application and confirm the submit.
6. See the draft: it is in their Gmail Drafts and on the app's Drafts
   page, with the submitted resume attached. Nothing was sent.

Read-backs the operator collects: the tester's receipt screenshot, the
draft read-back, the proxy ledger showing the tester's calls, and
`user_quota_status.remaining` one lower than before. Claim
LIVE_MUTATION_CONFIRMED only with all four.

Known hazards this run will meet first: Workday rows on a cold profile
(M23 maps them; first live proof is this run), a machine with Edge but
no Chrome, and the Windows "unknown publisher" warning on an unsigned
build.

## 7. Before a public link **[before strangers]**

> **SUPERSEDED 2026-09-23.** The quota line below replaced "check that
> `user_quota_status` shows 5 on a fresh account": the view only
> displayed the number and the operator enforced it by hand. The
> artifact line replaced the check on tenant run logs. Why: the engine
> now runs on a machine the user controls, so nothing the client reports
> can be trusted for quota.

- Custom SMTP (step 1.4); the Google verification only if the OAuth
  fallback in step 3 turned out to be needed.
- Quota: open signup, 5 free completed applications (decision
  2026-09-11, unchanged). It is enforced at the LLM proxy on the server:
  every application needs model calls, the proxy admits a call only
  while the account has quota remaining, and refuses with "quota
  exhausted" once it does not. The desktop client is never trusted to
  count. Check: a fresh account shows `remaining = 5`; a test account at
  zero gets the refusal from the proxy and the app parks instead of
  filling.
- Spend guards on the proxy: a per-user daily cap, a global daily kill
  switch, and an alarm on estimated model spend. Model spend, not
  infrastructure, is what can exhaust money.
- Code signing: Windows certificate and Apple notarization in place, so
  the installer does not warn.
- A privacy line on the landing page that says what stays on the user's
  device (resume files, browser sessions, application state, the
  encrypted self-ID file) and what the cloud holds (account, the profile
  and answers from onboarding, application statuses and receipts, usage
  counts; Gmail is drafts-only). Text only; no code.
- Rotate the Supabase secret key if it was ever pasted anywhere but the
  operator's `.env`. It never ships in the desktop app; the app writes
  with the user's own session under RLS.
- The desktop build forces `ARTIFACT_AUTOPUSH_ENABLED` off: a user's
  artifacts must never be pushed to the repo. Verify in the packaged
  app's flag view.

## 8. Optional / later **[optional]**

- Hosted resume parsing by Dispatch's own model. M23 ships two zero-cost
  paths instead — the user's own assistant with the resume text
  pre-filled into the prompt, and the on-device reader — and both keep
  the review-first rule. If it is added, it goes through the LLM proxy
  like every other model call.
- macOS build, auto-update, and the in-app supervisor that runs the loop
  unattended: all after the first Windows tester.
- A hosted copy of the operator console (`deploy/first-deploy.md`
  Part C) is superseded; the console is loopback-only, in the checkout
  and inside the desktop app.
- Analytics: the dashboard reads `application_status_mirror`; a product
  analytics tool is a later decision.
