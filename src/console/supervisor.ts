import { z } from "zod";
import {
  armSession,
  disarmSession,
  getActiveArmSession,
  getArmStatus,
  hashArmToken,
  sweepAbandonedArmSessions,
} from "../automation/armSession.js";
import type { Db } from "../storage/db/client.js";
import { GATED_FLAG_KEYS, readCeiling, type FlagOptIns, type GatedFlagKey } from "./flagCeiling.js";
import { AlreadyRunningError, type RunManager, type RunRecord } from "./runManager.js";

/**
 * The desktop app's own loop (plan valiant-orbiting-torvalds, M14). In a
 * checkout the operator repeats `auto:cycle` from a scheduler or a shell
 * loop; a desktop user has neither. This does the same thing, one cycle at
 * a time, inside the process that hosts the console.
 *
 * It adds NO capability and relaxes nothing:
 *
 *   - It runs only after a person starts it, with a budget they chose.
 *     Nothing starts it at boot.
 *   - Each cycle is an ordinary armed session followed by an ordinary
 *     `automation` run — exactly what the Arm card and "start" do by hand.
 *     The arm row is still the authority on unattended submits; the
 *     supervisor's own count only decides whether to arm again.
 *   - It can only opt in to flags the user turned on (the ceiling), and it
 *     refuses to start when the ones an unattended run needs are off.
 *   - It never arms over a session someone else armed, and never starts a
 *     run while another is active.
 *
 * Bounded in every direction: a deadline, a total submit budget, a cycle
 * count derived from both, a cap on consecutive failures, and a ceiling on
 * how long it waits for any one run. `sleep` and `now` are injected, so the
 * whole loop is tested without a clock.
 *
 * The cycle itself never runs here: it is a child process started by the
 * RunManager. This module only decides when.
 */

export const SUPERVISOR_MAX_HOURS = 12;
export const SUPERVISOR_MAX_SUBMITS = 50;
export const SUPERVISOR_MAX_CONSECUTIVE_FAILURES = 5;
/** Longer than the RunManager's own run timeout, so that one decides first. */
const RUN_WAIT_CEILING_MS = 45 * 60_000;
const RUN_POLL_MS = 2_000;

/** What an unattended cycle cannot run without. */
const REQUIRED_FLAGS: readonly GatedFlagKey[] = ["AUTOMATION_ENABLED", "NAVIGATION_ENABLED", "FORM_FILL_ENABLED", "SUBMIT_ENABLED"];
/** What the Gmail step after a submit cannot run without. */
const TAIL_FLAGS: readonly GatedFlagKey[] = ["LINKEDIN_ENRICHMENT_ENABLED", "EMAIL_GENERATION_ENABLED", "GMAIL_DRAFTS_ENABLED"];

export const supervisorProfileSchema = z.object({
  hours: z.number().min(0.25).max(SUPERVISOR_MAX_HOURS),
  max_submits: z.number().int().min(1).max(SUPERVISOR_MAX_SUBMITS),
  /** Applications worked per cycle. One keeps a stuck form from holding the rest. */
  apps_per_cycle: z.number().int().min(1).max(5).default(1),
  /** New postings read from the feed per cycle; 0 works the backlog only. */
  discover_per_cycle: z.number().int().min(0).max(10).default(1),
  /** Seconds between cycles. */
  interval_seconds: z.number().int().min(10).max(3600).default(30),
  /** Per-application wall-clock budget. */
  app_deadline_seconds: z.number().int().min(60).max(1800).default(300),
  /** Draft outreach after each verified submit. */
  tail: z.boolean().default(true),
});

export type SupervisorProfile = z.infer<typeof supervisorProfileSchema>;

export type SupervisorState = "idle" | "running" | "paused" | "stopping" | "finished";

export type CycleOutcome = {
  cycle: number;
  at: string;
  /** What happened, in a word. */
  result: "ran" | "skipped" | "failed";
  detail: string;
  run_id: string | null;
  run_status: string | null;
  submits: number;
  apps: number;
  tail: string | null;
};

export type SupervisorStatus = {
  state: SupervisorState;
  /** Why it is paused or finished, when it is. */
  reason: string | null;
  profile: SupervisorProfile | null;
  started_at: string | null;
  ends_at: string | null;
  cycles: number;
  submits_used: number;
  consecutive_failures: number;
  current_run_id: string | null;
  last: CycleOutcome | null;
  recent: CycleOutcome[];
};

export class SupervisorRefusal extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 409) {
    super(message);
    this.name = "SupervisorRefusal";
    this.statusCode = statusCode;
  }
}

export type SupervisorDeps = {
  db: Db;
  /** Runs the cycles. One run at a time, shared with the console's own runs. */
  runs: RunManager;
  /** Runs the Gmail step, so it never waits behind a cycle. */
  tailRuns: RunManager;
  /** The environment the ceiling is read from. Default: this process's. */
  env?: () => NodeJS.ProcessEnv;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => Date;
  log?: (line: string) => void;
  /** The shell's hands on the browser windows; absent in a checkout. */
  windows?: {
    /** Minimise the applying windows, if the person's setting says so. Best effort, bounded. */
    putAway?: () => Promise<void>;
  };
};

const ACTIVE = new Set(["pending", "running", "awaiting_confirmation"]);

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export class EngineSupervisor {
  private state: SupervisorState = "idle";
  private reason: string | null = null;
  private profile: SupervisorProfile | null = null;
  private startedAt: Date | null = null;
  private endsAt: Date | null = null;
  private cycles = 0;
  private submitsUsed = 0;
  private consecutiveFailures = 0;
  private currentRunId: string | null = null;
  private recent: CycleOutcome[] = [];
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private pauseRequested = false;

  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly env: () => NodeJS.ProcessEnv;

  constructor(private readonly deps: SupervisorDeps) {
    this.sleep = deps.sleep ?? abortableSleep;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => undefined);
    this.env = deps.env ?? (() => process.env);
  }

  status(): SupervisorStatus {
    return {
      state: this.state,
      reason: this.reason,
      profile: this.profile,
      started_at: this.startedAt?.toISOString() ?? null,
      ends_at: this.endsAt?.toISOString() ?? null,
      cycles: this.cycles,
      submits_used: this.submitsUsed,
      consecutive_failures: this.consecutiveFailures,
      current_run_id: this.currentRunId,
      last: this.recent.at(-1) ?? null,
      recent: this.recent.slice(-20),
    };
  }

  /** The flags this run may opt in to: everything the user turned on, nothing more. */
  private optIns(): { optIns: FlagOptIns; missing: string[]; tailPossible: boolean } {
    const ceiling = readCeiling(this.env());
    const flags = Object.fromEntries(GATED_FLAG_KEYS.map((k) => [k, ceiling.flags[k] === true])) as NonNullable<FlagOptIns["flags"]>;
    const missing: string[] = REQUIRED_FLAGS.filter((k) => !ceiling.flags[k]);
    if (!ceiling.live_mode_available) missing.push("real applications (practice mode is on)");
    return {
      optIns: { flags, live_mode: ceiling.live_mode_available },
      missing,
      tailPossible: TAIL_FLAGS.every((k) => ceiling.flags[k]),
    };
  }

  start(raw: unknown): SupervisorStatus {
    if (this.state === "running" || this.state === "paused" || this.state === "stopping") {
      throw new SupervisorRefusal("already running — stop it before starting again");
    }
    const parsed = supervisorProfileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new SupervisorRefusal(parsed.error.issues.map((i) => `${i.path.join(".") || "profile"}: ${i.message}`).join("; "), 400);
    }
    const { missing } = this.optIns();
    if (missing.length > 0) {
      throw new SupervisorRefusal(`turn these on in Settings first: ${missing.join(", ")}`, 403);
    }
    this.profile = parsed.data;
    this.startedAt = this.now();
    this.endsAt = new Date(this.startedAt.getTime() + parsed.data.hours * 3_600_000);
    this.cycles = 0;
    this.submitsUsed = 0;
    this.consecutiveFailures = 0;
    this.recent = [];
    this.reason = null;
    this.pauseRequested = false;
    this.state = "running";
    this.abort = new AbortController();
    this.log(`supervisor: started for ${parsed.data.hours}h, up to ${parsed.data.max_submits} submits`);
    this.loop = this.run(this.abort.signal).catch((err: unknown) => {
      this.finish(`stopped on an error: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    });
    return this.status();
  }

  /** Finish the cycle that is running; start no other. */
  pause(): SupervisorStatus {
    if (this.state !== "running") throw new SupervisorRefusal("not running");
    this.pauseRequested = true;
    this.state = "paused";
    this.reason = "paused by you";
    this.log("supervisor: paused");
    return this.status();
  }

  resume(): SupervisorStatus {
    if (this.state !== "paused") throw new SupervisorRefusal("not paused");
    const { missing } = this.optIns();
    if (missing.length > 0) throw new SupervisorRefusal(`turn these on in Settings first: ${missing.join(", ")}`, 403);
    this.pauseRequested = false;
    this.consecutiveFailures = 0;
    this.state = "running";
    this.reason = null;
    this.log("supervisor: resumed");
    return this.status();
  }

  /** Stop now: cancel what is running, disarm, and do not start again. */
  async stop(): Promise<SupervisorStatus> {
    if (this.state === "idle" || this.state === "finished") return this.status();
    this.state = "stopping";
    this.reason = "stopped by you";
    this.abort?.abort();
    if (this.currentRunId) this.deps.runs.cancel(this.currentRunId);
    const tail = this.deps.tailRuns.activeRun;
    if (tail) this.deps.tailRuns.cancel(tail.id);
    await this.loop;
    disarmSession(this.deps.db, this.now());
    this.finish("stopped by you");
    return this.status();
  }

  private finish(reason: string): void {
    this.state = "finished";
    this.reason = reason;
    this.currentRunId = null;
    this.log(`supervisor: finished — ${reason}`);
  }

  private record(outcome: Omit<CycleOutcome, "cycle" | "at">): void {
    this.recent.push({ cycle: this.cycles, at: this.now().toISOString(), ...outcome });
    if (this.recent.length > 50) this.recent.splice(0, this.recent.length - 50);
  }

  /** Wait for a run to end. Bounded; a run that outlives the ceiling is cancelled. */
  private async awaitRun(manager: RunManager, id: string, signal: AbortSignal): Promise<RunRecord | null> {
    const started = this.now().getTime();
    for (;;) {
      const run = manager.get(id);
      if (!run) return null;
      if (!ACTIVE.has(run.status)) return run;
      if (this.now().getTime() - started > RUN_WAIT_CEILING_MS) {
        manager.cancel(id);
        return manager.get(id) ?? null;
      }
      await this.sleep(RUN_POLL_MS, signal);
      if (signal.aborted) {
        // stop() has cancelled it; give it one poll to settle
        const after = manager.get(id);
        if (after && ACTIVE.has(after.status)) await this.sleep(RUN_POLL_MS, new AbortController().signal);
        return manager.get(id) ?? null;
      }
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    const profile = this.profile!;
    const endsAt = this.endsAt!.getTime();
    // Every exit below is one of these bounds; the count is the last resort.
    const maxCycles = Math.ceil((profile.hours * 3600) / profile.interval_seconds) + 1;

    while (!signal.aborted) {
      if (this.now().getTime() >= endsAt) return this.finish("the time you set is up");
      if (this.submitsUsed >= profile.max_submits) return this.finish("the number of submits you set is used");
      if (this.cycles >= maxCycles) return this.finish("the cycle limit for this session is reached");
      if (this.pauseRequested) {
        await this.sleep(1_000, signal);
        continue;
      }

      this.cycles += 1;
      await this.cycle(profile, endsAt, signal);
      if (signal.aborted) return;

      if (this.consecutiveFailures >= SUPERVISOR_MAX_CONSECUTIVE_FAILURES) {
        this.pauseRequested = true;
        this.state = "paused";
        this.reason = `paused after ${SUPERVISOR_MAX_CONSECUTIVE_FAILURES} cycles in a row failed — look at the last run, then resume`;
        this.log(`supervisor: ${this.reason}`);
        continue;
      }
      await this.sleep(profile.interval_seconds * 1_000, signal);
    }
  }

  private async cycle(profile: SupervisorProfile, endsAt: number, signal: AbortSignal): Promise<void> {
    const { db, runs } = this.deps;
    const skip = (detail: string): void => this.record({ result: "skipped", detail, run_id: null, run_status: null, submits: 0, apps: 0, tail: null });

    const { optIns, missing, tailPossible } = this.optIns();
    if (missing.length > 0) {
      // Settings changed under us: stop asking for what is no longer granted.
      this.pauseRequested = true;
      this.state = "paused";
      this.reason = `paused: ${missing.join(", ")} was turned off in Settings`;
      skip(this.reason);
      return;
    }

    sweepAbandonedArmSessions(db, { now: this.now() });
    if (getActiveArmSession(db, this.now())) return skip("a session is already armed — not arming over it");
    if (runs.activeRun) return skip("another run is active");

    const minutesLeft = Math.max(1, Math.floor((endsAt - this.now().getTime()) / 60_000));
    const budget = profile.max_submits - this.submitsUsed;
    // One arm per cycle, sized to what is left. armSession clamps the duration to its own bounds.
    const arm = armSession(
      db,
      {
        durationMinutes: Math.min(minutesLeft, 60),
        maxSubmits: Math.min(budget, profile.apps_per_cycle),
        maxApps: profile.apps_per_cycle,
        discoverMax: profile.discover_per_cycle,
        armedByTokenHash: hashArmToken("supervisor"),
        workerPid: process.pid,
      },
      this.now(),
    );

    let run: RunRecord | null = null;
    try {
      // Out of the person's way for the cycle; whatever they did with the windows in between is theirs.
      await this.deps.windows?.putAway?.();
      const started = runs.start({
        kind: "automation",
        params: {
          arm_run_id: arm.arm_run_id,
          armed_until: arm.armed_until,
          max_apps: arm.max_apps,
          discover_max: arm.discover_max,
          rediscover_every: arm.rediscover_every,
          headed: true,
          defer_gmail: profile.tail && tailPossible,
          app_deadline_seconds: profile.app_deadline_seconds,
        },
        optIns,
        context: { unattended: { maxSubmits: arm.max_submits } },
      });
      this.currentRunId = started.id;
      run = await this.awaitRun(runs, started.id, signal);
    } catch (err) {
      if (!(err instanceof AlreadyRunningError)) {
        this.consecutiveFailures += 1;
        this.record({ result: "failed", detail: err instanceof Error ? err.message.slice(0, 200) : String(err), run_id: null, run_status: null, submits: 0, apps: 0, tail: null });
      } else {
        skip("another run started first");
      }
      disarmSession(db, this.now());
      this.currentRunId = null;
      return;
    }

    // The arm row is the ledger: read what was spent BEFORE closing it.
    const spent = getArmStatus(db, this.now());
    const submits = spent.arm_run_id === arm.arm_run_id ? spent.submits_used : 0;
    const apps = spent.arm_run_id === arm.arm_run_id ? spent.apps_started : 0;
    disarmSession(db, this.now());
    this.currentRunId = null;
    this.submitsUsed += submits;

    const ok = run?.status === "succeeded";
    this.consecutiveFailures = ok ? 0 : this.consecutiveFailures + 1;

    let tail: string | null = null;
    if (ok && submits > 0 && profile.tail && !signal.aborted) {
      tail = tailPossible ? await this.tail(optIns, signal) : "not run: outreach is off in Settings";
    }
    this.record({
      result: ok ? "ran" : "failed",
      detail: ok ? `${apps} worked, ${submits} submitted` : (run?.error ?? `run ended ${run?.status ?? "unknown"}`).slice(0, 200),
      run_id: run?.id ?? null,
      run_status: run?.status ?? null,
      submits,
      apps,
      tail,
    });
  }

  /** The Gmail step for whatever was just submitted. Its failure never fails the cycle. */
  private async tail(optIns: FlagOptIns, signal: AbortSignal): Promise<string> {
    const { tailRuns } = this.deps;
    if (tailRuns.activeRun) return "not run: the previous outreach step is still going";
    try {
      const started = tailRuns.start({ kind: "outreach_tail", params: { since_hours: 12, headed: true }, optIns });
      const run = await this.awaitRun(tailRuns, started.id, signal);
      return run?.status === "succeeded" ? "drafted" : `outreach ${run?.status ?? "unknown"}: ${(run?.error ?? "").slice(0, 120)}`;
    } catch (err) {
      return `not run: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`;
    }
  }
}
