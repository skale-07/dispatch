import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserLaunchOptions, browserProcessEnv } from "../../src/browser/launchOptions.js";
import { resolveCandidateDataKey, selectedKeyProvider } from "../../src/candidate/sensitiveCrypto.js";

/**
 * Two findings of the 2026-09-28 review (UNIT_CONFIRMED):
 *
 *  - a browser the engine starts inherited this process's environment,
 *    the device key included, and a browser hands its environment to
 *    every helper it starts;
 *  - "no key" was a provider with its key missing, which an env file in
 *    the data folder could have supplied.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const SECRETS = {
  DISPATCH_CANDIDATE_KEY: "ab".repeat(32),
  CANDIDATE_DATA_KEY: "x",
  TENANT_MASTER_KEY: "cd".repeat(32),
  PORTAL_LOGIN_PASSWORD: "p",
  ANTHROPIC_API_KEY: "k",
  OPENAI_API_KEY: "k",
  SUPABASE_SERVICE_ROLE_KEY: "k",
  SUPABASE_ACCESS_TOKEN: "t",
  DISPATCH_CONSOLE_TOKEN: "t",
  AWS_SECRET_ACCESS_KEY: "s",
  AWS_ACCESS_KEY_ID: "a",
  AWS_SESSION_TOKEN: "t",
  GMAIL_OAUTH_CLIENT_SECRET: "s",
  BROWSER_USE_API_KEY: "k",
  GODADDY_PAT: "not-named-like-a-secret",
  some_lowercase_token: "t",
  MY_CREDENTIALS: "c",
};

describe("what a browser is started with", () => {
  it("carries nothing named like a secret, and everything else unchanged", () => {
    const plain = { PATH: "/usr/bin", LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", TEMP: "/tmp", AGENT_CDP_URL: "http://127.0.0.1:9222", DRY_RUN: "true" };
    const out = browserProcessEnv({ ...plain, ...SECRETS, UNSET: undefined });
    // GODADDY_PAT shows the limit: the rule goes by name, and that name says nothing
    expect(out).toEqual({ ...plain, GODADDY_PAT: "not-named-like-a-secret" });
  });

  it("is what every launch the engine makes is given", () => {
    const saved = process.env.DISPATCH_CANDIDATE_KEY;
    process.env.DISPATCH_CANDIDATE_KEY = "ab".repeat(32);
    try {
      for (const channel of ["chrome", "msedge", "chromium"] as const) {
        const env = browserLaunchOptions({ channel }).env as Record<string, string>;
        expect(env, channel).toBeDefined();
        expect(Object.keys(env).filter((k) => /KEY|TOKEN|SECRET|PASSWORD/i.test(k)), channel).toEqual([]);
      }
    } finally {
      if (saved === undefined) delete process.env.DISPATCH_CANDIDATE_KEY;
      else process.env.DISPATCH_CANDIDATE_KEY = saved;
    }
  });

  it("the debug browser is spawned with it, and no browser is spawned without it", () => {
    const manager = read("src/automation/debugChromeManager.ts");
    const spawns = manager.split("\n").filter((l) => /\bspawn\(/.test(l));
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toContain("env: browserProcessEnv()");
    // the three places allowed to launch a browser all build their options in one place
    for (const file of ["src/auth/serviceSession.ts", "src/auth/loginFlow.ts"]) {
      const source = read(file);
      expect(source, file).toContain("browserLaunchOptions(");
      for (const call of source.split("\n").filter((l) => /chromium\.launch(PersistentContext)?\(/.test(l))) {
        expect(call, file).toMatch(/chromium\.launch\(launch\)|chromium\.launchPersistentContext\(/);
      }
    }
  });
});

describe("a device with no key", () => {
  const KEYS = ["CANDIDATE_KEY_PROVIDER", "DISPATCH_CANDIDATE_KEY", "ALLOW_INSECURE_CANDIDATE_KEY", "CANDIDATE_DATA_KEY", "TENANT_MASTER_KEY", "TENANT_USER_ID"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("refuses, and nothing in the environment can change that", () => {
    expect(selectedKeyProvider({ CANDIDATE_KEY_PROVIDER: "none" })).toBe("none");
    process.env.CANDIDATE_KEY_PROVIDER = "none";
    expect(() => resolveCandidateDataKey()).toThrow(/no usable key/);
    // what an env file in the data folder could add
    process.env.DISPATCH_CANDIDATE_KEY = "ab".repeat(32);
    process.env.ALLOW_INSECURE_CANDIDATE_KEY = "1";
    process.env.CANDIDATE_DATA_KEY = "x";
    process.env.TENANT_MASTER_KEY = "cd".repeat(32);
    process.env.TENANT_USER_ID = "11111111-2222-4333-8444-555555555555";
    expect(() => resolveCandidateDataKey()).toThrow(/no usable key/);
  });

  it("the desktop app names that provider, not `desktop` with the key missing", () => {
    const env = read("src/console/desktopEnv.ts");
    const branch = env.slice(env.indexOf("} else if (secrets.candidateKeyUnavailable) {"), env.indexOf('env["CANDIDATE_KEY_PROVIDER"] = "dpapi";'));
    expect(branch).toContain('env["CANDIDATE_KEY_PROVIDER"] = "none";');
    expect(branch).not.toContain('"desktop"');
  });
});
