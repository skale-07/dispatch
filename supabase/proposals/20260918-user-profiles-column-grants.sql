-- PROPOSAL — deliberately OUTSIDE supabase/migrations/ so `cloud:schema apply`
-- cannot pick it up. Review, then move it into migrations/ to apply.
-- Close the hole the onboarding audit found on 2026-09-18
-- (LIVE_MUTATION_CONFIRMED against a real signed-in test session): the
-- `own profile update` policy from 20260902000100 is row-scoped but not
-- COLUMN-scoped, so any authenticated client can write
-- `onboarding_completed_at` on its own row —
--
--     update user_profiles set onboarding_completed_at = '2020-01-01'
--       where user_id = auth.uid();            -- succeeded
--
-- while `frontend/src/public/data.ts` claims "nothing in the browser
-- writes onboarding_completed_at. Only complete_my_onboarding() can, and
-- the server decides". That invariant was enforced only by the client
-- stripping the key. The engine pulls a profile on exactly this gate, so
-- a half-finished profile could be marked ready and spend real quota on
-- thin applications. Self-inflicted only — RLS still blocks every other
-- user's row, and this changes nothing about cross-tenant access.
--
-- The fix is a per-column UPDATE grant: every column the wizard owns, and
-- NOT onboarding_completed_at. Column privileges are checked in addition
-- to RLS, so the policy above stays exactly as it is.
--
-- `complete_my_onboarding()` is `security invoker` (20260911000300), so it
-- runs with the caller's privileges and would lose its own write. It
-- becomes `security definer` with a pinned `search_path`; it already
-- decides everything from `auth.uid()` and takes no arguments, so it
-- cannot be steered into writing someone else's row.
--
-- Verify after applying, as a signed-in user (not the service role):
--   update user_profiles set onboarding_completed_at = now()
--     where user_id = auth.uid();        -- expect: permission denied
--   update user_profiles set full_name = 'Ada'
--     where user_id = auth.uid();        -- expect: 1 row
--   select public.complete_my_onboarding();  -- expect: the usual json
-- `scripts/probe-onboarding-live.ts` covers the second and third already.

revoke update on public.user_profiles from authenticated;

grant update (
  -- identity + contact
  full_name,
  legal_first_name,
  legal_middle_name,
  legal_last_name,
  preferred_name,
  contact_email,
  phone,
  -- address
  address_line1,
  address_line2,
  location_city,
  location_region,
  location_country,
  postal_code,
  -- links
  linkedin_url,
  github_url,
  portfolio_url,
  -- history + skills
  education,
  employment_history,
  current_company,
  skills,
  about_me,
  -- authorization + preferences
  work_authorization,
  needs_sponsorship,
  job_preferences,
  open_to_relocation,
  restrictive_covenants,
  how_heard,
  how_heard_fallbacks,
  -- documents (the client records what it uploaded to storage)
  resume_object_path,
  resume_filename,
  resume_uploaded_at,
  transcript_object_path,
  transcript_filename,
  transcript_uploaded_at,
  -- wizard bookkeeping
  onboarding_progress,
  updated_at
) on public.user_profiles to authenticated;

-- INSERT is unchanged: a fresh row has no completion stamp to forge, and
-- the insert policy already pins user_id to auth.uid().

alter function public.complete_my_onboarding() security definer;
alter function public.complete_my_onboarding() set search_path = public, pg_temp;
