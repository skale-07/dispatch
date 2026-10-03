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
 *   unavailable  there is a key file that cannot be opened while something
 *                is sealed under it, or no working store to seal one.
 *                Nothing is made, nothing is replaced, and protected data
 *                is not read or written: fail closed.
 *
 * A key file is never overwritten and never deleted: replacing it would
 * strand everything it sealed. The one exception strands nothing — a key
 * a WORKING store cannot open, on a device with NOTHING sealed under it,
 * is moved to another name and a new one is made. Without that, an app
 * ended by force in the first seconds of its first launch (before the
 * browser engine has written the store's own key to disk) could never
 * protect anything on that device again (found 2026-10-03).
 *
 * No Electron import here: the sealer is injected, so this is tested as
 * plain Node.
 */

export type CandidateKey =
  | { kind: "sealed"; hex: string; created: boolean; replacedUnopenable?: true }
  | { kind: "native"; reason: string }
  | { kind: "unavailable"; problem: string };

const KEY_HEX = /^[0-9a-f]{64}$/;
const LEFT_AS_IT_IS = "the key on this device cannot be opened — it was left as it is";

export function candidateKeyFiles(privateDir: string): { sealed: string; native: string } {
  const dir = path.join(privateDir, "candidate");
  return { sealed: path.join(dir, "master.key.safestorage"), native: path.join(dir, "master.key.dpapi") };
}

/**
 * Where a key that could not be opened is kept, in case the store can open
 * it another day. The name still ends as a key file's does, so everything
 * that refuses to copy or commit a key file refuses this one too.
 */
export function setAsideKeyFile(privateDir: string): string {
  return path.join(privateDir, "candidate", "set-aside.master.key.safestorage");
}

/**
 * Is anything on this device sealed under the key? Sealed files end in
 * `.enc` and live under the candidate folder. Anything that cannot be
 * looked at — a folder that cannot be read, a link to somewhere else, more
 * folders than a candidate folder has — counts as "yes": when in doubt,
 * the key is left alone.
 */
export function somethingIsSealed(privateDir: string): boolean {
  const pending = [path.join(privateDir, "candidate")];
  // Bounded: a candidate folder is a handful of files, two levels deep.
  for (let looked = 0; pending.length > 0 && looked < 200; looked += 1) {
    const dir = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return true;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
      else if (entry.name.toLowerCase().endsWith(".enc")) return true;
    }
  }
  return pending.length > 0;
}

function open(file: string, sealer: Sealer): string | null {
  try {
    const hex = sealer.open(fs.readFileSync(file));
    return KEY_HEX.test(hex) ? hex : null;
  } catch {
    return null;
  }
}

/** Does the store seal and open at all, right now? A store that does not is no judge of a key file. */
function storeWorks(sealer: Sealer): boolean {
  const probe = "dispatch-store-check";
  try {
    return sealer.open(sealer.seal(probe)) === probe;
  } catch {
    return false;
  }
}

type Deps = {
  privateDir: string;
  sealer: Sealer;
  platform: NodeJS.Platform;
  random: (bytes: number) => Buffer;
};

export function loadOrCreateCandidateKey(deps: Deps): CandidateKey {
  const files = candidateKeyFiles(deps.privateDir);

  if (fs.existsSync(files.sealed)) {
    if (!deps.sealer.available()) {
      return { kind: "unavailable", problem: "this device's secure storage is not available, so the key on it cannot be opened" };
    }
    const hex = open(files.sealed, deps.sealer);
    if (hex !== null) return { kind: "sealed", hex, created: false };
    // Left alone unless it is certain nothing is lost: something sealed under it, or a store that is
    // not working today (it may open the key tomorrow), and it stays exactly where it is.
    if (somethingIsSealed(deps.privateDir) || !storeWorks(deps.sealer)) {
      return { kind: "unavailable", problem: LEFT_AS_IT_IS };
    }
    // Nothing depends on it. Moved to another name, not deleted (a move replaces an earlier one).
    try {
      fs.renameSync(files.sealed, setAsideKeyFile(deps.privateDir));
    } catch {
      return { kind: "unavailable", problem: LEFT_AS_IT_IS };
    }
    // Straight to making one: the sealed key was in charge on this device and its replacement is too.
    const made = create(files.sealed, deps);
    return made.kind === "sealed" && made.created ? { ...made, replacedUnopenable: true } : made;
  }

  if (deps.platform === "win32" && fs.existsSync(files.native)) {
    return { kind: "native", reason: "this device already has a Windows-protected key" };
  }

  if (!deps.sealer.available()) {
    return { kind: "unavailable", problem: "this device has no secure storage to keep a key in" };
  }
  return create(files.sealed, deps);
}

function create(file: string, deps: Deps): CandidateKey {
  const hex = deps.random(32).toString("hex");
  if (!KEY_HEX.test(hex)) return { kind: "unavailable", problem: "a key could not be made" };
  // Written whole under another name, then given its name by a link, which
  // refuses to replace: a crash leaves no half-written key, and a key that
  // appeared in the meantime is never written over.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, deps.sealer.seal(hex), { mode: 0o600 });
    fs.linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const theirs = open(file, deps.sealer);
      return theirs === null ? { kind: "unavailable", problem: LEFT_AS_IT_IS } : { kind: "sealed", hex: theirs, created: false };
    }
    return { kind: "unavailable", problem: "the key could not be saved on this device" };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  // Used only if what is on disk opens to the same key: a key that cannot
  // be read back tomorrow must not seal anything today.
  if (open(file, deps.sealer) !== hex) {
    // Made a moment ago and nothing is sealed under it: leaving it would lock every later launch out.
    fs.rmSync(file, { force: true });
    return { kind: "unavailable", problem: "the key was saved but could not be read back" };
  }
  return { kind: "sealed", hex, created: true };
}
