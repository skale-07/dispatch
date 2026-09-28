import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { armSession, getArmStatus, hashArmToken } from "../../src/automation/armSession.js";
import { tryConsumeUnattendedSubmission } from "../../src/queue/automationRuns.js";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";
import { resetConfigCache } from "../../src/config/index.js";
import { GATED_FLAG_KEYS } from "../../src/console/flagCeiling.js";
import { findRoute } from "../../src/console/routes.js";
import { AlreadyRunningError, type RunManager, type RunRecord } from "../../src/console/runManager.js";
import {
  EngineSupervisor,
  SUPERVISOR_MAX_CONSECUTIVE_FAILURES,
  SupervisorRefusal,
  type SupervisorProfile,
} from "../../src/console/supervisor.js";
import { buildSupervisorRoutes } from "../../src/console/supervisorRoutes.js";
import { useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";

/**
 * The desktop app's own loop (UNIT_CONFIRMED; a temp SQLite, stand-in run
 * managers, an injected clock — no child process, no browser). What is
 * pinned: it starts only when asked and only when the user has turned on
 * what an unattended run needs; every cycle is one ordinary armed session
 * that is closed afterwards; it never arms over someone else's session;
 * and it stops at each of its bounds.
 */

type Started = { kind: string; params: Record<string, unknown>; optIns: { flags?: Record<string, boolean>; live_mode?: boolean }; context?: { unattended?: { maxSubmits: number } } };

/** A run manager whose runs end at once with a scripted result. */
function manager(script: (n: number, started: Started) => { status: RunRecord["status"]; error?: string; onRun?: () => void }) {
  const started: Started[] = [];
  const records = new Map<string, RunRecord>();
  let busy = false;
  const api = {
    started,
    cancelled: [] as string[],
    setBusy: (v: boolean) => (busy = v),
    get activeRun() {
      return busy ? ({ id: "run-someone-elses" } as RunRecord) : null;
    },
    start(input: Started) {
      if (busy) throw new AlreadyRunningError("run-someone-elses");
      started.push(input);
      const outcome = script(started.length, input);
      outcome.onRun?.();
      const id = `run-${started.length}`;
      const record = { id, kind: input.kind, status: outcome.status, error: outcome.error ?? null } as unknown as RunRecord;
      records.set(id, record);
      return record;
    },
    get: (id: string) => records.get(id),
    cancel(id: string) {
      api.cancelled.push(id);
      return true;
    },
  };
  return api as typeof api & RunManager;
}

const ALL_ON = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(GATED_FLAG_KEYS.map((k) => [k, "true"])),
  DRY_RUN: "false",
});

const PROFILE: SupervisorProfile = {
  hours: 1,
  max_submits: 3,
  apps_per_cycle: 1,
  discover_per_cycle: 1,
  interval_seconds: 60,
  app_deadline_seconds: 300,
  tail: true,
};

describe("the desktop app's own loop", () => {
  useIsolatedFillEnv("safe");
  let dbPath: string;
  let db: Db;
  let clock: number;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `jaa-sup-${randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = dbPath;
    resetConfigCache();
    db = openDatabase(dbPath);
    migrate(db);
    clock = Date.parse("2026-09-28T12:00:00Z");
  });
  afterEach(() => {
    closeDatabase(db);
    delete process.env.DATABASE_PATH;
    resetConfigCache();
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(p)) fs.unlinkSync(p);
  });

  /** Time moves only when the loop sleeps. */
  const sleep = async (ms: number): Promise<void> => {
    clock += ms;
    await Promise.resolve();
  };
  const now = (): Date => new Date(clock);
  /** A cycle that submits: spends from the arm row the way the worker does. */
  const submitting = (count = 1) => ({
    status: "succeeded" as const,
    onRun: () => {
      const arm = getArmStatus(db, now());
      for (let i = 0; i < count; i++) tryConsumeUnattendedSubmission(db, arm.arm_run_id!);
    },
  });
  const make = (runs: RunManager, tailRuns: RunManager, env: () => NodeJS.ProcessEnv = ALL_ON) =>
    new EngineSupervisor({ db, runs, tailRuns, env, sleep, now });
  const settle = async (s: EngineSupervisor): Promise<void> => {
    for (let i = 0; i < 5000 && ["running", "stopping"].includes(s.status().state); i++) await Promise.resolve();
  };

  it("does nothing until it is started", () => {
    const runs = manager(() => ({ status: "succeeded" }));
    const s = make(runs, manager(() => ({ status: "succeeded" })));
    expect(s.status()).toMatchObject({ state: "idle", cycles: 0, profile: null });
    expect(runs.started).toEqual([]);
    expect(getArmStatus(db).armed).toBe(false);
  });

  it("refuses to start when what an unattended run needs is off, and names it", () => {
    const runs = manager(() => ({ status: "succeeded" }));
    const tail = manager(() => ({ status: "succeeded" }));
    const cases: Array<[NodeJS.ProcessEnv, RegExp]> = [
      [{}, /AUTOMATION_ENABLED, NAVIGATION_ENABLED, FORM_FILL_ENABLED, SUBMIT_ENABLED, real applications/],
      [{ ...ALL_ON(), SUBMIT_ENABLED: "false" }, /^turn these on in Settings first: SUBMIT_ENABLED$/],
      [{ ...ALL_ON(), DRY_RUN: "true" }, /real applications \(practice mode is on\)/],
      [{ ...ALL_ON(), AUTOMATION_ENABLED: "false" }, /AUTOMATION_ENABLED/],
    ];
    for (const [env, message] of cases) {
      const s = make(runs, tail, () => env);
      expect(() => s.start(PROFILE)).toThrow(message);
      expect(s.status().state).toBe("idle");
    }
    expect(runs.started).toEqual([]);
    expect(getArmStatus(db).armed).toBe(false);
  });

  it("refuses a budget outside its bounds", () => {
    const s = make(manager(() => ({ status: "succeeded" })), manager(() => ({ status: "succeeded" })));
    for (const bad of [
      { ...PROFILE, hours: 13 },
      { ...PROFILE, hours: 0 },
      { ...PROFILE, max_submits: 51 },
      { ...PROFILE, max_submits: 0 },
      { ...PROFILE, max_submits: 2.5 },
      { ...PROFILE, apps_per_cycle: 6 },
      { ...PROFILE, interval_seconds: 1 },
      { hours: 1 },
      null,
      "forever",
    ]) {
      expect(() => s.start(bad), JSON.stringify(bad)).toThrow(SupervisorRefusal);
    }
    expect(s.status().state).toBe("idle");
  });

  it("each cycle is one armed session, sized to what is left, and closed afterwards", async () => {
    const armedDuring: Array<{ armed: boolean; max_submits: number; max_apps: number }> = [];
    const runs = manager(() => ({
      ...submitting(1),
      onRun: () => {
        const arm = getArmStatus(db, now());
        armedDuring.push({ armed: arm.armed, max_submits: arm.max_submits, max_apps: arm.max_apps });
        tryConsumeUnattendedSubmission(db, arm.arm_run_id!);
      },
    }));
    const tail = manager(() => ({ status: "succeeded" }));
    const s = make(runs, tail);
    s.start(PROFILE);
    await settle(s);

    expect(s.status()).toMatchObject({ state: "finished", reason: "the number of submits you set is used", submits_used: 3, cycles: 3 });
    expect(armedDuring).toEqual([
      { armed: true, max_submits: 1, max_apps: 1 },
      { armed: true, max_submits: 1, max_apps: 1 },
      { armed: true, max_submits: 1, max_apps: 1 },
    ]);
    expect(getArmStatus(db, now()).armed).toBe(false);

    // what the child is started with
    const first = runs.started[0]!;
    expect(first.kind).toBe("automation");
    expect(first.context).toEqual({ unattended: { maxSubmits: 1 } });
    expect(first.params).toMatchObject({ max_apps: 1, discover_max: 1, defer_gmail: true, app_deadline_seconds: 300, headed: true });
    expect(String(first.params["arm_run_id"])).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.optIns.live_mode).toBe(true);
    // the Gmail step ran after each submit, on the other manager
    expect(tail.started.map((t) => t.kind)).toEqual(["outreach_tail", "outreach_tail", "outreach_tail"]);
    expect(s.status().recent.map((c) => c.tail)).toEqual(["drafted", "drafted", "drafted"]);
  });

  it("opts in only to what the user turned on", async () => {
    const env = { ...ALL_ON(), ESSAY_AUTOFILL_ENABLED: "false", GMAIL_DRAFTS_ENABLED: "false", TRIAGE_ACT_ENABLED: "false" };
    const runs = manager(() => submitting(1));
    const tail = manager(() => ({ status: "succeeded" }));
    const s = make(runs, tail, () => env);
    s.start({ ...PROFILE, max_submits: 1 });
    await settle(s);
    const flags = runs.started[0]!.optIns.flags!;
    expect(flags["SUBMIT_ENABLED"]).toBe(true);
    expect(flags["ESSAY_AUTOFILL_ENABLED"]).toBe(false);
    expect(flags["TRIAGE_ACT_ENABLED"]).toBe(false);
    // outreach is off in Settings: the cycle does not defer to a step that cannot run, and none is started
    expect(runs.started[0]!.params["defer_gmail"]).toBe(false);
    expect(tail.started).toEqual([]);
    expect(s.status().last?.tail).toMatch(/outreach is off in Settings/);
  });

  it("no submit, no Gmail step", async () => {
    const runs = manager(() => ({ status: "succeeded" }));
    const tail = manager(() => ({ status: "succeeded" }));
    const s = make(runs, tail);
    s.start({ ...PROFILE, hours: 0.25, interval_seconds: 300 });
    await settle(s);
    expect(s.status()).toMatchObject({ state: "finished", reason: "the time you set is up", submits_used: 0 });
    expect(runs.started.length).toBeGreaterThan(1);
    expect(tail.started).toEqual([]);
  });

  it("never arms over a session someone else armed, and never starts over another run", async () => {
    armSession(db, { durationMinutes: 30, maxSubmits: 2, armedByTokenHash: hashArmToken("the user"), workerPid: process.pid }, now());
    const theirs = getArmStatus(db, now()).arm_run_id;
    const runs = manager(() => ({ status: "succeeded" }));
    const s = make(runs, manager(() => ({ status: "succeeded" })));
    s.start({ ...PROFILE, hours: 0.25, interval_seconds: 600 });
    await settle(s);
    expect(runs.started).toEqual([]);
    expect(s.status().recent.every((c) => c.result === "skipped" && /already armed/.test(c.detail))).toBe(true);
    // their session is untouched
    expect(getArmStatus(db, new Date("2026-09-28T12:01:00Z"))).toMatchObject({ armed: true, arm_run_id: theirs, max_submits: 2 });

    closeDatabase(db);
    db = openDatabase(dbPath);
    const busy = manager(() => ({ status: "succeeded" }));
    busy.setBusy(true);
    clock = Date.parse("2026-09-28T14:00:00Z");
    const s2 = make(busy, manager(() => ({ status: "succeeded" })));
    s2.start({ ...PROFILE, hours: 0.25, interval_seconds: 600 });
    await settle(s2);
    expect(busy.started).toEqual([]);
    expect(s2.status().recent.every((c) => /another run is active/.test(c.detail))).toBe(true);
    expect(getArmStatus(db, now()).armed).toBe(false);
  });

  it("pauses itself after five failed cycles in a row, and closes each session it opened", async () => {
    const runs = manager(() => ({ status: "failed", error: "CDP Chrome unreachable" }));
    const s = make(runs, manager(() => ({ status: "succeeded" })));
    s.start(PROFILE);
    for (let i = 0; i < 5000 && s.status().state === "running"; i++) await Promise.resolve();
    expect(s.status()).toMatchObject({ state: "paused", consecutive_failures: SUPERVISOR_MAX_CONSECUTIVE_FAILURES });
    expect(s.status().reason).toMatch(/5 cycles in a row failed/);
    expect(runs.started).toHaveLength(SUPERVISOR_MAX_CONSECUTIVE_FAILURES);
    expect(s.status().last?.detail).toBe("CDP Chrome unreachable");
    expect(getArmStatus(db, now()).armed).toBe(false);

    // resuming starts again from a clean count; the deadline still applies
    s.resume();
    expect(s.status()).toMatchObject({ state: "running", consecutive_failures: 0 });
    await s.stop();
  });

  it("a failure between two good cycles does not count towards the five", async () => {
    const runs = manager((n) => (n % 2 === 0 ? { status: "failed", error: "x" } : { status: "succeeded" }));
    const s = make(runs, manager(() => ({ status: "succeeded" })));
    s.start({ ...PROFILE, hours: 0.5, interval_seconds: 120 });
    await settle(s);
    expect(s.status().state).toBe("finished");
    expect(runs.started.length).toBeGreaterThan(8);
    expect(s.status().consecutive_failures).toBeLessThanOrEqual(1);
  });

  it("pausing finishes the cycle and starts no other; stopping cancels, disarms and ends", async () => {
    const runs = manager(() => ({ status: "succeeded" }));
    const s = make(runs, manager(() => ({ status: "succeeded" })));
    s.start(PROFILE);
    await Promise.resolve();
    s.pause();
    const after = runs.started.length;
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(runs.started.length).toBe(after);
    expect(s.status()).toMatchObject({ state: "paused", reason: "paused by you" });
    expect(() => s.start(PROFILE)).toThrow(/already running/);

    const status = await s.stop();
    expect(status).toMatchObject({ state: "finished", reason: "stopped by you" });
    expect(getArmStatus(db, now()).armed).toBe(false);
    // and it can be started again afterwards
    expect(() => s.start({ ...PROFILE, max_submits: 1 })).not.toThrow();
    await s.stop();
  });

  it("turning a needed switch off while it runs pauses it, with the reason", async () => {
    let env = ALL_ON();
    const runs = manager((n) => {
      if (n === 2) env = { ...env, SUBMIT_ENABLED: "false" };
      return { status: "succeeded" };
    });
    const s = make(runs, manager(() => ({ status: "succeeded" })), () => env);
    s.start(PROFILE);
    for (let i = 0; i < 5000 && s.status().state === "running"; i++) await Promise.resolve();
    expect(s.status()).toMatchObject({ state: "paused" });
    expect(s.status().reason).toMatch(/SUBMIT_ENABLED was turned off in Settings/);
    expect(runs.started).toHaveLength(2);
    expect(() => s.resume()).toThrow(/turn these on in Settings first: SUBMIT_ENABLED/);
    await s.stop();
  });

  it("the Gmail step failing does not fail the cycle", async () => {
    const runs = manager(() => submitting(1));
    const tail = manager(() => ({ status: "failed", error: "Debug Chrome at http://127.0.0.1:9223 is unresponsive" }));
    const s = make(runs, tail);
    s.start({ ...PROFILE, max_submits: 2 });
    await settle(s);
    expect(s.status()).toMatchObject({ state: "finished", submits_used: 2, consecutive_failures: 0 });
    expect(s.status().recent.map((c) => c.result)).toEqual(["ran", "ran"]);
    expect(s.status().last?.tail).toMatch(/outreach failed: Debug Chrome/);
  });
});

describe("the supervisor's routes", () => {
  const call = async (routes: ReturnType<typeof buildSupervisorRoutes>, method: "GET" | "POST", url: string, body?: unknown) => {
    const match = findRoute(routes, method, url)!;
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Object.assign(
      (async function* () {
        for (const c of chunks) yield c;
      })(),
      { method, url, headers: { host: "127.0.0.1:51234" } },
    ) as unknown as IncomingMessage;
    const out = { status: 0, text: "" };
    const res = {
      headersSent: false,
      writeHead(status: number) {
        out.status = status;
        return this;
      },
      end(chunk?: string | Buffer) {
        out.text = chunk === undefined ? "" : chunk.toString();
      },
    } as unknown as ServerResponse;
    await match.route.handler({ req, res, params: match.params, searchParams: new URLSearchParams() });
    return { status: out.status, body: JSON.parse(out.text || "{}") as Record<string, unknown> };
  };

  it("status is a read; the four actions are POSTs, which the server checks the token for", () => {
    const routes = buildSupervisorRoutes({ supervisor: {} as EngineSupervisor });
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual([
      "GET /api/supervisor/status",
      "POST /api/supervisor/pause",
      "POST /api/supervisor/resume",
      "POST /api/supervisor/start",
      "POST /api/supervisor/stop",
    ]);
  });

  it("a refusal carries its own status code and the current state", async () => {
    const idle = { state: "idle" };
    const supervisor = {
      status: () => idle,
      start: () => {
        throw new SupervisorRefusal("turn these on in Settings first: SUBMIT_ENABLED", 403);
      },
      pause: () => {
        throw new SupervisorRefusal("not running");
      },
    } as unknown as EngineSupervisor;
    const routes = buildSupervisorRoutes({ supervisor });
    expect(await call(routes, "POST", "/api/supervisor/start", { hours: 1, max_submits: 1 })).toEqual({
      status: 403,
      body: { error: "turn these on in Settings first: SUBMIT_ENABLED", status: idle },
    });
    expect((await call(routes, "POST", "/api/supervisor/pause", {})).status).toBe(409);
    expect(await call(routes, "GET", "/api/supervisor/status")).toEqual({ status: 200, body: idle });
  });
});
