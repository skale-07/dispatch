-- APPLIED 2026-09-28 (written as a proposal 2026-09-24; operator
-- authorization 2026-09-28). Both 20260924 files went in as ONE migration,
-- `desktop_user_writes_and_llm_proxy_metering`, so the first never existed
-- without the second. The project's migration list therefore shows that
-- name and an apply-time version, not this file's. Read back the same day:
-- deploy/aws/README.md. Idempotent, so a later `cloud:schema apply` re-runs
-- it harmlessly.
--
-- Purpose: server-side metering and quota for the AWS LLM proxy (operator
-- decision 2026-09-23, plan valiant-orbiting-torvalds.md, Part B-A). The
-- desktop app holds no LLM key: every model call goes through the proxy
-- with the user's Supabase JWT. The proxy (and ONLY the proxy, with the
-- service-role key that lives in its own secret store) asks
-- proxy_admit() before each call and reports proxy_record_usage() after.
-- This is where "5 free applications" is enforced — never on the client.
--
-- Objects:
--   llm_usage_daily          per user / UTC day / surface counters
--   llm_application_usage    per user / application counters
--   llm_proxy_limits         one settings row, service role only
--   proxy_admit()            the admission decision, service role only
--   proxy_record_usage()     the ledger write, service role only
--   my_llm_usage             the dashboard's own-rows read
--   grant_referral_bonus_if_activated()  re-keyed (see section 6)
--
-- A user can READ their own usage rows and can write nothing here.
--
-- Known limits of this design, stated rather than hidden:
--   * The application id is a header the CLIENT sends. The proxy observes
--     that real, metered calls were made under it; it cannot observe that
--     a real application exists. The per-application and spread rules bound
--     what inventing ids can buy; they do not make an id a proof.
--   * An empty application id skips the two per-application rules (by
--     design: outreach and triage calls may have none). The daily call and
--     spend ceilings still apply. The proxy should require the id on
--     applier surfaces.
--   * proxy_admit() checks, proxy_record_usage() counts afterwards;
--     concurrent calls can overshoot a ceiling by the number in flight.
--   * llm_proxy_limits.global_daily_microusd is seeded at 25000000
--     (USD 25/day across ALL users, the spend alarm threshold) so a fresh
--     install is fail-closed. 0 is the kill switch (every call refused).
--     NULL means no global ceiling and is only ever an explicit operator
--     choice. RAISE IT deliberately as paying users arrive.
--
-- Review / apply procedure:
--   1. Review this file (author is not the verifier — house rule).
--   2. Move it, together with 20260924000100, into supabase/migrations/
--      unchanged.
--   3. `npm run cloud:schema -- apply`, then `npm run cloud:schema -- verify`.
--   4. Read back:
--        as a signed-in TEST user:  select public.proxy_admit(...)
--                                   -- expect: permission denied
--        as a signed-in TEST user:  select * from public.my_llm_usage
--                                   -- expect: own rows only
--        as the service role:       proxy_admit for a zero-quota test user
--                                   -- expect: allow=false, quota_exhausted
--      Self-cleaning, like `invites:roundtrip`. Until that read-back the
--      validation level of everything here is UNVERIFIED.
--
-- Idempotent: safe to re-run (create table if not exists / drop policy if
-- exists / create or replace / seed with on conflict do nothing).

-- ── 1. llm_usage_daily ───────────────────────────────────────────────
-- Counters only: no prompt, no response, no model output ever lands here.

create table if not exists public.llm_usage_daily (
  user_id uuid not null references auth.users (id) on delete cascade,
  -- UTC calendar day
  day date not null,
  -- the x-dispatch-surface header, e.g. essay, navigation, outreach
  surface text not null check (surface ~ '^[a-z0-9_]{1,40}$'),
  calls integer not null default 0 check (calls >= 0),
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  cache_read_tokens bigint not null default 0 check (cache_read_tokens >= 0),
  cache_write_tokens bigint not null default 0 check (cache_write_tokens >= 0),
  -- estimated cost in millionths of a US dollar
  est_microusd bigint not null default 0 check (est_microusd >= 0),
  primary key (user_id, day, surface)
);

-- The global ceiling sums one day across every user.
create index if not exists llm_usage_daily_day_idx on public.llm_usage_daily (day);

alter table public.llm_usage_daily enable row level security;
revoke all on public.llm_usage_daily from anon, authenticated;
grant select on public.llm_usage_daily to authenticated;

drop policy if exists "own llm usage daily" on public.llm_usage_daily;
create policy "own llm usage daily"
  on public.llm_usage_daily for select
  to authenticated
  using (user_id = auth.uid());

-- ── 2. llm_application_usage ─────────────────────────────────────────

create table if not exists public.llm_application_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  -- the engine-plane application id, as the mirror spells it
  engine_application_id text not null
    check (length(engine_application_id) between 1 and 200),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  calls integer not null default 0 check (calls >= 0),
  est_microusd bigint not null default 0 check (est_microusd >= 0),
  primary key (user_id, engine_application_id)
);

alter table public.llm_application_usage enable row level security;
revoke all on public.llm_application_usage from anon, authenticated;
grant select on public.llm_application_usage to authenticated;

drop policy if exists "own llm application usage" on public.llm_application_usage;
create policy "own llm application usage"
  on public.llm_application_usage for select
  to authenticated
  using (user_id = auth.uid());

-- ── 3. llm_proxy_limits (service role only) ──────────────────────────
-- One row, enforced by the primary key: `id` can only ever be true.

create table if not exists public.llm_proxy_limits (
  id boolean primary key default true check (id),
  -- 0 = kill switch; null = no global ceiling (explicit operator choice only)
  global_daily_microusd bigint default 25000000 check (global_daily_microusd >= 0),
  per_user_daily_microusd bigint not null default 5000000
    check (per_user_daily_microusd >= 0),
  per_user_daily_calls integer not null default 600
    check (per_user_daily_calls >= 0),
  per_application_calls integer not null default 60
    check (per_application_calls >= 0),
  application_multiple integer not null default 4
    check (application_multiple >= 1)
);

alter table public.llm_proxy_limits enable row level security;
revoke all on public.llm_proxy_limits from public;
revoke all on public.llm_proxy_limits from anon, authenticated;
grant select, insert, update on public.llm_proxy_limits to service_role;
-- No policy at all: only the service role (which bypasses RLS) reaches it.

insert into public.llm_proxy_limits (id) values (true)
on conflict (id) do nothing;

-- ── 4. proxy_admit ───────────────────────────────────────────────────
-- Read-only. Returns {allow, reason, remaining}; `reason` is null when
-- allowed. Rules run in a fixed order and the FIRST refusal wins, so the
-- reason a user sees is the most fundamental one. Bad input raises before
-- any read, so the schema probe can call it with empty arguments.

create or replace function public.proxy_admit(
  p_user uuid, p_application text, p_surface text
)
returns jsonb
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_today date := (now() at time zone 'utc')::date;
  v_app text := nullif(trim(coalesce(p_application, '')), '');
  v_limits public.llm_proxy_limits%rowtype;
  v_remaining bigint;
  v_allowance bigint;
  v_apps bigint;
  v_app_known boolean := false;
  v_app_calls integer := 0;
  v_day_calls bigint;
  v_day_spend bigint;
  v_global_spend bigint;
begin
  if p_user is null then
    raise exception 'user required';
  end if;
  if coalesce(p_surface, '') !~ '^[a-z0-9_]{1,40}$' then
    raise exception 'surface required';
  end if;

  -- Rule 1: a member at all.
  if not exists (select 1 from public.app_users where id = p_user) then
    return jsonb_build_object('allow', false, 'reason', 'no_account', 'remaining', 0);
  end if;

  select * into v_limits from public.llm_proxy_limits where id;
  if not found then
    -- The seed row is missing: fall back to this file's own defaults
    -- rather than running unlimited.
    v_limits.global_daily_microusd := 25000000;
    v_limits.per_user_daily_microusd := 5000000;
    v_limits.per_user_daily_calls := 600;
    v_limits.per_application_calls := 60;
    v_limits.application_multiple := 4;
  end if;

  -- Rule 2: completed-application quota (free + invite + bonus).
  select q.remaining, q.max_completed_applications
  into v_remaining, v_allowance
  from public.user_quota_status q
  where q.user_id = p_user;
  v_remaining := coalesce(v_remaining, 0);
  v_allowance := coalesce(v_allowance, 0);
  if v_remaining <= 0 then
    return jsonb_build_object('allow', false, 'reason', 'quota_exhausted', 'remaining', 0);
  end if;

  if v_app is not null then
    -- Rule 3: how many DIFFERENT applications this user has spent model
    -- calls on. Completions are client-reported; this count is not. An
    -- application already on the ledger may continue, a new one counts.
    select count(*) into v_apps
    from public.llm_application_usage
    where user_id = p_user;

    select true, u.calls into v_app_known, v_app_calls
    from public.llm_application_usage u
    where u.user_id = p_user and u.engine_application_id = v_app;
    v_app_known := coalesce(v_app_known, false);
    v_app_calls := coalesce(v_app_calls, 0);

    if not v_app_known then
      v_apps := v_apps + 1;
    end if;
    if v_apps > v_limits.application_multiple * v_allowance then
      return jsonb_build_object('allow', false, 'reason', 'application_spread',
                                'remaining', v_remaining);
    end if;

    -- Rule 4: calls spent on this one application.
    if v_app_calls >= v_limits.per_application_calls then
      return jsonb_build_object('allow', false, 'reason', 'application_calls',
                                'remaining', v_remaining);
    end if;
  end if;

  select coalesce(sum(d.calls), 0), coalesce(sum(d.est_microusd), 0)
  into v_day_calls, v_day_spend
  from public.llm_usage_daily d
  where d.user_id = p_user and d.day = v_today;

  -- Rule 5: this user's calls today.
  if v_day_calls >= v_limits.per_user_daily_calls then
    return jsonb_build_object('allow', false, 'reason', 'daily_calls',
                              'remaining', v_remaining);
  end if;

  -- Rule 6: this user's estimated spend today.
  if v_day_spend >= v_limits.per_user_daily_microusd then
    return jsonb_build_object('allow', false, 'reason', 'daily_spend',
                              'remaining', v_remaining);
  end if;

  -- Rule 7: everyone's estimated spend today (the kill switch at 0).
  if v_limits.global_daily_microusd is not null then
    select coalesce(sum(d.est_microusd), 0) into v_global_spend
    from public.llm_usage_daily d
    where d.day = v_today;
    if v_global_spend >= v_limits.global_daily_microusd then
      return jsonb_build_object('allow', false, 'reason', 'global_spend',
                                'remaining', v_remaining);
    end if;
  end if;

  return jsonb_build_object('allow', true, 'reason', null, 'remaining', v_remaining);
end;
$$;

revoke all on function public.proxy_admit(uuid, text, text) from public;
revoke all on function public.proxy_admit(uuid, text, text) from anon, authenticated;
grant execute on function public.proxy_admit(uuid, text, text) to service_role;

-- ── 5. proxy_record_usage ────────────────────────────────────────────
-- Additive upsert of both ledgers after a call returned. Negative or null
-- counts are clamped to zero. `p_model` is validated but NOT stored: the
-- two tables carry no model column (the proxy's own structured log has
-- the model); it is in the signature so a later column needs no new RPC.

create or replace function public.proxy_record_usage(
  p_user uuid,
  p_application text,
  p_surface text,
  p_model text,
  p_input bigint,
  p_output bigint,
  p_cache_read bigint,
  p_cache_write bigint,
  p_est_microusd bigint
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_today date := (now() at time zone 'utc')::date;
  v_app text := nullif(trim(coalesce(p_application, '')), '');
  v_cost bigint := greatest(coalesce(p_est_microusd, 0), 0);
  v_app_calls integer;
begin
  if p_user is null then
    raise exception 'user required';
  end if;
  if coalesce(p_surface, '') !~ '^[a-z0-9_]{1,40}$' then
    raise exception 'surface required';
  end if;
  if coalesce(trim(p_model), '') = '' then
    raise exception 'model required';
  end if;
  if not exists (select 1 from public.app_users where id = p_user) then
    raise exception 'unknown user';
  end if;

  insert into public.llm_usage_daily (
    user_id, day, surface, calls,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    est_microusd
  ) values (
    p_user, v_today, p_surface, 1,
    greatest(coalesce(p_input, 0), 0),
    greatest(coalesce(p_output, 0), 0),
    greatest(coalesce(p_cache_read, 0), 0),
    greatest(coalesce(p_cache_write, 0), 0),
    v_cost
  )
  on conflict (user_id, day, surface) do update
    set calls = public.llm_usage_daily.calls + 1,
        input_tokens = public.llm_usage_daily.input_tokens + excluded.input_tokens,
        output_tokens = public.llm_usage_daily.output_tokens + excluded.output_tokens,
        cache_read_tokens = public.llm_usage_daily.cache_read_tokens + excluded.cache_read_tokens,
        cache_write_tokens = public.llm_usage_daily.cache_write_tokens + excluded.cache_write_tokens,
        est_microusd = public.llm_usage_daily.est_microusd + excluded.est_microusd;

  if v_app is null then
    return;
  end if;

  insert into public.llm_application_usage (
    user_id, engine_application_id, first_seen, last_seen, calls, est_microusd
  ) values (
    p_user, left(v_app, 200), now(), now(), 1, v_cost
  )
  on conflict (user_id, engine_application_id) do update
    set calls = public.llm_application_usage.calls + 1,
        est_microusd = public.llm_application_usage.est_microusd + excluded.est_microusd,
        last_seen = now()
  returning calls into v_app_calls;

  -- Referral activation now rides the ledger (section 6). A failure there
  -- must never lose a usage record, so it is contained.
  if v_app_calls >= 3 then
    begin
      perform public.grant_referral_bonus_if_activated(p_user);
    exception when others then
      raise warning 'referral activation check failed for %: %', p_user, sqlerrm;
    end;
  end if;
end;
$$;

revoke all on function public.proxy_record_usage(uuid, text, text, text, bigint, bigint, bigint, bigint, bigint) from public;
revoke all on function public.proxy_record_usage(uuid, text, text, text, bigint, bigint, bigint, bigint, bigint) from anon, authenticated;
grant execute on function public.proxy_record_usage(uuid, text, text, text, bigint, bigint, bigint, bigint, bigint) to service_role;

-- ── 6. referral activation, re-keyed onto proxy-observed applications ─
-- WHY. 20260902000400 activated an invitee on their COMPLETED rows in
-- application_status_mirror, and called that farming-resistant "because
-- completion requires a receipt from the engine" — true while only the
-- operator's service role wrote the mirror. Proposal 20260924000100 lets
-- each user's desktop app write its OWN mirror rows, so a colluding pair
-- (inviter + a throwaway invitee running a modified client) could insert
-- five COMPLETED rows and farm the inviter's bonus for free. Rows in
-- llm_application_usage are written only by proxy_record_usage(), which
-- only the proxy's service role can call, after a real metered model
-- call: a client cannot insert, edit or backdate them. Activation
-- therefore counts applications the PROXY observed, with at least 3
-- calls each (one stray call is not an application).
--
-- Unchanged on purpose: the signature and return type, the threshold and
-- every constant (referral_settings()), the one-bonus-per-invitee key,
-- the per-inviter advisory lock, the lifetime cap, and the json keys the
-- callers read (`completed` keeps its name and now carries the observed
-- count). The AFTER trigger on the mirror is left in place: it is now
-- only a second moment at which the check runs — firing it proves
-- nothing, because the count it triggers no longer reads the mirror.
create or replace function public.grant_referral_bonus_if_activated(p_invitee uuid)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s json := public.referral_settings();
  v_threshold integer := (s->>'activation_completed_applications')::integer;
  v_per integer := (s->>'inviter_bonus_per_activation')::integer;
  v_cap integer := (s->>'inviter_bonus_cap')::integer;
  v_min_calls constant integer := 3;
  v_completed integer;
  v_inviter uuid;
  v_invite_id uuid;
  v_current integer;
  v_bonus integer;
  v_inserted uuid;
begin
  if exists (select 1 from public.referral_bonuses where invitee_user_id = p_invitee) then
    return json_build_object('granted', false, 'reason', 'already granted');
  end if;

  select count(*) into v_completed
  from public.llm_application_usage
  where user_id = p_invitee and calls >= v_min_calls;
  if v_completed < v_threshold then
    return json_build_object('granted', false, 'reason', 'not activated',
                             'completed', v_completed, 'threshold', v_threshold);
  end if;

  select i.issued_by, i.id into v_inviter, v_invite_id
  from public.app_users u
  join public.invites i on i.id = u.invite_id
  where u.id = p_invitee;
  if v_inviter is null or v_inviter = p_invitee then
    return json_build_object('granted', false, 'reason', 'no inviter');
  end if;

  -- Serialize per inviter so concurrent activations respect the cap.
  perform pg_advisory_xact_lock(hashtext('referral_bonus:' || v_inviter::text));

  select coalesce(sum(bonus), 0) into v_current
  from public.referral_bonuses where inviter_user_id = v_inviter;
  v_bonus := least(v_per, v_cap - v_current);
  if v_bonus <= 0 then
    return json_build_object('granted', false, 'reason', 'inviter at bonus cap');
  end if;

  insert into public.referral_bonuses (invitee_user_id, inviter_user_id, invite_id, bonus)
  values (p_invitee, v_inviter, v_invite_id, v_bonus)
  on conflict (invitee_user_id) do nothing
  returning invitee_user_id into v_inserted;
  if v_inserted is null then
    return json_build_object('granted', false, 'reason', 'already granted');
  end if;

  update public.app_users
  set bonus_completed_applications = bonus_completed_applications + v_bonus
  where id = v_inviter;

  return json_build_object('granted', true, 'inviter', v_inviter, 'bonus', v_bonus);
end;
$$;

revoke all on function public.grant_referral_bonus_if_activated(uuid) from public;
revoke all on function public.grant_referral_bonus_if_activated(uuid) from anon, authenticated;

-- ── 7. my_llm_usage (dashboard read) ─────────────────────────────────
-- security_invoker: the own-row policy on llm_usage_daily scopes it.

create or replace view public.my_llm_usage
  with (security_invoker = true) as
select
  d.day,
  d.surface,
  d.calls,
  d.input_tokens,
  d.output_tokens,
  d.cache_read_tokens,
  d.cache_write_tokens,
  d.est_microusd
from public.llm_usage_daily d
where d.user_id = auth.uid();

grant select on public.my_llm_usage to authenticated;
revoke all on public.my_llm_usage from anon;
