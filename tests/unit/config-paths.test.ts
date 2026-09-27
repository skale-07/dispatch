import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentDir,
  dataRoot,
  dataRootEnv,
  dotenvPath,
  enginePaths,
  frontendDistDir,
  installMode,
  packageRoot,
  promptsDir,
  resolveDataPath,
  resourceRoot,
} from "../../src/config/paths.js";

/**
 * The two-root paths seam (UNIT_CONFIRMED). The claim that matters: with no
 * DISPATCH_* variable set, every path is exactly what the engine computed
 * before this module existed, so the operator's repo checkout — and the
 * nightly loop that runs from it — is untouched by the desktop work.
 */
const NONE: Record<string, string | undefined> = {};
const repoRoot = process.cwd();

describe("checkout mode: nothing moved", () => {
  it("code-side assets still hang off the working directory", () => {
    expect(promptsDir(NONE)).toBe(path.join(process.cwd(), "prompts"));
    expect(frontendDistDir(NONE)).toBe(path.resolve(process.cwd(), "frontend", "dist"));
    expect(agentDir(NONE)).toBe(path.join(process.cwd(), "agent"));
  });

  it("path settings resolve exactly as path.resolve always did", () => {
    for (const setting of [
      "data/app.sqlite",
      "artifacts",
      "private",
      "private/candidate/resumes/default.pdf",
      "data/events/applications.jsonl",
      "private/tenants",
    ]) {
      expect(resolveDataPath(setting, NONE)).toBe(path.resolve(setting));
    }
    const absolute = path.join(os.tmpdir(), "elsewhere", "app.sqlite");
    expect(resolveDataPath(absolute, NONE)).toBe(absolute);
  });

  it("the env file is still the one beside the package", () => {
    expect(packageRoot()).toBe(repoRoot);
    expect(dotenvPath(NONE)).toBe(path.join(repoRoot, ".env"));
  });

  it("reports checkout and no roots", () => {
    expect(installMode(NONE)).toBe("checkout");
    expect(dataRoot(NONE)).toBeNull();
    expect(resourceRoot(NONE)).toBeNull();
    expect(installMode({ DISPATCH_INSTALL_MODE: "  " })).toBe("checkout");
    expect(dataRoot({ DISPATCH_DATA_ROOT: "   " })).toBeNull();
  });
});

describe("packaged mode: everything relocates through two roots", () => {
  const data = path.join(os.tmpdir(), "dispatch-data-root");
  const resources = path.join(os.tmpdir(), "dispatch-resources");
  const env = {
    DISPATCH_INSTALL_MODE: "packaged",
    DISPATCH_DATA_ROOT: data,
    DISPATCH_RESOURCE_ROOT: resources,
  };

  it("assets come from the resource root, settings from the data root", () => {
    expect(installMode(env)).toBe("packaged");
    expect(promptsDir(env)).toBe(path.join(resources, "prompts"));
    expect(frontendDistDir(env)).toBe(path.join(resources, "frontend", "dist"));
    expect(agentDir(env)).toBe(path.join(resources, "agent"));
    expect(resolveDataPath("data/app.sqlite", env)).toBe(path.join(data, "data", "app.sqlite"));
    expect(dotenvPath(env)).toBe(path.join(data, ".env"));
  });

  it("an explicit DOTENV_PATH wins over both defaults", () => {
    const explicit = path.join(os.tmpdir(), "custom.env");
    expect(dotenvPath({ ...env, DOTENV_PATH: explicit })).toBe(explicit);
    expect(dotenvPath({ DOTENV_PATH: explicit })).toBe(explicit);
  });

  it("every engine path lies inside the data root", () => {
    const p = enginePaths(data);
    for (const [name, value] of Object.entries(p)) {
      const rel = path.relative(p.root, value);
      expect(rel.startsWith(".."), `${name} escapes the root`).toBe(false);
      expect(path.isAbsolute(rel), `${name} escapes the root`).toBe(false);
    }
    expect(p.dbPath).toBe(path.join(data, "data", "app.sqlite"));
    expect(p.settingsPath).toBe(path.join(data, "settings.json"));
  });

  it("dataRootEnv emits exactly the relocation keys, and the shell's settings beat a stray env file", () => {
    const e = dataRootEnv(data);
    expect(Object.keys(e).sort()).toEqual(
      [
        "ARTIFACTS_DIR",
        "DATABASE_PATH",
        "DEFAULT_RESUME_PATH",
        "DISPATCH_DATA_ROOT",
        "DOTENV_OVERRIDE",
        "DOTENV_PATH",
        "JSONL_EVENTS_PATH",
        "PRIVATE_DIR",
        "TENANTS_ROOT",
      ].sort(),
    );
    expect(e["DOTENV_OVERRIDE"]).toBe("false");
    for (const key of ["DATABASE_PATH", "PRIVATE_DIR", "ARTIFACTS_DIR", "DEFAULT_RESUME_PATH", "JSONL_EVENTS_PATH", "TENANTS_ROOT", "DOTENV_PATH"]) {
      expect(path.isAbsolute(e[key] ?? ""), key).toBe(true);
      expect((e[key] ?? "").startsWith(path.resolve(data)), key).toBe(true);
    }
    // and each one resolves to itself, so config needs no second code path
    expect(resolveDataPath(e["DATABASE_PATH"] ?? "", e)).toBe(e["DATABASE_PATH"]);
  });
});

describe("the working-directory census is frozen", () => {
  /**
   * Every read of the working directory outside the seam is a place the
   * packaged app can go wrong. This pins today's count per top-level source
   * directory: adding one fails here, and the fix is to ask the paths
   * module instead. Lowering a number (by routing a site through the seam)
   * is always welcome — update the map in the same commit.
   */
  const FROZEN: Record<string, number> = {
    applications: 1,
    automation: 2,
    cli: 2,
    config: 1,
    console: 1,
    recorder: 3,
    sandbox: 2,
    storage: 1,
    tenants: 5,
    util: 1,
  };
  const NEEDLE = ["process", "cwd()"].join(".");

  function count(dir: string): number {
    let n = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) n += count(full);
      else if (entry.name.endsWith(".ts")) n += fs.readFileSync(full, "utf8").split(NEEDLE).length - 1;
    }
    return n;
  }

  it("no source directory gained a working-directory read", () => {
    const srcRoot = path.join(repoRoot, "src");
    const actual: Record<string, number> = {};
    for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const n = count(path.join(srcRoot, entry.name));
      if (n > 0) actual[entry.name] = n;
    }
    expect(actual).toEqual(FROZEN);
  });
});
