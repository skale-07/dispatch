import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ownRowsClient,
  ProfilePullError,
  pullOwnProfile,
  removePulledSelfIdentification,
  sealedCopyOnDevice,
  type OwnRowsClient,
} from "../../src/cloud/materializeLocal.js";
import { readEncryptedFile } from "../../src/candidate/sensitiveCrypto.js";
import { parseSensitiveProfile } from "../../src/candidate/sensitiveProfile.js";
import { tryLoadSensitiveProfile } from "../../src/candidate/sensitiveProfileIO.js";
import { resetConfigCache } from "../../src/config/index.js";

/**
 * A person's own self-identification answers, onto their own device
 * (UNIT_CONFIRMED; no network, a temp folder, a fixed test key).
 *
 * The rule this protects: those answers reach a form ONLY from the
 * candidate's own sealed profile. So what is pinned is that they land
 * sealed and nowhere else, that nothing is asked for when nothing could
 * be sealed, that nothing is inferred or defaulted, that no value appears
 * in a report, a note or an error — and that answers pulled for one
 * account never stay on the device for the next. The device key belongs
 * to the device, so only removal keeps one person's answers off another
 * person's forms (found in review, 2026-09-28).
 */
const UID = "11111111-2222-4333-8444-555555555555";
const OTHER = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const IDENTITY = { userId: UID, email: "maya@pitt.edu" };
const NEXT = { userId: OTHER, email: "next@example.com" };
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);

/** Values chosen to be findable: if one leaks, a search for it finds it. */
const PLAIN = {
  consent: true,
  fields: {
    gender: { choice: "answer", value: "Zzgender-marker" },
    race_ethnicity: { choice: "answer", value: ["Zzrace-marker-one", "Zzrace-marker-two"] },
    veteran_status: { choice: "prefer_not", value: null },
    disability_status: { choice: "skip", value: null },
  },
  self_identification_preferences: {},
};
const MARKERS = /Zzgender-marker|Zzrace-marker/;

const PROFILE = {
  user_id: UID, full_name: "Maya Okafor", phone: "+1 412 555 0148",
  location_city: "Pittsburgh", location_region: "PA", location_country: "United States",
  linkedin_url: null, github_url: null, portfolio_url: null,
  work_authorization: "us_citizen", needs_sponsorship: false,
  education: [{ school: "Pitt", degree: "B.S.", field: "CS", start_year: 2023, end_year: 2027 }],
  job_preferences: { titles: ["SWE Intern"] },
  resume_object_path: null, resume_filename: null,
  onboarding_completed_at: "2026-09-12T20:00:00Z",
  about_me: "I build things and verify them.",
  legal_first_name: "Maya", legal_last_name: "Okafor",
};

function fake(answer: () => unknown, userId = UID) {
  const calls: string[] = [];
  const tables: Record<string, Array<Record<string, unknown>>> = {
    user_profiles: [{ ...PROFILE, user_id: userId }],
    user_quota_status: [{ user_id: userId, max_completed_applications: 5 }],
  };
  const client: OwnRowsClient = {
    select: async (relation) => tables[relation] ?? [],
    download: async () => Buffer.from("%PDF-1.7 x"),
    callOwn: async (fn) => {
      calls.push(fn);
      return answer();
    },
  };
  return { client, calls };
}

describe("pulling your own self-identification", () => {
  let dir: string;
  let candidateDir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-selfid-"));
    candidateDir = path.join(dir, "private", "candidate");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sealed = (): string => path.join(candidateDir, "sensitive-profile.enc");
  const marker = (): string => path.join(candidateDir, "sensitive-profile.state.json");
  const sensitiveFiles = (): string[] =>
    fs.existsSync(candidateDir) ? fs.readdirSync(candidateDir).filter((f) => /sensitive/.test(f)).sort() : [];
  /** Everything under the temp root, not only the candidate folder: a stray draft or temp file would be here. */
  const everyByteOnDisk = (): string =>
    fs
      .readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile())
      .map((e) => fs.readFileSync(path.join(e.parentPath ?? e.path, e.name)).toString("latin1"))
      .join("\n");
  const pull = (answer: () => unknown, over: Partial<Parameters<typeof pullOwnProfile>[0]> = {}) =>
    pullOwnProfile({ client: fake(answer).client, identity: IDENTITY, candidateDir, sensitiveKey: () => KEY, ...over });

  it("lands sealed and opens only with this device's key", async () => {
    const { client, calls } = fake(() => PLAIN);
    const report = await pullOwnProfile({ client, identity: IDENTITY, candidateDir, sensitiveKey: () => KEY });

    expect(calls).toEqual(["get_my_sensitive_profile"]);
    expect(report.sensitive_profile).toBe("sealed");
    expect(report.written).toContain("sensitive-profile.enc");

    const opened = parseSensitiveProfile(readEncryptedFile<unknown>(sealed(), KEY));
    expect(opened.gender).toBe("Zzgender-marker");
    expect(opened.race_ethnicity).toEqual(["Zzrace-marker-one", "Zzrace-marker-two"]);
    expect(() => readEncryptedFile<unknown>(sealed(), OTHER_KEY)).toThrow();
  });

  it("nothing is inferred or defaulted: a skipped or absent field is blank, and declining is the person's own answer", async () => {
    await pull(() => PLAIN);
    const opened = parseSensitiveProfile(readEncryptedFile<unknown>(sealed(), KEY));
    expect(opened.disability_status).toBe(""); // skip
    expect(opened.gender_identity).toBe(""); // never mentioned
    expect(opened.sexual_orientation).toBe("");
    expect(opened.hispanic_latino).toBe("");
    expect(opened.transgender).toBe("");
    expect(opened.pronouns).toBe("");
    expect(opened.veteran_status).toBe("Decline to self-identify"); // prefer_not
  });

  it("no value is left in the clear — not on disk, not in a leftover temp file, not in the report", async () => {
    const report = await pull(() => PLAIN);
    expect(everyByteOnDisk()).not.toMatch(MARKERS);
    expect(JSON.stringify(report)).not.toMatch(MARKERS);
    expect(sensitiveFiles()).toEqual(["sensitive-profile.enc", "sensitive-profile.state.json"]);
    expect(fs.readdirSync(candidateDir).filter((f) => /\.tmp$/.test(f))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(marker(), "utf8"))).toEqual({
      source: "pull",
      user_id: UID,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("no key ⇒ nothing is asked for: what cannot be sealed is not fetched", async () => {
    for (const sensitiveKey of [
      undefined,
      () => {
        throw new Error("no key on this device");
      },
      () => Buffer.alloc(16, 1),
    ]) {
      const { client, calls } = fake(() => PLAIN);
      const report = await pullOwnProfile({ client, identity: IDENTITY, candidateDir, ...(sensitiveKey ? { sensitiveKey } : {}) });
      expect(calls).toEqual([]);
      expect(report.ready).toBe(true);
      expect(report.sensitive_profile).toBe("not_pulled");
      expect(report.notes.join(" ")).toMatch(/self-identification was not pulled/);
      expect(sensitiveFiles()).toEqual([]);
    }
  });

  it("nothing on file, or consent not given ⇒ no file, and the fields stay blank", async () => {
    for (const answer of [null, { ...PLAIN, consent: false }, { fields: PLAIN.fields }]) {
      const report = await pull(() => answer);
      expect(report.sensitive_profile).toBe("none");
      expect(sensitiveFiles()).toEqual([]);
      expect(everyByteOnDisk()).not.toMatch(MARKERS);
    }
  });

  it("consent withdrawn ⇒ the copy a pull made is removed, and its marker with it", async () => {
    await pull(() => PLAIN);
    expect(sealedCopyOnDevice(candidateDir)).toEqual({ state: "pulled", userId: UID });
    const report = await pull(() => null);
    expect(report.sensitive_profile).toBe("none");
    expect(report.removed).toEqual(expect.arrayContaining(["sensitive-profile.enc", "sensitive-profile.state.json"]));
    expect(sensitiveFiles()).toEqual([]);
  });

  it("answers pulled for one account never stay for the next, whatever the next account has on file", async () => {
    const cases: Array<[string, () => unknown, (() => Buffer) | undefined, string]> = [
      ["the next account has nothing on file", () => null, () => KEY, "none"],
      ["this device has no key now", () => PLAIN, undefined, "not_pulled"],
    ];
    for (const [name, answer, sensitiveKey, status] of cases) {
      fs.rmSync(candidateDir, { recursive: true, force: true });
      await pull(() => PLAIN);
      expect(sealedCopyOnDevice(candidateDir), name).toEqual({ state: "pulled", userId: UID });

      const report = await pullOwnProfile({
        client: fake(answer, OTHER).client,
        identity: NEXT,
        candidateDir,
        ...(sensitiveKey ? { sensitiveKey } : {}),
      });
      expect(report.sensitive_profile, name).toBe(status);
      expect(report.removed, name).toContain("sensitive-profile.enc");
      expect(report.notes.join(" "), name).toMatch(/pulled for another account/);
      expect(sensitiveFiles(), name).toEqual([]);
    }

    // and when the next account has answers of its own, what is on the device afterwards is theirs alone
    fs.rmSync(candidateDir, { recursive: true, force: true });
    await pull(() => PLAIN);
    const theirs = { consent: true, fields: { gender: { choice: "answer", value: "Yynext-marker" } }, self_identification_preferences: {} };
    await pullOwnProfile({ client: fake(() => theirs, OTHER).client, identity: NEXT, candidateDir, sensitiveKey: () => KEY });
    expect(sealedCopyOnDevice(candidateDir)).toEqual({ state: "pulled", userId: OTHER });
    const opened = parseSensitiveProfile(readEncryptedFile<unknown>(sealed(), KEY));
    expect(opened.gender).toBe("Yynext-marker");
    expect(opened.race_ethnicity).toEqual([]);
    expect(opened.veteran_status).toBe("");
  });

  it("an unfinished profile still clears the previous account's answers, and writes nothing", async () => {
    await pull(() => PLAIN);
    const unfinished: OwnRowsClient = { ...fake(() => PLAIN).client, select: async () => [] };
    const report = await pullOwnProfile({ client: unfinished, identity: NEXT, candidateDir, sensitiveKey: () => KEY });
    expect(report.ready).toBe(false);
    expect(report.written).toEqual([]);
    expect(sensitiveFiles()).toEqual([]);
  });

  it("a sealed file a pull did not write is never removed and never overwritten", async () => {
    fs.mkdirSync(candidateDir, { recursive: true });
    fs.writeFileSync(sealed(), "sealed elsewhere");
    expect(sealedCopyOnDevice(candidateDir)).toEqual({ state: "foreign" });

    const withdrawn = await pull(() => null);
    expect(withdrawn.sensitive_profile).toBe("none");
    expect(withdrawn.kept).toContain("sensitive-profile.enc");
    expect(fs.readFileSync(sealed(), "utf8")).toBe("sealed elsewhere");

    const onFile = await pull(() => PLAIN);
    expect(onFile.sensitive_profile).toBe("kept");
    expect(onFile.written.some((f) => /sensitive/.test(f))).toBe(false);
    expect(fs.readFileSync(sealed(), "utf8")).toBe("sealed elsewhere");
    // and it was not claimed: no marker vouches for it now
    expect(fs.existsSync(marker())).toBe(false);
    expect(removePulledSelfIdentification(candidateDir)).toBe("kept");
    expect(fs.readFileSync(sealed(), "utf8")).toBe("sealed elsewhere");
  });

  it("the marker vouches for bytes, not for a name: a file replaced after a pull is no longer the pull's", async () => {
    await pull(() => PLAIN);
    fs.writeFileSync(sealed(), "replaced by hand");
    expect(sealedCopyOnDevice(candidateDir)).toEqual({ state: "foreign" });
    const report = await pull(() => null);
    expect(report.removed.some((f) => /sensitive-profile\.enc/.test(f))).toBe(false);
    expect(fs.readFileSync(sealed(), "utf8")).toBe("replaced by hand");
    expect(removePulledSelfIdentification(candidateDir)).toBe("kept");
    expect(fs.readFileSync(sealed(), "utf8")).toBe("replaced by hand");
  });

  it("a marker with no file beside it is removed, so it cannot vouch for whatever comes next", async () => {
    await pull(() => PLAIN);
    fs.rmSync(sealed());
    expect(removePulledSelfIdentification(candidateDir, { exceptUser: UID })).toBe("absent");
    expect(fs.existsSync(marker())).toBe(false);
  });

  it("a marker that is not a pull's — wrong source, wrong hash, no hash, not a user id, not JSON — makes nothing removable", async () => {
    await pull(() => PLAIN);
    const good = JSON.parse(fs.readFileSync(marker(), "utf8")) as Record<string, unknown>;
    const before = fs.readFileSync(sealed());
    for (const bad of [
      JSON.stringify({ ...good, source: "operator" }),
      JSON.stringify({ ...good, sha256: "0".repeat(64) }),
      JSON.stringify({ source: "pull", user_id: UID }),
      JSON.stringify({ ...good, user_id: "../x" }),
      "not json",
      "",
    ]) {
      fs.writeFileSync(marker(), bad);
      expect(sealedCopyOnDevice(candidateDir), bad).toEqual({ state: "foreign" });
      expect(removePulledSelfIdentification(candidateDir), bad).toBe("kept");
      expect(fs.readFileSync(sealed()).equals(before), bad).toBe(true);
    }
  });

  it("if the marker cannot be written, the sealed file does not stay either", async () => {
    // a directory where the marker would go: the write fails
    fs.mkdirSync(marker(), { recursive: true });
    let message = "";
    try {
      await pull(() => PLAIN);
    } catch (err) {
      expect(err).toBeInstanceOf(ProfilePullError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/could not be saved on this device/);
    expect(message).not.toMatch(MARKERS);
    expect(fs.existsSync(sealed())).toBe(false);
    expect(everyByteOnDisk()).not.toMatch(MARKERS);
  });

  it("signing out removes the copy a pull made; the same person signing in again keeps theirs", async () => {
    await pull(() => PLAIN);
    expect(removePulledSelfIdentification(candidateDir, { exceptUser: UID.toUpperCase() })).toBe("kept");
    expect(fs.existsSync(sealed())).toBe(true);
    expect(removePulledSelfIdentification(candidateDir, { exceptUser: OTHER })).toBe("removed");
    expect(sensitiveFiles()).toEqual([]);

    await pull(() => PLAIN);
    expect(removePulledSelfIdentification(candidateDir)).toBe("removed");
    expect(removePulledSelfIdentification(candidateDir, { exceptUser: null })).toBe("absent");
    // on a device that never had a candidate folder
    expect(removePulledSelfIdentification(path.join(dir, "nowhere"))).toBe("absent");
  });

  it("an answer in a shape that is not understood stops the pull before a byte is written, and repeats no value", async () => {
    const bad: unknown[] = [
      "Zzgender-marker",
      ["Zzgender-marker"],
      42,
      { consent: true, fields: { gender: { choice: "answer", value: "Zzgender-marker" } }, self_identification_preferences: "Zzrace-marker" },
    ];
    for (const answer of bad) {
      let message = "";
      try {
        await pull(() => answer);
      } catch (err) {
        expect(err).toBeInstanceOf(ProfilePullError);
        message = (err as Error).message;
      }
      expect(message, JSON.stringify(answer)).toMatch(/nothing was written/);
      expect(message).not.toMatch(MARKERS);
      expect(fs.existsSync(candidateDir) ? fs.readdirSync(candidateDir) : []).toEqual([]);
    }
  });

  it("a service that refuses stops the pull before a byte is written", async () => {
    const client: OwnRowsClient = {
      ...fake(() => PLAIN).client,
      callOwn: async () => {
        throw new ProfilePullError("get_my_sensitive_profile: the service answered 500");
      },
    };
    await expect(pullOwnProfile({ client, identity: IDENTITY, candidateDir, sensitiveKey: () => KEY })).rejects.toThrow(/answered 500/);
    expect(fs.existsSync(candidateDir) ? fs.readdirSync(candidateDir) : []).toEqual([]);
  });
});

describe("the call that answers for the caller alone", () => {
  const clientWith = (fetchImpl: typeof fetch) =>
    ownRowsClient({ supabaseUrl: "https://project.example.test", anonKey: "k", getAccessToken: async () => "own-token", fetchImpl });

  it("names no user: a POST with an empty body and the user's own token", async () => {
    const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    const fetchImpl = (async (input: unknown, init?: { method?: string; body?: unknown; headers?: unknown }) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body,
        auth: new Headers((init?.headers ?? {}) as Record<string, string>).get("authorization"),
      });
      return new Response("null", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await clientWith(fetchImpl).callOwn?.("get_my_sensitive_profile")).toBeNull();
    expect(calls).toEqual([
      { url: "https://project.example.test/rest/v1/rpc/get_my_sensitive_profile", method: "POST", body: "{}", auth: "Bearer own-token" },
    ]);
  });

  it("calls nothing but the function that reads the caller's own row — not even a well-formed other name", async () => {
    let asked = 0;
    const fetchImpl = (async () => {
      asked++;
      return new Response("null", { status: 200 });
    }) as unknown as typeof fetch;
    const client = clientWith(fetchImpl);
    for (const fn of [
      "",
      "../x",
      "engine_read_sensitive_profile",
      "engine_read_sensitive_profile?p_user=1",
      "save_my_sensitive_profile",
      "clear_my_sensitive_profile",
      "get_my_sensitive_profile ",
      "GET_MY_SENSITIVE_PROFILE",
    ]) {
      await expect(client.callOwn?.(fn), fn).rejects.toBeInstanceOf(ProfilePullError);
    }
    expect(asked).toBe(0);
  });

  it("a failure reports the status and never the body", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: "Zzgender-marker" }), { status: 403 })) as unknown as typeof fetch;
    let message = "";
    try {
      await clientWith(fetchImpl).callOwn?.("get_my_sensitive_profile");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe("get_my_sensitive_profile: the service answered 403");
  });

  it("an answer that cannot be read, or is too large, is refused without repeating any of it", async () => {
    for (const body of ['{"fields": {"gender": "Zzgender-marker"', JSON.stringify("Zzgender-marker".repeat(8000))]) {
      const fetchImpl = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
      let message = "";
      try {
        await clientWith(fetchImpl).callOwn?.("get_my_sensitive_profile");
      } catch (err) {
        expect(err).toBeInstanceOf(ProfilePullError);
        message = (err as Error).message;
      }
      expect(message).toMatch(/^get_my_sensitive_profile: the answer (could not be read|was larger than expected)$/);
    }
    const rows = (async () => new Response('[{"full_name": "Zzgender-marker"', { status: 200 })) as unknown as typeof fetch;
    await expect(clientWith(rows).select("user_profiles", {})).rejects.toThrow(/^user_profiles: the answer could not be read$/);
  });

  it("the pull's source names no other function, reaches for no other credential, and never logs", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "src", "cloud", "materializeLocal.ts"), "utf8");
    // every call site, whatever it passes
    const callSites = [...source.matchAll(/\.callOwn\(([^)]*)\)/g)].map((m) => m[1]);
    expect(callSites).toEqual(['"get_my_sensitive_profile"']);
    expect(source).toContain('const OWN_FUNCTIONS: ReadonlySet<string> = new Set(["get_my_sensitive_profile"]);');
    expect(source).not.toContain("engine_read_sensitive_profile");
    // the module's own comment says no service-role key exists on a user's machine; no code may reach for one
    expect(source).not.toMatch(/SERVICE_ROLE_KEY|serviceRole/);
    expect(source).not.toMatch(/console\.|logger\./);
  });
});

describe("the engine opens what the pull sealed, through the desktop app's own key", () => {
  const KEYS = ["CANDIDATE_KEY_PROVIDER", "DISPATCH_CANDIDATE_KEY", "ALLOW_INSECURE_CANDIDATE_KEY", "CANDIDATE_DATA_KEY", "PRIVATE_DIR"];
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-selfid-engine-"));
    process.env.PRIVATE_DIR = path.join(dir, "private");
    resetConfigCache();
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("with the key in the environment the engine's loader reads the answers; with another key, or none, it reads nothing", async () => {
    const candidateDir = path.join(dir, "private", "candidate");
    await pullOwnProfile({ client: fake(() => PLAIN).client, identity: IDENTITY, candidateDir, sensitiveKey: () => KEY });

    process.env.CANDIDATE_KEY_PROVIDER = "desktop";
    process.env.DISPATCH_CANDIDATE_KEY = KEY.toString("hex");
    const opened = tryLoadSensitiveProfile();
    expect(opened?.gender).toBe("Zzgender-marker");
    expect(opened?.veteran_status).toBe("Decline to self-identify");
    expect(opened?.disability_status).toBe("");

    process.env.DISPATCH_CANDIDATE_KEY = OTHER_KEY.toString("hex");
    expect(tryLoadSensitiveProfile()).toBeNull();
    delete process.env.DISPATCH_CANDIDATE_KEY;
    expect(tryLoadSensitiveProfile()).toBeNull();
  });
});
