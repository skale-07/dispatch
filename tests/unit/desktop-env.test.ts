import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  composeDesktopEnv,
  defaultDesktopSettings,
  DESKTOP_FORCED_OFF,
  DESKTOP_FORCED_SETTINGS,
  DESKTOP_NEVER_PRESENT,
  DESKTOP_USER_FLAGS,
  desktopChildBaseEnv,
  desktopFlagReport,
  parseDesktopSettings,
  type DesktopRoots,
} from "../../src/console/desktopEnv.js";
import { composeChildEnv, GATED_FLAG_KEYS, readCeiling } from "../../src/console/flagCeiling.js";

/**
 * The desktop shell's environment (UNIT_CONFIRMED). The shell has no env
 * file, so the user's settings are turned into the same ceiling an
 * operator's `.env` provides. The invariants: nothing inherited can raise
 * the ceiling, nothing unsupported can be turned on, and no server-side
 * key survives into the shell or a child.
 */
const roots: DesktopRoots = {
  dataRoot: path.join(os.tmpdir(), "dispatch-user-data"),
  resourceRoot: path.join(os.tmpdir(), "dispatch-bundle"),
  runnerEntryDir: path.join(os.tmpdir(), "dispatch-bundle", "dist"),
  codeVersion: "0.1.0",
  consolePort: 51234,
};

/** An environment that tries everything: every flag on, every key present. */
function hostile(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", DRY_RUN: "false" };
  for (const key of GATED_FLAG_KEYS) env[key] = "true";
  for (const key of DESKTOP_NEVER_PRESENT) env[key] = "inherited-value";
  env["TENANT_ENGINE_ENABLED"] = "true";
  env["REMOTE_BROWSER_ENABLED"] = "true";
  env["CONSOLE_HOSTED_MODE_ENABLED"] = "true";
  env["CONSOLE_HOST"] = "0.0.0.0";
  env["LLM_PROVIDER"] = "openai";
  return env;
}

describe("the flag lists partition every gated flag", () => {
  it("each gated flag is user-settable or forced off, never both, never neither", () => {
    const user = new Set<string>(DESKTOP_USER_FLAGS);
    const forced = new Set<string>(Object.keys(DESKTOP_FORCED_OFF));
    for (const key of GATED_FLAG_KEYS) {
      expect(user.has(key) !== forced.has(key), `${key} must be in exactly one list`).toBe(true);
    }
    expect(user.size + forced.size).toBe(GATED_FLAG_KEYS.length);
    for (const reason of Object.values(DESKTOP_FORCED_OFF)) expect((reason ?? "").length).toBeGreaterThan(20);
  });
});

describe("composeDesktopEnv", () => {
  it("a first launch grants nothing, whatever the process inherited", () => {
    const env = composeDesktopEnv(hostile(), defaultDesktopSettings(), {}, roots);
    for (const key of GATED_FLAG_KEYS) expect(env[key], key).toBe("false");
    expect(env["DRY_RUN"]).toBe("true");
    const ceiling = readCeiling(env);
    expect(Object.values(ceiling.flags).some(Boolean)).toBe(false);
    expect(ceiling.live_mode_available).toBe(false);
  });

  it("turns on exactly what the user turned on, and nothing the build cannot grant", () => {
    const { settings, problems } = parseDesktopSettings({
      live_mode: true,
      flags: {
        FORM_FILL_ENABLED: true,
        SUBMIT_ENABLED: true,
        GMAIL_DRAFTS_ENABLED: false,
        ARTIFACT_AUTOPUSH_ENABLED: true,
        TRIAGE_ACT_ENABLED: true,
        NOT_A_FLAG: true,
      },
    });
    expect(problems.join(" ")).toMatch(/ARTIFACT_AUTOPUSH_ENABLED/);
    expect(problems.join(" ")).toMatch(/NOT_A_FLAG/);
    const env = composeDesktopEnv(hostile(), settings, {}, roots);
    const on = GATED_FLAG_KEYS.filter((k) => env[k] === "true");
    expect([...on].sort()).toEqual(["FORM_FILL_ENABLED", "SUBMIT_ENABLED"]);
    expect(env["DRY_RUN"]).toBe("false");
  });

  it("no server-side or foreign key survives, and pinned settings win", () => {
    const env = composeDesktopEnv(hostile(), defaultDesktopSettings(), {}, roots);
    for (const key of DESKTOP_NEVER_PRESENT) expect(env[key], key).toBeUndefined();
    for (const [key, value] of Object.entries(DESKTOP_FORCED_SETTINGS)) expect(env[key], key).toBe(value);
    expect(env["LLM_PROVIDER"]).toBeUndefined();
    expect(env["PATH"]).toBe("/usr/bin");
  });

  it("relocates the engine under the two roots", () => {
    const env = composeDesktopEnv({}, defaultDesktopSettings(), {}, roots);
    expect(env["DISPATCH_DATA_ROOT"]).toBe(path.resolve(roots.dataRoot));
    expect(env["DISPATCH_RESOURCE_ROOT"]).toBe(roots.resourceRoot);
    expect(env["DISPATCH_RUNNER_ENTRY_DIR"]).toBe(roots.runnerEntryDir);
    expect(env["DATABASE_PATH"]).toBe(path.join(path.resolve(roots.dataRoot), "data", "app.sqlite"));
    expect(env["DOTENV_OVERRIDE"]).toBe("false");
    expect(env["CODE_VERSION"]).toBe("0.1.0");
    expect(env["CONSOLE_PORT"]).toBe("51234");
  });

  it("debug browsers are loopback, on the user's ports", () => {
    const { settings } = parseDesktopSettings({ agent_cdp_port: 9333, outreach_cdp_port: 9334, browser_channel: "msedge" });
    const env = composeDesktopEnv({}, settings, {}, roots);
    expect(env["AGENT_CDP_URL"]).toBe("http://127.0.0.1:9333");
    expect(env["OUTREACH_CDP_URL"]).toBe("http://127.0.0.1:9334");
    expect(env["BROWSER_CHANNEL"]).toBe("msedge");

    const shared = parseDesktopSettings({ agent_cdp_port: 9333, outreach_cdp_port: 9333 });
    expect(shared.problems.join(" ")).toMatch(/share the applier's browser/);
    expect(composeDesktopEnv({}, shared.settings, {}, roots)["OUTREACH_CDP_URL"]).toBe("");
  });

  it("the model goes through the proxy; a direct key needs developer mode", () => {
    const viaProxy = composeDesktopEnv(hostile(), defaultDesktopSettings(), { llmProxyUrl: "https://api.example.test", anthropicApiKey: "dev-key" }, roots);
    expect(viaProxy["LLM_PROVIDER"]).toBe("proxy");
    // the applier's stable blocks stay cached from one form to the next, whatever the shell had set
    expect(viaProxy["LLM_CACHE_TTL_APPLIER"]).toBe("1h");
    // the first release applies only through the families it fills comfortably, whatever the shell had set
    expect(viaProxy["ATS_ALLOWLIST"]).toBe("greenhouse,lever,ashby,workday");
    expect(viaProxy["LLM_PROXY_URL"]).toBe("https://api.example.test");
    expect(viaProxy["ANTHROPIC_API_KEY"]).toBeUndefined();

    const notDev = composeDesktopEnv({}, defaultDesktopSettings(), { anthropicApiKey: "dev-key" }, roots);
    expect(notDev["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(notDev["LLM_PROVIDER"]).toBeUndefined();

    const dev = composeDesktopEnv({}, parseDesktopSettings({ developer_mode: true }).settings, { anthropicApiKey: "dev-key" }, roots);
    expect(dev["LLM_PROVIDER"]).toBe("anthropic");
    expect(dev["ANTHROPIC_API_KEY"]).toBe("dev-key");
  });

  it("candidate key: the shell's unsealed key when given, else the OS-native provider", () => {
    const native = composeDesktopEnv(hostile(), defaultDesktopSettings(), {}, roots);
    expect(native["CANDIDATE_KEY_PROVIDER"]).toBe("dpapi");
    expect(native["DISPATCH_CANDIDATE_KEY"]).toBeUndefined();
    const sealed = composeDesktopEnv({}, defaultDesktopSettings(), { candidateKeyHex: "ab".repeat(32) }, roots);
    expect(sealed["CANDIDATE_KEY_PROVIDER"]).toBe("desktop");
    expect(sealed["DISPATCH_CANDIDATE_KEY"]).toBe("ab".repeat(32));
  });

  it("candidate key unavailable: a provider that can be given no key, so it refuses instead of falling back", () => {
    const closed = composeDesktopEnv(
      { ...hostile(), DISPATCH_CANDIDATE_KEY: "cd".repeat(32), CANDIDATE_DATA_KEY: "x", ALLOW_INSECURE_CANDIDATE_KEY: "1" },
      defaultDesktopSettings(),
      { candidateKeyUnavailable: true },
      roots,
    );
    expect(closed["CANDIDATE_KEY_PROVIDER"]).toBe("none");
    expect(closed["DISPATCH_CANDIDATE_KEY"]).toBeUndefined();
    expect(closed["CANDIDATE_DATA_KEY"]).toBeUndefined();
    expect(closed["ALLOW_INSECURE_CANDIDATE_KEY"]).toBeUndefined();
    // a key, when there is one, wins over the flag
    const both = composeDesktopEnv({}, defaultDesktopSettings(), { candidateKeyHex: "ab".repeat(32), candidateKeyUnavailable: true }, roots);
    expect(both["DISPATCH_CANDIDATE_KEY"]).toBe("ab".repeat(32));
  });

  it("a child can only narrow the shell's ceiling", () => {
    const { settings } = parseDesktopSettings({ live_mode: true, flags: { FORM_FILL_ENABLED: true } });
    const shell = composeDesktopEnv(hostile(), settings, {}, roots);
    const base = desktopChildBaseEnv(shell);
    expect(base["ELECTRON_RUN_AS_NODE"]).toBe("1");
    const greedy = Object.fromEntries(GATED_FLAG_KEYS.map((k) => [k, true]));
    const child = composeChildEnv(base, readCeiling(shell), { flags: greedy, live_mode: true });
    expect(GATED_FLAG_KEYS.filter((k) => child[k] === "true")).toEqual(["FORM_FILL_ENABLED"]);
    // an unarmed run can never submit without the confirmation
    expect(child["SUBMIT_REQUIRES_LOCAL_CONFIRMATION"]).toBe("true");
    expect(child["MAX_UNATTENDED_SUBMISSIONS_PER_RUN"]).toBe("0");
  });
});

describe("settings parsing", () => {
  it("unreadable settings are the defaults, with the problem named", () => {
    const bad = parseDesktopSettings({ browser_channel: "firefox", agent_cdp_port: 80 });
    expect(bad.settings).toEqual(defaultDesktopSettings());
    expect(bad.problems.join(" ")).toMatch(/browser_channel/);
    expect(parseDesktopSettings(null).settings).toEqual(defaultDesktopSettings());
    expect(parseDesktopSettings("nonsense").settings).toEqual(defaultDesktopSettings());
  });

  it("the flag report has one row per gated flag and explains every refusal", () => {
    const rows = desktopFlagReport(parseDesktopSettings({ flags: { SUBMIT_ENABLED: true } }).settings);
    expect(rows.map((r) => r.key)).toEqual([...GATED_FLAG_KEYS]);
    expect(rows.find((r) => r.key === "SUBMIT_ENABLED")?.state).toBe("on");
    expect(rows.find((r) => r.key === "FORM_FILL_ENABLED")?.state).toBe("off");
    const forced = rows.filter((r) => r.state === "forced_off");
    expect(forced.length).toBe(Object.keys(DESKTOP_FORCED_OFF).length);
    for (const r of forced) {
      expect(r.user_settable).toBe(false);
      expect(r.reason).not.toBeNull();
    }
  });
});
