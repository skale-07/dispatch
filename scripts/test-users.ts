/**
 * Disposable Supabase test users for onboarding QA — no email round-trip.
 *
 * Why this exists: verifying the public onboarding flow needs a REAL
 * signed-in session so RLS applies exactly as it does for a real user.
 * The obvious route (sign up, click the confirmation mail) is not
 * available here, and turning the project-wide "confirm email" setting
 * off would weaken every real signup on a production-bound project.
 *
 * The admin API does the same job with no config change and no mail:
 *   auth.admin.createUser({ email, password, email_confirm: true })
 * creates an ALREADY-CONFIRMED user and sends nothing. Signing that user
 * in with the publishable (anon) key then yields an ordinary user JWT, so
 * every read/write below is RLS-scoped just like the browser's.
 *
 * Addresses are obviously fake (`dispatch-test+<slug>@example.com`,
 * RFC 2606 reserved domain) so nothing can ever reach a real inbox, and
 * passwords are derived from the slug so no secret needs storing.
 *
 * Usage (from the repo root):
 *   npx tsx scripts/test-users.ts create 3
 *   npx tsx scripts/test-users.ts list
 *   npx tsx scripts/test-users.ts session sophomore
 *   npx tsx scripts/test-users.ts delete            # removes every test user
 *
 * Safety:
 * - Only ever touches accounts whose email starts with TEST_EMAIL_PREFIX.
 *   `delete` refuses to remove anything else, so a real account cannot be
 *   caught by it.
 * - Keys are read from the environment and never printed.
 */

import { config as loadEnv } from "dotenv";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

/** RFC 2606 reserved domain: these addresses cannot reach a real inbox. */
export const TEST_EMAIL_PREFIX = "dispatch-test+";
export const TEST_EMAIL_DOMAIN = "@example.com";

export function testEmail(slug: string): string {
  return `${TEST_EMAIL_PREFIX}${slug}${TEST_EMAIL_DOMAIN}`;
}

/**
 * Deterministic throwaway password. Derived, not stored: nothing about a
 * disposable @example.com account is worth keeping in a file, and a
 * derived password lets `session <slug>` work on a later run.
 */
export function testPassword(slug: string): string {
  return `Dispatch-QA-${slug}-2026!`;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (repo-root .env)`);
  return v;
}

let envLoaded = false;
function ensureEnv(): void {
  if (envLoaded) return;
  loadEnv({ path: path.join(REPO_ROOT, ".env") });
  // The publishable/anon key lives with the frontend build config.
  loadEnv({ path: path.join(REPO_ROOT, "frontend", ".env") });
  envLoaded = true;
}

/** Service-role client: bypasses RLS. Only used to create/delete users. */
export function adminClient(): SupabaseClient {
  ensureEnv();
  return createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** Anon-key client: exactly what the browser uses, so RLS applies. */
export function anonClient(): SupabaseClient {
  ensureEnv();
  const key =
    process.env.VITE_SUPABASE_ANON_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!key) {
    throw new Error("no publishable/anon key (VITE_SUPABASE_ANON_KEY in frontend/.env)");
  }
  return createClient(requireEnv("SUPABASE_URL"), key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export type TestUser = { slug: string; email: string; password: string; userId: string };

/**
 * Create (or adopt, if it already exists) one confirmed test user.
 * `email_confirm: true` is what removes the mail round-trip: the account
 * is born confirmed and Supabase sends nothing at all.
 */
export async function createTestUser(slug: string): Promise<TestUser> {
  const admin = adminClient();
  const email = testEmail(slug);
  const password = testPassword(slug);
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { dispatch_test_user: true, slug },
  });
  if (error) {
    // Already there from an earlier run: adopt it rather than fail.
    const existing = await findTestUser(email);
    if (existing) return { slug, email, password, userId: existing.id };
    throw new Error(`createUser(${email}) failed: ${error.message}`);
  }
  if (!data.user) throw new Error(`createUser(${email}) returned no user`);
  return { slug, email, password, userId: data.user.id };
}

/** Every auth user whose address is one of ours. */
export async function listTestUsers(): Promise<User[]> {
  const admin = adminClient();
  const found: User[] = [];
  // Paginate with a hard cap — never an unbounded loop.
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`listUsers failed: ${error.message}`);
    const users = data.users ?? [];
    for (const u of users) {
      if ((u.email ?? "").startsWith(TEST_EMAIL_PREFIX)) found.push(u);
    }
    if (users.length < 200) break;
  }
  return found;
}

async function findTestUser(email: string): Promise<User | null> {
  const all = await listTestUsers();
  return all.find((u) => u.email === email) ?? null;
}

/** Sign in as a test user and return a client carrying that user's JWT. */
export async function signInTestUser(
  user: Pick<TestUser, "email" | "password">,
): Promise<{ client: SupabaseClient; userId: string; accessTokenPresent: boolean }> {
  const client = anonClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error) throw new Error(`signIn(${user.email}) failed: ${error.message}`);
  if (!data.session) throw new Error(`signIn(${user.email}) returned no session`);
  return {
    client,
    userId: data.session.user.id,
    accessTokenPresent: typeof data.session.access_token === "string",
  };
}

/**
 * Delete every test user. Refuses anything outside the test prefix, so a
 * real account can never be removed by this script.
 */
export async function deleteAllTestUsers(): Promise<{ deleted: string[]; failed: Array<{ email: string; reason: string }> }> {
  const admin = adminClient();
  const users = await listTestUsers();
  const deleted: string[] = [];
  const failed: Array<{ email: string; reason: string }> = [];
  for (const u of users) {
    const email = u.email ?? "";
    if (!email.startsWith(TEST_EMAIL_PREFIX)) {
      failed.push({ email, reason: "refused: not a test address" });
      continue;
    }
    const { error } = await admin.auth.admin.deleteUser(u.id);
    if (error) failed.push({ email, reason: error.message });
    else deleted.push(email);
  }
  return { deleted, failed };
}

/* ── CLI ─────────────────────────────────────────────────────────────── */

const PERSONA_SLUGS = [
  "sophomore",
  "noresume",
  "mobile",
  "privacy",
  "impatient",
  "careerswitch",
] as const;

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case "create": {
      const n = Math.max(1, Math.min(Number(arg ?? 1) || 1, PERSONA_SLUGS.length));
      for (const slug of PERSONA_SLUGS.slice(0, n)) {
        const u = await createTestUser(slug);
        console.log(`created ${u.email} -> ${u.userId}`);
      }
      return;
    }
    case "list": {
      const users = await listTestUsers();
      if (users.length === 0) console.log("no test users");
      for (const u of users) {
        console.log(`${u.email} ${u.id} confirmed=${Boolean(u.email_confirmed_at)}`);
      }
      return;
    }
    case "session": {
      const slug = arg ?? PERSONA_SLUGS[0];
      const s = await signInTestUser({ email: testEmail(slug), password: testPassword(slug) });
      console.log(`session for ${testEmail(slug)} uid=${s.userId} token=${s.accessTokenPresent}`);
      return;
    }
    case "delete": {
      const { deleted, failed } = await deleteAllTestUsers();
      for (const e of deleted) console.log(`deleted ${e}`);
      for (const f of failed) console.log(`FAILED ${f.email}: ${f.reason}`);
      console.log(`${deleted.length} deleted, ${failed.length} failed`);
      return;
    }
    default:
      console.log("usage: tsx scripts/test-users.ts create [n] | list | session [slug] | delete");
  }
}

// Run only as a CLI, so the helpers above stay importable from a probe.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
