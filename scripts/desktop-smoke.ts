/**
 * Desktop app ⇄ account service smoke test (live, disposable user).
 *
 * Starts a BUILT desktop app on a throwaway data folder, attaches to its
 * window over the Chromium debug port, and checks that the app really is
 * connected to the account service: it can reach it from inside its own
 * window (under its own content-security policy), a real session is
 * accepted and kept by the shell, the engine's token route serves it, the
 * model proxy recognises it, and signing out forgets it.
 *
 * SIGN-IN IS NOT DISABLED AND NOTHING IS BYPASSED. The user is a real,
 * confirmed account made with the admin API (scripts/test-users.ts) at a
 * reserved address that cannot receive mail; it signs in with its own
 * password and the app is handed the session through the same bridge call
 * the sign-in screen uses. The only thing not exercised is the emailed
 * code itself. No mail is sent, so the mail service's reputation is
 * untouched.
 *
 *   npx tsx scripts/desktop-smoke.ts [path-to-Dispatch.exe]
 *
 * Operator-run. Needs the repo-root .env (service-role key) — the same
 * requirement as scripts/test-users.ts. The user is deleted at the end.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { adminClient, createTestUser, signInTestUser } from "./test-users.js";

const DEFAULT_EXE = "C:\\dev\\dispatch-desktop-build\\release\\win-unpacked\\Dispatch.exe";
const exe = process.argv[2] ?? DEFAULT_EXE;
const PORT = 9400 + Math.floor(Math.random() * 400);
const SLUG = `smoke-${Date.now().toString(36)}`;

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
function record(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

type Status = { signed_in: boolean; email: string | null; user_id: string | null; problem: string | null };
type Bridge = {
  version: string;
  consoleToken: string | null;
  cloud: {
    config: () => Promise<{ supabase_url: string; supabase_anon_key: string }>;
    status: () => Promise<Status>;
    setSession: (session: unknown) => Promise<{ ok: boolean; error?: string; status: Status }>;
    signOut: () => Promise<Status>;
  };
};
/** The app's window, as the functions evaluated inside it see it (this file itself runs in Node). */
declare const window: { dispatchDesktop: Bridge };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function attach(): Promise<{ browser: Browser; page: Page }> {
  // Bounded: the window is up within a few seconds or something is wrong.
  for (let i = 0; i < 40; i += 1) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`, { timeout: 3000 });
      const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("http://127.0.0.1"));
      if (page) return { browser, page };
      await browser.close();
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  throw new Error("the app's window did not appear");
}

async function main(): Promise<void> {
  if (!fs.existsSync(exe)) throw new Error(`no built app at ${exe} — build it first (desktop/README.md)`);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-smoke-"));
  let app: ChildProcess | null = null;
  let browser: Browser | null = null;
  let userId: string | null = null;
  try {
    app = spawn(exe, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${dataDir}`], { stdio: "ignore" });
    const attached = await attach();
    browser = attached.browser;
    const page = attached.page;
    await page.waitForFunction(() => typeof window.dispatchDesktop === "object", null, { timeout: 15_000 });

    // 1. What the build was given.
    const cfg = await page.evaluate(async () => {
      const b = window.dispatchDesktop;
      return { ...(await b.cloud.config()), version: b.version };
    });
    record("the build carries the account service's address and public key", /^https:\/\/[a-z0-9]+\.supabase\.co$/.test(cfg.supabase_url) && cfg.supabase_anon_key.length > 20, `version ${cfg.version}`);
    record("the public key is not a server key", !/service_role|sb_secret_/.test(cfg.supabase_anon_key));

    // 2. Reachable from inside the window, under the window's own policy.
    const anon = await page.evaluate(async (c) => {
      try {
        const res = await fetch(`${c.supabase_url}/rest/v1/rpc/referral_settings`, {
          method: "POST",
          headers: { apikey: c.supabase_anon_key, authorization: `Bearer ${c.supabase_anon_key}`, "content-type": "application/json" },
          body: "{}",
        });
        return { status: res.status, keys: res.ok ? Object.keys((await res.json()) as Record<string, unknown>).length : 0 };
      } catch (err) {
        return { status: 0, keys: 0, error: String(err) };
      }
    }, cfg);
    record("the window can reach the account service (anonymous, public call)", anon.status === 200 && anon.keys > 0, `HTTP ${anon.status}`);

    const before = await page.evaluate(() => window.dispatchDesktop.cloud.status());
    record("a fresh install starts signed out", before.signed_in === false, before.problem ? `problem: ${before.problem}` : "");
    record("this machine can keep a session (secure storage available)", before.problem === null);

    // 3. A real session, handed over the way the sign-in screen hands it over.
    const user = await createTestUser(SLUG);
    userId = user.userId;
    const signed = await signInTestUser(user);
    const { data: sessionData } = await signed.client.auth.getSession();
    const s = sessionData.session;
    if (!s || typeof s.expires_at !== "number") throw new Error("the test user's sign-in returned no session");
    const kept = await page.evaluate(
      (session) => window.dispatchDesktop.cloud.setSession(session),
      { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at },
    );
    record("the shell accepts the session after checking it with the account service", kept.ok && kept.status.signed_in, kept.error ?? "");
    record("the identity it records is the service's answer", kept.status.user_id === user.userId && kept.status.email === user.email);

    // A session that is not one is refused.
    const forged = await page.evaluate(() =>
      window.dispatchDesktop.cloud.setSession({ access_token: "x".repeat(40), refresh_token: "y".repeat(12), expires_at: Math.floor(Date.now() / 1000) + 3600 }),
    );
    record("a made-up session is refused", forged.ok === false);
    const still = await page.evaluate(() => window.dispatchDesktop.cloud.status());
    record("…and the real one is still in place afterwards", still.signed_in && still.user_id === user.userId);

    // 4. The engine's side: the token route, and what the token can do.
    const api = await page.evaluate(async () => {
      const token = window.dispatchDesktop.consoleToken;
      const bare = await fetch("/api/desktop/session/token");
      const withToken = await fetch("/api/desktop/session/token", { headers: { authorization: `Bearer ${token}` } });
      const body = withToken.ok ? ((await withToken.json()) as Record<string, unknown>) : {};
      return { bare: bare.status, ok: withToken.status, keys: Object.keys(body).sort(), access: typeof body["access_token"] === "string" ? (body["access_token"] as string) : "" };
    });
    record("the session token route refuses a caller without the app's own token", api.bare === 401, `HTTP ${api.bare}`);
    record("…and serves exactly an access token and its expiry to the app (never the refresh token)", api.ok === 200 && api.keys.join(",") === "access_token,expires_at");

    const own = await page.evaluate(
      async (a) => {
        const h = { apikey: a.key, authorization: `Bearer ${a.access}`, "content-type": "application/json" };
        const member = await fetch(`${a.url}/rest/v1/rpc/ensure_member`, { method: "POST", headers: h, body: "{}" });
        const rows = await fetch(`${a.url}/rest/v1/user_profiles?select=user_id`, { headers: h });
        const list = rows.ok ? ((await rows.json()) as Array<{ user_id: string }>) : [];
        return { member: member.status, rows: rows.status, others: list.filter((r) => r.user_id !== a.uid).length };
      },
      { url: cfg.supabase_url, key: cfg.supabase_anon_key, access: api.access, uid: user.userId },
    );
    record("with that token the account service treats the app as this user", own.member === 200 && own.rows === 200, `ensure_member ${own.member}, own rows ${own.rows}`);
    record("…and shows it nobody else's rows", own.others === 0);

    const pull = await page.evaluate(async () => {
      const token = window.dispatchDesktop.consoleToken;
      const res = await fetch("/api/desktop/profile/pull", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      return { status: res.status, text: (await res.text()).slice(0, 200) };
    });
    record("bringing a profile that does not exist yet is refused with the reason, not an error", pull.status === 409 && /profile/i.test(pull.text), `HTTP ${pull.status}`);

    // 5. The model proxy knows the user (a body it refuses, so no model is called and nothing is spent).
    // Called from here, as the engine calls it: the window itself never talks to the proxy.
    const proxyCall = async (headers: Record<string, string>): Promise<number> => {
      try {
        const res = await fetch("https://api.dispatch-co.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}", signal: AbortSignal.timeout(20_000) });
        return res.status;
      } catch {
        return 0;
      }
    };
    const proxy = { bare: await proxyCall({}), authed: await proxyCall({ authorization: `Bearer ${api.access}` }) };
    record("the model proxy refuses a caller with no session", proxy.bare === 401, `HTTP ${proxy.bare}`);
    record("…and recognises this one (refuses the empty request itself, not the caller)", proxy.authed === 422 || proxy.authed === 400, `HTTP ${proxy.authed}`);

    // 6. On disk: sealed, and the device remembers who signed in.
    const sealed = path.join(dataDir, "private", "auth", "cloud-session.safestorage");
    const onDisk = fs.existsSync(sealed) ? fs.readFileSync(sealed).toString("latin1") : "";
    record("the session on disk is sealed (no token readable in the file)", onDisk.length > 0 && !onDisk.includes(s.access_token.slice(0, 24)) && !onDisk.includes(s.refresh_token));
    const device = path.join(dataDir, "private", "cloud", "device-accounts.json");
    const deviceRecord = fs.existsSync(device) ? (JSON.parse(fs.readFileSync(device, "utf8")) as { owner?: string; shared?: boolean }) : {};
    record("the device recorded its account at sign-in", deviceRecord.owner === user.userId && deviceRecord.shared === false);

    // 7. Signing out forgets it.
    const out = await page.evaluate(() => window.dispatchDesktop.cloud.signOut());
    const after = await page.evaluate(async () => {
      const token = window.dispatchDesktop.consoleToken;
      return (await fetch("/api/desktop/session/token", { headers: { authorization: `Bearer ${token}` } })).status;
    });
    record("signing out forgets the session, in the shell and on disk", out.signed_in === false && after === 401 && !fs.existsSync(sealed));

    const log = fs.readFileSync(path.join(dataDir, "logs", "main.log"), "utf8");
    record("the app's log holds no token", !log.includes(s.access_token.slice(0, 24)) && !log.includes(s.refresh_token));
  } finally {
    await browser?.close().catch(() => undefined);
    if (app?.pid) {
      // The window, the GPU process and the helpers are children: end the whole tree.
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(app.pid), "/T", "/F"], { stdio: "ignore" });
        else app.kill();
      } catch {
        // already gone
      }
    }
    if (userId) {
      const { error } = await adminClient().auth.admin.deleteUser(userId);
      console.log(error ? `cleanup: could not delete the test user (${error.message})` : "cleanup: test user deleted");
    }
    await sleep(1500);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
    } catch {
      console.log(`cleanup: could not remove ${dataDir} (still locked) — it holds nothing but this run's scratch data`);
    }
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length} of ${checks.length} passed`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
