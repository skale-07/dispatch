import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { getToken } from "../api/client";
import { ensureMember, getMyProfile } from "../public/data";
import { desktopBridge, type CloudStatus } from "./desktop";
import { createTokenClient, setHostSession } from "./supabaseClient";

/**
 * Who is signed in to the desktop app, for the pages that need to read
 * and write that person's own rows (the profile wizard).
 *
 * The page never holds the session. The shell does, sealed; the page asks
 * the shell's loopback route for a short-lived access token each time one
 * is needed and never sees the refresh token. Signing out — or a different
 * person signing in — drops the data client and the token before anything
 * else happens, and nothing started for the previous person can put either
 * back (review, 2026-10-03).
 */

type TokenBody = { access_token: string; expires_at: number };
/** Ask again when less than this is left, so a slow upload never outlives its token. */
const TOKEN_MARGIN_S = 90;

let cached: TokenBody | null = null;
/** Goes up every time who is signed in may have changed. An answer from before is thrown away. */
let generation = 0;
/** Set by the provider: the shell refused a token, so its idea of who is signed in is worth re-reading. */
let onRefused: (() => void) | null = null;

function forgetToken(): void {
  generation += 1;
  cached = null;
}

async function shellToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.expires_at - now > TOKEN_MARGIN_S) return cached.access_token;
  const asked = generation;
  const res = await fetch("/api/desktop/session/token", {
    headers: { accept: "application/json", authorization: `Bearer ${getToken() ?? ""}` },
  });
  if (!res.ok) {
    if (asked === generation) cached = null;
    if (res.status === 401) {
      // Signed out, or a renewal that could not reach the service: the shell knows which.
      onRefused?.();
      throw new Error("Your session could not be read. Check your connection, or sign in again on the Setup page.");
    }
    throw new Error("The app could not read your session.");
  }
  const body = (await res.json()) as Partial<TokenBody>;
  if (typeof body.access_token !== "string" || typeof body.expires_at !== "number") {
    if (asked === generation) cached = null;
    throw new Error("The app could not read your session.");
  }
  if (asked !== generation) throw new Error("The signed-in account changed. Try again.");
  cached = { access_token: body.access_token, expires_at: body.expires_at };
  return cached.access_token;
}

type DesktopSession = {
  /** null until the shell has answered once. */
  status: CloudStatus | null;
  /** The data layer is connected for the signed-in person. */
  ready: boolean;
  /** Why the account could not be set up, when it could not. */
  problem: string | null;
  /** The shell's answer after a sign-in or a sign-out on this page. */
  setStatus: (next: CloudStatus) => void;
  /** Ask the shell again and reconnect: for a launch with no connection, once there is one. */
  retry: () => void;
  /** Has this person finished their profile? Null when it cannot be read. */
  profileFinished: () => Promise<boolean | null>;
};

const Ctx = createContext<DesktopSession>({
  status: null,
  ready: false,
  problem: null,
  setStatus: () => undefined,
  retry: () => undefined,
  profileFinished: async () => null,
});

export function DesktopSessionProvider({ children }: { children: ReactNode }): JSX.Element {
  const bridge = desktopBridge();
  const [status, setStatusState] = useState<CloudStatus | null>(null);
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    const read = (): void => {
      bridge.cloud
        .status()
        .then((s) => {
          if (alive) setStatusState(s);
        })
        .catch(() => {
          if (alive) setProblem("The app could not tell who is signed in. Try again.");
        });
    };
    read();
    onRefused = read;
    return () => {
      alive = false;
      onRefused = null;
    };
  }, [bridge, attempt]);

  const userId = status?.signed_in ? status.user_id : null;
  useEffect(() => {
    // Before anything else: nobody's client and nobody's token.
    setHostSession(null);
    forgetToken();
    setReady(false);
    setProblem(null);
    if (!bridge || !userId) return;
    let alive = true;
    void (async () => {
      try {
        const cfg = await bridge.cloud.config();
        if (!alive) return;
        if (!cfg.supabase_url || !cfg.supabase_anon_key) throw new Error("This build has no account service configured.");
        setHostSession({ client: createTokenClient(cfg.supabase_url, cfg.supabase_anon_key, shellToken), userId });
        // The account row every other row hangs from. Made once; harmless to repeat.
        await ensureMember();
        if (alive) setReady(true);
      } catch (err) {
        if (alive) setProblem(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      alive = false;
      setHostSession(null);
      forgetToken();
    };
  }, [bridge, userId, attempt]);

  const setStatus = useCallback((next: CloudStatus) => setStatusState(next), []);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const profileFinished = useCallback(async (): Promise<boolean | null> => {
    if (!ready) return null;
    try {
      const row = await getMyProfile();
      return row !== null && row.onboarding_completed_at !== null && row.onboarding_completed_at !== undefined;
    } catch {
      return null;
    }
  }, [ready]);

  const value = useMemo(
    () => ({ status, ready, problem, setStatus, retry, profileFinished }),
    [status, ready, problem, setStatus, retry, profileFinished],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDesktopSession(): DesktopSession {
  return useContext(Ctx);
}
