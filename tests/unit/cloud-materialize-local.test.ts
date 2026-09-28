import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadOwnUser,
  ownRowsClient,
  ProfilePullError,
  pullOwnProfile,
  type OwnRowsClient,
} from "../../src/cloud/materializeLocal.js";
import { parsePublicProfile } from "../../src/candidate/publicProfile.js";
import { parseScreenerBank } from "../../src/candidate/screeners.js";
import { personaSchema } from "../../src/candidate/personas.js";

/**
 * The signed-in user's own profile onto their own device (UNIT_CONFIRMED;
 * no network, a temp folder). What is pinned: the only credential is the
 * user's own token; a row that is not theirs stops the pull before a byte
 * is written; what lands is what the engine's own loaders accept; a bank
 * the engine has been learning into is never overwritten; and no row can
 * steer a write outside the candidate folder.
 */
const UID = "11111111-2222-4333-8444-555555555555";
const OTHER = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const IDENTITY = { userId: UID, email: "maya@pitt.edu" };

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
const RESUME = { id: "d1", user_id: UID, kind: "resume", variant: "general", bucket: "resumes", object_path: `${UID}/resume/general/Maya.pdf`, filename: "Maya.pdf", role_families: [], is_default: true, uploaded_at: "2026-09-12T19:00:00Z" };
const TRANSCRIPT = { id: "d3", user_id: UID, kind: "transcript", variant: "general", bucket: "transcripts", object_path: `${UID}/transcript/general/T.pdf`, filename: "T.pdf", role_families: [], is_default: true, uploaded_at: "2026-09-12T19:05:00Z" };
const ANSWER = { user_id: UID, key: "age_over_18", kind: "registry", answer: "Yes", labels: [], source: "wizard", updated_at: null };
const PERSONA = {
  user_id: UID, persona_id: "default", headline: "CS junior",
  education: { school: "Pitt", class_year: 2027, majors: ["CS"] },
  projects: [{ name: "Dispatch", summary: "an agent", tools: [], relevance_tags: [] }],
  skills: [], interests: [],
};

type Tables = Record<string, Array<Record<string, unknown>>>;

function tables(over: Tables = {}): Tables {
  return {
    user_profiles: [PROFILE],
    user_documents: [RESUME, TRANSCRIPT],
    user_screener_answers: [ANSWER],
    user_personas: [PERSONA],
    my_integrations: [],
    user_quota_status: [{ user_id: UID, max_completed_applications: 5 }],
    ...over,
  };
}

function fake(t: Tables, bytes: (objectPath: string) => Buffer = (p) => Buffer.from(`%PDF-1.7 ${p}`)) {
  const selects: Array<{ relation: string; query: Record<string, string> }> = [];
  const downloads: string[] = [];
  const client: OwnRowsClient = {
    select: async (relation, query) => {
      selects.push({ relation, query });
      return t[relation] ?? [];
    },
    download: async (bucket, objectPath) => {
      downloads.push(`${bucket}/${objectPath}`);
      return bytes(objectPath);
    },
  };
  return { client, selects, downloads };
}

describe("pulling your own profile", () => {
  let dir: string;
  let candidateDir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-pull-"));
    candidateDir = path.join(dir, "private", "candidate");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = (): string[] =>
    fs.existsSync(candidateDir)
      ? fs
          .readdirSync(candidateDir, { withFileTypes: true, recursive: true })
          .filter((e) => e.isFile())
          .map((e) => path.relative(candidateDir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"))
          .sort()
      : [];
  const readJson = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(candidateDir, rel), "utf8"));

  it("writes what the engine's own loaders accept, where they read it", async () => {
    const { client, downloads } = fake(tables());
    const report = await pullOwnProfile({ client, identity: IDENTITY, candidateDir, now: new Date("2026-09-28T12:00:00Z") });

    expect(report).toMatchObject({
      ready: true,
      reason: null,
      persona: "present",
      about_me: "present",
      resumes: ["general"],
      default_resume: true,
      sensitive_profile: "not_pulled",
    });
    expect(files()).toEqual([
      "about-me.md",
      "documents.state.json",
      "personas/default.json",
      "public-profile.json",
      "resumes/default.pdf",
      "resumes/general.pdf",
      "screeners.json",
      "transcript.pdf",
    ]);
    expect(downloads.sort()).toEqual([`resumes/${RESUME.object_path}`, `transcripts/${TRANSCRIPT.object_path}`]);

    const profile = parsePublicProfile(readJson("public-profile.json"));
    expect(profile.legal_name).toMatchObject({ first: "Maya", last: "Okafor" });
    expect(profile.email).toBe("maya@pitt.edu");
    expect(() => parseScreenerBank(readJson("screeners.json"))).not.toThrow();
    expect(() => personaSchema.parse(readJson("personas/default.json"))).not.toThrow();
    expect(fs.readFileSync(path.join(candidateDir, "about-me.md"), "utf8")).toContain("I build things");
    expect(fs.readFileSync(path.join(candidateDir, "resumes", "default.pdf"))).toEqual(
      fs.readFileSync(path.join(candidateDir, "resumes", "general.pdf")),
    );
  });

  it("asks only for this user's rows, and only from what a user may read", async () => {
    const { client, selects } = fake(tables());
    await pullOwnProfile({ client, identity: IDENTITY, candidateDir });
    expect(selects.map((s) => s.relation).sort()).toEqual([
      "my_integrations",
      "user_documents",
      "user_personas",
      "user_profiles",
      "user_quota_status",
      "user_screener_answers",
    ]);
    for (const s of selects) expect(s.query["user_id"], s.relation).toBe(`eq.${UID}`);
    // never the tables only the server reads; integrations come through the view that leaves the ciphertext out
    for (const s of selects) expect(s.relation).not.toMatch(/sensitive|^user_integrations$|app_users|invites|tenant_/);
  });

  it("a row that is not this user's stops the pull before a byte is written", async () => {
    for (const relation of ["user_profiles", "user_documents", "user_screener_answers", "user_personas"]) {
      const t = tables();
      t[relation] = [...(t[relation] ?? []), { ...(t[relation]?.[0] ?? {}), user_id: OTHER }];
      const { client, downloads } = fake(t);
      await expect(pullOwnProfile({ client, identity: IDENTITY, candidateDir }), relation).rejects.toThrow(/not this user's/);
      expect(files(), relation).toEqual([]);
      expect(downloads, relation).toEqual([]);
    }
  });

  it("a profile that is missing or unfinished writes nothing and says what to do", async () => {
    const none = await pullOwnProfile({ client: fake(tables({ user_profiles: [] })).client, identity: IDENTITY, candidateDir });
    expect(none).toMatchObject({ ready: false, written: [] });
    expect(none.reason).toMatch(/finish setting up your profile/);
    const half = await pullOwnProfile({
      client: fake(tables({ user_profiles: [{ ...PROFILE, onboarding_completed_at: null }] })).client,
      identity: IDENTITY,
      candidateDir,
    });
    expect(half.reason).toMatch(/not finished/);
    expect(files()).toEqual([]);
  });

  it("keeps a screener bank the engine has been learning into, and the device's own phrase book", async () => {
    fs.mkdirSync(candidateDir, { recursive: true });
    const learned = JSON.stringify({ version: 1, learned_here: true });
    fs.writeFileSync(path.join(candidateDir, "screeners.json"), learned);
    fs.writeFileSync(path.join(candidateDir, "answer-aliases.json"), "{}");
    const shipped = path.join(dir, "shipped-aliases.json");
    fs.writeFileSync(shipped, JSON.stringify({ version: 1, aliases: { shipped: true } }));

    const report = await pullOwnProfile({ client: fake(tables()).client, identity: IDENTITY, candidateDir, answerAliasesSource: shipped });
    expect(fs.readFileSync(path.join(candidateDir, "screeners.json"), "utf8")).toBe(learned);
    expect(fs.readFileSync(path.join(candidateDir, "answer-aliases.json"), "utf8")).toBe("{}");
    expect(report.kept.sort()).toEqual(["answer-aliases.json", "screeners.json"]);
    expect(report.answer_aliases).toBe("kept");
    expect(report.written).not.toContain("screeners.json");
    expect(report.notes.join(" ")).toMatch(/answers learned here/);
  });

  it("copies the shipped phrase book only when the device has none", async () => {
    const shipped = path.join(dir, "shipped-aliases.json");
    fs.writeFileSync(shipped, JSON.stringify({ version: 1, aliases: {} }));
    const report = await pullOwnProfile({ client: fake(tables()).client, identity: IDENTITY, candidateDir, answerAliasesSource: shipped });
    expect(report.answer_aliases).toBe("copied");
    expect(readJson("answer-aliases.json")).toEqual({ version: 1, aliases: {} });
    const none = await pullOwnProfile({ client: fake(tables()).client, identity: IDENTITY, candidateDir: path.join(dir, "second") });
    expect(none.answer_aliases).toBe("missing");
  });

  it("downloads a document once per upload, and again when it was replaced", async () => {
    const first = fake(tables());
    await pullOwnProfile({ client: first.client, identity: IDENTITY, candidateDir });
    expect(first.downloads).toHaveLength(2);

    const second = fake(tables());
    const again = await pullOwnProfile({ client: second.client, identity: IDENTITY, candidateDir });
    expect(second.downloads).toEqual([]);
    expect(again.unchanged.sort()).toEqual(["resumes/general.pdf", "transcript.pdf"]);
    expect(again.default_resume).toBe(true);

    const replaced = fake(tables({ user_documents: [{ ...RESUME, uploaded_at: "2026-09-20T10:00:00Z" }, TRANSCRIPT] }), () => Buffer.from("%PDF-1.7 new resume"));
    const third = await pullOwnProfile({ client: replaced.client, identity: IDENTITY, candidateDir });
    expect(replaced.downloads).toEqual([`resumes/${RESUME.object_path}`]);
    expect(third.downloaded).toEqual(["resumes/general.pdf"]);
    expect(fs.readFileSync(path.join(candidateDir, "resumes", "default.pdf"), "utf8")).toBe("%PDF-1.7 new resume");
  });

  it("something that is not a PDF stops the pull, and the profile on the device is untouched", async () => {
    await pullOwnProfile({ client: fake(tables()).client, identity: IDENTITY, candidateDir });
    const before = fs.readFileSync(path.join(candidateDir, "public-profile.json"), "utf8");
    const bad = fake(
      tables({ user_profiles: [{ ...PROFILE, phone: "+1 000 000 0000" }], user_documents: [{ ...RESUME, uploaded_at: "2026-09-21T00:00:00Z" }] }),
      () => Buffer.from("<html>not a resume</html>"),
    );
    await expect(pullOwnProfile({ client: bad.client, identity: IDENTITY, candidateDir })).rejects.toThrow(/is not a PDF/);
    expect(fs.readFileSync(path.join(candidateDir, "public-profile.json"), "utf8")).toBe(before);
    expect(fs.readFileSync(path.join(candidateDir, "resumes", "general.pdf"), "utf8")).toContain("%PDF-1.7");
  });

  it("a document that is not in the user's own folder is never fetched", async () => {
    const t = tables({
      user_documents: [
        { ...RESUME, object_path: `${OTHER}/resume/general/Theirs.pdf` },
        { ...RESUME, id: "d9", variant: "../../escape", object_path: `${UID}/resume/x/E.pdf` },
        { ...TRANSCRIPT, bucket: "resumes" },
      ],
    });
    const { client, downloads } = fake(t);
    const report = await pullOwnProfile({ client, identity: IDENTITY, candidateDir });
    expect(downloads).toEqual([]);
    expect(report.resumes).toEqual([]);
    expect(report.notes.join(" ")).toMatch(/no resume is on your profile/);
    expect(files().some((f) => f.includes("escape") || f.endsWith(".pdf"))).toBe(false);
    // and nothing was written above the candidate folder
    expect(fs.readdirSync(path.join(dir, "private"))).toEqual(["candidate"]);
  });

  it("a persona the engine would not accept is absent, with the reason, and an old one does not linger", async () => {
    await pullOwnProfile({ client: fake(tables()).client, identity: IDENTITY, candidateDir });
    expect(files()).toContain("personas/default.json");
    const report = await pullOwnProfile({
      client: fake(tables({ user_personas: [{ user_id: UID, persona_id: "default", headline: "" }] })).client,
      identity: IDENTITY,
      candidateDir,
    });
    expect(report.persona).toBe("absent");
    expect(report.persona_reason).toBeTruthy();
    expect(report.removed).toContain("personas/default.json");
    expect(files()).not.toContain("personas/default.json");
  });

  it("without this device's key, self-identification is never asked for, and the report says so", async () => {
    const { client, selects } = fake(tables());
    const report = await pullOwnProfile({ client, identity: IDENTITY, candidateDir });
    expect(selects.some((s) => /sensitive/.test(s.relation))).toBe(false);
    expect(files().some((f) => /sensitive/.test(f))).toBe(false);
    expect(report.sensitive_profile).toBe("not_pulled");
    expect(report.notes.join(" ")).toMatch(/self-identification was not pulled/);
  });

  it("a session with no user id is refused before any request", async () => {
    const { client, selects } = fake(tables());
    for (const userId of ["", "me", "../x", `${UID} or 1=1`]) {
      await expect(loadOwnUser(client, { userId, email: "x@example.com" }), userId).rejects.toBeInstanceOf(ProfilePullError);
    }
    expect(selects).toEqual([]);
  });
});

describe("the client can only act as the signed-in user", () => {
  type Call = { url: string; headers: Headers };
  const recorder = (answer: () => Response) => {
    const calls: Call[] = [];
    const fetchImpl = (async (input: unknown, init?: { headers?: unknown }) => {
      calls.push({ url: String(input), headers: new Headers((init?.headers ?? {}) as Record<string, string>) });
      return answer();
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };

  it("sends the publishable key and the user's token, asked for on every request", async () => {
    const { calls, fetchImpl } = recorder(() => new Response("[]", { status: 200 }));
    let n = 0;
    const client = ownRowsClient({
      supabaseUrl: "https://project.example.test/",
      anonKey: "publishable",
      getAccessToken: async () => `token-${++n}`,
      fetchImpl,
    });
    await client.select("user_profiles", { select: "*", user_id: `eq.${UID}` });
    await client.select("user_documents", { select: "*", user_id: `eq.${UID}` });
    expect(calls[0]?.url).toBe(`https://project.example.test/rest/v1/user_profiles?select=*&user_id=eq.${UID}`);
    expect(calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer token-1", "Bearer token-2"]);
    for (const c of calls) expect(c.headers.get("apikey")).toBe("publishable");
  });

  it("downloads from the authenticated path, with each segment encoded", async () => {
    const { calls, fetchImpl } = recorder(() => new Response(Buffer.from("%PDF-1.7 x"), { status: 200 }));
    const client = ownRowsClient({ supabaseUrl: "https://project.example.test", anonKey: "k", getAccessToken: async () => "t", fetchImpl });
    await client.download("resumes", `${UID}/resume/general/My Resume #2.pdf`);
    expect(calls[0]?.url).toBe(
      `https://project.example.test/storage/v1/object/authenticated/resumes/${UID}/resume/general/My%20Resume%20%232.pdf`,
    );
  });

  it("refuses a relation name that is not one, an http service, and an oversized or empty document", async () => {
    const ok = recorder(() => new Response("[]", { status: 200 }));
    const client = ownRowsClient({ supabaseUrl: "https://project.example.test", anonKey: "k", getAccessToken: async () => "t", fetchImpl: ok.fetchImpl });
    for (const bad of ["user_profiles?select=*", "../auth/v1/admin/users", "User_Profiles", "a b", ""]) {
      await expect(client.select(bad, {}), bad).rejects.toBeInstanceOf(ProfilePullError);
    }
    expect(ok.calls).toEqual([]);
    expect(() => ownRowsClient({ supabaseUrl: "http://project.example.test", anonKey: "k", getAccessToken: async () => "t" })).toThrow(/must be https/);

    const big = recorder(() => new Response("x", { status: 200, headers: { "content-length": String(16 * 1024 * 1024) } }));
    const c2 = ownRowsClient({ supabaseUrl: "https://project.example.test", anonKey: "k", getAccessToken: async () => "t", fetchImpl: big.fetchImpl });
    await expect(c2.download("resumes", `${UID}/a.pdf`)).rejects.toThrow(/larger than 15 MB/);
    const empty = recorder(() => new Response("", { status: 200 }));
    const c3 = ownRowsClient({ supabaseUrl: "https://project.example.test", anonKey: "k", getAccessToken: async () => "t", fetchImpl: empty.fetchImpl });
    await expect(c3.download("resumes", `${UID}/a.pdf`)).rejects.toThrow(/is empty/);
  });

  it("a refusal from the service names the status and never the token", async () => {
    const { fetchImpl } = recorder(() => new Response('{"message":"JWT expired"}', { status: 401 }));
    const client = ownRowsClient({ supabaseUrl: "https://project.example.test", anonKey: "k", getAccessToken: async () => "secret-token-value", fetchImpl });
    const err = (await client.select("user_profiles", {}).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(ProfilePullError);
    expect(err.message).toMatch(/401/);
    expect(err.message).not.toContain("secret-token-value");
  });
});
