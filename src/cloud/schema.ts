import fs from "node:fs";
import path from "node:path";

/**
 * Cloud schema tooling (docs/roadmap/cloud-deploy.md): apply the SQL under
 * `supabase/migrations/` to the operator's Supabase project and READ BACK
 * what exists. The read-back is the validation evidence — a migration
 * "ran" means nothing until the tables, views, RPC and buckets answer over
 * the project's own APIs (validation ladder: LIVE_MUTATION_CONFIRMED only
 * with this read-back).
 *
 * Two transports, both without extra dependencies:
 *   - probe:  PostgREST (`/rest/v1`) + Storage (`/storage/v1`) with the
 *             service-role key — read-only, no flag needed.
 *   - apply:  Supabase Management API `POST /v1/projects/{ref}/database/query`
 *             with a personal access token (SUPABASE_ACCESS_TOKEN). DDL is a
 *             cloud mutation ⇒ behind SUPABASE_SYNC_ENABLED like every other
 *             engine→cloud write. Applied versions are recorded in
 *             `supabase_migrations.schema_migrations` (the Supabase CLI's own
 *             ledger) so a later `supabase db push` sees them as done.
 *
 * Pure helpers (file listing, name parsing, result classification) carry
 * no network so unit tests cover them with no key or flag present.
 */

export const MANAGEMENT_API_BASE = "https://api.supabase.com";

/** Every object the migrations create — the read-back checklist. */
export const EXPECTED_TABLES = [
  "invites",
  "app_users",
  "waitlist",
  "application_status_mirror",
  "user_profiles",
  "application_receipts",
  "referral_bonuses",
  "engine_status",
  // onboarding data model (20260911000300-000700)
  "user_documents",
  "user_screener_answers",
  "user_personas",
  "user_integrations",
  // opt-in encrypted self-identification (20260911000500); RPC-only
  "user_sensitive_profiles",
  // engine queue (20260911000800)
  "engine_jobs",
  "handoff_tasks",
  "jobright_feed_samples",
  "outreach_drafts",
  "user_engine_controls",
  // field-surfacing intelligence (20260911000900); tenant rows service-role only
  "tenant_field_signals",
  "admin_field_pins",
  "user_field_events",
  "field_rules",
  "signal_targets",
  // per-user Gmail, drafts only (20260914000100); RPC-insert only, engine-read only
  "gmail_oauth_requests",
  // LLM proxy metering (20260924000200); ledgers are own-row read, limits are service-role only
  "llm_usage_daily",
  "llm_application_usage",
  "llm_proxy_limits",
] as const;
export const EXPECTED_VIEWS = [
  "user_quota_status",
  "my_applications",
  "my_referral_invites",
  "my_integrations",
  "my_engine_jobs",
  "my_handoff_tasks",
  "field_signals",
  // LLM proxy metering (20260924000200)
  "my_llm_usage",
] as const;
export const EXPECTED_RPCS = [
  "redeem_invite",
  "referral_settings",
  "mint_referral_invite",
  "grant_referral_bonus_if_activated",
  "ensure_member",
  "complete_my_onboarding",
  "screener_registry_keys",
  "dispatch_key_version",
  "set_my_integration",
  "engine_store_integration_secret",
  "engine_read_integration_secret",
  "engine_set_integration_status",
  "sensitive_profile_fields",
  "save_my_sensitive_profile",
  "get_my_sensitive_profile",
  "clear_my_sensitive_profile",
  "engine_read_sensitive_profile",
  // engine queue (20260911000800)
  "lease_engine_jobs",
  "complete_engine_job",
  "reap_engine_job_leases",
  "request_engine_job",
  "handoff_task_request",
  "handoff_task_user_done",
  "handoff_task_cancel",
  // field-surfacing intelligence (20260911000900)
  "canonical_field_keys",
  "field_label_is_sensitive",
  "field_signal_key_allowed",
  "engine_upsert_field_signals",
  "engine_upsert_field_events",
  "field_suggestion_inputs",
  // per-user Gmail (20260914000100)
  "submit_gmail_oauth_code",
  // desktop architecture (20260924000100, 20260924000200)
  "upsert_my_field_events",
  "proxy_admit",
  "proxy_record_usage",
] as const;
/**
 * Read-only probe arguments per RPC. Called with the service role
 * (auth.uid() is null) so the mutating ones refuse before touching a row:
 * redeem_invite/mint_referral_invite raise 'not authenticated' (400 ⇒
 * present); grant_referral_bonus_if_activated for a uuid with no rows
 * answers {granted:false}; referral_settings is immutable; ensure_member
 * (open signup, 20260911000100) raises 'not authenticated' with no args.
 * Onboarding RPCs (20260911000300-000700): complete_my_onboarding and
 * set_my_integration check auth first; the engine_* functions refuse an
 * empty secret / an unknown user BEFORE any write; the read returns null
 * for a uuid with no row.
 */
const NIL_UUID = "00000000-0000-4000-8000-000000000000";
export const RPC_PROBE_ARGS: Record<(typeof EXPECTED_RPCS)[number], Record<string, unknown>> = {
  redeem_invite: { invite_code: "JRA-PROBE-ONLY" },
  referral_settings: {},
  mint_referral_invite: {},
  grant_referral_bonus_if_activated: { p_invitee: NIL_UUID },
  ensure_member: {},
  complete_my_onboarding: {},
  screener_registry_keys: {},
  dispatch_key_version: {},
  set_my_integration: { p_provider: "jobright", p_patch: {} },
  engine_store_integration_secret: { p_user: NIL_UUID, p_provider: "jobright", p_secret: "", p_meta: {} },
  engine_read_integration_secret: { p_user: NIL_UUID, p_provider: "jobright" },
  engine_set_integration_status: { p_user: NIL_UUID, p_provider: "jobright", p_status: "disconnected", p_meta: {} },
  // self-ID: the three user RPCs check auth first; the engine read answers null for a nil uuid.
  sensitive_profile_fields: {},
  save_my_sensitive_profile: { p_profile: {} },
  get_my_sensitive_profile: {},
  clear_my_sensitive_profile: {},
  engine_read_sensitive_profile: { p_user: NIL_UUID },
  // Engine queue (20260911000800): the two engine writers refuse first — an
  // empty lease owner, and a completion for a job id that does not exist.
  // The reaper is a genuine no-op when no lease has expired. The four user
  // RPCs check auth.uid() before anything else, and the probe has none.
  lease_engine_jobs: { p_owner: "", p_limit: 1, p_kinds: null, p_lease_s: 900 },
  complete_engine_job: { p_job: NIL_UUID, p_status: "succeeded", p_result: {}, p_retry_after_s: 300 },
  reap_engine_job_leases: {},
  request_engine_job: { p_kind: "feed_sample" },
  handoff_task_request: { p_kind: "jobright_connect", p_context: {} },
  handoff_task_user_done: { p_task: NIL_UUID },
  handoff_task_cancel: { p_task: NIL_UUID },
  // Field signals (20260911000900): the three vocabularies are immutable and
  // answer for any input; the two engine writers refuse an unknown user
  // before touching a row; the user read checks auth.uid() first.
  canonical_field_keys: {},
  field_label_is_sensitive: { p_label: "" },
  field_signal_key_allowed: { p_key: "" },
  engine_upsert_field_signals: { p_tenant: NIL_UUID, p_rows: [] },
  engine_upsert_field_events: { p_user: NIL_UUID, p_rows: [] },
  field_suggestion_inputs: {},
  // Per-user Gmail (20260914000100): checks auth.uid() before anything else.
  submit_gmail_oauth_code: { p_code: "", p_code_verifier: "", p_redirect_uri: "" },
  // desktop architecture: the user RPC checks auth first; proxy_admit only reads and answers
  // no_account for a nil uuid; proxy_record_usage refuses an unknown user BEFORE any write.
  upsert_my_field_events: { p_rows: [] },
  proxy_admit: { p_user: NIL_UUID, p_application: "", p_surface: "probe" },
  proxy_record_usage: {
    p_user: NIL_UUID,
    p_application: "",
    p_surface: "probe",
    p_model: "probe",
    p_input: 0,
    p_output: 0,
    p_cache_read: 0,
    p_cache_write: 0,
    p_est_microusd: 0,
  },
};
export const EXPECTED_BUCKETS = ["resumes", "receipts", "transcripts"] as const;

export type MigrationFile = {
  /** Leading digits of the filename, e.g. 20260901000100. */
  version: string;
  /** Remainder of the filename without extension, e.g. invites_users_waitlist. */
  name: string;
  path: string;
};

const MIGRATION_RE = /^(\d{14})_([A-Za-z0-9_]+)\.sql$/;

export function parseMigrationFilename(
  filename: string,
): { version: string; name: string } | null {
  const m = MIGRATION_RE.exec(filename);
  if (!m) return null;
  return { version: m[1]!, name: m[2]! };
}

/** `supabase/migrations/*.sql` in filename (= version) order. */
export function listMigrationFiles(dir: string): MigrationFile[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((f) => ({ file: f, parsed: parseMigrationFilename(f) }))
    .filter((x): x is { file: string; parsed: { version: string; name: string } } =>
      x.parsed !== null,
    )
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((x) => ({
      version: x.parsed.version,
      name: x.parsed.name,
      path: path.join(dir, x.file),
    }));
}

/** `https://<ref>.supabase.co` → `<ref>`; anything else ⇒ null. */
export function projectRefFromUrl(url: string): string | null {
  const m = /^https:\/\/([a-z0-9]{15,})\.supabase\.(?:co|in)\/?$/i.exec(url.trim());
  return m ? m[1]!.toLowerCase() : null;
}

export type ObjectPresence = "present" | "absent" | "error";

export type SchemaProbe = {
  tables: Record<string, ObjectPresence>;
  views: Record<string, ObjectPresence>;
  rpcs: Record<string, ObjectPresence>;
  buckets: Record<string, ObjectPresence>;
  /** Every expected object is present. */
  complete: boolean;
  /** Human-readable detail per errored object (never contains keys). */
  errors: Record<string, string>;
};

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; text(): Promise<string> }>;

/** PostgREST answers 404 + PGRST205 for an unknown relation, PGRST202 for an unknown function. */
export function classifyRestProbe(status: number, body: string): ObjectPresence {
  if (status >= 200 && status < 300) return "present";
  if (status === 404 && /PGRST20[25]/.test(body)) return "absent";
  // 400/401/403 mean the object exists but the call was refused (e.g. an
  // RPC raising "not authenticated"): the definition is there.
  if (status === 400 || status === 401 || status === 403) return "present";
  return "error";
}

/**
 * Deterministic read-back of the expected cloud schema over the project's
 * REST + Storage APIs. Read-only: `limit=0` selects, one RPC call with a
 * code that cannot exist, one bucket listing.
 */
export async function probeSchema(input: {
  url: string;
  serviceRoleKey: string;
  fetch?: FetchLike;
}): Promise<SchemaProbe> {
  const f: FetchLike = input.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const base = input.url.replace(/\/+$/, "");
  const headers = {
    apikey: input.serviceRoleKey,
    Authorization: `Bearer ${input.serviceRoleKey}`,
  };
  const probe: SchemaProbe = {
    tables: {},
    views: {},
    rpcs: {},
    buckets: {},
    complete: false,
    errors: {},
  };

  async function relation(name: string): Promise<ObjectPresence> {
    try {
      const r = await f(`${base}/rest/v1/${name}?select=*&limit=0`, { headers });
      const body = await r.text();
      const presence = classifyRestProbe(r.status, body);
      if (presence === "error") probe.errors[name] = `HTTP ${r.status}: ${body.slice(0, 200)}`;
      return presence;
    } catch (err) {
      probe.errors[name] = err instanceof Error ? err.message : String(err);
      return "error";
    }
  }

  for (const t of EXPECTED_TABLES) probe.tables[t] = await relation(t);
  for (const v of EXPECTED_VIEWS) probe.views[v] = await relation(v);

  for (const fn of EXPECTED_RPCS) {
    try {
      const r = await f(`${base}/rest/v1/rpc/${fn}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(RPC_PROBE_ARGS[fn]),
      });
      const body = await r.text();
      const presence = classifyRestProbe(r.status, body);
      if (presence === "error") probe.errors[fn] = `HTTP ${r.status}: ${body.slice(0, 200)}`;
      probe.rpcs[fn] = presence;
    } catch (err) {
      probe.errors[fn] = err instanceof Error ? err.message : String(err);
      probe.rpcs[fn] = "error";
    }
  }

  try {
    const r = await f(`${base}/storage/v1/bucket`, { headers });
    const body = await r.text();
    if (r.status >= 200 && r.status < 300) {
      const ids = new Set(
        (JSON.parse(body) as Array<{ id?: string; name?: string }>).map(
          (b) => b.id ?? b.name ?? "",
        ),
      );
      for (const b of EXPECTED_BUCKETS) probe.buckets[b] = ids.has(b) ? "present" : "absent";
    } else {
      for (const b of EXPECTED_BUCKETS) probe.buckets[b] = "error";
      probe.errors["storage"] = `HTTP ${r.status}: ${body.slice(0, 200)}`;
    }
  } catch (err) {
    for (const b of EXPECTED_BUCKETS) probe.buckets[b] = "error";
    probe.errors["storage"] = err instanceof Error ? err.message : String(err);
  }

  probe.complete = [
    ...Object.values(probe.tables),
    ...Object.values(probe.views),
    ...Object.values(probe.rpcs),
    ...Object.values(probe.buckets),
  ].every((p) => p === "present");
  return probe;
}

/** The Supabase CLI's migration ledger, created exactly as the CLI does. */
export const MIGRATIONS_LEDGER_SQL = [
  "create schema if not exists supabase_migrations;",
  "create table if not exists supabase_migrations.schema_migrations (",
  "  version text not null primary key,",
  "  statements text[],",
  "  name text",
  ");",
].join("\n");

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Migration body + its ledger row in ONE query so they land together. */
export function buildApplyQuery(m: MigrationFile, sql: string): string {
  return (
    `${sql}\n\n` +
    `insert into supabase_migrations.schema_migrations (version, name, statements)\n` +
    `values (${sqlString(m.version)}, ${sqlString(m.name)}, array[${sqlString(sql)}])\n` +
    `on conflict (version) do nothing;\n`
  );
}

export type ApplyResult = {
  project_ref: string;
  already_applied: string[];
  applied: string[];
  /** Version that failed (apply stops at the first failure) + Supabase's message. */
  failed: { version: string; message: string } | null;
};

/**
 * Run a SQL string through the Management API. Returns the JSON rows
 * (an array; empty for DDL). Throws with Supabase's message on non-2xx —
 * never with the token.
 */
export async function managementQuery(input: {
  projectRef: string;
  accessToken: string;
  query: string;
  fetch?: FetchLike;
}): Promise<unknown[]> {
  const f: FetchLike = input.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const r = await f(
    `${MANAGEMENT_API_BASE}/v1/projects/${input.projectRef}/database/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: input.query }),
    },
  );
  const body = await r.text();
  if (r.status < 200 || r.status >= 300) {
    let message = body.slice(0, 400);
    try {
      const parsed = JSON.parse(body) as { message?: string; error?: string };
      message = parsed.message ?? parsed.error ?? message;
    } catch {
      // keep raw text
    }
    throw new Error(`Management API HTTP ${r.status}: ${message}`);
  }
  if (body.trim() === "") return [];
  const parsed = JSON.parse(body) as unknown;
  return Array.isArray(parsed) ? parsed : [parsed];
}

/**
 * Apply every migration not yet in the ledger, in version order, stopping
 * at the first failure (a half-applied schema is reported, never hidden).
 */
export async function applyMigrations(input: {
  projectRef: string;
  accessToken: string;
  migrations: MigrationFile[];
  fetch?: FetchLike;
  readFile?: (p: string) => string;
}): Promise<ApplyResult> {
  const read = input.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const q = (query: string) =>
    managementQuery({
      projectRef: input.projectRef,
      accessToken: input.accessToken,
      query,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });

  await q(MIGRATIONS_LEDGER_SQL);
  const ledger = (await q(
    "select version from supabase_migrations.schema_migrations order by version;",
  )) as Array<{ version?: string }>;
  const done = new Set(ledger.map((r) => String(r.version ?? "")));

  const result: ApplyResult = {
    project_ref: input.projectRef,
    already_applied: [],
    applied: [],
    failed: null,
  };
  for (const m of input.migrations) {
    if (done.has(m.version)) {
      result.already_applied.push(m.version);
      continue;
    }
    try {
      await q(buildApplyQuery(m, read(m.path)));
      result.applied.push(m.version);
    } catch (err) {
      result.failed = {
        version: m.version,
        message: err instanceof Error ? err.message : String(err),
      };
      break;
    }
  }
  return result;
}
