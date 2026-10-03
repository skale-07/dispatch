import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  SUPABASE_ANON_KEY,
  SUPABASE_CONFIGURED,
  SUPABASE_URL,
} from "./appConfig";

/**
 * The one seam to Supabase. Everything auth- or data-shaped in the
 * public app goes through this client; nothing else in the codebase may
 * call createClient.
 *
 * Fail-closed like every capability in this repo: an unconfigured build
 * exports null, and every consumer must handle that by rendering the
 * disabled state with the reason — never by throwing at module load,
 * which would take down the landing page a signup-less build can still
 * serve perfectly well.
 *
 * The anon key is the PUBLIC client key by design (row-level security on
 * the launcher-owned schema is what protects data); it is still supplied
 * by env at build time, never committed.
 */
/**
 * Desktop sign-in only. The client exists for the length of one sign-in:
 * it keeps nothing and renews nothing, because inside the desktop app the
 * shell holds the session and is the only thing that renews it (a refresh
 * token is single-use — two refreshers would sign the user out).
 */
export function createTransientClient(url: string, anonKey: string): SupabaseClient {
  return createClient(url, anonKey, {
    auth: { detectSessionInUrl: false, persistSession: false, autoRefreshToken: false },
  });
}

/**
 * The desktop app's data client. There the page never holds a session:
 * the shell does, and hands out a short-lived access token on request.
 * `accessToken` is asked for on every call, so a renewed token is used
 * without the page ever seeing the refresh token. (With this option the
 * client's own `.auth` is unavailable by design — see `dataClient`.)
 */
export function createTokenClient(url: string, anonKey: string, accessToken: () => Promise<string>): SupabaseClient {
  return createClient(url, anonKey, { accessToken });
}

type HostSession = { client: SupabaseClient; userId: string };
let host: HostSession | null = null;

/** Set by the desktop app once somebody is signed in; null signs the page's data layer out. */
export function setHostSession(next: HostSession | null): void {
  host = next;
}

/** The id of whoever the host says is signed in, or null when the page holds its own session. */
export function hostUserId(): string | null {
  return host?.userId ?? null;
}

/**
 * The client every read and write goes through: the host's when there is
 * one (desktop), otherwise the page's own (web). Resolved at call time,
 * because the host's arrives after sign-in.
 */
export function dataClient(): SupabaseClient | null {
  return host?.client ?? supabase;
}

export const supabase: SupabaseClient | null = SUPABASE_CONFIGURED
  ? createClient(SUPABASE_URL!, SUPABASE_ANON_KEY!, {
      auth: {
        // Magic-link sign-in returns to the app with tokens in the URL
        // fragment; the client stores the session and strips the hash.
        detectSessionInUrl: true,
        persistSession: true,
        autoRefreshToken: true,
      },
    })
  : null;
