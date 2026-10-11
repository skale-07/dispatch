import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach } from "vitest";
import { resetConfigCache } from "../../src/config/index.js";

/**
 * A throwaway SQLite file for every test in the enclosing describe.
 *
 * Night35 (2026-10-11): the fixture fills (`runAtsLiveFill` against
 * localhost:4599 and the acme Lever/Ashby pages) record their fill runs
 * through `recordFillRun`, which opens the DEFAULT database when none is
 * passed — the operator's own data/app.sqlite in a checkout. By the time
 * this was found, 3,027 of its 3,913 fill_runs rows and 15,333 of its
 * field outcomes were fixture data, counted by every fill-quality tally and
 * the cloud field signals. The fill env isolation helper guards the flags;
 * this guards the database the same way: set before the config is read,
 * restored and removed after.
 */
export function useIsolatedDatabase(label = "jaa-isolated"): { path: () => string; artifactsDir: () => string } {
  let dbPath = "";
  let artifactsDir = "";
  let previous: string | undefined;
  let previousArtifacts: string | undefined;
  beforeEach(() => {
    previous = process.env.DATABASE_PATH;
    previousArtifacts = process.env.ARTIFACTS_DIR;
    dbPath = path.join(os.tmpdir(), `${label}-${randomUUID()}.sqlite`);
    // The same fills write their live-executed reports under the artifacts
    // dir (artifacts/ats-fill/<ats>-live/): a fixture report must never be
    // the "newest live report" an operator or an agent reads.
    artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-art-`));
    process.env.DATABASE_PATH = dbPath;
    process.env.ARTIFACTS_DIR = artifactsDir;
    resetConfigCache();
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    if (previousArtifacts === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = previousArtifacts;
    resetConfigCache();
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        fs.rmSync(p, { force: true });
      } catch {
        // still open on Windows — the OS temp dir is cleaned later
      }
    }
    fs.rmSync(artifactsDir, { recursive: true, force: true });
  });
  return { path: () => dbPath, artifactsDir: () => artifactsDir };
}
