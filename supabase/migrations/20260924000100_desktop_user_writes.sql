-- APPLIED 2026-09-28 (written as a proposal 2026-09-24; operator
-- authorization 2026-09-28). Both 20260924 files went in as ONE migration,
-- `desktop_user_writes_and_llm_proxy_metering`, so the first never existed
-- without the second. The project's migration list therefore shows that
-- name and an apply-time version, not this file's. Read back the same day:
-- deploy/aws/README.md. Idempotent, so a later `cloud:schema apply` re-runs
-- it harmlessly.
--
-- Purpose: the desktop architecture (operator decision 2026-09-23, plan
-- valiant-orbiting-torvalds.md, Part B-B). The engine now runs inside the
-- user's own Electron app, and the service-role key cannot ship in an
-- installer. Every engine -> cloud write the desktop app still makes must
-- therefore work with the signed-in user's OWN JWT, scoped by RLS to that
-- user's OWN rows. This file opens exactly those writes and nothing else:
--
--   1. own-row INSERT + UPDATE (never delete) on application_status_mirror,
--      application_receipts, engine_status, outreach_drafts — column grants
--      limited to the columns the engine's mappers construct
--      (src/cloud/syncMapping.ts MIRROR_COLUMNS / ENGINE_STATUS_COLUMNS /
--      ReceiptRow, src/cloud/engineQueue.ts OutreachDraftRow);
--   2. own-prefix upload of receipt screenshots into the `receipts` bucket;
--   3. the dashboard -> desktop control channel: `run_now_requested_at` on
--      user_engine_controls, published on Supabase Realtime;
--   4. upsert_my_field_events(): the user-JWT twin of
--      engine_upsert_field_events(), keyed on auth.uid();
--   5. obsolescence comments on the hosted-engine queue objects.
--
-- What this deliberately does NOT do:
--   * No write of any kind on tenant_field_signals. The community-signal
--     push is dropped for v1: a client that can write its own aggregate row
--     can poison the cross-tenant view, and there is no server-side
--     observer to check it against. The table stays service-role only.
--   * No delete privilege or delete policy anywhere.
--   * Nothing is removed. Every existing select policy, revoke and RPC stays
--     exactly as its migration left it; the operator's service-role path is
--     byte-for-byte unchanged (service_role bypasses RLS).
--
-- Trust note — READ BEFORE APPLYING. Once this is live, a user's mirror
-- rows are CLIENT-WRITTEN and therefore forgeable by a modified client:
--   * user_quota_status counts COMPLETED mirror rows, so a client can
--     under-report completions. Quota is therefore enforced at the LLM
--     proxy (proposal 20260924000200: proxy_admit, application_spread).
--   * the referral bonus trigger fires on COMPLETED mirror rows, so a
--     colluding pair could farm bonuses. Proposal 20260924000200 re-keys
--     activation onto proxy-observed applications.
-- Apply this file and 20260924000200 in the SAME `cloud:schema -- apply`
-- run. Never apply this one alone.
--
-- Review / apply procedure:
--   1. Review this file (author is not the verifier — house rule).
--   2. Move BOTH 20260924 proposals into supabase/migrations/ unchanged.
--   3. `npm run cloud:schema -- apply`, then `npm run cloud:schema -- verify`.
--   4. Read back as a signed-in TEST user (not the service role):
--        own mirror upsert                          -- expect: 1 row
--        upsert with another user's user_id         -- expect: RLS refusal
--        a delete on the mirror                     -- expect: permission denied
--        update user_engine_controls set run_now_requested_at = now()
--          where user_id = auth.uid();              -- expect: 1 row
--        select public.upsert_my_field_events('[]'::jsonb);
--                                                   -- expect: {"processed":0}
--      Self-cleaning, like `invites:roundtrip`. Until that read-back the
--      validation level of everything here is UNVERIFIED.
--
-- Idempotent: safe to re-run (if not exists / drop policy if exists /
-- create or replace / guarded publication add; grants are idempotent).

-- ── 1. own-row writes on the four mirrored tables ────────────────────
-- Column privileges are checked IN ADDITION to RLS. The insert and update
-- lists are identical because the engine upserts (insert .. on conflict do
-- update sets every column of the payload, keys included).

-- application_status_mirror — syncMapping.ts MIRROR_COLUMNS.
grant insert (
  user_id, engine_application_id, company, role, state, route, source_ats,
  engine_created_at, engine_updated_at, last_synced_at
), update (
  user_id, engine_application_id, company, role, state, route, source_ats,
  engine_created_at, engine_updated_at, last_synced_at
) on public.application_status_mirror to authenticated;

drop policy if exists "own application statuses insert" on public.application_status_mirror;
create policy "own application statuses insert"
  on public.application_status_mirror for insert
  to authenticated
  with check (user_id = auth.uid());

drop policy if exists "own application statuses update" on public.application_status_mirror;
create policy "own application statuses update"
  on public.application_status_mirror for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- application_receipts — syncMapping.ts ReceiptRow. `id` and `created_at`
-- keep their defaults; the client may not set them.
grant insert (
  user_id, engine_application_id, submission_attempt, object_path,
  submitted_at, confirmation_url, application_identifier
), update (
  user_id, engine_application_id, submission_attempt, object_path,
  submitted_at, confirmation_url, application_identifier
) on public.application_receipts to authenticated;

drop policy if exists "own receipts rows insert" on public.application_receipts;
create policy "own receipts rows insert"
  on public.application_receipts for insert
  to authenticated
  with check (user_id = auth.uid());

drop policy if exists "own receipts rows update" on public.application_receipts;
create policy "own receipts rows update"
  on public.application_receipts for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- engine_status — syncMapping.ts ENGINE_STATUS_COLUMNS (the heartbeat plus
-- the three live-state columns from 20260911000800). The state check
-- constraint still bounds what a client can claim.
grant insert (
  user_id, last_seen_at, engine_version, last_sync_attempted,
  last_sync_upserted, last_sync_duration_ms, last_error,
  state, paused_reason, current_job_id
), update (
  user_id, last_seen_at, engine_version, last_sync_attempted,
  last_sync_upserted, last_sync_duration_ms, last_error,
  state, paused_reason, current_job_id
) on public.engine_status to authenticated;

drop policy if exists "own engine status insert" on public.engine_status;
create policy "own engine status insert"
  on public.engine_status for insert
  to authenticated
  with check (user_id = auth.uid());

drop policy if exists "own engine status update" on public.engine_status;
create policy "own engine status update"
  on public.engine_status for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- outreach_drafts — engineQueue.ts OutreachDraftRow. Still no body column
-- and none is added: the table records THAT a draft exists.
grant insert (
  user_id, engine_application_id, company, contact_name, subject, gmail_draft_id
), update (
  user_id, engine_application_id, company, contact_name, subject, gmail_draft_id
) on public.outreach_drafts to authenticated;

drop policy if exists "own outreach drafts insert" on public.outreach_drafts;
create policy "own outreach drafts insert"
  on public.outreach_drafts for insert
  to authenticated
  with check (user_id = auth.uid());

drop policy if exists "own outreach drafts update" on public.outreach_drafts;
create policy "own outreach drafts update"
  on public.outreach_drafts for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- ── 2. receipts bucket: own-prefix upload ────────────────────────────
-- Mirrors the `resumes` policies from 20260902000200: the first folder of
-- the object name is the owner's uid (receipts/{uid}/{app}/attempt-N.png).
-- Insert + update because the engine uploads with upsert. The existing
-- "own receipts read" select policy is untouched; there is no removal
-- policy, so a receipt stays once written.
drop policy if exists "own receipts upload" on storage.objects;
create policy "own receipts upload"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'receipts'
              and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "own receipts update" on storage.objects;
create policy "own receipts update"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'receipts'
         and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'receipts'
              and (storage.foldername(name))[1] = auth.uid()::text);

-- ── 3. control channel: run-now on user_engine_controls ──────────────
-- The dashboard stamps run_now_requested_at; the desktop app hears it over
-- Realtime (src/cloud/engineControls.ts, 60 s fallback poll), runs, and
-- acknowledges by setting it back to null. The own-row policies from
-- 20260911000800 ("own engine controls select/insert/update") already
-- scope every access to user_id = auth.uid(); only column privileges are
-- added here. SELECT on the new column is required as well: this table's
-- select grant is column-level, and Realtime only delivers columns the
-- subscriber may select.
alter table public.user_engine_controls
  add column if not exists run_now_requested_at timestamptz;

grant select (run_now_requested_at) on public.user_engine_controls to authenticated;
grant update (run_now_requested_at) on public.user_engine_controls to authenticated;

-- Same guarded pattern as 20260912000100_realtime_publication.sql: adding
-- a table that is already published raises, so look it up first.
do $$
declare
  t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'publication supabase_realtime not present — realtime skipped';
    return;
  end if;
  foreach t in array array['user_engine_controls'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end
$$;

-- ── 4. upsert_my_field_events ────────────────────────────────────────
-- The user-JWT twin of engine_upsert_field_events(p_user, p_rows)
-- (20260911000900). Same key and sensitivity checks, same insert, same
-- "a re-run is not a new fact" conflict rule. The ONLY identity is
-- auth.uid(): there is no user parameter to steer. SECURITY DEFINER
-- because user_field_events has no client insert privilege and gains
-- none — this function is the one door, and it re-validates every row.
-- The table's own check constraints (kind, ats, label length, sensitive
-- label) still apply underneath.
create or replace function public.upsert_my_field_events(p_rows jsonb)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_row jsonb;
  v_n integer := 0;
begin
  if v_uid is null then
    raise exception 'not authenticated';
  end if;
  if not exists (select 1 from public.app_users where id = v_uid) then
    raise exception 'unknown user';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'rows must be an array';
  end if;
  -- Bounded per call (the engine batches 200); a client cannot post an
  -- unbounded array through a definer function.
  if jsonb_array_length(p_rows) > 500 then
    raise exception 'too many rows';
  end if;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    if not public.field_signal_key_allowed(v_row->>'signal_key') then
      raise exception 'signal key not allowed: %', v_row->>'signal_key';
    end if;
    if public.field_label_is_sensitive(v_row->>'label') then
      raise exception 'sensitive label refused for %', v_row->>'signal_key';
    end if;
    insert into public.user_field_events (
      user_id, signal_key, label, ats, kind, engine_application_id, occurred_at
    ) values (
      v_uid,
      v_row->>'signal_key',
      left(v_row->>'label', 300),
      v_row->>'ats',
      v_row->>'kind',
      v_row->>'engine_application_id',
      coalesce((v_row->>'occurred_at')::timestamptz, now())
    )
    on conflict (user_id, signal_key, engine_application_id, kind) do nothing;
    v_n := v_n + 1;
  end loop;

  return json_build_object('processed', v_n);
end;
$$;

revoke all on function public.upsert_my_field_events(jsonb) from public;
revoke all on function public.upsert_my_field_events(jsonb) from anon;
grant execute on function public.upsert_my_field_events(jsonb) to authenticated;

-- ── 5. obsolete for the desktop architecture (comments only) ─────────
-- Nothing is removed here. These objects belonged to the hosted engine
-- (one scheduler leasing work for many tenants, remote-browser handoffs).
-- The desktop app is one user per install and takes its controls over
-- Realtime, so nothing leases, hands off or samples any more. They are
-- marked so a later, separately reviewed migration can retire them.

comment on table public.engine_jobs is
  'OBSOLETE for the desktop architecture (2026-09-23): the hosted work queue. The engine runs in the user''s own desktop app and is controlled through user_engine_controls over Realtime, so nothing leases jobs. Kept for history, retire in a later reviewed migration.';

comment on table public.handoff_tasks is
  'OBSOLETE for the desktop architecture (2026-09-23): remote-browser handoffs. The user signs in inside their own local Chrome, so no handoff is opened. Kept for history, retire in a later reviewed migration.';

comment on table public.jobright_feed_samples is
  'OBSOLETE for the desktop architecture (2026-09-23): hosted feed-sample proof. The desktop app reads the feed locally. Kept for history, retire in a later reviewed migration.';

comment on function public.lease_engine_jobs(text, integer, text[], integer) is
  'OBSOLETE for the desktop architecture (2026-09-23): no scheduler leases engine_jobs. Service-role only and unchanged. Retire in a later reviewed migration.';

comment on function public.complete_engine_job(uuid, text, jsonb, integer) is
  'OBSOLETE for the desktop architecture (2026-09-23): no scheduler completes engine_jobs. Service-role only and unchanged. Retire in a later reviewed migration.';

comment on function public.reap_engine_job_leases() is
  'OBSOLETE for the desktop architecture (2026-09-23): no leases exist to reap. Service-role only and unchanged. Retire in a later reviewed migration.';

comment on function public.request_engine_job(text) is
  'OBSOLETE for the desktop architecture (2026-09-23): feed_sample requests have no consumer. Run-now goes through user_engine_controls.run_now_requested_at. Retire in a later reviewed migration.';

comment on function public.handoff_task_request(text, jsonb) is
  'OBSOLETE for the desktop architecture (2026-09-23): no handoff poller provisions a remote browser. Retire in a later reviewed migration.';

comment on function public.handoff_task_user_done(uuid) is
  'OBSOLETE for the desktop architecture (2026-09-23): no handoff poller verifies a remote browser. Retire in a later reviewed migration.';

comment on function public.handoff_task_cancel(uuid) is
  'OBSOLETE for the desktop architecture (2026-09-23): no handoff is ever live. Retire in a later reviewed migration.';
