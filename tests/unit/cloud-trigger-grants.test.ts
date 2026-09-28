import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Two migrations applied together on 2026-09-28:
 *   20260928000050_rls_auto_enable.sql       the net under forgotten tables
 *   20260928000100_trigger_function_grants.sql
 *
 * UNIT_CONFIRMED — text only. What the database holds was read back the
 * same day and is in each file's header and supabase/README.md.
 *
 * What must never rot: the net can only ever turn row-level security ON;
 * neither trigger function is callable by a client role; and a database
 * built from this folder alone ends up with both.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
const read = (name: string): string => fs.readFileSync(path.join(MIGRATIONS, name), "utf8").replace(/\r\n/g, "\n");
const statements = (sql: string): string => sql.replace(/^\s*--.*$/gm, "");

const NET_FILE = "20260928000050_rls_auto_enable.sql";
const GRANTS_FILE = "20260928000100_trigger_function_grants.sql";
const NET = statements(read(NET_FILE));
const GRANTS = statements(read(GRANTS_FILE));

describe("row-level security on by default (UNIT_CONFIRMED)", () => {
  it("the function can do one thing: turn row-level security on, in public only", () => {
    const executes = [...NET.matchAll(/EXECUTE format\('([^']+)'/g)].map((m) => m[1]);
    expect(executes).toEqual(["alter table if exists %s enable row level security"]);
    expect(NET).not.toMatch(/disable row level security|drop |grant |create policy|alter policy|no force/i);
    expect(NET).toContain("cmd.schema_name IN ('public')");
    expect(NET).toMatch(/returns event_trigger/);
    // pinned search path: a definer function must not resolve names through the caller's
    expect(NET).toMatch(/security definer\nset search_path = pg_catalog/);
  });

  it("a failure to enable it is logged and never fails the statement that made the table", () => {
    expect(NET).toMatch(/EXCEPTION\s+WHEN OTHERS THEN\s+RAISE LOG 'rls_auto_enable: failed/);
    expect(NET).not.toMatch(/RAISE EXCEPTION/i);
  });

  it("the trigger fires when a table is created, is created once, and a role that may not create it is told", () => {
    expect(NET).toContain("create event trigger ensure_rls");
    expect(NET).toContain("on ddl_command_end");
    expect(NET).toContain("when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')");
    expect(NET).toContain("execute function public.rls_auto_enable()");
    expect(NET).toMatch(/if exists \(select 1 from pg_event_trigger where evtname = 'ensure_rls'\) then\s+return;/);
    expect(NET).toMatch(/exception when insufficient_privilege then\s+raise notice/);
  });
});

describe("trigger functions are not a client's to call (UNIT_CONFIRMED)", () => {
  it("both lose execute for every client role, and nothing is granted", () => {
    expect(GRANTS).toContain(
      "revoke execute on function public.referral_bonus_on_completed() from public, anon, authenticated;",
    );
    expect(GRANTS).toContain("revoke execute on function public.rls_auto_enable() from public, anon, authenticated;");
    expect(GRANTS).not.toMatch(/\bgrant\b/i);
    expect([...GRANTS.matchAll(/\brevoke\b/gi)]).toHaveLength(2);
  });

  it("the function this folder did not always define is revoked only where it exists", () => {
    const guard = GRANTS.slice(GRANTS.indexOf("do $$"));
    expect(guard).toMatch(/if exists \([\s\S]*p\.proname = 'rls_auto_enable'[\s\S]*\) then\s+revoke execute on function public\.rls_auto_enable\(\)/);
  });

  it("neither touches a table, a policy or a row", () => {
    expect(GRANTS).not.toMatch(/\b(alter table|drop|create policy|insert into|update |delete from)\b/i);
  });
});

describe("the two files go in this order, and say they are applied", () => {
  it("the function is defined before its grants are changed", () => {
    const files = fs.readdirSync(MIGRATIONS).sort();
    expect(files.indexOf(NET_FILE)).toBeGreaterThan(-1);
    expect(files.indexOf(GRANTS_FILE)).toBe(files.indexOf(NET_FILE) + 1);
    expect(fs.existsSync(path.join(ROOT, "supabase", "proposals", GRANTS_FILE))).toBe(false);
  });

  it("each header names the migration it went in as, and the grants file keeps what was verified", () => {
    for (const name of [NET_FILE, GRANTS_FILE]) {
      expect(read(name), name).toContain("rls_auto_enable_and_trigger_function_grants");
      expect(read(name), name).not.toMatch(/UNAPPLIED/);
    }
    const header = read(GRANTS_FILE);
    expect(header).toMatch(/^-- APPLIED 2026-09-28 /);
    expect(header).toContain("trigger functions can only be called as triggers");
    expect(header).toContain("Dry run of this file, in a transaction that was rolled back");
  });

  it("the README lists both", () => {
    const readme = fs.readFileSync(path.join(ROOT, "supabase", "README.md"), "utf8");
    expect(readme).toContain(`migrations/${NET_FILE}`);
    expect(readme).toContain(`migrations/${GRANTS_FILE}`);
  });
});
