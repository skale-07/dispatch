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

## Proposals

`proposals/` holds SQL that is written and text-pinned but UNAPPLIED.
`cloud:schema -- apply` reads `migrations/` only, so nothing here reaches
a database until the operator reviews it and moves it. Both files below
belong to the desktop architecture (operator decision 2026-09-23) and are
pinned by `tests/unit/cloud-desktop-proposals.test.ts`.

- `proposals/20260924000100_desktop_user_writes.sql` — UNAPPLIED. Lets a
  signed-in user's desktop app write ONLY its own rows with its own JWT
  (no service-role key ships in the app): own-row insert + update, never
  delete, on `application_status_mirror`, `application_receipts`,
  `engine_status` and `outreach_drafts`, column-limited to what the
  engine's mappers build; own-prefix upload to the `receipts` bucket;
  `user_engine_controls.run_now_requested_at` on Realtime (the dashboard →
  desktop control channel); `upsert_my_field_events(p_rows)` keyed on
  `auth.uid()`. No client write on `tenant_field_signals` (that push is
  dropped for v1). `engine_jobs`, `handoff_tasks`, `jobright_feed_samples`
  and their RPCs are comment-marked obsolete; nothing is dropped.
- `proposals/20260924000200_llm_proxy_metering.sql` — UNAPPLIED.
  Server-side metering and quota for the LLM proxy: `llm_usage_daily`,
  `llm_application_usage` (own-row read, no client write),
  `llm_proxy_limits` (one row, service role only), `proxy_admit()` and
  `proxy_record_usage()` (service role only), the `my_llm_usage` view, and
  referral activation re-keyed from client-written COMPLETED mirror rows
  onto proxy-observed applications (at least 3 calls each).
  `llm_proxy_limits.global_daily_microusd` is seeded null (no global
  ceiling; 0 is the kill switch) — set it before opening signup.

Apply procedure (both files together, never the first one alone — it
makes mirror rows client-written, and the second is what stops that from
being turned into quota or referral bonuses):

1. Review both files (author is not the verifier).
2. Move them, unchanged, from `proposals/` into `migrations/`, and move
   the path constants in `tests/unit/cloud-desktop-proposals.test.ts` in
   the same commit.
3. `npm run cloud:schema -- apply`
4. Read back: `npm run cloud:schema -- verify`, then the signed-in
   test-user checks listed in each file's header (own upsert ⇒ 1 row,
   another user's row ⇒ refused, `proxy_admit` as `authenticated` ⇒
   permission denied). Until that read-back both are UNVERIFIED.
