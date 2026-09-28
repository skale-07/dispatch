import fs from "node:fs";
import path from "node:path";
import type { Sealer } from "./cloudSession.js";

/**
 * The key that protects the candidate's data on this device.
 *
 * 32 random bytes, made once, kept sealed by the operating system's own
 * store (Electron safeStorage: DPAPI on Windows, Keychain on macOS). Only
 * the app's main process can open it; it hands the key to the engine
 * through the environment, per process, never written anywhere else.
 *
 * Three outcomes, and no others:
 *
 *   sealed       the key, opened (or made, then read back) — provider `desktop`
 *   native       this device already protects its data with the older
 *                Windows-only key; that key stays in charge, so what it
 *                sealed stays readable
 *   unavailable  there is a key file that cannot be opened, or no store to
 *                seal one. Nothing is made, nothing is replaced, and
 *                protected data is not read or written: fail closed.
 *
 * A key file is never overwritten: replacing it would strand everything
 * it sealed.
 *
 * No Electron import here: the sealer is injected, so this is tested as
 * plain Node.
 */

export type CandidateKey =
  | { kind: "sealed"; hex: string; created: boolean }
  | { kind: "native"; reason: string }
  | { kind: "unavailable"; problem: string };

const KEY_HEX = /^[0-9a-f]{64}$/;

export function candidateKeyFiles(privateDir: string): { sealed: string; native: string } {
  const dir = path.join(privateDir, "candidate");
  return { sealed: path.join(dir, "master.key.safestorage"), native: path.join(dir, "master.key.dpapi") };
}

function open(file: string, sealer: Sealer): string | null {
  try {
    const hex = sealer.open(fs.readFileSync(file));
    return KEY_HEX.test(hex) ? hex : null;
  } catch {
    return null;
  }
}

export function loadOrCreateCandidateKey(deps: {
  privateDir: string;
  sealer: Sealer;
  platform: NodeJS.Platform;
  random: (bytes: number) => Buffer;
}): CandidateKey {
  const files = candidateKeyFiles(deps.privateDir);

  if (fs.existsSync(files.sealed)) {
    if (!deps.sealer.available()) {
      return { kind: "unavailable", problem: "this device's secure storage is not available, so the key on it cannot be opened" };
    }
    const hex = open(files.sealed, deps.sealer);
    if (hex === null) {
      return { kind: "unavailable", problem: "the key on this device cannot be opened — it was left as it is" };
    }
    return { kind: "sealed", hex, created: false };
  }

  if (deps.platform === "win32" && fs.existsSync(files.native)) {
    return { kind: "native", reason: "this device already has a Windows-protected key" };
  }

  if (!deps.sealer.available()) {
    return { kind: "unavailable", problem: "this device has no secure storage to keep a key in" };
  }

  const hex = deps.random(32).toString("hex");
  if (!KEY_HEX.test(hex)) return { kind: "unavailable", problem: "a key could not be made" };
  // Written whole under another name, then given its name by a link, which
  // refuses to replace: a crash leaves no half-written key, and a key that
  // appeared in the meantime is never written over.
  const tmp = `${files.sealed}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(files.sealed), { recursive: true });
    fs.writeFileSync(tmp, deps.sealer.seal(hex), { mode: 0o600 });
    fs.linkSync(tmp, files.sealed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const theirs = open(files.sealed, deps.sealer);
      return theirs === null
        ? { kind: "unavailable", problem: "the key on this device cannot be opened — it was left as it is" }
        : { kind: "sealed", hex: theirs, created: false };
    }
    return { kind: "unavailable", problem: "the key could not be saved on this device" };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  // Used only if what is on disk opens to the same key: a key that cannot
  // be read back tomorrow must not seal anything today.
  if (open(files.sealed, deps.sealer) !== hex) {
    // Made a moment ago and nothing is sealed under it: leaving it would lock every later launch out.
    fs.rmSync(files.sealed, { force: true });
    return { kind: "unavailable", problem: "the key was saved but could not be read back" };
  }
  return { kind: "sealed", hex, created: true };
}
