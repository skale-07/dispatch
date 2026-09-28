import fs from "node:fs";
import path from "node:path";
import {
  joinOnboardedUsers,
  toCloudIntegrationRow,
  type CloudDocumentRow,
  type CloudPersonaRow,
  type CloudProfileRow,
  type CloudScreenerAnswerRow,
  type OnboardedUser,
} from "./syncMapping.js";
import { materializeTenant } from "./tenantMaterializer.js";

/**
 * The signed-in user's own profile, from the cloud onto their own device
 * (plan valiant-orbiting-torvalds, desktop "pull your profile").
 *
 * What makes this different from the operator's pull (syncSupabase.ts) and
 * from the hosted workspace (tenants/workspace.ts):
 *
 *   - The only credential is the USER'S OWN session token. No service-role
 *     key exists on a user's machine. Row-level security decides what comes
 *     back; every query names the user's id as well, so a policy that was
 *     ever too wide would still return one user's rows.
 *   - One user, one device: files go straight under `<private>/candidate/`,
 *     the directory the engine already reads.
 *   - Self-identification is NOT pulled. Sealing it needs the device key
 *     provider, which this build does not have on every platform. Those
 *     fields stay blank, which the engine treats as "skip" — nothing is
 *     inferred or defaulted.
 *   - A screener bank that already exists on the device is KEPT. The engine
 *     adds answers to it as it learns; the cloud copy is what the user typed
 *     at sign-up. Overwriting would discard what was learned here.
 *
 * The mapping itself is tenantMaterializer.ts, unchanged and pure. This
 * module fetches, and writes bytes.
 */

const HTTP_TIMEOUT_MS = 20_000;
const DOCUMENT_TIMEOUT_MS = 60_000;
/** A resume or a transcript. Anything larger is not one. */
const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
const DOCUMENT_STATE = "documents.state.json";

export class ProfilePullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfilePullError";
  }
}

export type OwnRowsClient = {
  /** Rows of one table or view, as the signed-in user may see them. */
  select: (relation: string, query: Record<string, string>) => Promise<Array<Record<string, unknown>>>;
  /** The bytes of one object from the user's own folder of a bucket. */
  download: (bucket: string, objectPath: string) => Promise<Buffer>;
};

export type Identity = { userId: string; email: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A client that can only act as the signed-in user. The token is asked for
 * on every request, so a pull that outlives one token uses the next.
 */
export function ownRowsClient(options: {
  supabaseUrl: string;
  anonKey: string;
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): OwnRowsClient {
  const base = options.supabaseUrl.replace(/\/+$/, "");
  if (!/^https:\/\//.test(base)) throw new ProfilePullError("the identity service URL must be https");
  const fetchImpl = options.fetchImpl ?? fetch;

  const headers = async (): Promise<Record<string, string>> => ({
    apikey: options.anonKey,
    authorization: `Bearer ${await options.getAccessToken()}`,
    accept: "application/json",
  });

  return {
    async select(relation, query) {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(relation)) throw new ProfilePullError(`not a relation name: ${relation}`);
      const url = new URL(`${base}/rest/v1/${relation}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const res = await fetchImpl(url, { headers: await headers(), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) throw new ProfilePullError(`${relation}: the service answered ${res.status}`);
      const body = (await res.json()) as unknown;
      if (!Array.isArray(body)) throw new ProfilePullError(`${relation}: the answer was not a list`);
      return body.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null);
    },
    async download(bucket, objectPath) {
      const encoded = objectPath.split("/").map(encodeURIComponent).join("/");
      const res = await fetchImpl(`${base}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encoded}`, {
        headers: await headers(),
        signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS),
      });
      if (!res.ok) throw new ProfilePullError(`document download answered ${res.status}`);
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > MAX_DOCUMENT_BYTES) throw new ProfilePullError("document is larger than 15 MB");
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_DOCUMENT_BYTES) throw new ProfilePullError("document is larger than 15 MB");
      if (bytes.length === 0) throw new ProfilePullError("document is empty");
      return bytes;
    },
  };
}

export type OwnUser = { user: OnboardedUser; reason: null } | { user: null; reason: string };

/** The user's own rows, joined the way the materializer expects. */
export async function loadOwnUser(client: OwnRowsClient, identity: Identity): Promise<OwnUser> {
  const userId = identity.userId.trim().toLowerCase();
  if (!UUID_RE.test(userId)) throw new ProfilePullError("the session does not carry a user id");
  const own = { user_id: `eq.${userId}` };

  const [profiles, documents, answers, personas, integrations, quota] = await Promise.all([
    client.select("user_profiles", { select: "*", ...own, limit: "1" }),
    client.select("user_documents", { select: "*", ...own, limit: "50" }),
    client.select("user_screener_answers", { select: "*", ...own, limit: "2000" }),
    client.select("user_personas", { select: "*", ...own, limit: "20" }),
    client.select("my_integrations", { select: "*", ...own, limit: "20" }),
    client.select("user_quota_status", { select: "max_completed_applications", ...own, limit: "1" }),
  ]);

  // Row-level security is the rule; this is the second look. A row that is
  // not this user's is a fault in the service, and nothing is written.
  for (const [name, rows] of [
    ["user_profiles", profiles],
    ["user_documents", documents],
    ["user_screener_answers", answers],
    ["user_personas", personas],
    ["my_integrations", integrations],
  ] as const) {
    const foreign = rows.find((r) => String(r["user_id"] ?? "").toLowerCase() !== userId);
    if (foreign) throw new ProfilePullError(`${name} returned a row that is not this user's — nothing was written`);
  }

  const profile = profiles[0] as unknown as CloudProfileRow | undefined;
  if (!profile) return { user: null, reason: "no profile yet — finish setting up your profile on the web app first" };
  if (!profile.onboarding_completed_at) {
    return { user: null, reason: "your profile is not finished — complete the last step on the web app first" };
  }

  const max = quota[0]?.["max_completed_applications"];
  const joined = joinOnboardedUsers(
    [{ id: userId, email: identity.email, invite_id: null, max_completed_applications: typeof max === "number" ? max : null }],
    [profile],
    {
      documents: documents as unknown as CloudDocumentRow[],
      screenerAnswers: answers as unknown as CloudScreenerAnswerRow[],
      personas: personas as unknown as CloudPersonaRow[],
      integrations: integrations.map(toCloudIntegrationRow),
    },
  );
  const user = joined[0];
  if (!user) return { user: null, reason: "your profile could not be read — nothing was written" };
  return { user, reason: null };
}

export type ProfilePullReport = {
  ready: boolean;
  /** Why nothing was written, when nothing was. */
  reason: string | null;
  user_id: string;
  candidate_dir: string;
  written: string[];
  removed: string[];
  downloaded: string[];
  unchanged: string[];
  /** Files that exist on the device and were deliberately left alone. */
  kept: string[];
  persona: "present" | "absent";
  persona_reason: string | null;
  about_me: "present" | "absent";
  resumes: string[];
  default_resume: boolean;
  sensitive_profile: "not_pulled";
  answer_aliases: "kept" | "copied" | "missing";
  notes: string[];
};

function writeAtomic(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const asJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** A path inside the candidate directory, or a refusal — never a path a row could steer outside it. */
function inside(candidateDir: string, relative: string): string {
  const target = path.resolve(candidateDir, relative);
  const rel = path.relative(path.resolve(candidateDir), target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ProfilePullError(`refusing to write outside the candidate folder: ${relative}`);
  }
  return target;
}

export async function pullOwnProfile(options: {
  client: OwnRowsClient;
  identity: Identity;
  /** `<private>/candidate` — the directory the engine reads. */
  candidateDir: string;
  /** The phrase book that ships with the app; copied only when the device has none. */
  answerAliasesSource?: string | null;
  now?: Date;
  /** Re-download every document regardless of its upload stamp. */
  force?: boolean;
}): Promise<ProfilePullReport> {
  const candidateDir = path.resolve(options.candidateDir);
  const report: ProfilePullReport = {
    ready: false,
    reason: null,
    user_id: options.identity.userId,
    candidate_dir: candidateDir,
    written: [],
    removed: [],
    downloaded: [],
    unchanged: [],
    kept: [],
    persona: "absent",
    persona_reason: null,
    about_me: "absent",
    resumes: [],
    default_resume: false,
    sensitive_profile: "not_pulled",
    answer_aliases: "missing",
    notes: [],
  };

  const own = await loadOwnUser(options.client, options.identity);
  if (!own.user) {
    report.reason = own.reason;
    return report;
  }
  const m = materializeTenant(own.user, options.now ?? new Date());
  const rel = (file: string): string => path.relative(candidateDir, file).split(path.sep).join("/");
  const write = (relative: string, data: string | Buffer): void => {
    const file = inside(candidateDir, relative);
    writeAtomic(file, data);
    report.written.push(rel(file));
  };
  const remove = (relative: string): void => {
    const file = inside(candidateDir, relative);
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      report.removed.push(rel(file));
    }
  };

  // Documents first: if a download fails nothing about the profile has changed yet.
  const stateFile = inside(candidateDir, DOCUMENT_STATE);
  let previous: Record<string, string | null> = {};
  try {
    if (fs.existsSync(stateFile)) previous = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, string | null>;
  } catch {
    previous = {};
  }
  const state: Record<string, string | null> = {};
  const fetched: Array<{ relative: string; bytes: Buffer; isDefaultResume: boolean }> = [];
  for (const doc of m.documents) {
    const target = inside(candidateDir, doc.relativeTarget);
    const stamp = doc.uploadedAt ?? "unknown";
    state[doc.relativeTarget] = stamp;
    const isDefaultResume = doc.kind === "resume" && doc.isDefault;
    if (!options.force && fs.existsSync(target) && previous[doc.relativeTarget] === stamp) {
      report.unchanged.push(doc.relativeTarget);
      if (isDefaultResume) fetched.push({ relative: doc.relativeTarget, bytes: fs.readFileSync(target), isDefaultResume });
      continue;
    }
    const bytes = await options.client.download(doc.bucket, doc.objectPath);
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new ProfilePullError(`${doc.relativeTarget} is not a PDF — nothing was written`);
    }
    fetched.push({ relative: doc.relativeTarget, bytes, isDefaultResume });
    report.downloaded.push(doc.relativeTarget);
  }

  // From here on, bytes are written.
  for (const doc of fetched) {
    if (report.downloaded.includes(doc.relative)) writeAtomic(inside(candidateDir, doc.relative), doc.bytes);
    if (doc.isDefaultResume) {
      write("resumes/default.pdf", doc.bytes);
      report.default_resume = true;
    }
  }
  report.resumes = m.documents.filter((d) => d.kind === "resume").map((d) => d.variant);
  writeAtomic(stateFile, asJson(state));

  write("public-profile.json", asJson(m.publicProfile));

  const bank = inside(candidateDir, "screeners.json");
  if (fs.existsSync(bank)) {
    report.kept.push("screeners.json");
    report.notes.push("screeners.json on this device was kept: it holds answers learned here");
  } else {
    write("screeners.json", asJson(m.screenerBank));
  }

  if (m.aboutMe) {
    write("about-me.md", m.aboutMe);
    report.about_me = "present";
  } else {
    remove("about-me.md");
  }

  if (m.persona.persona) {
    write("personas/default.json", asJson(m.persona.persona));
    report.persona = "present";
  } else {
    // a persona that no longer validates must not linger
    remove("personas/default.json");
    report.persona_reason = m.persona.reason;
  }

  if (m.educationPolicy) {
    const at = (p: string): string => inside(candidateDir, p);
    write(
      "application-education-policy.json",
      asJson({
        ...m.educationPolicy,
        resumes: { general: at(m.educationPolicy.resumes.general), ds_ai: at(m.educationPolicy.resumes.ds_ai) },
        ...(m.educationPolicy.baseline_resumes
          ? {
              baseline_resumes: {
                general: at(m.educationPolicy.baseline_resumes.general),
                ds_ai: at(m.educationPolicy.baseline_resumes.ds_ai),
              },
            }
          : {}),
      }),
    );
  } else {
    remove("application-education-policy.json");
  }

  const aliases = inside(candidateDir, "answer-aliases.json");
  if (fs.existsSync(aliases)) {
    report.answer_aliases = "kept";
    report.kept.push("answer-aliases.json");
  } else if (options.answerAliasesSource && fs.existsSync(options.answerAliasesSource)) {
    write("answer-aliases.json", fs.readFileSync(options.answerAliasesSource));
    report.answer_aliases = "copied";
  }

  report.notes.push("self-identification was not pulled: those fields stay blank and are skipped on forms");
  if (report.resumes.length === 0) report.notes.push("no resume is on your profile — add one on the web app, then pull again");
  report.ready = true;
  return report;
}
