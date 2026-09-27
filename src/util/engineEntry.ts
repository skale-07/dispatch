import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * How to start another engine process, in every runtime.
 *
 *   checkout           `node <tsx/cli> src/<entry>.ts` — unchanged: the repo
 *                      runs TypeScript directly.
 *   compiled (dist/)   `node dist/<entry>.js` — when THIS module is itself
 *                      running from a `dist/` tree there is no tsx and no
 *                      `src/` to point it at.
 *   packaged           the shell names the entry directory outright with
 *                      DISPATCH_RUNNER_ENTRY_DIR (inside the app bundle).
 *
 * `command` is always `process.execPath`. Under the desktop shell that is
 * the Electron binary; the shell adds ELECTRON_RUN_AS_NODE=1 to the child
 * environment so it behaves as plain Node — this module does not know or
 * care about Electron.
 *
 * Do not point at `node_modules/.bin/tsx`: on Windows that path has no
 * extension and libuv reports ENOENT (exit -4058). `node` + the resolved
 * `tsx/cli` entry works on every platform without a shell.
 */
export type EngineEntry = "console/runner" | "cli/index";

export type EngineInvocation = { command: string; args: string[] };

type Env = Record<string, string | undefined>;

export function engineEntryInvocation(
  entry: EngineEntry,
  env: Env = process.env,
  here: string = import.meta.url,
): EngineInvocation {
  const segments = entry.split("/");

  const explicit = (env["DISPATCH_RUNNER_ENTRY_DIR"] ?? "").trim();
  if (explicit !== "") {
    return {
      command: process.execPath,
      args: [`${path.join(path.resolve(explicit), ...segments)}.js`],
    };
  }

  const file = fileURLToPath(here);
  const marker = `${path.sep}dist${path.sep}`;
  const at = file.lastIndexOf(marker);
  if (at >= 0) {
    const distRoot = file.slice(0, at + marker.length - 1);
    return {
      command: process.execPath,
      args: [`${path.join(distRoot, ...segments)}.js`],
    };
  }

  const require = createRequire(import.meta.url);
  let tsxCli: string;
  try {
    tsxCli = require.resolve("tsx/cli");
  } catch {
    // Fallback when package exports are unusual — still portable.
    tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  }
  return {
    command: process.execPath,
    args: [tsxCli, `${path.join("src", ...segments)}.ts`],
  };
}
