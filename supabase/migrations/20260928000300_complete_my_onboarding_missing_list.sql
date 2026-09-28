-- APPLIED 2026-09-28 (operator: "apply both") as migration
-- `complete_my_onboarding_missing_list`. Read back the same day: a profile
-- with no resume and a short about-me answered {"complete": false,
-- "missing": ["resume","about_me"]} where it had raised 22P02.
--
-- Purpose: complete_my_onboarding() fails with a database error whenever a
-- profile is missing anything. It is the last step of signing up, and the
-- one place the server tells a user what is still missing.
--
-- The cause. The function collects missing items in a text[] with
--
--     missing := missing || 'resume';
--
-- Postgres has two `||` for arrays: array || element and array || array. An
-- untyped literal on the right resolves to the second, so 'resume' is read
-- as an ARRAY literal and refused:
--
--     22P02  malformed array literal: "resume"
--
-- The function therefore works only when NOTHING is missing, because only
-- then is no such line reached. A user who finishes every field completes;
-- a user who has left one out gets an error instead of the list.
--
-- Found 2026-09-28 by running the desktop profile pull against the live
-- project with a disposable test user: HTTP 400 from the RPC. On that day
-- the project held 1 profile and 0 finished onboardings.
--
-- Shown on the live project, in a block that was rolled back:
--
--     '{}'::text[] || 'resume' ................ 22P02 malformed array literal
--     array_append('{}'::text[], 'resume') .... {resume}
--     today, no resume and a short about-me ... ERROR 22P02
--     fixed, the same profile ................. {"complete": false,
--                                                "missing": ["resume","about_me"]}
--     fixed, nothing missing .................. {"complete": true, "missing": []}
--
-- The change. Every `missing || '<item>'` becomes array_append(missing,
-- '<item>'). Nothing else: the same checks in the same order, the same
-- thresholds, the same return shape, the same rights (it runs as the caller;
-- 20260918-user-profiles-column-grants.sql, also a proposal, is what would
-- change that, and it is not part of this file).
--
-- Why the unit gate never saw it: there is no Postgres in the gate, and the
-- tests read the SQL as text. tests/unit/cloud-onboarding-missing-list.test.ts
-- now refuses the pattern in the newest definition of any function.
--
-- Idempotent.

create or replace function public.complete_my_onboarding()
returns json
language plpgsql
set search_path = public
as $$
declare
  p public.user_profiles%rowtype;
  missing text[] := '{}';
  v_resumes integer := 0;
  v_titles jsonb;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  select * into p from public.user_profiles where user_id = auth.uid();
  if not found then
    return json_build_object('complete', false, 'missing', to_json(array['profile']));
  end if;

  if coalesce(p.legal_first_name, '') = '' then missing := array_append(missing, 'legal_first_name'); end if;
  if coalesce(p.legal_last_name, '') = '' then missing := array_append(missing, 'legal_last_name'); end if;
  if coalesce(p.phone, '') = '' then missing := array_append(missing, 'phone'); end if;
  if coalesce(p.location_city, '') = '' then missing := array_append(missing, 'location_city'); end if;
  if coalesce(p.location_country, '') = '' then missing := array_append(missing, 'location_country'); end if;
  if jsonb_typeof(p.education) <> 'array' or jsonb_array_length(p.education) = 0 then
    missing := array_append(missing, 'education');
  end if;

  select count(*) into v_resumes
  from public.user_documents d
  where d.user_id = auth.uid() and d.kind = 'resume';
  if v_resumes = 0 then missing := array_append(missing, 'resume'); end if;

  if p.work_authorization is null then missing := array_append(missing, 'work_authorization'); end if;
  if p.needs_sponsorship is null then missing := array_append(missing, 'needs_sponsorship'); end if;
  if length(coalesce(p.about_me, '')) < 80 then missing := array_append(missing, 'about_me'); end if;

  v_titles := p.job_preferences -> 'titles';
  if v_titles is null or jsonb_typeof(v_titles) <> 'array' or jsonb_array_length(v_titles) = 0 then
    missing := array_append(missing, 'job_preferences.titles');
  end if;

  if cardinality(missing) = 0 then
    update public.user_profiles
    set onboarding_completed_at = coalesce(onboarding_completed_at, now())
    where user_id = auth.uid();
  end if;

  return json_build_object('complete', cardinality(missing) = 0, 'missing', to_json(missing));
end;
$$;

revoke all on function public.complete_my_onboarding() from public;
revoke all on function public.complete_my_onboarding() from anon;
grant execute on function public.complete_my_onboarding() to authenticated;
