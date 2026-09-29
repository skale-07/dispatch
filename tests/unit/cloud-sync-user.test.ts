import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENGINE_STATUS_COLUMNS, MIRROR_COLUMNS } from "../../src/cloud/syncMapping.js";
import {
  mirrorOwnStatus,
  ownWriteClient,
  USER_SYNC_BATCH_SIZE,
  USER_SYNC_TABLES,
  UserSyncError,
  type OwnWriteClient,
  type UserSyncTable,
} from "../../src/cloud/syncUser.js";
import { upsertJobByFingerprint } from "../../src/jobs/repository.js";
import { createApplication } from "../../src/queue/stateMachine.js";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";

/**
 * The desktop app's mirror (plan B5): a person's own application
 * statuses, to their own account, with their own session. UNIT_CONFIRMED
 * — a temp database, a fake client, no network. Not yet run against the
 * live service.
 *
 * Pinned: nothing is read or sent while it is off; every row carries the
 * signed-in account and no other; only two tables can be written;
 * nothing about a draft or a contact is sent at all; what
 * crosses is the mappers' columns and nothing of the candidate's; the
 * heartbeat tells the truth about a failed push; and no error carries a
 * token or a row.
 */
const UID = "11111111-2222-4333-8444-555555555555";
const ROOT = path.resolve(__dirname, "..", "..");

type Write = { table: UserSyncTable; rows: Array<Record<string, unknown>> };
function fakeClient(fail?: (table: UserSyncTable, call: number) => string | null) {
  const writes: Write[] = [];
  let call = 0;
  const client: OwnWriteClient = {
    upsert: async (table, rows) => {
      call += 1;
      const problem = fail?.(table, call) ?? null;
      if (problem) throw new UserSyncError(problem);
      writes.push({ table, rows: rows.map((r) => ({ ...r })) });
    },
  };
  return { client, writes };
}

describe("mirroring your own statuses", () => {
  let dir: string;
  let db: Db;
  let appId: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-mirror-"));
    db = openDatabase(path.join(dir, "app.sqlite"));
    migrate(db);
    const job = upsertJobByFingerprint(db, { company: "Acme", role: "SWE Intern", applicationUrl: "https://jobs.lever.co/acme/1" });
    appId = createApplication(db, { jobId: job.id, state: "COMPLETED" }).id;
    const other = upsertJobByFingerprint(db, { company: "Globex", role: "Data Intern", applicationUrl: "https://boards.greenhouse.io/globex/2" });
    createApplication(db, { jobId: other.id, state: "QUEUED" });
    db.prepare(`INSERT INTO contacts (id, application_id, name, email, created_at) VALUES ('c1', ?, 'Paola M', 'p@acme.com', '2026-09-14T00:00:00Z')`).run(appId);
    db.prepare(
      `INSERT INTO gmail_drafts (id, application_id, contact_id, recipient_email, subject, status, verified, created_at, metadata_json) VALUES ('g1', ?, 'c1', 'p@acme.com', 'Quick question', 'DRAFTED', 1, '2026-09-14T00:01:00Z', '{"gmail_draft_id":"r-77","body":"Zzbody-marker"}')`,
    ).run(appId);
  });
  afterEach(() => {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (over: Partial<Parameters<typeof mirrorOwnStatus>[0]> = {}, client = fakeClient().client) =>
    mirrorOwnStatus({ enabled: true, db, userId: UID, client, engineVersion: "0.1.0", now: () => new Date("2026-09-29T12:00:00Z"), ...over });

  it("off ⇒ nothing is read and nothing is sent", async () => {
    const { client, writes } = fakeClient();
    closeDatabase(db); // a read would throw
    const report = await mirrorOwnStatus({ enabled: false, db, userId: UID, client, engineVersion: null });
    db = openDatabase(path.join(dir, "app.sqlite"));
    expect(report).toMatchObject({ ok: false, heartbeat: false, applications: { attempted: 0, written: 0 } });
    expect(report.problem).toMatch(/off in Settings/);
    expect(writes).toEqual([]);
  });

  it("nobody signed in ⇒ nothing is sent", async () => {
    for (const userId of ["", "me", "../x", `${UID} or 1=1`]) {
      const { client, writes } = fakeClient();
      const report = await run({ userId }, client);
      expect(report.problem, userId).toBe("nobody is signed in");
      expect(writes).toEqual([]);
    }
  });

  it("sends statuses, then the heartbeat — every row stamped with the signed-in account", async () => {
    const { client, writes } = fakeClient();
    const report = await run({ userId: UID.toUpperCase(), engineState: "running" }, client);
    expect(report).toMatchObject({
      ok: true,
      problem: null,
      heartbeat: true,
      truncated: false,
      applications: { attempted: 2, written: 2 },
    });
    expect(writes.map((w) => w.table)).toEqual(["application_status_mirror", "engine_status"]);
    for (const w of writes) for (const row of w.rows) expect(row["user_id"]).toBe(UID);
    expect(writes[1]?.rows[0]).toMatchObject({ state: "running", last_error: null, last_sync_attempted: 2, last_sync_upserted: 2, engine_version: "0.1.0" });
    expect((await run({}, client)).ok).toBe(true);
    expect(writes[3]?.rows[0]).toMatchObject({ state: "idle" });
  });

  it("what crosses is the mappers' columns — nothing of the candidate's, and nothing about a draft or a contact", async () => {
    const { client, writes } = fakeClient();
    await run({}, client);
    const [statuses, beat] = writes;
    expect(statuses?.rows.map((r) => r["engine_application_id"])).toContain(appId);
    for (const row of statuses?.rows ?? []) expect(Object.keys(row).sort()).toEqual([...MIRROR_COLUMNS].sort());
    for (const row of beat?.rows ?? []) expect(Object.keys(row).sort()).toEqual([...ENGINE_STATUS_COLUMNS].sort());
    const sent = JSON.stringify(writes);
    // the draft in this database: its subject, its contact, its id, its text, its recipient
    for (const gone of ["Quick question", "Paola", "r-77", "Zzbody-marker", "p@acme.com"]) expect(sent, gone).not.toContain(gone);
    expect(sent).not.toMatch(/https:\/\/jobs\.lever\.co|greenhouse\.io/);
    expect(writes.map((w) => w.table)).not.toContain("outreach_drafts");
  });

  it("after a pass that sent everything, only what changed since is sent", async () => {
    const stamp = (id: string, at: string): void => {
      db.prepare(`UPDATE applications SET updated_at = ? WHERE id = ?`).run(at, id);
    };
    const all = db.prepare(`SELECT id FROM applications`).all() as Array<{ id: string }>;
    for (const row of all) stamp(row.id, "2026-09-29T10:00:00.000Z");
    stamp(appId, "2026-09-29T11:30:00.000Z");

    const { client, writes } = fakeClient();
    const report = await run({ since: "2026-09-29T11:00:00.000Z" }, client);
    expect(report.applications).toEqual({ attempted: 1, written: 1 });
    expect(writes[0]?.rows.map((r) => r["engine_application_id"])).toEqual([appId]);

    // nothing changed: no status request at all, and the heartbeat still goes
    const quiet = fakeClient();
    const none = await run({ since: "2026-09-29T11:30:00.000Z" }, quiet.client);
    expect(none).toMatchObject({ ok: true, heartbeat: true, applications: { attempted: 0, written: 0 } });
    expect(quiet.writes.map((w) => w.table)).toEqual(["engine_status"]);

    // no `since` is the first pass: everything
    expect((await run({ since: null })).applications.attempted).toBe(2);
  });

  it("a `since` that is not a time sends nothing rather than guessing", async () => {
    for (const since of ["yesterday", "", "1 OR 1=1"]) {
      const { client, writes } = fakeClient();
      const report = await run({ since }, client);
      expect(report.problem, since).toMatch(/not a time/);
      expect(writes).toEqual([]);
    }
  });

  it("the columns it sends are exactly the ones the database lets a user write", () => {
    const sql = fs.readFileSync(path.join(ROOT, "supabase", "migrations", "20260924000100_desktop_user_writes.sql"), "utf8").replace(/\r\n/g, "\n");
    const granted = (table: string): string[] => {
      const m = new RegExp(`grant insert \\(([^)]*)\\), update \\(([^)]*)\\) on public\\.${table} to authenticated;`).exec(sql);
      expect(m, table).not.toBeNull();
      const list = (s: string): string[] => s.split(",").map((c) => c.trim()).filter(Boolean).sort();
      expect(list(m?.[1] ?? "")).toEqual(list(m?.[2] ?? ""));
      return list(m?.[1] ?? "");
    };
    expect(granted("application_status_mirror")).toEqual([...MIRROR_COLUMNS].sort());
    expect(granted("engine_status")).toEqual([...ENGINE_STATUS_COLUMNS].sort());
    // and nothing lets a user delete
    expect(sql).not.toMatch(/grant[^;]*\bdelete\b[^;]*to authenticated/i);
    expect(sql).not.toMatch(/for delete/i);
  });

  it("a failed push still writes the heartbeat, and the heartbeat says what failed", async () => {
    const { client, writes } = fakeClient((table) => (table === "application_status_mirror" ? "application_status_mirror: the service answered 403" : null));
    const report = await run({}, client);
    expect(report.ok).toBe(false);
    expect(report.problem).toBe("application_status_mirror: the service answered 403");
    expect(report.applications).toEqual({ attempted: 2, written: 0 });
    // what failed is not retried, and what follows it is not attempted
    expect(writes.map((w) => w.table)).toEqual(["engine_status"]);
    expect(writes[0]?.rows[0]).toMatchObject({ last_error: "application_status_mirror: the service answered 403", last_sync_upserted: 0 });
    expect(report.heartbeat).toBe(true);
  });

  it("a failed heartbeat is a failure, named beside whatever came before it", async () => {
    const only = fakeClient((table) => (table === "engine_status" ? "engine_status: the service answered 500" : null));
    expect(await run({}, only.client)).toMatchObject({ ok: false, heartbeat: false, problem: "engine_status: the service answered 500" });
    const both = fakeClient((table) => `${table}: the service answered 500`);
    const report = await run({}, both.client);
    expect(report.problem).toBe("application_status_mirror: the service answered 500; engine_status: the service answered 500");
  });

  it("an unexpected error becomes one fixed sentence", async () => {
    const client: OwnWriteClient = {
      upsert: async () => {
        throw new TypeError("fetch failed: Bearer eyJhbGciOi.secret at https://project.example.test");
      },
    };
    const report = await run({}, client);
    expect(report.problem).toBe("the mirror stopped unexpectedly; the heartbeat stopped unexpectedly");
    expect(JSON.stringify(report)).not.toMatch(/eyJ|example\.test|Bearer/);
  });

  it("sends in batches of a fixed size", async () => {
    for (let i = 0; i < USER_SYNC_BATCH_SIZE + 5; i++) {
      const job = upsertJobByFingerprint(db, { company: `Co ${i}`, role: "Intern", applicationUrl: `https://jobs.lever.co/co/${i}` });
      createApplication(db, { jobId: job.id, state: "QUEUED" });
    }
    const { client, writes } = fakeClient();
    const report = await run({}, client);
    const sizes = writes.filter((w) => w.table === "application_status_mirror").map((w) => w.rows.length);
    expect(sizes).toEqual([USER_SYNC_BATCH_SIZE, 7]);
    expect(report.applications).toEqual({ attempted: USER_SYNC_BATCH_SIZE + 7, written: USER_SYNC_BATCH_SIZE + 7 });
  });
});

describe("the client can only write two tables, as the signed-in user", () => {
  type Call = { url: string; method: string; headers: Headers; body: string };
  const recorder = (answer: () => Response) => {
    const calls: Call[] = [];
    const fetchImpl = (async (input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }) => {
      calls.push({ url: String(input), method: init?.method ?? "GET", headers: new Headers((init?.headers ?? {}) as Record<string, string>), body: String(init?.body ?? "") });
      return answer();
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };
  const make = (fetchImpl: typeof fetch, token: () => Promise<string> = async () => "own-token") =>
    ownWriteClient({ supabaseUrl: "https://project.example.test/", anonKey: "publishable", getAccessToken: token, fetchImpl });

  it("names exactly two tables and their keys", () => {
    expect(USER_SYNC_TABLES).toEqual({
      application_status_mirror: "user_id,engine_application_id",
      engine_status: "user_id",
    });
  });

  it("a refusal to hand over the token stops the request, in the refusal's own words or a fixed sentence", async () => {
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 201 }));
    const changed = make(fetchImpl, async () => {
      throw new UserSyncError("the account changed while sending");
    });
    await expect(changed.upsert("engine_status", [{ user_id: UID }])).rejects.toThrow(/^the account changed while sending$/);
    const broken = make(fetchImpl, async () => {
      throw new Error("keychain: eyJhbGciOi.secret");
    });
    await expect(broken.upsert("engine_status", [{ user_id: UID }])).rejects.toThrow(/^the session could not be read$/);
    expect(calls).toEqual([]);
  });

  it("an upsert is one POST that updates an existing row and reads nothing back", async () => {
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 201 }));
    let n = 0;
    const client = make(fetchImpl, async () => `token-${++n}`);
    await client.upsert("engine_status", [{ user_id: UID }]);
    await client.upsert("application_status_mirror", [{ user_id: UID, engine_application_id: "a" }]);
    expect(calls.map((c) => c.url)).toEqual([
      "https://project.example.test/rest/v1/engine_status?on_conflict=user_id",
      "https://project.example.test/rest/v1/application_status_mirror?on_conflict=user_id%2Cengine_application_id",
    ]);
    for (const c of calls) {
      expect(c.method).toBe("POST");
      expect(c.headers.get("apikey")).toBe("publishable");
      expect(c.headers.get("prefer")).toBe("resolution=merge-duplicates,return=minimal");
    }
    // the token is asked for on every request, so a pass that outlives one uses the next
    expect(calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("refuses any other table before a request is made — including ones a user may never write", async () => {
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 201 }));
    const client = make(fetchImpl);
    for (const table of ["outreach_drafts", "tenant_field_signals", "user_profiles", "invites", "app_users", "waitlist", "application_receipts", "constructor", "../engine_status", ""]) {
      await expect(client.upsert(table as UserSyncTable, [{ user_id: UID }]), table).rejects.toBeInstanceOf(UserSyncError);
    }
    expect(calls).toEqual([]);
  });

  it("sends nothing for no rows, and refuses a batch larger than it sends", async () => {
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 201 }));
    const client = make(fetchImpl);
    await client.upsert("engine_status", []);
    await expect(client.upsert("engine_status", Array.from({ length: USER_SYNC_BATCH_SIZE + 1 }, () => ({ user_id: UID })))).rejects.toThrow(/larger than the mirror sends/);
    expect(calls).toEqual([]);
  });

  it("a refusal reports the status and never the body, the row or the token", async () => {
    const leaky = JSON.stringify({ message: "new row violates row-level security", details: "Failing row contains (Zzrow-marker)" });
    for (const code of [400, 401, 403, 409, 500]) {
      const { fetchImpl } = recorder(() => new Response(leaky, { status: code }));
      let message = "";
      try {
        await make(fetchImpl).upsert("engine_status", [{ user_id: UID, last_error: "Zzrow-marker" }]);
      } catch (err) {
        expect(err).toBeInstanceOf(UserSyncError);
        message = (err as Error).message;
      }
      expect(message).toBe(`engine_status: the service answered ${code}`);
    }
    const offline = (async () => {
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND project.example.test (Bearer own-token)");
    }) as unknown as typeof fetch;
    await expect(make(offline).upsert("engine_status", [{ user_id: UID }])).rejects.toThrow(/^engine_status: the service could not be reached$/);
  });

  it("will not be built for anything but https, or without the public key", () => {
    const base = { anonKey: "k", getAccessToken: async () => "t" };
    for (const supabaseUrl of ["http://project.example.test", "project.example.test", "", "file:///x"]) {
      expect(() => ownWriteClient({ ...base, supabaseUrl }), supabaseUrl).toThrow(UserSyncError);
    }
    expect(() => ownWriteClient({ ...base, supabaseUrl: "https://project.example.test", anonKey: "  " })).toThrow(/public key/);
  });

  it("the module holds no other credential, deletes nothing, and never logs", () => {
    const source = fs.readFileSync(path.join(ROOT, "src", "cloud", "syncUser.ts"), "utf8");
    expect(source).not.toMatch(/SERVICE_ROLE_KEY|serviceRole|getConfig|process\.env/);
    expect([...source.matchAll(/method: "([A-Z]+)"/g)].map((m) => m[1])).toEqual(["POST"]);
    expect(source).not.toMatch(/console\.|logger\.|\.json\(\)|\.text\(\)/);
  });
});
