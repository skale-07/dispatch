-- APPLIED 2026-09-28 (operator: "apply both") as migration
-- `field_signals_threshold_and_client_grants`. Read back the same day, in a
-- block that rolled itself back: a question one user met gave 0 rows and
-- the same question met by three gave 1; across `public` the client roles
-- held truncate=0, trigger=0, references=0 and no write on any view, with
-- the 13 table writes kept; a signed-in user's TRUNCATE was `permission
-- denied`; and a table created afterwards started with none of the three
-- privileges and with row-level security on.
--
-- Two changes that came out of reviewing the security advisor's one ERROR,
-- "View public.field_signals is defined with the SECURITY DEFINER property".
--
-- ── 1. field_signals shows a question only once three users have met it ──
--
-- The view runs with its owner's rights ON PURPOSE: the table under it,
-- tenant_field_signals, has no client policy, and the view is the one door.
-- That part of the design is sound and stays. What the review found is that
-- the door has no minimum: a question ONE user met appears with
-- tenants_seen = 1. No answer and no user id is in the row, but the form's
-- own wording is, together with when it was last seen — and application
-- forms name the employer in their questions.
--
-- Shown on the live project, in a block that was rolled back. One user's
-- row, read by a signed-in user through the view:
--
--     Why do you want to work at Example Robotics?
--     [tenants_seen=1, last_seen=2026-09-28 13:26]
--
-- With two users on the service that is a statement about the other one:
-- they opened an application to that employer, at that time.
--
-- The rule already exists — in the browser. frontend/src/public/
-- fieldSuggestions.ts ignores a signal below COMMUNITY_MIN_TENANTS = 3. The
-- row is still delivered, by this view and by field_suggestion_inputs(),
-- which selects from it. This file moves the same number to where it cannot
-- be skipped. The app shows nothing different.
--
-- What keeps the exposure small today, and why it is still worth closing:
--   * tenant_field_signals was EMPTY on 2026-09-28;
--   * its only writer is engine_upsert_field_signals(), service role only;
--     the desktop architecture dropped the client push for v1;
--   * field_label_is_sensitive() already refuses self-identification
--     wording at the write.
--   The operator's own checkout can still write through `cloud:sync`, and
--   then every row in the view would be the operator's.
--
-- Dry run, rolled back:
--     before, one user's row ............ 1 row, as quoted above
--     after, the same row ............... 0 rows
--     after, the same question, 3 users . 1 row, tenants_seen=3, forms_seen=4,
--                                         nine columns, none of them an id
--     field_suggestion_inputs() ......... ok, same six keys
--
-- Not changed: the advisor will STILL list this view. It reports the
-- property, not the behaviour, and the property is what makes the view work.
-- The alternative — a security_invoker view over a definer FUNCTION — trades
-- this finding for another of the same kind.
--
-- ── 2. client roles lose table privileges nothing uses ───────────────────
--
-- New objects in `public` are created with every privilege granted to the
-- client roles; the migrations then revoke and grant what each one needs.
-- TRUNCATE, REFERENCES and TRIGGER were never part of that, so they stayed:
-- on 2026-09-28 `authenticated` held TRUNCATE on 25 tables and views, and
-- INSERT/UPDATE/DELETE on views it only ever reads.
--
-- None of it is reachable: the API has no TRUNCATE, clients have no SQL
-- connection, and a write through a view stops at the table beneath it. It
-- matters because TRUNCATE is not subject to row-level security — it is the
-- one privilege a policy cannot contain, so it should not be granted at all.
--
-- What is revoked, from anon and authenticated:
--     on every table in public ... TRUNCATE, REFERENCES, TRIGGER
--     on every view in public .... those, and INSERT, UPDATE, DELETE
-- What is NOT touched: SELECT anywhere; INSERT, UPDATE and DELETE on tables
-- (13 grants, each behind an own-row policy — the app's writes).
--
-- The web app was read for this: it selects from six views and writes to
-- tables only. Dry run, rolled back:
--     14 reads the app makes ................ all ok
--     anonymous waitlist signup ............. ok
--     grants left: truncate=0 trigger=0 references=0 writes-on-views=0
--     grants kept: table writes=13
--
-- The default for FUTURE tables is changed too, so a table added later does
-- not start with them. That statement needs the role that owns the default;
-- where it may not be changed, a notice says so and the rest still applies.
--
-- Undo: `create or replace view` without the HAVING line; grant back.
-- Idempotent.

create or replace view public.field_signals as
select
  signal_key,
  -- one representative wording for the card
  mode() within group (order by label) as label,
  count(distinct tenant_user_id)::integer as tenants_seen,
  sum(forms_seen)::integer as forms_seen,
  sum(unanswered_count)::integer as unanswered_count,
  sum(required_count)::integer as required_count,
  array_agg(distinct ats order by ats) as ats,
  min(first_seen_at) as first_seen_at,
  max(last_seen_at) as last_seen_at
from public.tenant_field_signals
group by signal_key
-- COMMUNITY_MIN_TENANTS in frontend/src/public/fieldSuggestions.ts; keep equal.
having count(distinct tenant_user_id) >= 3;

grant select on public.field_signals to authenticated;
revoke all on public.field_signals from anon;

do $$
declare
  v record;
begin
  for v in
    select c.relname, c.relkind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v')
  loop
    if v.relkind = 'v' then
      execute format(
        'revoke insert, update, delete, truncate, references, trigger on public.%I from anon, authenticated',
        v.relname
      );
    else
      execute format(
        'revoke truncate, references, trigger on public.%I from anon, authenticated',
        v.relname
      );
    end if;
  end loop;
end
$$;

do $$
begin
  alter default privileges in schema public
    revoke truncate, references, trigger on tables from anon, authenticated;
exception when insufficient_privilege then
  raise notice 'default privileges in public not changed: this role may not change them';
end
$$;
