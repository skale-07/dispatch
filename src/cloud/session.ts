import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../config/index.js";

/**
 * The signed-in user's session, as the engine sees it (plan B2).
 *
 * The desktop app holds no server-side key. What it has is the user's own
 * Supabase session, and that one token is the identity for both the LLM
 * proxy and the user's own rows. Two ways to get it:
 *
 *   console  the desktop shell's main process owns the session and is the
 *            ONLY refresher — two processes refreshing one refresh token
 *            race, and the loser's token is revoked. A child asks the shell
 *            over its loopback console (DISPATCH_CONSOLE_URL +
 *            DISPATCH_CONSOLE_TOKEN, both set by the shell). The refresh
 *            token never enters a child's environment.
 *   file     a repo checkout with no shell: a session file under the
 *            private directory, refreshed against the project's auth
 *            endpoint with the PUBLISHABLE key. This is how the proxy and
 *            the row policies are exercised live without the desktop app.
 *
 * Nothing here logs a token, and no error message carries one.
 */
export interface SessionProvider {
  /** A token that is valid for at least the refresh margin. */
  getAccessToken(): Promise<string>;
  /** Force a new token (the server just refused the current one). */
  refresh(): Promise<void>;
}

export class SessionUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionUnavailableError";
  }
}

/** Refresh when less than this remains, so a 12-minute form never outlives its token. */
export const SESSION_REFRESH_MARGIN_S = 120;
const SESSION_HTTP_TIMEOUT_MS = 10_000;

type FetchLike = typeof fetch;
type Token = { accessToken: string; expiresAt: number };

function readToken(raw: unknown, source: string): Token {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const accessToken = r["access_token"];
  const expiresAt = r["expires_at"];
  if (typeof accessToken !== "string" || accessToken.length < 20) {
    throw new SessionUnavailableError(`${source}: no access token in the answer`);
  }
  return {
    accessToken,
    // A missing expiry is treated as "about to expire": the next call refreshes.
    expiresAt: typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : 0,
  };
}

function fresh(token: Token | null, nowMs: number): token is Token {
  return token !== null && token.expiresAt - Math.floor(nowMs / 1000) > SESSION_REFRESH_MARGIN_S;
}

export function consoleSessionProvider(options: {
  consoleUrl: string;
  consoleToken: string;
  fetchImpl?: FetchLike;
  now?: () => number;
}): SessionProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const base = options.consoleUrl.replace(/\/+$/, "");
  let cached: Token | null = null;

  async function ask(method: "GET" | "POST", route: string): Promise<Token> {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${route}`, {
        method,
        headers: { authorization: `Bearer ${options.consoleToken}` },
        signal: AbortSignal.timeout(SESSION_HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new SessionUnavailableError(
        `the desktop shell did not answer (${err instanceof Error ? err.name : "error"})`,
      );
    }
    if (response.status === 401 || response.status === 404) {
      throw new SessionUnavailableError("not signed in — open the desktop app and sign in");
    }
    if (!response.ok) throw new SessionUnavailableError(`the desktop shell answered HTTP ${response.status}`);
    return readToken(await response.json().catch(() => null), "desktop shell");
  }

  return {
    async getAccessToken(): Promise<string> {
      if (!fresh(cached, now())) cached = await ask("GET", "/api/desktop/session/token");
      return cached.accessToken;
    },
    async refresh(): Promise<void> {
      cached = await ask("POST", "/api/desktop/session/refresh");
    },
  };
}

export function fileSessionProvider(options: {
  file: string;
  supabaseUrl: string;
  anonKey: string;
  fetchImpl?: FetchLike;
  now?: () => number;
}): SessionProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const base = options.supabaseUrl.replace(/\/+$/, "");

  function load(): { token: Token; refreshToken: string } {
    if (!fs.existsSync(options.file)) {
      throw new SessionUnavailableError(`no session file at ${options.file} — sign in first`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(options.file, "utf8")) as unknown;
    } catch {
      throw new SessionUnavailableError(`the session file at ${options.file} is not JSON`);
    }
    const refreshToken = (raw as Record<string, unknown>)["refresh_token"];
    if (typeof refreshToken !== "string" || refreshToken === "") {
      throw new SessionUnavailableError("the session file has no refresh token — sign in again");
    }
    return { token: readToken(raw, "session file"), refreshToken };
  }

  async function renew(refreshToken: string): Promise<Token> {
    let response: Response;
    try {
      response = await fetchImpl(`${base}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { apikey: options.anonKey, "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: AbortSignal.timeout(SESSION_HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new SessionUnavailableError(
        `the auth endpoint did not answer (${err instanceof Error ? err.name : "error"})`,
      );
    }
    if (!response.ok) {
      throw new SessionUnavailableError(`session refresh refused: HTTP ${response.status} — sign in again`);
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const token = readToken(body, "auth endpoint");
    const nextRefresh = body?.["refresh_token"];
    fs.mkdirSync(path.dirname(options.file), { recursive: true });
    fs.writeFileSync(
      options.file,
      JSON.stringify(
        {
          access_token: token.accessToken,
          expires_at: token.expiresAt,
          refresh_token: typeof nextRefresh === "string" && nextRefresh !== "" ? nextRefresh : refreshToken,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    return token;
  }

  return {
    async getAccessToken(): Promise<string> {
      const { token, refreshToken } = load();
      if (fresh(token, now())) return token.accessToken;
      return (await renew(refreshToken)).accessToken;
    },
    async refresh(): Promise<void> {
      await renew(load().refreshToken);
    },
  };
}

/** Where the checkout's session file lives unless DISPATCH_SESSION_FILE says otherwise. */
export function defaultSessionFile(privateDir: string = getConfig().privateDir): string {
  return path.join(privateDir, "cloud", "session.json");
}

/** The provider for THIS process: the shell's when there is one, else the file. */
export function resolveSessionProvider(env: NodeJS.ProcessEnv = process.env): SessionProvider {
  const consoleUrl = (env["DISPATCH_CONSOLE_URL"] ?? "").trim();
  const consoleToken = (env["DISPATCH_CONSOLE_TOKEN"] ?? "").trim();
  if (consoleUrl !== "" && consoleToken !== "") {
    return consoleSessionProvider({ consoleUrl, consoleToken });
  }
  const cfg = getConfig();
  const missing: string[] = [];
  if (!cfg.supabaseUrl) missing.push("SUPABASE_URL");
  if (!cfg.supabaseAnonKey) missing.push("SUPABASE_ANON_KEY");
  if (missing.length > 0 || !cfg.supabaseUrl || !cfg.supabaseAnonKey) {
    throw new SessionUnavailableError(
      `no signed-in session is reachable: set ${missing.join(" and ")} (the project URL and its publishable key)`,
    );
  }
  return fileSessionProvider({
    file: (env["DISPATCH_SESSION_FILE"] ?? "").trim() || defaultSessionFile(cfg.privateDir),
    supabaseUrl: cfg.supabaseUrl,
    anonKey: cfg.supabaseAnonKey,
  });
}
