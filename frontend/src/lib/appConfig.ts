/**
 * Which surface this build serves, decided by env at build time — the
 * same fail-closed posture as every backend flag in this repo.
 *
 * PUBLIC (default): the consumer web app. No localhost assumptions, no
 * boot tokens, no console pages in the route table, and signup renders
 * disabled-with-a-reason until Supabase is configured.
 *
 * CONSOLE (VITE_CONSOLE_ENABLED="true", operator's local build only):
 * exactly the internal operator console this frontend always was. The
 * public app never links to it, and a public deploy — which does not set
 * the flag — never mounts it.
 */

export const CONSOLE_ENABLED =
  import.meta.env.VITE_CONSOLE_ENABLED === "true";

/**
 * DESKTOP (VITE_DESKTOP="true", always together with the console flag):
 * the console as it appears inside the desktop app — a shorter menu, a
 * Setup page, settings instead of an env file. Same pages, same API.
 */
export const DESKTOP =
  CONSOLE_ENABLED && import.meta.env.VITE_DESKTOP === "true";

/**
 * PUBLIC APP (VITE_PUBLIC_APP_ENABLED="true"): sign-in, onboarding and
 * the dashboard. Off — the default, and what is on the web until the
 * product opens — the public build is the waitlist and nothing else.
 * The console flag wins when both are set.
 */
export const PUBLIC_APP_ENABLED =
  !CONSOLE_ENABLED && import.meta.env.VITE_PUBLIC_APP_ENABLED === "true";

export const SUPABASE_URL: string | undefined = import.meta.env
  .VITE_SUPABASE_URL as string | undefined;

export const SUPABASE_ANON_KEY: string | undefined = import.meta.env
  .VITE_SUPABASE_ANON_KEY as string | undefined;

/** True only when both halves of the Supabase config are present. */
export const SUPABASE_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

/** The one honest sentence shown wherever signup has to be disabled. */
export const SUPABASE_UNCONFIGURED_REASON =
  "Sign-up is not available in this build: the app was deployed without " +
  "its account service configured. Nothing is wrong with your invite.";
