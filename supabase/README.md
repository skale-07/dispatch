# Supabase migrations (cloud plane)

Plain SQL, applied in filename order. Three ways to run them:

**From this repo (no CLI install):** `npm run cloud:schema -- apply`
with `SUPABASE_SYNC_ENABLED=true` + `SUPABASE_ACCESS_TOKEN` (personal
access token) in the engine `.env`. Records versions in the CLI's own
`supabase_migrations.schema_migrations` ledger. Then / or standalone:
`npm run cloud:schema -- verify` reads back every expected object over
REST + Storage (operator-guide §26).

**Dashboard (no CLI needed):** Supabase project → SQL Editor → paste each
file from `migrations/` in order → Run.

**Supabase CLI:**

```
supabase link --project-ref <your-project-ref>
supabase db push
```

What they create (see `docs/roadmap/cloud-deploy.md` for the architecture):

- `20260901000100` — `invites` (code, issuer, quota, redeemed_by/at),
  `app_users` (keyed to `auth.users`), `waitlist`.
- `20260901000200` — `application_status_mirror` (engine→cloud status
  rows; the permitted status surface) + `user_quota_status` view.
- `20260901000300` — RLS (users see only their rows; unredeemed invite
  codes are unlistable; waitlist is insert-only) + the atomic
  `redeem_invite(invite_code)` RPC (once-only, idempotent per user).
- `20260902000100` — `user_profiles`: the onboarding wizard's row
  (contact, education jsonb, work authorization — self-reported only,
  resume pointer, job preferences jsonb, `onboarding_completed_at`).
  RLS: own row select/insert/update, no delete.
- `20260902000200` — private storage buckets `resumes` (user-managed
  under their own `{uid}/` prefix) and `receipts` (engine-written,
  user read-only) + `application_receipts` metadata rows (engine-written
  via service role; users select their own) + the `my_applications`
  dashboard view (status joined to latest receipt, security_invoker).
- `20260902000300` — referral invites: `referral_settings()` (every loop
  constant, anon-callable), `invites.issued_by` (null = operator, SET
  NULL on issuer deletion), the `my_referral_invites` own-rows view,
  `mint_referral_invite()` (member-only, max 3 unredeemed, quota 5,
  issuer = caller), and `redeem_invite` now refusing
  `cannot redeem your own invite` / `already a member`.
- `20260902000400` — two-sided bonus: `referral_bonuses` (one row per
  invitee, ever; inviter-readable), `app_users.bonus_completed_applications`,
  `user_quota_status.max_completed_applications` becomes base + bonus
  (two columns appended), `grant_referral_bonus_if_activated(uuid)` +
  an AFTER trigger on COMPLETED `application_status_mirror` rows.
- `20260902000500` — `engine_status`: one heartbeat row per user written
  by `cloud:sync` every tick (own-row select, service-role writes).
- `20260902000600` — `invites.redeemed_by` ON DELETE CASCADE: a deleted
  account's invite is spent; without it no deletion order could remove a
  member (see `docs/roadmap/cloud-deploy.md`, "redeemed_by ON DELETE").

Key handling: the **anon key** goes to the frontend (RLS is the guard).
The **service-role key** stays in the engine machine's `.env` only — it is
what `npm run cloud:sync` and invite loading use, and it must never appear
in frontend config or this repo.

## Desktop architecture (applied 2026-09-28)

Two files, written as proposals on 2026-09-24 and applied together on
2026-09-28. They were sent as ONE migration,
`desktop_user_writes_and_llm_proxy_metering`, so the project's migration
list shows that name with an apply-time version rather than the two file
names. Both are idempotent. Pinned by
`tests/unit/cloud-desktop-proposals.test.ts`.

- `migrations/20260924000100_desktop_user_writes.sql` — lets a signed-in
  user's desktop app write ONLY its own rows with its own JWT (no
  service-role key ships in the app): own-row insert + update, never
  delete, on `application_status_mirror`, `application_receipts`,
  `engine_status` and `outreach_drafts`, column-limited to what the
  engine's mappers build; own-prefix upload to the `receipts` bucket;
  `user_engine_controls.run_now_requested_at` on Realtime (the dashboard →
  desktop control channel); `upsert_my_field_events(p_rows)` keyed on
  `auth.uid()`. No client write on `tenant_field_signals` (that push is
  dropped for v1). `engine_jobs`, `handoff_tasks`, `jobright_feed_samples`
  and their RPCs are comment-marked obsolete; nothing is dropped.
- `migrations/20260924000200_llm_proxy_metering.sql` — server-side
  metering and quota for the LLM proxy: `llm_usage_daily`,
  `llm_application_usage` (own-row read, no client write),
  `llm_proxy_limits` (one row, service role only), `proxy_admit()` and
  `proxy_record_usage()` (service role only), the `my_llm_usage` view, and
  referral activation re-keyed from client-written COMPLETED mirror rows
  onto proxy-observed applications (at least 3 calls each).
  `llm_proxy_limits.global_daily_microusd` is seeded at 25000000 (25 USD a
  day across all users); 0 is the kill switch. Raise it deliberately as
  paying users arrive.

They go together, never the first one alone: it makes mirror rows
client-written, and the second is what stops that from being turned into
quota or referral bonuses. Anyone re-creating the schema elsewhere applies
both in one run.

Read back on 2026-09-28 (the full table is in `deploy/aws/README.md`):
three tables with row-level security, the limits row, the two proxy RPCs
callable by the service role only, twelve new policies and no delete
policy; then, through the deployed proxy, one admitted and metered call
and one `quota_exhausted` refusal. `npm run cloud:schema -- verify` probes
the new objects as well.

Still open, by design and stated in the files: the application id is a
header the client sends; admission checks and the ledger counts
afterwards, so concurrent calls can overshoot a ceiling by the number in
flight.

## Security defaults (applied 2026-09-28)

Two files, applied together as one migration,
`rls_auto_enable_and_trigger_function_grants`. Pinned by
`tests/unit/cloud-trigger-grants.test.ts`.

- `migrations/20260928000050_rls_auto_enable.sql` — the `ensure_rls` event
  trigger: every table created in `public` gets row-level security turned
  on. It existed only in the live project until this file; a database
  rebuilt from this folder now has it too. It is a net, not the rule: every
  table these migrations create still enables row-level security itself.
  It can turn security on and do nothing else.
- `migrations/20260928000100_trigger_function_grants.sql` — removes
  `EXECUTE` from `PUBLIC`, `anon` and `authenticated` on
  `referral_bonus_on_completed()` and `rls_auto_enable()`. Both are trigger
  functions and neither could be used from outside before this (one is not
  exposed by the API and Postgres refuses a direct call; the other runs and
  does nothing). The grants were the default every new function gets.

Read back after applying: only `postgres` and `service_role` hold execute
on either; a signed-in user writing their own completed row still fires
the row trigger; a new table still gets row-level security; a direct call
by either client role is `permission denied`; no table in `public` is
without row-level security. The security advisor's "callable without
signing in" finding no longer lists anything.

Later the same day, each its own migration:

- `migrations/20260928000200_field_signals_threshold_and_client_grants.sql` — `field_signals` shows a question only once
  three users have met it (the number the web app already applied, in the
  browser only), and the client roles lose `TRUNCATE`, `REFERENCES` and
  `TRIGGER` on every table and every write on the views they only read.
  The default for future tables is changed too. `TRUNCATE` is not subject
  to row-level security, so it is not granted at all.
- `migrations/20260928000300_complete_my_onboarding_missing_list.sql` — `complete_my_onboarding()` named what was
  missing by `missing || 'resume'`, which Postgres reads as joining two
  arrays and refuses. It answered only when nothing was missing; anyone
  else got a database error at the last step of signing up. Pinned by
  `tests/unit/cloud-onboarding-missing-list.test.ts`, which refuses the
  pattern in the newest definition of any function.

What the advisor still lists, and why it is left:

| Finding | Why it stands |
| --- | --- |
| Signed-in users can call 14 `SECURITY DEFINER` functions | These are the app's own doors (`ensure_member`, `redeem_invite`, the sensitive-profile RPCs, …). Each checks `auth.uid()` before touching a row; being callable is their purpose. |
| 4 tables have row-level security and no policy | Deliberate: `llm_proxy_limits`, `tenant_field_signals`, `user_sensitive_profiles` and `gmail_oauth_requests` are reached by the service role or through RPCs only. No policy means no client access. |
| `field_signals` is a `SECURITY DEFINER` view | Reviewed 2026-09-28. Owner rights are the design: the table beneath has no client policy and the view is its one door. What it lacked was a minimum group size, which it now has (three users). The advisor reports the property, not the behaviour, so it still lists the view. |
| 9 functions have no fixed `search_path` | Checked 2026-09-28: none of the nine is `SECURITY DEFINER`, so each runs with the caller's own rights and a redirected path gains the caller nothing. Seven are immutable SQL constants or predicates. Worth pinning for tidiness, not urgent. |
| Leaked-password protection is off | The app signs in by emailed code; there are no passwords to check. |

## Proposals

`proposals/` holds SQL that is written but UNAPPLIED. `cloud:schema --
apply` reads `migrations/` only, so nothing there reaches a database until
the operator reviews it and moves it.