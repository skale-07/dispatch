import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertDebugProfileDir,
  debugChromeProfile,
  ensureDebugChrome,
  launchDebugChrome,
  parseDebugChromeKind,
  type DebugChromeSeams,
} from "../../src/automation/debugChromeManager.js";
import { resetConfigCache } from "../../src/config/env.js";
import { useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";

/**
 * The two debug browsers (UNIT_CONFIRMED; every OS spawn is replaced by a
 * seam, nothing is launched). Heavy by marker (imports src/automation).
 * What is pinned: each kind has its own port and its own profile; a person
 * asking for the window is not gated, an unattended start is; and nothing
 * outside the two dedicated profiles can be managed.
 */
const KEYS = ["AGENT_CDP_URL", "OUTREACH_CDP_URL", "CDP_URL", "PRIVATE_DIR", "CDP_AUTOLAUNCH_ENABLED", "BROWSER_CHANNEL"] as const;

describe("debug Chrome manager", () => {
  useIsolatedFillEnv("safe");
  let saved: Record<string, string | undefined>;
  let privateDir: string;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-dcm-"));
    process.env.PRIVATE_DIR = privateDir;
    process.env.AGENT_CDP_URL = "http://127.0.0.1:9222";
    process.env.OUTREACH_CDP_URL = "http://127.0.0.1:9223";
    delete process.env.CDP_URL;
    delete process.env.CDP_AUTOLAUNCH_ENABLED;
    resetConfigCache();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetConfigCache();
    fs.rmSync(privateDir, { recursive: true, force: true });
  });

  type Spawn = { command: string; args: string[] };
  const seams = (spawned: Spawn[], reachableAfterSpawn = true): DebugChromeSeams => ({
    probe: async () => reachableAfterSpawn && spawned.length > 0,
    spawner: (command, args) => {
      spawned.push({ command, args });
    },
    sleep: async () => {},
    locate: (preferred) => ({ channel: preferred, path: "/fake/browser" }),
  });

  it("each kind has its own port and its own dedicated profile", () => {
    const jobright = debugChromeProfile("jobright");
    const gmail = debugChromeProfile("gmail");
    expect(jobright.cdpUrl).toBe("http://127.0.0.1:9222");
    expect(gmail.cdpUrl).toBe("http://127.0.0.1:9223");
    expect(path.basename(jobright.userDataDir)).toBe("jobright-cdp");
    expect(path.basename(gmail.userDataDir)).toBe("gmail-cdp");
    expect(path.dirname(gmail.userDataDir)).toBe(path.dirname(jobright.userDataDir));
    expect(jobright.loginUrl).toMatch(/^https:\/\//);
    expect(gmail.loginUrl).toContain("accounts.google.com");
  });

  it("the Gmail window defaults to 9223 when no URL is configured", () => {
    process.env.OUTREACH_CDP_URL = "";
    resetConfigCache();
    expect(debugChromeProfile("gmail").cdpUrl).toBe("http://127.0.0.1:9223");
  });

  it("a person opening the window is not gated, and lands on the sign-in page", async () => {
    const spawned: Spawn[] = [];
    const report = await launchDebugChrome("gmail", {}, seams(spawned));
    expect(report).toMatchObject({ launched: true, reachable: true });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.command).toBe("/fake/browser");
    expect(spawned[0]!.args).toContain("--remote-debugging-port=9223");
    expect(spawned[0]!.args).toContain("--remote-debugging-address=127.0.0.1");
    expect(spawned[0]!.args).toContain(`--user-data-dir=${debugChromeProfile("gmail").userDataDir}`);
    expect(spawned[0]!.args.at(-1)).toBe(debugChromeProfile("gmail").loginUrl);
  });

  it("an unattended start is refused without the flag, for either kind", async () => {
    for (const kind of ["jobright", "gmail"] as const) {
      const spawned: Spawn[] = [];
      const report = await ensureDebugChrome(kind, seams(spawned));
      expect(report).toMatchObject({ launched: false, reachable: false });
      expect(report.notes.join(" ")).toMatch(/CDP_AUTOLAUNCH_ENABLED is off/);
      expect(spawned).toEqual([]);
    }
  });

  it("with the flag, an unattended start opens a blank page on the kind's own port", async () => {
    process.env.CDP_AUTOLAUNCH_ENABLED = "true";
    resetConfigCache();
    const spawned: Spawn[] = [];
    const report = await ensureDebugChrome("jobright", seams(spawned));
    expect(report).toMatchObject({ launched: true, reachable: true });
    expect(spawned[0]!.args).toContain("--remote-debugging-port=9222");
    expect(spawned[0]!.args.at(-1)).toBe("about:blank");
  });

  it("a window that already answers is left alone", async () => {
    const spawned: Spawn[] = [];
    const report = await launchDebugChrome("jobright", {}, { ...seams(spawned), probe: async () => true });
    expect(report).toEqual({ reachable: true, launched: false, notes: [] });
    expect(spawned).toEqual([]);
  });

  it("refuses a URL that is not loopback, naming the setting", async () => {
    process.env.OUTREACH_CDP_URL = "http://10.0.0.5:9223";
    resetConfigCache();
    const spawned: Spawn[] = [];
    const report = await launchDebugChrome("gmail", {}, { ...seams(spawned), probe: async () => false });
    expect(report.launched).toBe(false);
    expect(report.notes.join(" ")).toMatch(/refused: OUTREACH_CDP_URL is not loopback/);
    expect(spawned).toEqual([]);
  });

  it("no browser installed is a note, not a crash", async () => {
    const spawned: Spawn[] = [];
    const report = await launchDebugChrome("jobright", {}, { ...seams(spawned), probe: async () => false, locate: () => null });
    expect(report.launched).toBe(false);
    expect(report.notes.join(" ")).toMatch(/Chrome executable not found/);
  });

  it("the readiness poll is bounded", async () => {
    const spawned: Spawn[] = [];
    let probes = 0;
    const report = await launchDebugChrome("jobright", {}, {
      ...seams(spawned),
      probe: async () => {
        probes += 1;
        return false;
      },
    });
    expect(report).toMatchObject({ launched: true, reachable: false });
    expect(probes).toBe(11); // one before the spawn, ten after
    expect(report.notes.join(" ")).toMatch(/still unreachable after 10 polls/);
  });

  it("a profile is managed only under its own kind", () => {
    expect(() => assertDebugProfileDir("C:\\data\\browser-profiles\\jobright-cdp", "jobright")).not.toThrow();
    expect(() => assertDebugProfileDir("/home/u/.dispatch/browser-profiles/gmail-cdp", "gmail")).not.toThrow();
    expect(() => assertDebugProfileDir("C:\\data\\browser-profiles\\gmail-cdp", "jobright")).toThrow(/refusing to manage/);
    expect(() => assertDebugProfileDir("C:\\data\\browser-profiles\\jobright-cdp", "gmail")).toThrow(/refusing to manage/);
    for (const bad of ["", "gmail", "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data", "/home/u/.config/google-chrome"]) {
      expect(() => assertDebugProfileDir(bad, "gmail"), bad).toThrow(/refusing to manage/);
    }
  });

  it("only two kinds exist", () => {
    expect(parseDebugChromeKind("jobright")).toBe("jobright");
    expect(parseDebugChromeKind("gmail")).toBe("gmail");
    for (const bad of ["linkedin", "outlook", "", undefined, 9222, "../jobright"]) expect(parseDebugChromeKind(bad)).toBeNull();
  });
});
