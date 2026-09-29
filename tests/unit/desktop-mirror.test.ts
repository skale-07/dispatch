import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkMirrorOwner,
  DEVICE_OTHER_ACCOUNT_PROBLEM,
  DEVICE_SHARED_PROBLEM,
  DEVICE_UNRECORDED_PROBLEM,
  MIRROR_INTERVAL_MS,
  MIRROR_MAX_CONSECUTIVE_FAILURES,
  mirrorDecision,
  recordSignIn,
  startMirror,
  type MirrorOutcome,
} from "../../desktop/main/mirror.js";
import { composeDesktopEnv, defaultDesktopSettings, parseDesktopSettings } from "../../src/console/desktopEnv.js";

/**
 * When the desktop app mirrors to the web app, and for whom
 * (UNIT_CONFIRMED). The shell's wiring is pinned as text because it
 * cannot load without Electron; that is weaker evidence than a run, and
 * no run against the live service has happened.
 *
 * The scenarios under "whose applications these are" are the ones an
 * independent review found the first version got wrong (2026-09-29).
 */
const A = "11111111-2222-4333-8444-555555555555";
const B = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("whose applications these are", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-device-"));
    file = path.join(dir, "private", "cloud", "device-accounts.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("the first account to SIGN IN is the device's, whether or not it ever mirrors", () => {
    expect(recordSignIn(file, A.toUpperCase())).toEqual({ otherAccount: false, shared: false });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ owner: A, shared: false });
    expect(checkMirrorOwner(file, A)).toEqual({ ok: true });
    // signing in again changes nothing
    const before = fs.readFileSync(file);
    expect(recordSignIn(file, A)).toEqual({ otherAccount: false, shared: false });
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("A never mirrored; B signs in and switches it on: B's pass is refused, and A's applications go nowhere", () => {
    recordSignIn(file, A);
    expect(recordSignIn(file, B)).toEqual({ otherAccount: true, shared: true });
    expect(checkMirrorOwner(file, B)).toEqual({ ok: false, problem: DEVICE_SHARED_PROBLEM });
  });

  it("once a second account has signed in, the device mirrors for nobody — the first account included, for good", () => {
    recordSignIn(file, A);
    recordSignIn(file, B);
    // A comes back: the database may now hold B's applications too
    expect(recordSignIn(file, A)).toEqual({ otherAccount: false, shared: true });
    expect(checkMirrorOwner(file, A)).toEqual({ ok: false, problem: DEVICE_SHARED_PROBLEM });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ owner: A, shared: true });
  });

  it("checking never claims a device: with no sign-in on record, nothing is sent and nothing is written", () => {
    expect(checkMirrorOwner(file, A)).toEqual({ ok: false, problem: DEVICE_UNRECORDED_PROBLEM });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("an account that is not the device's is refused even before the device is marked shared", () => {
    recordSignIn(file, A);
    expect(checkMirrorOwner(file, B)).toEqual({ ok: false, problem: DEVICE_OTHER_ACCOUNT_PROBLEM });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ owner: A, shared: false });
  });

  it("a record that cannot be read is treated as shared, and is left as it is", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const content of ["", "not json", "{}", JSON.stringify({ owner: A }), JSON.stringify({ owner: "me", shared: false }), JSON.stringify({ owner: A, shared: "no" }), JSON.stringify([A])]) {
      fs.writeFileSync(file, content);
      expect(checkMirrorOwner(file, A), content).toEqual({ ok: false, problem: DEVICE_SHARED_PROBLEM });
      expect(recordSignIn(file, A), content).toEqual({ otherAccount: true, shared: true });
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
  });

  it("a record that cannot be written means shared, not claimed", () => {
    // a file where the folder would go
    fs.mkdirSync(path.join(dir, "private"), { recursive: true });
    fs.writeFileSync(path.join(dir, "private", "cloud"), "in the way");
    expect(recordSignIn(file, A)).toEqual({ otherAccount: false, shared: true });
    expect(checkMirrorOwner(file, A).ok).toBe(false);
  });

  it("nobody signed in records nothing and passes nothing", () => {
    for (const id of ["", "me", "../x"]) {
      expect(recordSignIn(file, id)).toEqual({ otherAccount: false, shared: false });
      expect(checkMirrorOwner(file, id)).toEqual({ ok: false, problem: "nobody is signed in" });
    }
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("when a pass is due", () => {
  const on = { enabled: true, signedIn: true, supervisor: "running", owesFinal: false, consecutiveFailures: 0 };

  it("never while it is off, and never with nobody signed in — whatever else is true", () => {
    for (const supervisor of ["idle", "running", "paused", "stopping", "finished"]) {
      for (const owesFinal of [true, false]) {
        expect(mirrorDecision({ ...on, supervisor, owesFinal, enabled: false })).toEqual({ run: false, reason: "off in Settings" });
        expect(mirrorDecision({ ...on, supervisor, owesFinal, signedIn: false })).toEqual({ run: false, reason: "nobody is signed in" });
      }
    }
  });

  it("while Dispatch is applying; and after it stops while a last pass is owed, saying it is idle", () => {
    expect(mirrorDecision(on)).toEqual({ run: true, engineState: "running" });
    expect(mirrorDecision({ ...on, supervisor: "paused" })).toEqual({ run: true, engineState: "idle" });
    expect(mirrorDecision({ ...on, supervisor: "stopping" })).toEqual({ run: true, engineState: "idle" });
    expect(mirrorDecision({ ...on, supervisor: "finished", owesFinal: true })).toEqual({ run: true, engineState: "idle" });
    expect(mirrorDecision({ ...on, supervisor: "finished" })).toEqual({ run: false, reason: "Dispatch is not applying" });
    expect(mirrorDecision({ ...on, supervisor: "idle" })).toEqual({ run: false, reason: "Dispatch is not applying" });
  });

  it("stops after repeated failures instead of trying forever", () => {
    expect(mirrorDecision({ ...on, consecutiveFailures: MIRROR_MAX_CONSECUTIVE_FAILURES - 1 }).run).toBe(true);
    expect(mirrorDecision({ ...on, consecutiveFailures: MIRROR_MAX_CONSECUTIVE_FAILURES })).toEqual({ run: false, reason: "stopped after repeated failures" });
    expect(MIRROR_MAX_CONSECUTIVE_FAILURES).toBe(5);
    expect(MIRROR_INTERVAL_MS).toBe(5 * 60 * 1000);
  });
});

describe("the mirror, ticking", () => {
  const SENT: MirrorOutcome = { result: "sent" };
  const FAILED: MirrorOutcome = { result: "failed", problem: "engine_status: the service answered 500" };
  const REFUSED: MirrorOutcome = { result: "refused", problem: DEVICE_SHARED_PROBLEM };

  const harness = (outcomes: Array<MirrorOutcome | Error>) => {
    const state = { enabled: true, signedIn: true, supervisor: "running" };
    const passes: Array<{ engineState: string; since: string | null }> = [];
    const lines: string[] = [];
    let clock = Date.parse("2026-09-29T12:00:00Z");
    const mirror = startMirror({
      inputs: () => ({ ...state }),
      pass: async (engineState, since) => {
        passes.push({ engineState, since });
        const next = outcomes.shift() ?? SENT;
        if (next instanceof Error) throw next;
        return next;
      },
      log: (line) => lines.push(line),
      intervalMs: 60 * 60 * 1000,
      now: () => new Date((clock += 60_000)),
    });
    return { state, passes, lines, mirror };
  };

  it("runs while applying, once after stopping, then not again", async () => {
    const h = harness([]);
    try {
      await h.mirror.tick();
      h.state.supervisor = "finished";
      await h.mirror.tick();
      await h.mirror.tick();
      await h.mirror.tick();
      expect(h.passes.map((p) => p.engineState)).toEqual(["running", "idle"]);
      expect(h.mirror.status()).toMatchObject({ last_result: "sent", last_problem: null, consecutive_failures: 0, held: false });
    } finally {
      h.mirror.stop();
    }
  });

  it("the first pass sends everything; each later one, only what changed since the last pass that went through", async () => {
    const h = harness([SENT, FAILED, SENT, SENT]);
    try {
      for (let i = 0; i < 4; i++) await h.mirror.tick();
      const [first, second, third, fourth] = h.passes.map((p) => p.since);
      expect(first).toBeNull();
      expect(second).toBe("2026-09-29T12:01:00.000Z"); // when the first began
      expect(third).toBe(second); // the second failed: nothing moves
      expect(fourth).toBe("2026-09-29T12:03:00.000Z"); // when the third began
    } finally {
      h.mirror.stop();
    }
  });

  it("a last pass that fails is owed until one goes through, within the failure cap", async () => {
    const h = harness([SENT, FAILED, FAILED, SENT]);
    try {
      await h.mirror.tick();
      h.state.supervisor = "finished";
      for (let i = 0; i < 5; i++) await h.mirror.tick();
      expect(h.passes.map((p) => p.engineState)).toEqual(["running", "idle", "idle", "idle"]);
      expect(h.mirror.status().last_result).toBe("sent");
    } finally {
      h.mirror.stop();
    }
  });

  it("five failures in a row stop it and it says so once; switching the setting lets it try again", async () => {
    const h = harness([FAILED, FAILED, new Error("boom with a secret"), FAILED, FAILED]);
    try {
      for (let i = 0; i < 9; i++) await h.mirror.tick();
      expect(h.passes).toHaveLength(5);
      expect(h.mirror.status()).toMatchObject({ consecutive_failures: 5, held: true });
      expect(h.lines.filter((l) => l.includes("stopped after repeated failures"))).toHaveLength(1);
      expect(h.lines.join("\n")).not.toContain("secret");
      h.mirror.reset();
      await h.mirror.tick();
      expect(h.passes).toHaveLength(6);
      expect(h.passes[5]?.since).toBeNull(); // a clean start sends everything
      expect(h.mirror.status()).toMatchObject({ consecutive_failures: 0, held: false });
    } finally {
      h.mirror.stop();
    }
  });

  it("a refusal is not a failure: it never holds the mirror back, and is not repeated once the loop has stopped", async () => {
    const h = harness(Array.from({ length: 8 }, () => REFUSED));
    try {
      for (let i = 0; i < 7; i++) await h.mirror.tick();
      expect(h.passes).toHaveLength(7);
      expect(h.mirror.status()).toMatchObject({ last_result: "refused", last_problem: DEVICE_SHARED_PROBLEM, consecutive_failures: 0, held: false });
      h.state.supervisor = "finished";
      await h.mirror.tick();
      await h.mirror.tick();
      await h.mirror.tick();
      expect(h.passes).toHaveLength(8);
    } finally {
      h.mirror.stop();
    }
  });

  it("switched off or signed out after the loop stopped: nothing more is owed", async () => {
    for (const change of [{ enabled: false }, { signedIn: false }]) {
      const h = harness([SENT, FAILED]);
      try {
        await h.mirror.tick();
        h.state.supervisor = "finished";
        await h.mirror.tick(); // fails: a last pass is still owed
        Object.assign(h.state, change);
        await h.mirror.tick();
        Object.assign(h.state, { enabled: true, signedIn: true });
        await h.mirror.tick();
        expect(h.passes, JSON.stringify(change)).toHaveLength(2);
      } finally {
        h.mirror.stop();
      }
    }
  });

  it("one pass at a time: a tick during a pass does nothing", async () => {
    let release: (() => void) | null = null;
    let started = 0;
    const mirror = startMirror({
      inputs: () => ({ enabled: true, signedIn: true, supervisor: "running" }),
      pass: () =>
        new Promise<MirrorOutcome>((resolve) => {
          started += 1;
          release = () => resolve(SENT);
        }),
      log: () => undefined,
      intervalMs: 60 * 60 * 1000,
    });
    try {
      const first = mirror.tick();
      await mirror.tick();
      await mirror.tick();
      expect(started).toBe(1);
      (release as (() => void) | null)?.();
      await first;
    } finally {
      mirror.stop();
    }
  });

  it("the timer is what ticks, and stopping it stops the ticking", async () => {
    let passes = 0;
    const mirror = startMirror({
      inputs: () => ({ enabled: true, signedIn: true, supervisor: "running" }),
      pass: async () => {
        passes += 1;
        return SENT;
      },
      log: () => undefined,
      intervalMs: 15,
    });
    await new Promise((r) => setTimeout(r, 120));
    mirror.stop();
    const seen = passes;
    expect(seen).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 80));
    expect(passes).toBe(seen);
  });
});

describe("the setting and the shell", () => {
  const roots = { dataRoot: path.join(os.tmpdir(), "dispatch-x"), resourceRoot: "/app", runnerEntryDir: "/app/dist/src", codeVersion: "0.1.0", consolePort: 50000 };
  const index = read("desktop/main/index.ts");
  const handler = (name: string): string => {
    const at = index.indexOf(`ipcMain.handle("${name}"`);
    expect(at, name).toBeGreaterThan(-1);
    const next = index.indexOf("ipcMain.handle(", at + 1);
    return index.slice(at, next === -1 ? undefined : next);
  };

  it("is off on a first launch and in a settings file written before it existed; only a boolean switches it", () => {
    expect(defaultDesktopSettings().share_status).toBe(false);
    expect(parseDesktopSettings({ live_mode: true, flags: { FORM_FILL_ENABLED: true } }).settings).toMatchObject({ live_mode: true, share_status: false });
    expect(parseDesktopSettings({ share_status: true }).settings.share_status).toBe(true);
    expect(parseDesktopSettings({ share_status: "true" }).settings.share_status).toBe(false);
    expect(parseDesktopSettings({ share_status: 1 }).settings.share_status).toBe(false);
  });

  it("switching it on does not switch on the operator's sync in any engine process", () => {
    const env = composeDesktopEnv({ SUPABASE_SYNC_ENABLED: "true" }, parseDesktopSettings({ share_status: true }).settings, {}, roots);
    expect(env["SUPABASE_SYNC_ENABLED"]).toBe("false");
    expect(env["SUPABASE_SERVICE_ROLE_KEY"]).toBeUndefined();
  });

  it("a sign-in is recorded before anything can mirror: at start for a kept session, and at every sign-in", () => {
    const atStart = index.indexOf("if (kept.signed_in && kept.user_id) recordSignIn(deviceFile, kept.user_id);");
    expect(atStart).toBeGreaterThan(-1);
    expect(atStart).toBeLessThan(index.indexOf("const mirror = startMirror({"));
    const signIn = handler("dispatch:cloud:set-session");
    expect(signIn.indexOf("await cloud.set(session)")).toBeLessThan(signIn.indexOf("recordSignIn(deviceFile, status.user_id)"));
  });

  it("sending was one account's choice: it is switched off at sign-out and when the account changes", () => {
    const signIn = handler("dispatch:cloud:set-session");
    expect(signIn).toMatch(/if \(device\.otherAccount\) \{\s+switchMirrorOff\("a different account signed in on this device"\);/);
    expect(handler("dispatch:cloud:sign-out")).toContain('switchMirrorOff("signed out");');
    const off = index.slice(index.indexOf("const switchMirrorOff = (why: string): void => {"), index.indexOf("// Updates never interrupt work"));
    expect(off).toContain("settings.write({ ...current, share_status: false });");
    expect(off).toContain("mirror.reset();");
  });

  it("every pass checks the device's account first, and ends if the account or the setting changes while it runs", () => {
    const wiring = index.slice(index.indexOf("const mirror = startMirror({"), index.indexOf("const switchMirrorOff"));
    expect(wiring).toContain("enabled: settings.read().settings.share_status,");
    const pass = wiring.slice(wiring.indexOf("pass: async (engineState, since) => {"));
    expect(pass.indexOf("checkMirrorOwner(deviceFile, who.user_id)")).toBeGreaterThan(-1);
    expect(pass.indexOf("checkMirrorOwner(deviceFile, who.user_id)")).toBeLessThan(pass.indexOf("userSync.mirrorOwnStatus({"));
    expect(pass).toContain('if (!owner.ok) return { result: "refused", problem: owner.problem };');
    expect(pass).toContain("userId: passFor,");
    const token = pass.slice(pass.indexOf("getAccessToken: async () => {"), pass.indexOf("engineVersion:"));
    expect(token).toContain('if (!settings.read().settings.share_status) throw new userSync.UserSyncError("switched off while sending");');
    // checked before the token is asked for, and again after: the ask can take time
    expect(token.split("cloud.status().user_id !== passFor")).toHaveLength(3);
    expect(token.indexOf("cloud.status().user_id !== passFor")).toBeLessThan(token.indexOf("await cloud.current()"));
  });

  it("only switching ITS setting clears what held it back, not any settings write", () => {
    const reset = index.slice(index.indexOf("let shared = settings.read().settings.share_status;"), index.indexOf("const switchMirrorOff"));
    expect(reset).toContain("if (next !== shared) mirror.reset();");
    expect(index).toContain("onSettingsChanged?.(next.share_status);");
    expect(index).toContain("mirror.stop();");
  });

  it("the settings page says what is sent and what never is, and says why when it cannot be switched on", () => {
    const card = read("frontend/src/components/desktop/DesktopFlagsCard.tsx");
    expect(card).toContain("Show my applications on the web");
    expect(card).toMatch(/Never your answers,\s+your profile, anything about your emails or contacts, or a screenshot/);
    expect(card).toContain('save("share_status", { share_status: next === true })');
    expect(card).toContain("Not available: {mirror.unavailable_reason}.");
    expect(card).toContain("disabled={saving !== null || (mirror !== null && !mirror.available && !sharing)}");
    // it no longer claims anything about drafts, because nothing about them is sent
    expect(card).not.toMatch(/that a draft exists/);
  });
});
