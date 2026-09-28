-- PROPOSAL (2026-09-28) — UNAPPLIED. Deliberately outside supabase/migrations/.
--
-- Purpose: remove EXECUTE from PUBLIC, anon and authenticated on two trigger
-- functions. Supabase's security advisor lists both as "SECURITY DEFINER
-- function callable without signing in". Neither can do harm today; the
-- grants are the default every new function gets, and nothing needs them.
--
-- What was verified on the live project, 2026-09-28:
--
--   referral_bonus_on_completed()   returns trigger
--     defined in 20260902000400_referral_bonus.sql; fires AFTER a row of
--     application_status_mirror is written.
--     * through the API, not signed in: HTTP 404 — it is not exposed
--     * called directly as anon or authenticated: refused by Postgres,
--       "trigger functions can only be called as triggers"
--
--   rls_auto_enable()               returns event_trigger
--     NOT defined in this repo (created in the project itself; it is the
--     `ensure_rls` event trigger that turns row-level security on for every
--     new table in `public`).
--     * through the API, not signed in: HTTP 400 — no result can be returned
--     * called directly as anon or authenticated: it RUNS, and does nothing:
--       outside an event there are no DDL commands for it to act on. If it
--       ever did act, the only thing it can do is turn row-level security
--       ON, which tightens access.
--
-- Dry run of this file, in a transaction that was rolled back:
--     * a signed-in user inserting their own COMPLETED mirror row: insert ok,
--       the row trigger fired
--     * a new table in `public`: row-level security came on
--     * anon calling rls_auto_enable(): permission denied
--   After the rollback the grants were as before and nothing was left behind.
--   A trigger's function is checked when the trigger is created, not each
--   time it fires, which is why revoking breaks neither.
--
-- Risk of NOT applying: none known. This is hygiene, and it clears two
-- advisor findings so that a real one is not lost among them.
--
-- Apply: move into supabase/migrations/, `npm run cloud:schema -- apply`,
-- then re-run the security advisor. Undo: grant execute back to the three
-- roles.
--
-- Idempotent. The second function is guarded because a database created
-- from this repo's migrations alone does not have it.

revoke execute on function public.referral_bonus_on_completed() from public, anon, authenticated;

do $$
begin
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'rls_auto_enable' and p.pronargs = 0
  ) then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end
$$;
