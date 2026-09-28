import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeDesktopEnv, defaultDesktopSettings, desktopChildBaseEnv } from "../../src/console/desktopEnv.js";
import { GATED_FLAG_KEYS } from "../../src/console/flagCeiling.js";
import { engineEntryInvocation } from "../../src/util/engineEntry.js";

/**
 * The release gate for the desktop app (plan M11). Intentionally heavy: it
 * COMPILES the engine the way the desktop build does and starts the
 * compiled runner as its own process, in packaged mode, with the
 * environment the shell would compose for a first launch.
 *
 * What it proves (FIXTURE_CONFIRMED — a real process, no browser, no
 * network): the compiled tree loads as ES modules; configuration comes from
 * the composed environment and not from the repo's env file; every
 * capability is off; the database and its migrations land under the user's
 * data root; and nothing is written into the repo.
 *
 * What it does not prove: anything about Electron itself. The child here is
 * plain Node; inside the app it is the Electron binary run as Node.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const BUILD_TIMEOUT_MS = 5 * 60 * 1000;

type Frame = { jaa_frame: string; [key: string]: unknown };

function frames(stdout: string): Frame[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('{"jaa_frame"'))
    .map((line) => JSON.parse(line) as Frame);
}

describe("the compiled runner in packaged mode", () => {
  let work: string;
  let out: string;
  let dataRoot: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-packaged-"));
    out = path.join(work, "app");
    dataRoot = path.join(work, "user data"); // a space, as in a real profile path
    fs.mkdirSync(dataRoot, { recursive: true });

    const require = createRequire(import.meta.url);
    const tsc = require.resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", path.join(ROOT, "desktop", "tsconfig.json"), "--outDir", out, "--sourceMap", "false"], {
      cwd: ROOT,
      stdio: "pipe",
      timeout: BUILD_TIMEOUT_MS,
    });
    fs.cpSync(
      path.join(ROOT, "src", "storage", "db", "migrations"),
      path.join(out, "src", "storage", "db", "migrations"),
      { recursive: true },
    );
    fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ type: "module" }));
    // The compiled tree resolves its dependencies the way the packaged app does: upward.
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(work, "node_modules"), "junction");

    // Exactly what the shell composes on a first launch — with a hostile parent environment.
    const composed = composeDesktopEnv(
      {
        PATH: process.env["PATH"],
        SystemRoot: process.env["SystemRoot"],
        TEMP: process.env["TEMP"],
        TMP: process.env["TMP"],
        USERPROFILE: process.env["USERPROFILE"],
        APPDATA: process.env["APPDATA"],
        LOCALAPPDATA: process.env["LOCALAPPDATA"],
        HOME: process.env["HOME"],
        // none of these may survive
        SUBMIT_ENABLED: "true",
        FORM_FILL_ENABLED: "true",
        AUTOMATION_ENABLED: "true",
        DRY_RUN: "false",
        SUPABASE_SERVICE_ROLE_KEY: "must-not-survive",
        ANTHROPIC_API_KEY: "must-not-survive",
      },
      defaultDesktopSettings(),
      {},
      {
        dataRoot,
        resourceRoot: out,
        runnerEntryDir: path.join(out, "src"),
        codeVersion: "0.0.0-test",
        consolePort: 51234,
      },
    );
    env = desktopChildBaseEnv(composed);
  }, BUILD_TIMEOUT_MS + 30_000);

  afterAll(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  const run = (kind: string, args: Record<string, unknown>) => {
    const argsPath = path.join(work, `args-${kind}.json`);
    const reportPath = path.join(work, `report-${kind}.json`);
    fs.writeFileSync(argsPath, JSON.stringify({ ...args, report_path: reportPath }));
    const invocation = engineEntryInvocation("console/runner", env);
    const result = spawnSync(invocation.command, [...invocation.args, kind, "--args", argsPath], {
      cwd: dataRoot,
      env,
      encoding: "utf8",
      timeout: 90_000,
      windowsHide: true,
    });
    return { ...result, frames: frames(result.stdout ?? ""), invocation };
  };

  it("the shell's entry directory names the compiled runner", () => {
    const invocation = engineEntryInvocation("console/runner", env);
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.args).toEqual([path.join(out, "src", "console", "runner.js")]);
    expect(fs.existsSync(invocation.args[0]!)).toBe(true);
    expect(fs.existsSync(path.join(out, "src", "cli", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(out, "desktop", "main", "index.js"))).toBe(true);
  });

  it("starts, says hello with every capability off, and stops where the work would begin", () => {
    const before = fs.existsSync(path.join(ROOT, "data", "app.sqlite")) ? fs.statSync(path.join(ROOT, "data", "app.sqlite")).mtimeMs : null;
    const r = run("nav", {});
    expect(r.error, String(r.error)).toBeUndefined();
    expect(r.stderr ?? "").not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module|ERR_REQUIRE_ESM|SyntaxError/);

    const hello = r.frames.find((f) => f.jaa_frame === "hello");
    expect(hello, r.stderr).toBeDefined();
    expect(hello!["kind"]).toBe("nav");
    const gates = hello!["gates"] as Record<string, boolean>;
    for (const key of GATED_FLAG_KEYS) expect(gates[key], key).toBe(false);
    expect(gates["DRY_RUN"]).toBe(true);

    // the run itself refuses: there is no application to open
    const error = r.frames.find((f) => f.jaa_frame === "error");
    expect(String(error?.["message"])).toMatch(/nav requires application_id/);
    expect(r.status).toBe(1);

    // state landed under the user's data root, migrated — and the repo's own database was not touched
    const db = path.join(dataRoot, "data", "app.sqlite");
    expect(fs.existsSync(db)).toBe(true);
    // (the file's size says nothing: in WAL mode the pages are still in the -wal file)
    const opened = new Database(db, { readonly: true });
    try {
      const tables = (opened.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (t) => t.name,
      );
      for (const table of ["applications", "jobs", "review_items"]) expect(tables, table).toContain(table);
      expect(opened.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 0 });
    } finally {
      opened.close();
    }
    if (before !== null) expect(fs.statSync(path.join(ROOT, "data", "app.sqlite")).mtimeMs).toBe(before);
  });

  it("an unknown kind is refused with the list the console uses", () => {
    const r = run("format_disk", {});
    expect(r.status).toBe(2);
    expect(String(r.frames[0]?.["message"])).toMatch(/^usage: runner <.*login_verify.*> --args <file>$/);
    expect(r.frames.some((f) => f.jaa_frame === "hello")).toBe(false);
  });

  it("the child is given no server-side key and no provider key", () => {
    for (const key of ["SUPABASE_SERVICE_ROLE_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "TENANT_MASTER_KEY"]) {
      expect(env[key], key).toBeUndefined();
    }
    expect(env["ELECTRON_RUN_AS_NODE"]).toBe("1");
    expect(env["DISPATCH_INSTALL_MODE"]).toBe("packaged");
    expect(env["DISPATCH_DATA_ROOT"]).toBe(dataRoot);
    expect(env["DOTENV_OVERRIDE"]).toBe("false");
  });
});
