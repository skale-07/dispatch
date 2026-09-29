import type { Db } from "../storage/db/client.js";
import { chunkRows, toEngineStatusRow, toStatusMirrorRows, type EngineApplicationRow } from "./syncMapping.js";

/**
 * The desktop app's mirror: a person's own application statuses, written
 * to the cloud with that person's own session (plan
 * valiant-orbiting-torvalds, B5).
 *
 * How this differs from the operator's sync (syncSupabase.ts), which is
 * untouched:
 *
 *   - The only credential is the signed-in user's token. No service-role
 *     key exists on a user's machine. The database decides what may be
 *     written: own rows, insert and update only, never delete
 *     (supabase/migrations/20260924000100_desktop_user_writes.sql).
 *   - Every row is stamped with the id of the person signed in, by this
 *     module. A caller cannot name another account.
 *   - Two tables, named here and nowhere else. The client refuses any
 *     other before a request is made.
 *   - What crosses is what the mappers in syncMapping.ts construct:
 *     company, role, state, route, ATS, dates; and a heartbeat. Never an
 *     answer, a profile field, anything about a draft or a contact, a
 *     screenshot or a credential.
 *
 * NOT SENT, on purpose (review, 2026-09-29): outreach drafts. A draft's
 * subject is generated text that can carry the person's name or school,
 * and a contact's name is a third party's. Neither is "a status", and
 * nothing reads them yet. src/cloud/outreachDrafts.ts keeps the mapper;
 * sending it is a decision for the operator, with the settings text
 * saying so.
 *
 * Off unless the caller says `enabled` — in the desktop app that is the
 * person's own setting, off by default. Bounded: one pass, fixed batch
 * size, no retry. Nothing here logs, and no error carries a token or a
 * row.
 */

export const USER_SYNC_BATCH_SIZE = 200;
/** A person's whole history, not a firehose. Newer rows win when there are more. */
export const USER_SYNC_MAX_ROWS = 5000;
const HTTP_TIMEOUT_MS = 20_000;

/** Table → the columns that identify a row. Nothing else may be written. */
export const USER_SYNC_TABLES = {
  application_status_mirror: "user_id,engine_application_id",
  engine_status: "user_id",
} as const;
export type UserSyncTable = keyof typeof USER_SYNC_TABLES;

export class UserSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserSyncError";
  }
}

export type OwnWriteClient = {
  /** Insert-or-update rows of one table, as the signed-in user. */
  upsert: (table: UserSyncTable, rows: ReadonlyArray<Record<string, unknown>>) => Promise<void>;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function ownWriteClient(options: {
  supabaseUrl: string;
  anonKey: string;
  /** Asked for on every request. May refuse (UserSyncError) — e.g. the account changed mid-pass. */
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): OwnWriteClient {
  const base = options.supabaseUrl.replace(/\/+$/, "");
  if (!/^https:\/\//.test(base)) throw new UserSyncError("the service URL must be https");
  if (options.anonKey.trim() === "") throw new UserSyncError("the service's public key is missing");
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async upsert(table, rows) {
      if (!Object.prototype.hasOwnProperty.call(USER_SYNC_TABLES, table)) {
        throw new UserSyncError("not a table the mirror may write");
      }
      if (rows.length === 0) return;
      if (rows.length > USER_SYNC_BATCH_SIZE) throw new UserSyncError("a batch is larger than the mirror sends");
      const url = new URL(`${base}/rest/v1/${table}`);
      url.searchParams.set("on_conflict", USER_SYNC_TABLES[table]);
      let token: string;
      try {
        token = await options.getAccessToken();
      } catch (err) {
        // Its own refusals are fixed sentences; anything else is not repeated.
        throw err instanceof UserSyncError ? err : new UserSyncError("the session could not be read");
      }
      let status: number;
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            apikey: options.anonKey,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            // Nothing is read back, and an existing row is updated, never duplicated.
            prefer: "resolution=merge-duplicates,return=minimal",
          },
          body: JSON.stringify(rows),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        status = res.status;
      } catch {
        // The cause can name a host or carry a header. It is not repeated.
        throw new UserSyncError(`${table}: the service could not be reached`);
      }
      // The body of a refusal is not read: it can quote the row that was sent.
      if (status < 200 || status >= 300) throw new UserSyncError(`${table}: the service answered ${status}`);
    },
  };
}

/**
 * One row per application, newest first, bounded. With `since`, only the
 * ones that changed after it. Nothing here is candidate data.
 */
export function selectOwnApplicationRows(db: Db, options: { since?: string | null; limit?: number } = {}): EngineApplicationRow[] {
  const limit = Math.max(1, Math.min(options.limit ?? USER_SYNC_MAX_ROWS, USER_SYNC_MAX_ROWS));
  const since = options.since ?? null;
  return db
    .prepare(
      `SELECT a.id, a.state, a.route, a.created_at, a.updated_at,
              j.company, j.role, j.source_ats
       FROM applications a JOIN jobs j ON j.id = a.job_id
       WHERE (? IS NULL OR a.updated_at > ?)
       ORDER BY a.updated_at DESC
       LIMIT ?`,
    )
    .all(since, since, limit) as EngineApplicationRow[];
}

export type UserSyncReport = {
  ok: boolean;
  /** Why nothing was sent, or what stopped it. Never a row, never a token. */
  problem: string | null;
  applications: { attempted: number; written: number };
  /** There were more rows than one pass sends; the oldest were left out. */
  truncated: boolean;
  heartbeat: boolean;
  duration_ms: number;
};

/**
 * One pass. Statuses, then the heartbeat — which is written even when the
 * push failed, carrying the failure, so the web app never shows a healthy
 * engine over a stale list.
 */
export async function mirrorOwnStatus(options: {
  /** The person's own setting. False ⇒ nothing is read and nothing is sent. */
  enabled: boolean;
  db: Db;
  /** Who is signed in, as the identity service answered — not as a page claimed. */
  userId: string;
  client: OwnWriteClient;
  engineVersion: string | null;
  /** What the web app should show the engine doing. Default: idle. */
  engineState?: "running" | "idle";
  /** Send only what changed after this moment (the last pass that sent everything). */
  since?: string | null;
  now?: () => Date;
}): Promise<UserSyncReport> {
  const started = Date.now();
  const now = options.now ?? (() => new Date());
  const report: UserSyncReport = {
    ok: false,
    problem: null,
    applications: { attempted: 0, written: 0 },
    truncated: false,
    heartbeat: false,
    duration_ms: 0,
  };
  const done = (problem: string | null): UserSyncReport => {
    report.problem = problem;
    report.ok = problem === null;
    report.duration_ms = Date.now() - started;
    return report;
  };

  if (!options.enabled) return done("sharing your applications with the web app is off in Settings");
  const userId = options.userId.trim().toLowerCase();
  if (!UUID_RE.test(userId)) return done("nobody is signed in");
  const since = options.since ?? null;
  if (since !== null && Number.isNaN(Date.parse(since))) return done("the time of the last pass is not a time — nothing was sent");

  const rows = selectOwnApplicationRows(options.db, { since });
  report.truncated = rows.length >= USER_SYNC_MAX_ROWS;
  const statuses = toStatusMirrorRows(rows, userId, now());
  report.applications.attempted = statuses.length;

  let problem: string | null = null;
  try {
    for (const batch of chunkRows(statuses, USER_SYNC_BATCH_SIZE)) {
      await options.client.upsert("application_status_mirror", batch);
      report.applications.written += batch.length;
    }
  } catch (err) {
    problem = err instanceof UserSyncError ? err.message : "the mirror stopped unexpectedly";
  }

  try {
    await options.client.upsert("engine_status", [
      toEngineStatusRow({
        userId,
        now: now(),
        engineVersion: options.engineVersion,
        attempted: statuses.length,
        upserted: report.applications.written,
        durationMs: Date.now() - started,
        error: problem,
        state: options.engineState ?? "idle",
      }),
    ]);
    report.heartbeat = true;
  } catch (err) {
    const beat = err instanceof UserSyncError ? err.message : "the heartbeat stopped unexpectedly";
    problem = problem ? `${problem}; ${beat}` : beat;
  }
  return done(problem);
}
