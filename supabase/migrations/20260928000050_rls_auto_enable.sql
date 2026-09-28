-- Row-level security on by default for every new table in `public`.
--
-- This existed ONLY in the live project until 2026-09-28: the function and
-- its event trigger were created there directly, so a database rebuilt from
-- this folder would not have had them. Every table these migrations create
-- enables row-level security itself, so nothing depended on this; it is the
-- net under a table someone adds later and forgets.
--
-- The function body below is the one read from the live project on
-- 2026-09-28, unchanged. Applied to that project the same day, together with
-- 20260928000100, as one migration named
-- `rls_auto_enable_and_trigger_function_grants`; there it replaced the
-- function with itself and found the trigger already present.
--
-- What it can do: turn row-level security ON for a table that was just
-- created in `public`. Nothing else. A failure to do so is logged and does
-- not fail the statement that created the table.
--
-- Idempotent. Creating an event trigger needs a privileged role; where the
-- role lacks it the trigger is skipped with a notice, and the function is
-- still in place for whoever can create it.

create or replace function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$function$;

do $$
begin
  if exists (select 1 from pg_event_trigger where evtname = 'ensure_rls') then
    return;
  end if;
  begin
    create event trigger ensure_rls
      on ddl_command_end
      when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      execute function public.rls_auto_enable();
  exception when insufficient_privilege then
    raise notice 'event trigger ensure_rls not created: this role may not create event triggers';
  end;
end
$$;
