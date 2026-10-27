import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the engine's files live, in both runtime modes (plan
 * valiant-orbiting-torvalds, 2026-09-23).
 *
 *   checkout  the operator runs the engine from the repo (`npm run ...`),
 *             config from the repo's `.env`, state under the working
 *             directory. This is every run before 2026-09-27.
 *   packaged  the same engine inside the desktop shell: code-side assets
 *             under a RESOURCE root (the app bundle), everything the user
 *             owns under a DATA root (the OS application-data folder),
 *             settings from the shell instead of an env file.
 *
 * The rule that keeps the two from drifting: this module is the ONLY place
 * that turns a mode into a path, and with no DISPATCH_* variable set every
 * function returns exactly what the engine computed before the module
 * existed — the working directory for assets and data, the repo root for
 * the env file. `tests/unit/config-paths.test.ts` pins that equality and
 * freezes the census of working-directory reads elsewhere in `src/`.
 *
 * Nothing here reads config (no import of ./env.js): env.ts imports THIS.
 */
export type InstallMode = "checkout" | "packaged";

type Env = Record<string, string | undefined>;

function clean(value: string | undefined): string | null {
  const t = (value ?? "").trim();
  return t === "" ? null : t;
}

export function installMode(env: Env = process.env): InstallMode {
  return clean(env["DISPATCH_INSTALL_MODE"])?.toLowerCase() === "packaged" ? "packaged" : "checkout";
}

/**
 * Two levels above this module: the repo root from `src/config`, and the
 * app root from `dist/config` — the same place the env file has always
 * been looked for.
 */
export function packageRoot(here: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(here)), "..", "..");
}

/** The bundle root the shell names, or null in checkout mode. */
export function resourceRoot(env: Env = process.env): string | null {
  const v = clean(env["DISPATCH_RESOURCE_ROOT"]);
  return v ? path.resolve(v) : null;
}

/** The user-data root the shell names, or null in checkout mode. */
export function dataRoot(env: Env = process.env): string | null {
  const v = clean(env["DISPATCH_DATA_ROOT"]);
  return v ? path.resolve(v) : null;
}

/** Code-side assets hang off the resource root, else the working directory. */
function resourceBase(env: Env): string {
  return resourceRoot(env) ?? process.cwd();
}

export function promptsDir(env: Env = process.env): string {
  return path.join(resourceBase(env), "prompts");
}

export function frontendDistDir(env: Env = process.env): string {
  return path.resolve(resourceBase(env), "frontend", "dist");
}

export function agentDir(env: Env = process.env): string {
  return path.join(resourceBase(env), "agent");
}

/** The committed JobRight site map (docs/jobright-sitemap): read by navigation, the sidecar and dev sessions. */
export function sitemapDocsDir(env: Env = process.env): string {
  return path.join(resourceBase(env), "docs", "jobright-sitemap");
}

/**
 * The env file: an explicit DOTENV_PATH wins; a data root carries its own
 * (normally absent, so process env seeded by the shell is what loads);
 * otherwise the file beside the package, as always.
 */
export function dotenvPath(env: Env = process.env, here: string = import.meta.url): string {
  const explicit = clean(env["DOTENV_PATH"]);
  if (explicit) return path.resolve(explicit);
  const data = dataRoot(env);
  if (data) return path.join(data, ".env");
  return path.join(packageRoot(here), ".env");
}

/**
 * A path-like SETTING (DATABASE_PATH, PRIVATE_DIR, ...): absolute values
 * pass through; relative ones resolve against the data root when there is
 * one, else the working directory.
 */
export function resolveDataPath(setting: string, env: Env = process.env): string {
  const base = dataRoot(env);
  return base ? path.resolve(base, setting) : path.resolve(setting);
}

/** The layout under one data root — the single-user shape of `tenantPaths`. */
export type EnginePaths = {
  root: string;
  dataDir: string;
  dbPath: string;
  jsonlEventsPath: string;
  privateDir: string;
  candidateDir: string;
  authDir: string;
  browserProfilesDir: string;
  defaultResumePath: string;
  tenantsRoot: string;
  artifactsDir: string;
  runsDir: string;
  logsDir: string;
  settingsPath: string;
  cloudSessionPath: string;
  envFilePath: string;
};

export function enginePaths(root: string): EnginePaths {
  const base = path.resolve(root);
  const privateDir = path.join(base, "private");
  const artifactsDir = path.join(base, "artifacts");
  return {
    root: base,
    dataDir: path.join(base, "data"),
    dbPath: path.join(base, "data", "app.sqlite"),
    jsonlEventsPath: path.join(base, "data", "events", "applications.jsonl"),
    privateDir,
    candidateDir: path.join(privateDir, "candidate"),
    authDir: path.join(privateDir, "auth"),
    browserProfilesDir: path.join(privateDir, "browser-profiles"),
    defaultResumePath: path.join(privateDir, "candidate", "resumes", "default.pdf"),
    tenantsRoot: path.join(privateDir, "tenants"),
    artifactsDir,
    runsDir: path.join(artifactsDir, "console", "runs"),
    logsDir: path.join(base, "logs"),
    settingsPath: path.join(base, "settings.json"),
    cloudSessionPath: path.join(privateDir, "auth", "cloud-session.safestorage"),
    envFilePath: path.join(base, ".env"),
  };
}

/**
 * The environment a process rooted at `root` must carry. These are the
 * relocation keys `composeTenantChildEnv` already proved sufficient, plus
 * the two that keep a stray env file from beating the shell's settings.
 */
export function dataRootEnv(root: string): Record<string, string> {
  const p = enginePaths(root);
  return {
    DISPATCH_DATA_ROOT: p.root,
    DATABASE_PATH: p.dbPath,
    PRIVATE_DIR: p.privateDir,
    ARTIFACTS_DIR: p.artifactsDir,
    DEFAULT_RESUME_PATH: p.defaultResumePath,
    JSONL_EVENTS_PATH: p.jsonlEventsPath,
    TENANTS_ROOT: p.tenantsRoot,
    DOTENV_PATH: p.envFilePath,
    DOTENV_OVERRIDE: "false",
  };
}
