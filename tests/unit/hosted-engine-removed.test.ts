import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertCdpUrlAllowed, isLoopbackCdpUrl } from "../../src/auth/cdpPolicy.js";
import { resolveCandidateDataKey, selectedKeyProvider } from "../../src/candidate/sensitiveCrypto.js";
import { loadConfig } from "../../src/config/env.js";
import { scanTextForSecrets } from "../../src/security/artifactScan.js";

/**
 * The hosted engine was removed on 2026-09-28 (plan M15): the product is
 * a desktop app, and nothing runs another person's applications on a
 * server. What is pinned here is what its removal must leave true
 * (UNIT_CONFIRMED):
 *
 *   - the settings that used to widen something now widen nothing, even
 *     when an old env file still carries them;
 *   - the engine attaches to a browser on this machine and no other;
 *   - the console binds loopback and no other;
 *   - the removed code does not come back by import.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const BASE: NodeJS.ProcessEnv = { NODE_ENV: "test", DATABASE_PATH: "data/test.sqlite" };

/** What an env file written for the hosted engine would still carry. */
const RETIRED: NodeJS.ProcessEnv = {
  CONSOLE_HOSTED_MODE_ENABLED: "true",
  CONSOLE_HOSTED_ALLOWED_HOSTS: "console.example.com",
  CONSOLE_HOSTED_ALLOWED_USER_IDS: "11111111-2222-3333-4444-555555555555",
  TENANT_ENGINE_ENABLED: "true",
  TENANTS_ROOT: "private/tenants",
  TENANT_MAX_CONCURRENT: "4",
  REMOTE_BROWSER_ENABLED: "true",
  REMOTE_BROWSER_PROVIDER: "browser_use",
  BROWSERBASE_API_KEY: "bb",
  BROWSERBASE_PROJECT_ID: "p",
  BROWSER_USE_ENABLED: "true",
  BROWSER_USE_AGENT_ENABLED: "true",
  BROWSER_USE_API_KEY: "bu_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE0000",
};

describe("retired settings widen nothing", () => {
  it("an env file that still carries them loads, and none of them reaches the config", () => {
    const config = loadConfig({ ...BASE, ...RETIRED }) as unknown as Record<string, unknown>;
    const names = Object.keys(config).filter((k) => /hosted|tenant|remoteBrowser|browserbase|browserUse/i.test(k));
    expect(names).toEqual([]);
    expect(JSON.stringify(config)).not.toContain("bu_FAKE");
  });

  it("the console binds loopback, whatever the old hosted switch says", () => {
    for (const host of ["0.0.0.0", "console.example.com", "192.168.1.10", "::"]) {
      expect(() => loadConfig({ ...BASE, ...RETIRED, CONSOLE_HOST: host }), host).toThrow(/CONSOLE_HOST must be 127\.0\.0\.1 or localhost/);
    }
    expect(loadConfig({ ...BASE, ...RETIRED, CONSOLE_HOST: "localhost" }).consoleHost).toBe("localhost");
    expect(loadConfig({ ...BASE, ...RETIRED }).consoleHost).toBe("127.0.0.1");
  });

  it("the console has one request path: the local one, with the Host pin and the per-boot token", () => {
    const server = read("src/console/server.ts");
    expect(server).not.toMatch(/hosted/i);
    expect(server).toContain("if (!checkHostHeader(req)) {");
    expect(server).toContain('if (method === "POST" && !checkBearerToken(req, deps.token)) {');
  });
});

describe("the engine attaches to a browser on this machine and no other", () => {
  it("loopback is allowed; anything else is refused, with no argument or setting that changes it", () => {
    for (const u of ["http://127.0.0.1:9333", "http://localhost:9223", "ws://[::1]:9333/devtools", "http://127.0.0.1:9223/json"]) {
      expect(isLoopbackCdpUrl(u), u).toBe(true);
      expect(() => assertCdpUrlAllowed(u)).not.toThrow();
    }
    const remote = "wss://connect.browserbase.com?apiKey=bb_secret&sessionId=abc";
    expect(isLoopbackCdpUrl(remote)).toBe(false);
    let refusal = "";
    try {
      assertCdpUrlAllowed(remote);
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
    }
    expect(refusal).toMatch(/non-loopback CDP endpoint \(connect\.browserbase\.com\)/);
    expect(refusal).not.toContain("bb_secret");
    expect(() => assertCdpUrlAllowed("not a url")).toThrow(/non-loopback/);
    expect(() => assertCdpUrlAllowed("http://127.0.0.1.example.com:9222")).toThrow(/non-loopback/);

    expect(assertCdpUrlAllowed.length).toBe(1);
    const policy = read("src/auth/cdpPolicy.ts");
    expect(policy).not.toMatch(/getConfig|process\.env|import /);
  });
});

describe("the key providers that remain", () => {
  const KEYS = ["CANDIDATE_KEY_PROVIDER", "ALLOW_INSECURE_CANDIDATE_KEY", "CANDIDATE_DATA_KEY", "TENANT_USER_ID", "TENANT_MASTER_KEY"];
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

  it("absent ⇒ env when the insecure switch is on, else the operator's own; unknown names refuse", () => {
    expect(selectedKeyProvider({})).toBe("dpapi");
    expect(selectedKeyProvider({ ALLOW_INSECURE_CANDIDATE_KEY: "1" })).toBe("env");
    expect(() => selectedKeyProvider({ CANDIDATE_KEY_PROVIDER: "kms" })).toThrow(/dpapi\|env\|desktop\|none/);
  });

  it("the hosted engine's per-user key is refused like any other unknown name", () => {
    expect(() => selectedKeyProvider({ CANDIDATE_KEY_PROVIDER: "tenant" })).toThrow(/must be dpapi\|env\|desktop\|none/);
    process.env.CANDIDATE_KEY_PROVIDER = "tenant";
    process.env.TENANT_USER_ID = "11111111-2222-4333-8444-555555555555";
    process.env.TENANT_MASTER_KEY = "ab".repeat(32);
    process.env.ALLOW_INSECURE_CANDIDATE_KEY = "1";
    process.env.CANDIDATE_DATA_KEY = "x";
    expect(() => resolveCandidateDataKey()).toThrow(/must be dpapi\|env\|desktop\|none/);
  });

  it("the env provider still requires the explicit insecure switch", () => {
    process.env.CANDIDATE_KEY_PROVIDER = "env";
    process.env.CANDIDATE_DATA_KEY = "x";
    expect(() => resolveCandidateDataKey()).toThrow(/ALLOW_INSECURE_CANDIDATE_KEY/);
    process.env.ALLOW_INSECURE_CANDIDATE_KEY = "1";
    expect(resolveCandidateDataKey()).toHaveLength(32);
  });
});

/** An import, a dynamic import or a require of anything that was removed. */
const GONE_IMPORT =
  /(?:from|import|import\(|require\()\s*["'](?:[^"']*\/(?:tenants\/[^"']*|browserUse\/[^"']*|remoteBrowser|remoteProbeCli|browserUseCli|hostedAuth|engineQueue)(?:\.js)?|browser-use-sdk)["']/;

describe("the two copies of the house rules name the same flags", () => {
  // This check lived in the Browser Use tests and would have gone with them.
  it("CLAUDE.md and .cursor/rules/house-rules.mdc list identical capability flags", () => {
    const flags = (rel: string): string[] => read(rel).match(/`[A-Z_]+_ENABLED`/g) ?? [];
    expect(flags("CLAUDE.md").length).toBeGreaterThan(20);
    expect(flags("CLAUDE.md")).toEqual(flags(".cursor/rules/house-rules.mdc"));
  });

  it("KNOWN GAP, recorded so it is not mistaken for coverage: both still name five flags that no longer exist", () => {
    // The house rules are the operator's to edit. Until they are, this pins
    // exactly which names are stale, so a sixth cannot join them unnoticed.
    const env = read("src/config/env.ts");
    const named = [...new Set((read("CLAUDE.md").match(/`[A-Z_]+_ENABLED`/g) ?? []).map((f) => f.slice(1, -1)))];
    const stale = named.filter((f) => !new RegExp(`^  ${f}: `, "m").test(env)).sort();
    expect(stale).toEqual([
      "BROWSER_USE_AGENT_ENABLED",
      "BROWSER_USE_ENABLED",
      "CONSOLE_HOSTED_MODE_ENABLED",
      "REMOTE_BROWSER_ENABLED",
      "TENANT_ENGINE_ENABLED",
    ]);
  });
});

describe("the removed code does not come back", () => {
  const GONE = [
    "src/tenants",
    "src/browser/remoteBrowser.ts",
    "src/browser/remoteProbeCli.ts",
    "src/browser/browserUseCli.ts",
    "src/browser/browserUse",
    "src/console/hostedAuth.ts",
    "src/cloud/engineQueue.ts",
    "deploy/engine.Dockerfile",
  ];

  it("the files are gone", () => {
    for (const rel of GONE) expect(fs.existsSync(path.join(ROOT, rel)), rel).toBe(false);
  });

  it("nothing imports them — statically, dynamically or by require, with or without an extension", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "release") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|cjs|mjs)$/.test(entry.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (GONE_IMPORT.test(text)) {
            offenders.push(path.relative(ROOT, full));
          }
        }
      }
    };
    // this file names them in its own patterns
    const self = path.relative(ROOT, __filename);
    for (const top of ["src", path.join("desktop", "main"), "scripts", "tests", path.join("frontend", "src")]) walk(path.join(ROOT, top));
    expect(offenders.filter((f) => f !== self)).toEqual([]);
  });

  it("the scan would see each of them, in each form an import can take", () => {
    for (const line of [
      'import { x } from "../tenants/context.js";',
      "import { x } from '../../src/tenants/keys';",
      'const m = await import("../browser/browserUse/index.js");',
      'const m = require("./remoteBrowser");',
      'import type { P } from "./remoteBrowser.js";',
      'import { a } from "../console/hostedAuth.js";',
      'import { a } from "../cloud/engineQueue";',
      'import "../browser/remoteProbeCli.js";',
      'import { run } from "./browserUseCli.js";',
      'import { BrowserUse } from "browser-use-sdk";',
    ]) {
      expect(GONE_IMPORT.test(line), line).toBe(true);
    }
    for (const line of [
      'import { materializeTenant } from "./tenantMaterializer.js";',
      'import { assertCdpUrlAllowed } from "./cdpPolicy.js";',
      'import { x } from "../agent/browserUseSidecar.js";',
      "// the tenants folder is gone",
    ]) {
      expect(GONE_IMPORT.test(line), line).toBe(false);
    }
  });

  it("no script starts them and no dependency is kept for them", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string>; dependencies: Record<string, string> };
    expect(Object.keys(pkg.scripts).filter((s) => /^tenant:|^remote:probe$|^browseruse$/.test(s))).toEqual([]);
    expect(Object.values(pkg.scripts).filter((c) => /src\/tenants|browserUse|remoteProbe/.test(c))).toEqual([]);
    expect(pkg.dependencies["browser-use-sdk"]).toBeUndefined();
  });

  it("what was kept on purpose is still there", () => {
    // the mapping the desktop's profile pull uses, and the one table a desktop user may write
    for (const rel of ["src/cloud/tenantMaterializer.ts", "src/cloud/outreachDrafts.ts", "src/cloud/supabaseJwt.ts", "src/auth/cdpPolicy.ts"]) {
      expect(fs.existsSync(path.join(ROOT, rel)), rel).toBe(true);
    }
    // the migrations are history: they are never deleted
    expect(fs.existsSync(path.join(ROOT, "supabase", "migrations", "20260911000800_engine_queue.sql"))).toBe(true);
  });

  it("the secret scanner still recognises a Browser Use key, should one turn up in an artifact", () => {
    expect(scanTextForSecrets(`token ${RETIRED["BROWSER_USE_API_KEY"]}`)).toContain("browser_use_key");
    expect(scanTextForSecrets("bu_short")).not.toContain("browser_use_key");
  });
});
