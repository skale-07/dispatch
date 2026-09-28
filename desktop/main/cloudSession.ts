import fs from "node:fs";
import path from "node:path";

/**
 * The signed-in user's session, held by the shell's main process and
 * nowhere else.
 *
 *  - On disk it is sealed by the operating system's own store (Electron
 *    safeStorage: DPAPI on Windows, Keychain on macOS). No store ⇒ nothing
 *    is written and sign-in is refused: fail closed.
 *  - The renderer hands a session over once, after the user signs in. It
 *    is checked against the identity service before it is kept, and the
 *    identity recorded is the service's answer, not the renderer's claim.
 *  - This is the ONLY place a refresh happens. Engine children ask the
 *    console for an access token; the refresh token never enters a child's
 *    environment and never crosses back to the renderer.
 *
 * No Electron import here: the sealer is injected, so this is tested as
 * plain Node.
 */

export type Sealer = {
  available: () => boolean;
  seal: (plain: string) => Buffer;
  open: (sealed: Buffer) => string;
};

export type StoredSession = {
  user_id: string;
  email: string;
  access_token: string;
  refresh_token: string;
  /** Seconds since the epoch. */
  expires_at: number;
};

export type SessionToken = { access_token: string; expires_at: number };

export type SessionStatus = {
  signed_in: boolean;
  email: string | null;
  user_id: string | null;
  expires_at: number | null;
  /** Why sign-in cannot work on this machine, when it cannot. */
  problem: string | null;
};

/**
 * A token is handed out only while it has more than this left. Larger than
 * the engine's own margin (src/cloud/session.ts, 120 s), so a child that
 * asks again because its token is nearly stale always gets a newer one.
 */
export const SHELL_REFRESH_MARGIN_S = 300;
const HTTP_TIMEOUT_MS = 10_000;

export class CloudSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudSessionError";
  }
}

type Deps = {
  file: string;
  sealer: Sealer;
  supabaseUrl: string;
  anonKey: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, min: number): string | null {
  return typeof value === "string" && value.length >= min ? value : null;
}

function parseStored(raw: unknown): StoredSession | null {
  if (!isRecord(raw)) return null;
  const userId = str(raw["user_id"], 8);
  const email = str(raw["email"], 3);
  const access = str(raw["access_token"], 20);
  const refresh = str(raw["refresh_token"], 6);
  const expires = raw["expires_at"];
  if (!userId || !email || !access || !refresh || typeof expires !== "number" || !Number.isFinite(expires)) return null;
  return { user_id: userId, email, access_token: access, refresh_token: refresh, expires_at: Math.floor(expires) };
}

export class CloudSession {
  private session: StoredSession | null = null;
  private refreshing: Promise<SessionToken | null> | null = null;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: Deps) {
    this.base = deps.supabaseUrl.replace(/\/+$/, "");
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => undefined);
  }

  private configured(): string | null {
    if (!/^https:\/\//.test(this.base)) return "this build has no identity service configured";
    if (this.deps.anonKey.trim() === "") return "this build has no publishable key configured";
    if (!this.deps.sealer.available()) return "the operating system's secure storage is not available";
    return null;
  }

  /** Read what a previous launch kept. Anything unreadable is "signed out", never a crash. */
  load(): void {
    this.session = null;
    if (this.configured() !== null) return;
    try {
      if (!fs.existsSync(this.deps.file)) return;
      const plain = this.deps.sealer.open(fs.readFileSync(this.deps.file));
      this.session = parseStored(JSON.parse(plain));
      if (!this.session) this.log("cloud session: stored session is not usable — signed out");
    } catch {
      this.log("cloud session: stored session could not be opened — signed out");
      this.session = null;
    }
  }

  status(): SessionStatus {
    const s = this.session;
    return {
      signed_in: s !== null,
      email: s?.email ?? null,
      user_id: s?.user_id ?? null,
      expires_at: s?.expires_at ?? null,
      problem: this.configured(),
    };
  }

  private persist(): void {
    if (!this.session) return;
    fs.mkdirSync(path.dirname(this.deps.file), { recursive: true });
    const tmp = `${this.deps.file}.tmp`;
    fs.writeFileSync(tmp, this.deps.sealer.seal(JSON.stringify(this.session)), { mode: 0o600 });
    fs.renameSync(tmp, this.deps.file);
  }

  private async call(route: string, init: { method: string; bearer?: string; body?: unknown }): Promise<Response> {
    return this.fetchImpl(`${this.base}${route}`, {
      method: init.method,
      headers: {
        apikey: this.deps.anonKey,
        accept: "application/json",
        ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  }

  /**
   * Keep a session the renderer obtained by signing in. The access token
   * is presented to the identity service first; who the user is comes from
   * its answer.
   */
  async set(raw: unknown): Promise<SessionStatus> {
    const problem = this.configured();
    if (problem) throw new CloudSessionError(problem);
    if (!isRecord(raw)) throw new CloudSessionError("not a session");
    const access = str(raw["access_token"], 20);
    const refresh = str(raw["refresh_token"], 6);
    const expires = raw["expires_at"];
    if (!access || !refresh || typeof expires !== "number" || !Number.isFinite(expires)) {
      throw new CloudSessionError("not a session");
    }
    let answer: Response;
    try {
      answer = await this.call("/auth/v1/user", { method: "GET", bearer: access });
    } catch {
      throw new CloudSessionError("the identity service could not be reached");
    }
    if (!answer.ok) throw new CloudSessionError(`the identity service refused this session (HTTP ${answer.status})`);
    const user = (await answer.json().catch(() => null)) as unknown;
    const userId = isRecord(user) ? str(user["id"], 8) : null;
    const email = isRecord(user) ? str(user["email"], 3) : null;
    if (!userId || !email) throw new CloudSessionError("the identity service did not say who this is");
    this.session = { user_id: userId, email, access_token: access, refresh_token: refresh, expires_at: Math.floor(expires) };
    this.persist();
    return this.status();
  }

  clear(): void {
    this.session = null;
    this.refreshing = null;
    try {
      fs.rmSync(this.deps.file, { force: true });
    } catch {
      // nothing on disk to remove
    }
  }

  private fresh(): boolean {
    return this.session !== null && this.session.expires_at - Math.floor(this.now() / 1000) > SHELL_REFRESH_MARGIN_S;
  }

  /** An access token with time left, renewing first when it is nearly stale. Null = not signed in. */
  async current(): Promise<SessionToken | null> {
    if (!this.session) return null;
    if (this.fresh()) return { access_token: this.session.access_token, expires_at: this.session.expires_at };
    return this.refresh();
  }

  /** One renewal at a time: concurrent callers share it (a refresh token is single-use). */
  refresh(): Promise<SessionToken | null> {
    if (!this.session) return Promise.resolve(null);
    if (!this.refreshing) {
      this.refreshing = this.renew().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async renew(): Promise<SessionToken | null> {
    const before = this.session;
    if (!before) return null;
    let answer: Response;
    try {
      answer = await this.call("/auth/v1/token?grant_type=refresh_token", {
        method: "POST",
        body: { refresh_token: before.refresh_token },
      });
    } catch {
      // Offline is not signed out: keep the session, hand out nothing stale.
      this.log("cloud session: renewal could not reach the identity service");
      return null;
    }
    if (answer.status === 400 || answer.status === 401 || answer.status === 403) {
      this.log(`cloud session: renewal refused (HTTP ${answer.status}) — signed out`);
      this.clear();
      return null;
    }
    if (!answer.ok) {
      this.log(`cloud session: renewal failed (HTTP ${answer.status})`);
      return null;
    }
    const body = (await answer.json().catch(() => null)) as unknown;
    const access = isRecord(body) ? str(body["access_token"], 20) : null;
    const refresh = isRecord(body) ? str(body["refresh_token"], 6) : null;
    const expiresAt = isRecord(body) ? body["expires_at"] : undefined;
    const expiresIn = isRecord(body) ? body["expires_in"] : undefined;
    const expires =
      typeof expiresAt === "number"
        ? Math.floor(expiresAt)
        : typeof expiresIn === "number"
          ? Math.floor(this.now() / 1000) + Math.floor(expiresIn)
          : null;
    if (!access || !refresh || expires === null) {
      this.log("cloud session: renewal answer was not a session");
      return null;
    }
    // Signed out while the renewal was in flight: do not resurrect it.
    if (this.session === null) return null;
    this.session = { ...before, access_token: access, refresh_token: refresh, expires_at: expires };
    this.persist();
    return { access_token: access, expires_at: expires };
  }
}
