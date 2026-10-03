import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { candidateKeyFiles, loadOrCreateCandidateKey, setAsideKeyFile, somethingIsSealed } from "../../desktop/main/candidateKey.js";
import {
  decryptJson,
  encryptJson,
  parseMasterKeyMaterial,
  resolveCandidateDataKey,
  selectedKeyProvider,
} from "../../src/candidate/sensitiveCrypto.js";
import { CONTROLLED_FILL_ENV_KEYS } from "../helpers/fillEnvIsolation.js";

/**
 * The desktop app's device key (plan M13). UNIT_CONFIRMED: the sealer here
 * is a stand-in for the operating system's store, so what is proven is the
 * logic around it — never replace a key, never fall back, never echo one.
 * The real store (Electron safeStorage) has not been exercised by this
 * test: UNVERIFIED live.
 */

const HEX = "0123456789abcdef".repeat(4);
const B64 = Buffer.from(HEX, "hex").toString("base64");

/** Reversible and recognisable, so a test can tell sealed bytes from plain ones. */
function fakeSealer(options: { available?: boolean; broken?: boolean } = {}) {
  return {
    available: () => options.available ?? true,
    seal: (plain: string) => Buffer.from(`sealed:${Buffer.from(plain, "utf8").toString("base64")}`, "utf8"),
    open: (sealed: Buffer) => {
      if (options.broken) throw new Error("the store refused");
      const text = sealed.toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("not sealed by this store");
      return Buffer.from(text.slice("sealed:".length), "base64").toString("utf8");
    },
  };
}

/** A working store that is not the one the first key was sealed by: it opens only what it sealed itself. */
function otherStore() {
  return {
    available: () => true,
    seal: (plain: string) => Buffer.from(`other:${Buffer.from(plain, "utf8").toString("base64")}`, "utf8"),
    open: (sealed: Buffer) => {
      const text = sealed.toString("utf8");
      if (!text.startsWith("other:")) throw new Error("not sealed by this store");
      return Buffer.from(text.slice("other:".length), "base64").toString("utf8");
    },
  };
}

const fixed = (hex: string) => (bytes: number) => Buffer.from(hex, "hex").subarray(0, bytes);

describe("the desktop provider (UNIT_CONFIRMED)", () => {
  const KEYS = ["CANDIDATE_KEY_PROVIDER", "DISPATCH_CANDIDATE_KEY", "ALLOW_INSECURE_CANDIDATE_KEY", "CANDIDATE_DATA_KEY", "TENANT_MASTER_KEY"];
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

  it("is selected by name, and unknown names are still refused", () => {
    expect(selectedKeyProvider({ CANDIDATE_KEY_PROVIDER: "desktop" })).toBe("desktop");
    expect(selectedKeyProvider({ CANDIDATE_KEY_PROVIDER: " Desktop " })).toBe("desktop");
    expect(() => selectedKeyProvider({ CANDIDATE_KEY_PROVIDER: "keychain" })).toThrow(/dpapi\|env\|desktop\|none/);
  });

  it("takes strict material: 64 hex or 44-char base64 of 32 bytes", () => {
    process.env.CANDIDATE_KEY_PROVIDER = "desktop";
    process.env.DISPATCH_CANDIDATE_KEY = HEX;
    expect(resolveCandidateDataKey()).toEqual(Buffer.from(HEX, "hex"));
    process.env.DISPATCH_CANDIDATE_KEY = ` ${B64}\n`;
    expect(resolveCandidateDataKey()).toEqual(Buffer.from(HEX, "hex"));
  });

  it("refuses anything else by name — a passphrase is never hashed into a key", () => {
    process.env.CANDIDATE_KEY_PROVIDER = "desktop";
    for (const bad of ["correct horse battery staple", HEX.slice(0, 62), `${HEX}00`, Buffer.alloc(31, 1).toString("base64")]) {
      process.env.DISPATCH_CANDIDATE_KEY = bad;
      expect(() => resolveCandidateDataKey(), bad).toThrow(/DISPATCH_CANDIDATE_KEY must be 32 random bytes/);
    }
  });

  it("no key ⇒ refused, with no fallback to the test key or any other", () => {
    process.env.CANDIDATE_KEY_PROVIDER = "desktop";
    process.env.ALLOW_INSECURE_CANDIDATE_KEY = "1";
    process.env.CANDIDATE_DATA_KEY = "fallback";
    process.env.TENANT_MASTER_KEY = HEX;
    expect(() => resolveCandidateDataKey()).toThrow(/requires DISPATCH_CANDIDATE_KEY/);
    process.env.DISPATCH_CANDIDATE_KEY = "   ";
    expect(() => resolveCandidateDataKey()).toThrow(/requires DISPATCH_CANDIDATE_KEY/);
  });

  it("the injected key wins over the insecure test path", () => {
    process.env.CANDIDATE_KEY_PROVIDER = "desktop";
    process.env.DISPATCH_CANDIDATE_KEY = HEX;
    process.env.ALLOW_INSECURE_CANDIDATE_KEY = "1";
    process.env.CANDIDATE_DATA_KEY = HEX.split("").reverse().join("");
    expect(resolveCandidateDataKey()).toEqual(Buffer.from(HEX, "hex"));
  });

  it("error text never echoes the value", () => {
    process.env.CANDIDATE_KEY_PROVIDER = "desktop";
    process.env.DISPATCH_CANDIDATE_KEY = "hunter2-secret-passphrase";
    let message = "";
    try {
      resolveCandidateDataKey();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/DISPATCH_CANDIDATE_KEY/);
    expect(message).not.toContain("hunter2");
    expect(() => parseMasterKeyMaterial("hunter2-secret-passphrase", "SOME_NAME")).toThrow(/^SOME_NAME must be/);
  });

  it("what one device key seals, another does not open", () => {
    const blob = encryptJson({ answer: "kept" }, parseMasterKeyMaterial(HEX, "K"));
    expect(decryptJson<{ answer: string }>(blob, parseMasterKeyMaterial(B64, "K")).answer).toBe("kept");
    expect(() => decryptJson(blob, parseMasterKeyMaterial("f".repeat(64), "K"))).toThrow();
  });

  it("the key is kept out of a test's ambient environment", () => {
    expect(CONTROLLED_FILL_ENV_KEYS).toContain("DISPATCH_CANDIDATE_KEY");
  });
});

describe("the key file on the device (UNIT_CONFIRMED)", () => {
  let privateDir: string;
  beforeEach(() => {
    privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-candidate-key-"));
  });
  afterEach(() => {
    fs.rmSync(privateDir, { recursive: true, force: true });
  });

  const load = (over: Partial<Parameters<typeof loadOrCreateCandidateKey>[0]> = {}) =>
    loadOrCreateCandidateKey({ privateDir, sealer: fakeSealer(), platform: "darwin", random: fixed(HEX), ...over });

  it("first launch makes a key, seals it, and the file holds no plain key", () => {
    const made = load();
    expect(made).toEqual({ kind: "sealed", hex: HEX, created: true });
    const onDisk = fs.readFileSync(candidateKeyFiles(privateDir).sealed);
    expect(onDisk.toString("utf8")).not.toContain(HEX);
    expect(onDisk.toString("latin1")).not.toContain(HEX);
  });

  it("every later launch opens the same key and makes nothing", () => {
    load();
    const before = fs.readFileSync(candidateKeyFiles(privateDir).sealed);
    const again = load({ random: fixed("f".repeat(64)) });
    expect(again).toEqual({ kind: "sealed", hex: HEX, created: false });
    expect(fs.readFileSync(candidateKeyFiles(privateDir).sealed).equals(before)).toBe(true);
  });

  it("a key file that cannot be opened, with something sealed under it, is left exactly as it is", () => {
    load();
    const file = candidateKeyFiles(privateDir).sealed;
    const before = fs.readFileSync(file);
    fs.writeFileSync(path.join(path.dirname(file), "sensitive-profile.enc"), "sealed answers");
    for (const sealer of [fakeSealer({ broken: true }), otherStore(), fakeSealer({ available: false })]) {
      const result = load({ sealer, random: fixed("f".repeat(64)) });
      expect(result.kind).toBe("unavailable");
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(fs.existsSync(setAsideKeyFile(privateDir))).toBe(false);
    }
    // sealed data counts wherever it is under the candidate folder
    fs.rmSync(path.join(path.dirname(file), "sensitive-profile.enc"));
    fs.mkdirSync(path.join(path.dirname(file), "tenants", "a"), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(file), "tenants", "a", "x.enc"), "sealed");
    expect(somethingIsSealed(privateDir)).toBe(true);
    expect(load({ sealer: otherStore() }).kind).toBe("unavailable");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("with no secure storage a key file is left alone even when nothing is sealed under it", () => {
    load();
    const file = candidateKeyFiles(privateDir).sealed;
    const before = fs.readFileSync(file);
    expect(load({ sealer: fakeSealer({ available: false }) }).kind).toBe("unavailable");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(setAsideKeyFile(privateDir))).toBe(false);
  });

  it("a key the store cannot open, with NOTHING sealed under it, is set aside and a new one made", () => {
    // What an app ended by force in the first seconds of its first launch leaves behind: a key file
    // sealed by a store whose own key never reached the disk (found live, 2026-10-03).
    load();
    const file = candidateKeyFiles(privateDir).sealed;
    const before = fs.readFileSync(file);
    expect(somethingIsSealed(privateDir)).toBe(false);
    const store = otherStore();
    const result = load({ sealer: store, random: fixed("f".repeat(64)) });
    expect(result).toEqual({ kind: "sealed", hex: "f".repeat(64), created: true, replacedUnopenable: true });
    // kept, not deleted: the old bytes are still there under another name
    expect(fs.readFileSync(setAsideKeyFile(privateDir)).equals(before)).toBe(true);
    expect(fs.readFileSync(file).equals(before)).toBe(false);
    // and the next launch simply opens the new one
    expect(load({ sealer: store, random: fixed("e".repeat(64)) })).toEqual({ kind: "sealed", hex: "f".repeat(64), created: false });
  });

  it("a store that is not working today is no judge of a key: nothing is moved, nothing is made", () => {
    load();
    const file = candidateKeyFiles(privateDir).sealed;
    const before = fs.readFileSync(file);
    // nothing is sealed, and still the key stays exactly where it is
    expect(load({ sealer: fakeSealer({ broken: true }), random: fixed("f".repeat(64)) }).kind).toBe("unavailable");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.existsSync(setAsideKeyFile(privateDir))).toBe(false);
    // and the store, working again, opens the same key
    expect(load()).toEqual({ kind: "sealed", hex: HEX, created: false });
  });

  it("a second replacement keeps the most recent key that could not be opened, and only that", () => {
    load();
    load({ sealer: otherStore(), random: fixed("f".repeat(64)) });
    const second = fs.readFileSync(candidateKeyFiles(privateDir).sealed);
    // back under the first store, which cannot open what the other one sealed
    expect(load({ random: fixed("e".repeat(64)) })).toEqual({ kind: "sealed", hex: "e".repeat(64), created: true, replacedUnopenable: true });
    expect(fs.readFileSync(setAsideKeyFile(privateDir)).equals(second)).toBe(true);
    expect(fs.readdirSync(path.dirname(candidateKeyFiles(privateDir).sealed)).sort()).toEqual(["master.key.safestorage", "set-aside.master.key.safestorage"]);
  });

  it("the replacement stays the sealed kind even where an older Windows key exists", () => {
    // once a sealed key exists it is the one in charge; setting it aside does not hand the device to the older key
    load({ platform: "win32" });
    const files = candidateKeyFiles(privateDir);
    fs.writeFileSync(files.native, "an older Windows key");
    const result = load({ platform: "win32", sealer: otherStore(), random: fixed("f".repeat(64)) });
    expect(result).toEqual({ kind: "sealed", hex: "f".repeat(64), created: true, replacedUnopenable: true });
  });

  it("what counts as sealed data errs on the side of leaving the key alone", () => {
    const dir = path.dirname(candidateKeyFiles(privateDir).sealed);
    fs.mkdirSync(dir, { recursive: true });
    expect(somethingIsSealed(privateDir)).toBe(false);
    fs.writeFileSync(path.join(dir, "notes.txt"), "not sealed");
    expect(somethingIsSealed(privateDir)).toBe(false);
    fs.writeFileSync(path.join(dir, "SENSITIVE-PROFILE.ENC"), "sealed, shouting");
    expect(somethingIsSealed(privateDir)).toBe(true);
    fs.rmSync(path.join(dir, "SENSITIVE-PROFILE.ENC"));
    // the set-aside name ends as a key file's does, so the secret scan refuses it too
    expect(setAsideKeyFile(privateDir)).toMatch(/master\.key\.(dpapi|safestorage)$/);
  });

  it("a key file holding something that is not a key is refused, not used", () => {
    const file = candidateKeyFiles(privateDir).sealed;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // with something sealed under it, so that it is judged and not simply replaced
    fs.writeFileSync(path.join(path.dirname(file), "sensitive-profile.enc"), "sealed answers");
    for (const content of ["correct horse battery staple", HEX.toUpperCase(), HEX.slice(0, 62), ""]) {
      fs.writeFileSync(file, fakeSealer().seal(content));
      const result = load();
      expect(result.kind, content).toBe("unavailable");
      expect(JSON.stringify(result)).not.toContain("correct horse");
    }
    // and bytes this store never sealed
    fs.writeFileSync(file, Buffer.from(HEX, "utf8"));
    expect(load().kind).toBe("unavailable");
  });

  it("no secure storage ⇒ no key is made and no file is written", () => {
    const result = load({ sealer: fakeSealer({ available: false }) });
    expect(result.kind).toBe("unavailable");
    expect(fs.existsSync(candidateKeyFiles(privateDir).sealed)).toBe(false);
  });

  it("a key that does not read back is not used", () => {
    const base = fakeSealer();
    let opens = 0;
    const forgetful = { ...base, open: (b: Buffer) => (opens++ === 0 ? "e".repeat(64) : base.open(b)) };
    expect(load({ sealer: forgetful })).toEqual({ kind: "unavailable", problem: "the key was saved but could not be read back" });
    // nothing was sealed under it, so it is not left to lock every later launch out
    expect(fs.existsSync(candidateKeyFiles(privateDir).sealed)).toBe(false);
    expect(load()).toEqual({ kind: "sealed", hex: HEX, created: true });
  });

  it("no half-written key and no leftover: the file appears whole or not at all", () => {
    load();
    const dir = path.dirname(candidateKeyFiles(privateDir).sealed);
    expect(fs.readdirSync(dir)).toEqual(["master.key.safestorage"]);
    // a store that fails while sealing leaves nothing behind
    fs.rmSync(candidateKeyFiles(privateDir).sealed);
    const failing = {
      ...fakeSealer(),
      seal: () => {
        throw new Error("the store refused");
      },
    };
    expect(load({ sealer: failing }).kind).toBe("unavailable");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a key that appears while this one is being made wins, and is not written over", () => {
    const file = candidateKeyFiles(privateDir).sealed;
    const theirs = "ab".repeat(32);
    const base = fakeSealer();
    // the other key lands between the check and the write
    const racing = {
      ...base,
      seal: (plain: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, base.seal(theirs));
        return base.seal(plain);
      },
    };
    expect(load({ sealer: racing })).toEqual({ kind: "sealed", hex: theirs, created: false });
    expect(base.open(fs.readFileSync(file))).toBe(theirs);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["master.key.safestorage"]);
  });

  it("Windows with the older key already in use keeps it, and makes no second key", () => {
    const files = candidateKeyFiles(privateDir);
    fs.mkdirSync(path.dirname(files.native), { recursive: true });
    fs.writeFileSync(files.native, Buffer.from("wrapped"));
    expect(load({ platform: "win32" }).kind).toBe("native");
    expect(fs.existsSync(files.sealed)).toBe(false);
    // elsewhere that file means nothing: it cannot be opened there
    expect(load({ platform: "darwin" })).toEqual({ kind: "sealed", hex: HEX, created: true });
  });

  it("once a sealed key exists it is the one in charge, even beside the older file", () => {
    load();
    const files = candidateKeyFiles(privateDir);
    fs.writeFileSync(files.native, Buffer.from("wrapped"));
    expect(load({ platform: "win32" })).toEqual({ kind: "sealed", hex: HEX, created: false });
  });

  it("no outcome ever carries the key except the one that is meant to", () => {
    const outcomes = [
      load({ sealer: fakeSealer({ available: false }) }),
      load({ sealer: { ...fakeSealer(), open: () => "e".repeat(64) } }),
    ];
    for (const o of outcomes) expect(JSON.stringify(o)).not.toMatch(/[0-9a-f]{64}/);
  });
});

describe("the shell, as written", () => {
  const index = fs.readFileSync(path.resolve(__dirname, "..", "..", "desktop", "main", "index.ts"), "utf8").replace(/\r\n/g, "\n");

  it("opens the key before the environment is composed, and hands over only an opened key", () => {
    expect(index.indexOf("loadOrCreateCandidateKey({")).toBeGreaterThan(-1);
    expect(index.indexOf("loadOrCreateCandidateKey({")).toBeLessThan(index.indexOf("function applyEnvironment()"));
    expect(index).toContain('...(candidateKey.kind === "sealed" ? { candidateKeyHex: candidateKey.hex } : {}),');
    expect(index).toContain('...(candidateKey.kind === "unavailable" ? { candidateKeyUnavailable: true } : {}),');
  });

  it("hands the pull whatever key this device uses, and clears sealed answers when the person changes", () => {
    expect(index).toContain("sensitiveKey: () => resolveCandidateDataKey(),");
    const handler = (name: string): string => {
      const at = index.indexOf(`ipcMain.handle("${name}"`);
      expect(at, name).toBeGreaterThan(-1);
      const next = index.indexOf("ipcMain.handle(", at + 1);
      return index.slice(at, next === -1 ? undefined : next);
    };
    const signIn = handler("dispatch:cloud:set-session");
    expect(signIn).toContain("profilePull.removePulledSelfIdentification(candidateDir, { exceptUser: status.user_id })");
    expect(signIn.indexOf("await cloud.set(session)")).toBeLessThan(signIn.indexOf("removePulledSelfIdentification"));
    const signOut = handler("dispatch:cloud:sign-out");
    expect(signOut).toContain("profilePull.removePulledSelfIdentification(candidateDir)");
    // whether someone has answers on file is not written to the log either
    expect(index).not.toMatch(/self_id=|sensitive_profile\}/);
  });

  it("never writes the key to the log", () => {
    // no log line anywhere carries the key, whatever else the line is about
    for (const line of index.split("\n").filter((l) => l.includes("log.write("))) {
      expect(line).not.toMatch(/\.hex|candidateKeyHex|DISPATCH_CANDIDATE_KEY|resolveCandidateDataKey/);
    }
    const logged = index.split("\n").filter((line) => line.includes("log.write(") && line.includes("candidate"));
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line).not.toMatch(/\.hex|candidateKeyHex/);
  });
});
