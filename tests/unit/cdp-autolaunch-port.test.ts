import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureCdpChrome } from "../../src/automation/cdpChrome.js";
import { resetConfigCache } from "../../src/config/env.js";
import { useIsolatedFillEnv } from "../helpers/fillEnvIsolation.js";

/**
 * CDP autolaunch obeys AGENT_CDP_URL (UNIT_CONFIRMED). Live 2026-09-23: the
 * spawn line read CDP_URL while both probes read AGENT_CDP_URL, so when the
 * two differed Chrome came up on one port and the readiness poll watched
 * another. Heavy by marker (imports src/automation) — runs solo.
 */
const KEYS = ["AGENT_CDP_URL", "CDP_URL", "CHROME_PATH", "PRIVATE_DIR"] as const;

describe("ensureCdpChrome spawns on the port it probes", () => {
  useIsolatedFillEnv("safe");
  let saved: Record<string, string | undefined>;
  let privateDir: string;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-cdp-"));
    process.env.CDP_AUTOLAUNCH_ENABLED = "true";
    // Any existing file will do: the spawner seam replaces the OS spawn.
    process.env.CHROME_PATH = process.execPath;
    process.env.PRIVATE_DIR = privateDir;
    delete process.env.CDP_URL;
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

  const seams = (captured: string[][]) => ({
    probe: async () => false,
    spawner: (_command: string, args: string[]) => {
      captured.push(args);
    },
    sleep: async () => {},
  });

  it("uses AGENT_CDP_URL's port when CDP_URL is unset", async () => {
    process.env.AGENT_CDP_URL = "http://127.0.0.1:9333";
    resetConfigCache();
    const captured: string[][] = [];
    const report = await ensureCdpChrome(seams(captured));
    expect(report.launched).toBe(true);
    expect(captured[0]).toContain("--remote-debugging-port=9333");
    expect(report.notes.join(" ")).not.toMatch(/differs/);
  });

  it("still uses AGENT_CDP_URL when CDP_URL names another port, and says so", async () => {
    process.env.AGENT_CDP_URL = "http://127.0.0.1:9333";
    process.env.CDP_URL = "http://127.0.0.1:9444";
    resetConfigCache();
    const captured: string[][] = [];
    const report = await ensureCdpChrome(seams(captured));
    expect(captured[0]).toContain("--remote-debugging-port=9333");
    expect((captured[0] ?? []).join(" ")).not.toContain("9444");
    expect(report.notes.join(" ")).toMatch(/CDP_URL \(http:\/\/127\.0\.0\.1:9444\) differs from AGENT_CDP_URL/);
  });

  it("refuses to launch for a non-loopback AGENT_CDP_URL", async () => {
    process.env.AGENT_CDP_URL = "http://10.0.0.5:9222";
    resetConfigCache();
    const captured: string[][] = [];
    const report = await ensureCdpChrome(seams(captured));
    expect(report.launched).toBe(false);
    expect(captured).toHaveLength(0);
    expect(report.notes.join(" ")).toMatch(/not loopback/);
  });
});
