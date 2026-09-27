import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { engineEntryInvocation } from "../../src/util/engineEntry.js";
import { defaultConsoleRunnerInvocation } from "../../src/console/runManager.js";

/**
 * How another engine process is started (UNIT_CONFIRMED). Three runtimes,
 * one function; the checkout branch must stay exactly what the run manager
 * used before, because that is what the operator's console starts today.
 */
const NONE: Record<string, string | undefined> = {};

describe("engineEntryInvocation", () => {
  it("checkout: node + the tsx entry + the TypeScript source, as before", () => {
    const inv = engineEntryInvocation("console/runner", NONE);
    expect(inv.command).toBe(process.execPath);
    expect(inv.args).toHaveLength(2);
    expect(inv.args[0]).toMatch(/tsx/);
    expect(inv.args[1]).toBe(path.join("src", "console", "runner.ts"));

    const cli = engineEntryInvocation("cli/index", NONE);
    expect(cli.args[1]).toBe(path.join("src", "cli", "index.ts"));
  });

  it("the run manager's default is that same invocation", () => {
    expect(defaultConsoleRunnerInvocation()).toEqual(engineEntryInvocation("console/runner"));
  });

  it("from a dist/ tree: the compiled entry beside it, and no tsx", () => {
    const appRoot = path.join(os.tmpdir(), "dispatch-app");
    const here = pathToFileURL(path.join(appRoot, "dist", "util", "engineEntry.js")).href;
    const inv = engineEntryInvocation("console/runner", NONE, here);
    expect(inv.command).toBe(process.execPath);
    expect(inv.args).toEqual([path.join(appRoot, "dist", "console", "runner.js")]);
  });

  it("uses the LAST dist segment, so a checkout that lives under a folder named dist still works", () => {
    const appRoot = path.join(os.tmpdir(), "dist", "workspace");
    const here = pathToFileURL(path.join(appRoot, "dist", "util", "engineEntry.js")).href;
    const inv = engineEntryInvocation("cli/index", NONE, here);
    expect(inv.args).toEqual([path.join(appRoot, "dist", "cli", "index.js")]);
  });

  it("packaged: the shell's entry directory wins over everything", () => {
    const dir = path.join(os.tmpdir(), "bundle", "app.asar", "dist");
    const here = pathToFileURL(path.join(os.tmpdir(), "x", "dist", "util", "engineEntry.js")).href;
    const inv = engineEntryInvocation("console/runner", { DISPATCH_RUNNER_ENTRY_DIR: dir }, here);
    expect(inv.args).toEqual([path.join(dir, "console", "runner.js")]);
    // blank is not a directory
    const blank = engineEntryInvocation("console/runner", { DISPATCH_RUNNER_ENTRY_DIR: "   " });
    expect(blank.args[1]).toBe(path.join("src", "console", "runner.ts"));
  });
});
