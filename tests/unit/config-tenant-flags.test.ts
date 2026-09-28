import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import {
  assertSyncConfigured,
  runReceiptsPush,
  runSupabaseSync,
} from "../../src/cloud/syncSupabase.js";
import { closeDatabase, migrate, openDatabase } from "../../src/storage/db/client.js";

/**
 * The sync entry points take an explicit user id. (The tenancy flags
 * this file was named for were removed with the hosted engine,
 * 2026-09-28; see hosted-engine-removed.test.ts.) UNIT_CONFIRMED.
 */

/** A minimal env: every flag at its fail-closed default. */
const BASE: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  DATABASE_PATH: "data/test.sqlite",
};

describe("sync takes an explicit user id (UNIT_CONFIRMED)", () => {
  const enabled: NodeJS.ProcessEnv = {
    ...BASE,
    SUPABASE_SYNC_ENABLED: "true",
    SUPABASE_URL: "https://x.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "k",
  };

  it("assertSyncConfigured: the operator's SUPABASE_SYNC_USER_ID is required only when no user id is passed", () => {
    const config = loadConfig(enabled);
    expect(() => assertSyncConfigured(config)).toThrow(/SUPABASE_SYNC_USER_ID/);
    expect(assertSyncConfigured(config, { userId: "tenant-1" })).toEqual({
      url: "https://x.supabase.co",
      serviceRoleKey: "k",
      userId: "tenant-1",
    });
    // An explicit id wins over the operator's own.
    const withOp = loadConfig({ ...enabled, SUPABASE_SYNC_USER_ID: "operator" });
    expect(assertSyncConfigured(withOp).userId).toBe("operator");
    expect(assertSyncConfigured(withOp, { userId: "tenant-1" }).userId).toBe("tenant-1");
    // The flag still gates everything.
    expect(() => assertSyncConfigured(loadConfig(BASE), { userId: "tenant-1" })).toThrow(/SUPABASE_SYNC_ENABLED/);
  });

  it("runSupabaseSync / runReceiptsPush stamp every row with the passed user id and never the operator's", async () => {
    const db = openDatabase(":memory:");
    migrate(db);
    try {
      const calls: Array<{ table: string; rows: Array<Record<string, unknown>> }> = [];
      const fakeClient = {
        from(table: string) {
          return {
            upsert: async (rows: Record<string, unknown> | Array<Record<string, unknown>>) => {
              calls.push({ table, rows: Array.isArray(rows) ? rows : [rows] });
              return { error: null };
            },
          };
        },
        storage: { from: () => ({ upload: async () => ({ error: null }) }) },
      };
      const config = loadConfig({ ...enabled, SUPABASE_SYNC_USER_ID: "operator" });
      const status = await runSupabaseSync({
        db,
        userId: "tenant-1",
        config,
        client: fakeClient as never,
      });
      expect(status.heartbeat).toBe(true);
      const heartbeat = calls.find((c) => c.table === "engine_status");
      expect(heartbeat?.rows[0]?.["user_id"]).toBe("tenant-1");
      expect(calls.every((c) => c.rows.every((r) => r["user_id"] !== "operator"))).toBe(true);

      const receipts = await runReceiptsPush({ db, userId: "tenant-1", config, client: fakeClient as never });
      expect(receipts.candidates).toBe(0);
    } finally {
      closeDatabase(db);
    }
  });
});
