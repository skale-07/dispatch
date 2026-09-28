import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ENGINE_STATUS_COLUMNS, MIRROR_COLUMNS } from "../../src/cloud/syncMapping.js";

/**
 * The two desktop-architecture Supabase migrations (written 2026-09-24 as
 * proposals, applied together 2026-09-28):
 *   supabase/migrations/20260924000100_desktop_user_writes.sql
 *   supabase/migrations/20260924000200_llm_proxy_metering.sql
 *
 * UNIT_CONFIRMED — static contract only. There is no Postgres in the unit
 * gate. What the database actually holds was read back on 2026-09-28 and
 * is recorded in deploy/aws/README.md; this file keeps the SQL from
 * drifting away from what was applied.
 *
 * What must never rot:
 *   1. the two files stay together, in order, under migrations/ — the
 *      first makes mirror rows client-written and the second is what
 *      stops that from buying quota or referral bonuses;
 *   2. a user's JWT can write ONLY its own rows, only the columns the
 *      engine's mappers build, and can never remove a row;
 *   3. metering and admission are the proxy's alone: no client role may
 *      call them or write a ledger row;
 *   4. the admission rules keep their documented order.
 */

const ROOT = path.resolve(__dirname, "..", "..");
const PROPOSALS = path.join(ROOT, "supabase", "proposals");
/** Where the two files live now that they are applied. */
const APPLIED_DIR = path.join(ROOT, "supabase", "migrations");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");

const WRITES_FILE = "20260924000100_desktop_user_writes.sql";
const METERING_FILE = "20260924000200_llm_proxy_metering.sql";

function readProposal(name: string): string {
  // Checkouts with core.autocrlf hand back CRLF; the markers below assume LF.
  return fs.readFileSync(path.join(APPLIED_DIR, name), "utf8").replace(/\r\n/g, "\n");
}

/** The statements only: every full-line `--` comment removed. */
function withoutComments(sql: string): string {
  return sql.replace(/^\s*--.*$/gm, "");
}

const WRITES_RAW = readProposal(WRITES_FILE);
const METERING_RAW = readProposal(METERING_FILE);
const WRITES = withoutComments(WRITES_RAW);
const METERING = withoutComments(METERING_RAW);

type Fn = { name: string; text: string; header: string };

/** Every `create or replace function` in a file, with the part before its body. */
function functionsOf(code: string): Fn[] {
  const out: Fn[] = [];
  const re = /create or replace function public\.(\w+)\([\s\S]*?\n\$\$;/g;
  for (const m of code.matchAll(re)) {
    const text = m[0];
    const bodyAt = text.indexOf("as $$");
    out.push({ name: m[1] ?? "", text, header: bodyAt === -1 ? text : text.slice(0, bodyAt) });
  }
  return out;
}

function fn(code: string, name: string): Fn {
  const found = functionsOf(code).find((f) => f.name === name);
  expect(found, `${name} is not defined`).toBeDefined();
  return found ?? { name, text: "", header: "" };
}

function columnList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "");
}

function writeGrant(table: string): { insert: string[]; update: string[] } {
  const re = new RegExp(
    `grant insert \\(([^)]*)\\), update \\(([^)]*)\\) on public\\.${table} to authenticated;`,
  );
  const m = re.exec(WRITES);
  expect(m, `no insert/update column grant on ${table}`).not.toBeNull();
  return { insert: columnList(m?.[1]), update: columnList(m?.[2]) };
}

const MIRRORED_TABLES: Record<string, readonly string[]> = {
  application_status_mirror: MIRROR_COLUMNS,
  application_receipts: [
    "user_id",
    "engine_application_id",
    "submission_attempt",
    "object_path",
    "submitted_at",
    "confirmation_url",
    "application_identifier",
  ],
  engine_status: ENGINE_STATUS_COLUMNS,
  outreach_drafts: [
    "user_id",
    "engine_application_id",
    "company",
    "contact_name",
    "subject",
    "gmail_draft_id",
  ],
};

const REFUSALS = [
  "no_account",
  "quota_exhausted",
  "application_spread",
  "application_calls",
  "daily_calls",
  "daily_spend",
  "global_spend",
] as const;

describe("desktop migrations — applied together (UNIT_CONFIRMED)", () => {
  it("both files live under supabase/migrations, in order, and no copy is left among the proposals", () => {
    const applied = fs.readdirSync(MIGRATIONS).sort();
    for (const name of [WRITES_FILE, METERING_FILE]) {
      expect(applied, name).toContain(name);
      expect(fs.existsSync(path.join(PROPOSALS, name)), name).toBe(false);
    }
    expect(applied.filter((f) => /desktop_user_writes|llm_proxy_metering/.test(f))).toEqual([WRITES_FILE, METERING_FILE]);
    // the writes file sorts first and nothing sorts between the two
    expect(applied.indexOf(METERING_FILE) - applied.indexOf(WRITES_FILE)).toBe(1);
  });

  it("each header says when and how it was applied, and keeps the read-back procedure", () => {
    for (const raw of [WRITES_RAW, METERING_RAW]) {
      const header = raw.slice(0, raw.indexOf("\n\n"));
      expect(header).toMatch(/^-- APPLIED 2026-09-28 /);
      expect(header).toContain("as ONE migration");
      expect(header).toContain("desktop_user_writes_and_llm_proxy_metering");
      expect(header).not.toContain("NOT APPLIED");
      expect(header).toContain("Review / apply procedure");
      expect(header).toContain("npm run cloud:schema -- apply");
      expect(header).toContain("npm run cloud:schema -- verify");
      expect(header).toContain("UNVERIFIED");
    }
  });

  it("neither file removes a table or a row, comments included", () => {
    for (const raw of [WRITES_RAW, METERING_RAW]) {
      expect(raw).not.toMatch(/drop\s+table/i);
      expect(raw).not.toMatch(/delete\s+from/i);
      expect(raw).not.toMatch(/\btruncate\b/i);
      expect(raw).not.toMatch(/drop\s+(function|view|column|trigger|index)/i);
    }
  });

  it("every security definer function pins its search_path", () => {
    const all = [...functionsOf(WRITES), ...functionsOf(METERING)];
    expect(all.map((f) => f.name).sort()).toEqual([
      "grant_referral_bonus_if_activated",
      "proxy_admit",
      "proxy_record_usage",
      "upsert_my_field_events",
    ]);
    for (const f of all) {
      expect(f.header, f.name).toContain("security definer");
      expect(f.header, f.name).toMatch(/set search_path = public, pg_temp/);
    }
    // and no definer function hides outside the extractor
    const definers = (WRITES + METERING).match(/security definer/g) ?? [];
    expect(definers.length).toBe(all.length);
  });

  it("every policy is dropped-if-exists before it is created, so a re-run is safe", () => {
    for (const code of [WRITES, METERING]) {
      const created = [...code.matchAll(/create policy "([^"]+)"\s+on (\S+)/g)];
      expect(created.length).toBeGreaterThan(0);
      for (const m of created) {
        const drop = `drop policy if exists "${m[1] ?? ""}" on ${m[2] ?? ""};`;
        const at = code.indexOf(drop);
        expect(at, drop).toBeGreaterThan(-1);
        expect(at, drop).toBeLessThan(m.index ?? -1);
      }
    }
    expect(METERING).not.toMatch(/create table (?!if not exists)/);
    expect(WRITES).not.toMatch(/add column (?!if not exists)/);
  });
});

describe("desktop_user_writes — own rows only, never a removal (UNIT_CONFIRMED)", () => {
  for (const [table, columns] of Object.entries(MIRRORED_TABLES)) {
    it(`${table}: insert + update on exactly the engine's columns, own-row policies`, () => {
      const grant = writeGrant(table);
      expect(grant.insert).toEqual([...columns]);
      expect(grant.update).toEqual([...columns]);

      expect(WRITES).toMatch(
        new RegExp(
          `create policy "[^"]+"\\s+on public\\.${table} for insert\\s+to authenticated\\s+` +
            `with check \\(user_id = auth\\.uid\\(\\)\\);`,
        ),
      );
      expect(WRITES).toMatch(
        new RegExp(
          `create policy "[^"]+"\\s+on public\\.${table} for update\\s+to authenticated\\s+` +
            `using \\(user_id = auth\\.uid\\(\\)\\)\\s+with check \\(user_id = auth\\.uid\\(\\)\\);`,
        ),
      );
      // exactly two policies per table: nothing for select (kept as-is), nothing else
      const onTable = [...WRITES.matchAll(new RegExp(`create policy "[^"]+"\\s+on public\\.${table} for (\\w+)`, "g"))];
      expect(onTable.map((m) => m[1]).sort()).toEqual(["insert", "update"]);
    });
  }

  it("grants no removal privilege and writes no removal or catch-all policy", () => {
    expect(WRITES).not.toMatch(/for delete/i);
    expect(WRITES).not.toMatch(/for all/i);
    expect(WRITES).not.toMatch(/grant[^;]*\bdelete\b/i);
    expect(WRITES).not.toMatch(/grant all/i);
    // table-wide insert/update would defeat the column lists
    expect(WRITES).not.toMatch(/grant (insert|update)(, (insert|update))? on /i);
  });

  it("never opens the select policies it inherits, and revokes nothing from a client", () => {
    expect(WRITES).not.toMatch(/drop policy if exists "own application statuses" on/);
    expect(WRITES).not.toMatch(/drop policy if exists "own receipts rows" on/);
    expect(WRITES).not.toMatch(/drop policy if exists "own engine status" on/);
    expect(WRITES).not.toMatch(/drop policy if exists "own outreach drafts" on/);
    expect(WRITES).not.toMatch(/drop policy if exists "own receipts read" on/);
    expect(WRITES).not.toMatch(/for select/);
  });

  it("gives no client any grant on tenant_field_signals, and says why", () => {
    expect(WRITES).not.toMatch(/tenant_field_signals/);
    expect(METERING).not.toMatch(/tenant_field_signals/);
    expect(WRITES_RAW).toMatch(/No write of any kind on tenant_field_signals/);
    expect(WRITES_RAW).toMatch(/dropped for v1/);
  });

  it("receipts bucket: own-prefix insert and update, keyed on storage.foldername", () => {
    const own = "bucket_id = 'receipts'\\s+and \\(storage\\.foldername\\(name\\)\\)\\[1\\] = auth\\.uid\\(\\)::text";
    expect(WRITES).toMatch(
      new RegExp(
        `create policy "own receipts upload"\\s+on storage\\.objects for insert\\s+to authenticated\\s+with check \\(${own}\\);`,
      ),
    );
    expect(WRITES).toMatch(
      new RegExp(
        `create policy "own receipts update"\\s+on storage\\.objects for update\\s+to authenticated\\s+` +
          `using \\(${own}\\)\\s+with check \\(${own}\\);`,
      ),
    );
    // every storage policy here is about the receipts bucket and nothing else
    const buckets = [...WRITES.matchAll(/bucket_id = '([a-z]+)'/g)].map((m) => m[1]);
    expect(new Set(buckets)).toEqual(new Set(["receipts"]));
  });

  it("user_engine_controls gains run_now_requested_at, own-row writable, on Realtime", () => {
    expect(WRITES).toMatch(
      /alter table public\.user_engine_controls\s+add column if not exists run_now_requested_at timestamptz;/,
    );
    expect(WRITES).toMatch(
      /grant update \(run_now_requested_at\) on public\.user_engine_controls to authenticated;/,
    );
    expect(WRITES).toMatch(
      /grant select \(run_now_requested_at\) on public\.user_engine_controls to authenticated;/,
    );
    // no new policy: the own-row policies of 20260911000800 already scope it
    expect(WRITES).not.toMatch(/create policy "[^"]+"\s+on public\.user_engine_controls/);
    // the guarded publication add, same shape as 20260912000100
    expect(WRITES).toMatch(/if not exists \(select 1 from pg_publication where pubname = 'supabase_realtime'\)/);
    expect(WRITES).toMatch(/foreach t in array array\['user_engine_controls'\] loop/);
    expect(WRITES).toMatch(/from pg_publication_tables\s+where pubname = 'supabase_realtime'/);
    expect(WRITES).toMatch(/alter publication supabase_realtime add table public\.%I/);
  });

  it("upsert_my_field_events: the caller is auth.uid(), never an argument", () => {
    const f = fn(WRITES, "upsert_my_field_events");
    expect(f.header).toMatch(/upsert_my_field_events\(p_rows jsonb\)/);
    expect(f.header).not.toMatch(/uuid/);
    // whole identifiers only: "app_users" contains the substring "p_user"
    expect(f.text).not.toMatch(/\bp_user\w*\b|\bp_tenant\w*\b/);
    expect(f.text).toMatch(/v_uid uuid := auth\.uid\(\);/);
    expect(f.text).toMatch(/raise exception 'not authenticated'/);
    // same checks as engine_upsert_field_events (20260911000900)
    expect(f.text).toMatch(/if not public\.field_signal_key_allowed\(v_row->>'signal_key'\) then/);
    expect(f.text).toMatch(/if public\.field_label_is_sensitive\(v_row->>'label'\) then/);
    expect(f.text).toMatch(/on conflict \(user_id, signal_key, engine_application_id, kind\) do nothing/);
    // the row's owner is the caller, written first in the values list
    expect(f.text).toMatch(/\) values \(\s+v_uid,/);
    // bounded, and every refusal precedes the first write
    expect(f.text).toMatch(/jsonb_array_length\(p_rows\) > 500/);
    const firstWrite = f.text.indexOf("insert into public.user_field_events");
    for (const refusal of ["'not authenticated'", "'unknown user'", "'rows must be an array'", "'too many rows'"]) {
      const at = f.text.indexOf(refusal);
      expect(at, refusal).toBeGreaterThan(-1);
      expect(at, refusal).toBeLessThan(firstWrite);
    }
    expect(WRITES).toMatch(/revoke all on function public\.upsert_my_field_events\(jsonb\) from public;/);
    expect(WRITES).toMatch(/revoke all on function public\.upsert_my_field_events\(jsonb\) from anon;/);
    expect(WRITES).toMatch(/grant execute on function public\.upsert_my_field_events\(jsonb\) to authenticated;/);
    // user_field_events itself gains no client write
    expect(WRITES).not.toMatch(/grant[^;]*on public\.user_field_events/);
  });

  it("marks the hosted-engine objects obsolete with comments and nothing stronger", () => {
    const comments = [...WRITES.matchAll(/comment on (table|function) public\.(\w+)[^;]*? is\s+'([^;]*)';/g)];
    const named = comments.map((m) => `${m[1] ?? ""} ${m[2] ?? ""}`).sort();
    expect(named).toEqual(
      [
        "function complete_engine_job",
        "function handoff_task_cancel",
        "function handoff_task_request",
        "function handoff_task_user_done",
        "function lease_engine_jobs",
        "function reap_engine_job_leases",
        "function request_engine_job",
        "table engine_jobs",
        "table handoff_tasks",
        "table jobright_feed_samples",
      ].sort(),
    );
    for (const m of comments) {
      expect(m[3] ?? "", m[2]).toMatch(/^OBSOLETE for the desktop architecture \(2026-09-23\): /);
    }
    expect(WRITES).not.toMatch(/alter table public\.(engine_jobs|handoff_tasks|jobright_feed_samples)/);
    expect(WRITES).not.toMatch(/revoke[^;]*(lease_engine_jobs|complete_engine_job|reap_engine_job_leases|request_engine_job)/);
  });
});

describe("llm_proxy_metering — the proxy's ledger, not the client's (UNIT_CONFIRMED)", () => {
  it("llm_usage_daily and llm_application_usage carry the documented columns and keys", () => {
    const daily = /create table if not exists public\.llm_usage_daily \([\s\S]*?\n\);/.exec(METERING)?.[0] ?? "";
    for (const col of [
      "user_id uuid not null references auth.users (id) on delete cascade",
      "day date not null",
      "surface text not null",
      "calls integer not null",
      "input_tokens bigint not null",
      "output_tokens bigint not null",
      "cache_read_tokens bigint not null",
      "cache_write_tokens bigint not null",
      "est_microusd bigint not null",
      "primary key (user_id, day, surface)",
    ]) {
      expect(daily, col).toContain(col);
    }
    const perApp = /create table if not exists public\.llm_application_usage \([\s\S]*?\n\);/.exec(METERING)?.[0] ?? "";
    for (const col of [
      "user_id uuid not null references auth.users (id) on delete cascade",
      "engine_application_id text not null",
      "first_seen timestamptz not null",
      "last_seen timestamptz not null",
      "calls integer not null",
      "est_microusd bigint not null",
      "primary key (user_id, engine_application_id)",
    ]) {
      expect(perApp, col).toContain(col);
    }
  });

  it("a user may read their own ledger rows and write none", () => {
    for (const table of ["llm_usage_daily", "llm_application_usage"]) {
      expect(METERING).toContain(`alter table public.${table} enable row level security;`);
      expect(METERING).toContain(`revoke all on public.${table} from anon, authenticated;`);
      expect(METERING).toContain(`grant select on public.${table} to authenticated;`);
      const policies = [...METERING.matchAll(new RegExp(`create policy "[^"]+"\\s+on public\\.${table} for (\\w+)\\s+to authenticated\\s+using \\(user_id = auth\\.uid\\(\\)\\);`, "g"))];
      expect(policies.map((m) => m[1])).toEqual(["select"]);
    }
    expect(METERING).not.toMatch(/\bgrant\s[^;]*\b(insert|update|delete|all)\b[^;]*to[^;]*\b(authenticated|anon)\b/i);
    expect(METERING).not.toMatch(/for (insert|update|delete|all)\b/i);
  });

  it("llm_proxy_limits is one row of documented defaults, service role only", () => {
    const limits = /create table if not exists public\.llm_proxy_limits \([\s\S]*?\n\);/.exec(METERING)?.[0] ?? "";
    expect(limits).toMatch(/id boolean primary key default true check \(id\)/);
    // fail-closed: a fresh install has a global ceiling, and so does the
    // missing-row fallback inside proxy_admit
    expect(limits).toMatch(/global_daily_microusd bigint default 25000000/);
    expect(limits).toMatch(/per_user_daily_microusd bigint not null default 5000000/);
    expect(limits).toMatch(/per_user_daily_calls integer not null default 600/);
    expect(limits).toMatch(/per_application_calls integer not null default 60/);
    expect(limits).toMatch(/application_multiple integer not null default 4/);
    expect(METERING).toContain("alter table public.llm_proxy_limits enable row level security;");
    expect(METERING).toContain("revoke all on public.llm_proxy_limits from public;");
    expect(METERING).toContain("revoke all on public.llm_proxy_limits from anon, authenticated;");
    expect(METERING).toContain("grant select, insert, update on public.llm_proxy_limits to service_role;");
    expect(METERING).not.toMatch(/create policy "[^"]+"\s+on public\.llm_proxy_limits/);
    expect(METERING).toMatch(/insert into public\.llm_proxy_limits \(id\) values \(true\)\s+on conflict \(id\) do nothing;/);
  });

  it("proxy_admit and proxy_record_usage are executable by service_role and no client role", () => {
    const signatures: Record<string, string> = {
      proxy_admit: "uuid, text, text",
      proxy_record_usage: "uuid, text, text, text, bigint, bigint, bigint, bigint, bigint",
    };
    for (const [name, args] of Object.entries(signatures)) {
      const grants = [...METERING.matchAll(new RegExp(`grant execute on function public\\.${name}\\(([^)]*)\\) to ([^;]+);`, "g"))];
      expect(grants.length, name).toBe(1);
      expect(grants[0]?.[1], name).toBe(args);
      expect(grants[0]?.[2]?.trim(), name).toBe("service_role");
      expect(METERING).toContain(`revoke all on function public.${name}(${args}) from public;`);
      expect(METERING).toContain(`revoke all on function public.${name}(${args}) from anon, authenticated;`);
    }
    // nothing in the file hands any function to a client role
    expect(METERING).not.toMatch(/grant execute[^;]*to[^;]*\b(authenticated|anon|public)\b/);
    // and the desktop-writes file never mentions them at all
    expect(WRITES).not.toMatch(/proxy_admit|proxy_record_usage/);
  });

  it("proxy_admit returns {allow, reason, remaining} and refuses in the documented order", () => {
    const f = fn(METERING, "proxy_admit");
    expect(f.header).toMatch(/proxy_admit\(\s*p_user uuid, p_application text, p_surface text\s*\)/);
    expect(f.header).toMatch(/returns jsonb/);
    let last = -1;
    for (const reason of REFUSALS) {
      const marker = `'allow', false, 'reason', '${reason}'`;
      const at = f.text.indexOf(marker);
      expect(at, `${reason} is not refused`).toBeGreaterThan(-1);
      expect(at, `${reason} is out of order`).toBeGreaterThan(last);
      // each reason is refused in exactly one place
      expect(f.text.indexOf(marker, at + 1), `${reason} refused twice`).toBe(-1);
      last = at;
    }
    // exactly the documented refusals, no undocumented eighth
    const reasons = [...f.text.matchAll(/'reason', '([a-z_]+)'/g)].map((m) => m[1]);
    expect(reasons).toEqual([...REFUSALS]);
    const allowAt = f.text.indexOf("'allow', true, 'reason', null, 'remaining', v_remaining");
    expect(allowAt).toBeGreaterThan(last);
    // read-only: admission never writes
    expect(f.text).not.toMatch(/\b(insert into|update public\.|perform )/);
  });

  it("proxy_admit reads each rule from its real source", () => {
    const f = fn(METERING, "proxy_admit");
    expect(f.text).toMatch(/if not exists \(select 1 from public\.app_users where id = p_user\) then/);
    expect(f.text).toMatch(/from public\.user_quota_status q\s+where q\.user_id = p_user;/);
    expect(f.text).toMatch(/if v_remaining <= 0 then/);
    expect(f.text).toMatch(/if v_apps > v_limits\.application_multiple \* v_allowance then/);
    expect(f.text).toMatch(/if v_app_calls >= v_limits\.per_application_calls then/);
    expect(f.text).toMatch(/if v_day_calls >= v_limits\.per_user_daily_calls then/);
    expect(f.text).toMatch(/if v_day_spend >= v_limits\.per_user_daily_microusd then/);
    expect(f.text).toMatch(/if v_global_spend >= v_limits\.global_daily_microusd then/);
    // an empty application id skips both per-application rules, and only those
    const guard = f.text.indexOf("if v_app is not null then");
    const guardEnd = f.text.indexOf("\n  end if;", f.text.indexOf("'application_calls'"));
    expect(guard).toBeGreaterThan(f.text.indexOf("'quota_exhausted'"));
    expect(guard).toBeLessThan(f.text.indexOf("'application_spread'"));
    expect(guardEnd).toBeGreaterThan(f.text.indexOf("'application_calls'"));
    expect(guardEnd).toBeLessThan(f.text.indexOf("'daily_calls'"));
    expect(f.text).toMatch(/v_app text := nullif\(trim\(coalesce\(p_application, ''\)\), ''\);/);
  });

  it("proxy_record_usage adds to both ledgers and never loses a record to the referral check", () => {
    const f = fn(METERING, "proxy_record_usage");
    expect(f.header).toMatch(/returns void/);
    expect(f.text).toMatch(/insert into public\.llm_usage_daily \(/);
    expect(f.text).toMatch(/on conflict \(user_id, day, surface\) do update/);
    expect(f.text).toMatch(/set calls = public\.llm_usage_daily\.calls \+ 1/);
    expect(f.text).toMatch(/insert into public\.llm_application_usage \(/);
    expect(f.text).toMatch(/on conflict \(user_id, engine_application_id\) do update/);
    expect(f.text).toMatch(/set calls = public\.llm_application_usage\.calls \+ 1/);
    expect(f.text).toMatch(/exception when others then/);
    const refusal = f.text.indexOf("raise exception 'unknown user'");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(f.text.indexOf("insert into public.llm_usage_daily"));
  });

  it("my_llm_usage is an own-rows security_invoker view", () => {
    const view = /create or replace view public\.my_llm_usage[\s\S]*?;/.exec(METERING)?.[0] ?? "";
    expect(view).toContain("security_invoker = true");
    expect(view).toMatch(/from public\.llm_usage_daily d\s+where d\.user_id = auth\.uid\(\);/);
    expect(view).not.toMatch(/user_id,/);
    expect(METERING).toContain("grant select on public.my_llm_usage to authenticated;");
    expect(METERING).toContain("revoke all on public.my_llm_usage from anon;");
  });

  it("referral activation counts proxy-observed applications, not client-written mirror rows", () => {
    const f = fn(METERING, "grant_referral_bonus_if_activated");
    expect(f.header).toMatch(/grant_referral_bonus_if_activated\(p_invitee uuid\)\s+returns json\s/);
    expect(f.text).toMatch(/v_min_calls constant integer := 3;/);
    expect(f.text).toMatch(
      /from public\.llm_application_usage\s+where user_id = p_invitee and calls >= v_min_calls;/,
    );
    expect(f.text).not.toMatch(/application_status_mirror/);
    expect(f.text).not.toMatch(/COMPLETED/);
    // everything else about the grant is what 20260902000400 shipped
    expect(f.text).toMatch(/if v_completed < v_threshold then/);
    expect(f.text).toMatch(/v_inviter is null or v_inviter = p_invitee/);
    expect(f.text).toMatch(/least\(v_per, v_cap - v_current\)/);
    expect(f.text).toMatch(/on conflict \(invitee_user_id\) do nothing/);
    expect(f.text).toMatch(/pg_advisory_xact_lock/);
    expect(METERING).toContain(
      "revoke all on function public.grant_referral_bonus_if_activated(uuid) from anon, authenticated;",
    );
    // the trigger is left alone, and the file says why the re-key exists
    expect(METERING).not.toMatch(/create (or replace )?trigger/);
    expect(METERING_RAW).toMatch(/colluding pair/);
    expect(METERING_RAW).toMatch(/only the proxy's service role can call/);
  });
});

describe("supabase/README.md — the two files are listed as applied (UNIT_CONFIRMED)", () => {
  const readme = fs
    .readFileSync(path.join(ROOT, "supabase", "README.md"), "utf8")
    .replace(/\r\n/g, "\n");

  it("names both files under migrations, says when they were applied, and keeps the rule that they go together", () => {
    const at = readme.indexOf("## Desktop architecture (applied 2026-09-28)");
    expect(at).toBeGreaterThan(-1);
    // this section only: the one after it is about files that are NOT applied
    const section = readme.slice(at, readme.indexOf("## Proposals", at));
    expect(section.length).toBeGreaterThan(500);
    expect(section).toContain(`migrations/${WRITES_FILE}`);
    expect(section).toContain(`migrations/${METERING_FILE}`);
    expect(section).not.toMatch(/UNAPPLIED/);
    expect(section).toMatch(/never the first one alone/);
    expect(section).toContain("desktop_user_writes_and_llm_proxy_metering");
    expect(section).toContain("npm run cloud:schema -- verify");
    // the seeded ceiling is what the SQL seeds, not what an earlier draft said
    expect(section).toContain("25000000");
    expect(section).not.toMatch(/seeded null/);
  });
});
