/**
 * A real, attended applying run in the BUILT desktop app, with the
 * operator's own profile and accounts: the measurement of accuracy and
 * cost that no synthetic person can give.
 *
 * What it does, in order:
 *   1. a fresh data folder under C:\dev\dispatch-live-run\<stamp>, with the
 *      operator's checkout profile copied in (private/candidate: profile,
 *      answer bank, about-me, aliases, policies, persona, resumes,
 *      transcript — never the sealed self-identification or a key);
 *   2. settings.json written BEFORE the app starts: the capabilities the
 *      operator's own loop runs with, real applications ON, verification
 *      codes from Gmail, the tour marked seen;
 *   3. the app started, a disposable account signed in on its own screen
 *      (code issued by the admin API, no mail sent), its allowance raised;
 *   4. the JobRight and Gmail windows opened from Setup — THE OPERATOR
 *      signs in to both; the script watches only the tabs' addresses;
 *   5. Start pressed on Home with the hours and the cap the operator set;
 *   6. the run watched until it ends or the time is up, then the ledger,
 *      submissions, drafts and verification-code events reported.
 *
 * The data folder is KEPT: it holds the receipts. The app is closed the
 * way a person closes it, and the throwaway account is deleted.
 *
 *   npx tsx scripts/desktop-apply-live.ts --hours 2 --max-submits 10 [--profiles-from <earlier data folder>]
 *
 * --profiles-from copies an earlier run's JobRight and Gmail browser profiles (the operator's own
 * sign-ins, on this machine) into the new folder, so they need not sign in again. It also carries
 * that run's application history (the database), so a posting applied to then is not applied to
 * again: a fresh folder has no memory, and the second run re-applied to the first run's one
 * submission (2026-10-04). The installed app keeps its own history and never has this problem.
 *
 * This submits real applications in the operator's name. It is run only
 * when the operator has said so for that run (2026-10-03: up to 10).
 */
import fs from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { DEFAULT_EXE, sleep, startApp, type RunningApp } from "./desktop-driver.js";
import { card, inFlight, removeUser, signInOnTheAppsOwnScreen } from "./desktop-onboarding-e2e.js";
import { adminClient, createTestUser, testEmail } from "./test-users.js";

const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name);
  return at > 0 ? (process.argv[at + 1] ?? fallback) : fallback;
};
const HOURS = Math.max(0.25, Math.min(Number(arg("--hours", "2")) || 2, 12));
const MAX_SUBMITS = Math.max(1, Math.min(Math.round(Number(arg("--max-submits", "10")) || 10), 50));
const PROFILES_FROM = arg("--profiles-from", "");
const SIGN_IN_WAIT_S = 20 * 60;
const CHECK_ATTEMPTS = 3;
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

/** What the operator's own loop runs with, kept to what the desktop build can grant. */
const FLAGS_ON = [
  "AUTOMATION_ENABLED",
  "NAVIGATION_ENABLED",
  "FORM_FILL_ENABLED",
  "SUBMIT_ENABLED",
  "MATERIALS_DOWNLOAD_ENABLED",
  "NATIVE_AUTOFILL_ENABLED",
  "SCREENER_LLM_MATCH_ENABLED",
  "SCREENER_PREDICT_LLM_ENABLED",
  "ESSAY_DRAFT_ENABLED",
  "ESSAY_AUTOFILL_ENABLED",
  "TRIAGE_LLM_ENABLED",
  "NAV_LLM_ASSIST_ENABLED",
  "GMAIL_DRAFTS_ENABLED",
  "EMAIL_GENERATION_ENABLED",
  "GMAIL_VERIFICATION_ENABLED",
  "LINKEDIN_ENRICHMENT_ENABLED",
  "CDP_AUTOLAUNCH_ENABLED",
];

/** Copied from the checkout's candidate folder; everything else there stays behind. */
const PROFILE_FILES = ["public-profile.json", "screeners.json", "about-me.md", "answer-aliases.json", "application-education-policy.json", "application-policies.json", "transcript.pdf"];
const PROFILE_DIRS = ["resumes", "personas"];

type Kind = "jobright" | "gmail";
const WINDOW: Record<Kind, { port: number; name: string; signedIn: RegExp }> = {
  jobright: { port: 9222, name: "JobRight", signedIn: /^https:\/\/(www\.)?jobright\.ai\/jobs\b/ },
  gmail: { port: 9223, name: "Gmail", signedIn: /^https:\/\/mail\.google\.com\/mail\// },
};

const say = (line: string): void => console.log(`\n>>> ${line}\n`);
const stamp = (): string => new Date().toISOString().slice(11, 19);

async function windowOpen(kind: Kind): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${WINDOW[kind].port}/json/version`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}
async function tabAddresses(kind: Kind): Promise<string[]> {
  try {
    const res = await fetch(`http://127.0.0.1:${WINDOW[kind].port}/json/list`, { signal: AbortSignal.timeout(3000) });
    return ((await res.json()) as Array<{ type?: string; url?: string }>).filter((t) => t.type === "page").map((t) => t.url ?? "");
  } catch {
    return [];
  }
}
async function waitFor(what: () => Promise<boolean>, seconds: number, everyMs = 2000): Promise<boolean> {
  for (let i = 0; i < Math.ceil((seconds * 1000) / everyMs); i += 1) {
    if (await what()) return true;
    await sleep(everyMs);
  }
  return false;
}
async function closeWindow(kind: Kind): Promise<void> {
  if (!(await windowOpen(kind))) return;
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${WINDOW[kind].port}`, { timeout: 5000 });
    const session = await browser.newBrowserCDPSession();
    void session.send("Browser.close").catch(() => undefined);
    await sleep(1500);
    await Promise.race([browser.close().catch(() => undefined), sleep(2000)]);
  } catch {
    // already gone
  }
}

function prepareDataDir(): string {
  const dir = path.join("C:\\dev\\dispatch-live-run", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
  const candidate = path.join(dir, "private", "candidate");
  fs.mkdirSync(candidate, { recursive: true });
  const from = path.join(REPO, "private", "candidate");
  let copied = 0;
  for (const name of PROFILE_FILES) {
    const src = path.join(from, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(candidate, name));
      copied += 1;
    }
  }
  for (const sub of PROFILE_DIRS) {
    const srcDir = path.join(from, sub);
    if (!fs.existsSync(srcDir)) continue;
    fs.mkdirSync(path.join(candidate, sub), { recursive: true });
    for (const name of fs.readdirSync(srcDir)) {
      if (name.includes(".example.") || name.endsWith(".bak")) continue;
      fs.copyFileSync(path.join(srcDir, name), path.join(candidate, sub, name));
      copied += 1;
    }
  }
  // The app looks for resumes/default.pdf; a checkout names its resumes by variant (first run: none seen).
  const resumes = path.join(candidate, "resumes");
  if (fs.existsSync(resumes) && !fs.existsSync(path.join(resumes, "default.pdf"))) {
    const first = fs.readdirSync(resumes).find((n) => n === "general.pdf") ?? fs.readdirSync(resumes).find((n) => n.endsWith(".pdf"));
    if (first) fs.copyFileSync(path.join(resumes, first), path.join(resumes, "default.pdf"));
  }
  if (PROFILES_FROM) {
    for (const kind of ["jobright-cdp", "gmail-cdp"]) {
      const src = path.join(PROFILES_FROM, "private", "browser-profiles", kind);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(dir, "private", "browser-profiles", kind), { recursive: true, force: true, errorOnExist: false });
      console.log(`browser profile carried over: ${kind}`);
    }
    const db = path.join(PROFILES_FROM, "data", "app.sqlite");
    if (fs.existsSync(db)) {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      for (const suffix of ["", "-wal", "-shm"]) {
        if (fs.existsSync(db + suffix)) fs.copyFileSync(db + suffix, path.join(dir, "data", "app.sqlite" + suffix));
      }
      console.log("application history carried over (the database), so nothing applied to before is applied to again");
    }
  }
  const settings = {
    flags: Object.fromEntries(FLAGS_ON.map((k) => [k, true])),
    live_mode: true,
    verification_mailbox: "gmail",
    tour_done: true,
    share_status: false,
  };
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2));
  console.log(`data folder: ${dir} (${copied} profile files copied; sealed self-identification and keys left behind)`);
  return dir;
}

async function raiseAllowance(userId: string, to: number): Promise<string> {
  const admin = adminClient();
  const { data: user } = await admin.from("app_users").select("invite_id").eq("id", userId).maybeSingle();
  const inviteId = (user as { invite_id?: string | null } | null)?.invite_id ?? null;
  if (!inviteId) return "no invite row to raise (the free allowance applies)";
  const { error } = await admin.from("invites").update({ max_completed_applications: to }).eq("id", inviteId);
  return error ? `could not raise the allowance: ${error.message}` : `allowance raised to ${to}`;
}

async function windowStep(page: Page, kind: Kind): Promise<boolean> {
  const w = WINDOW[kind];
  const step = page.locator(`[data-tour="${kind}"]`);
  await step.waitFor({ timeout: 20_000 });
  if (!(await windowOpen(kind))) {
    await step.getByRole("button", { name: "Open the window" }).click();
    if (!(await waitFor(() => windowOpen(kind), 60))) {
      console.log(`${w.name}: the window did not open`);
      return false;
    }
  }
  say(`YOUR TURN: sign in to ${w.name} in the browser window that opened. The script continues by itself.`);
  const badge = step.getByText("signed in", { exact: true });
  const arrived = await waitFor(async () => (await tabAddresses(kind)).some((u) => w.signedIn.test(u)) || (await badge.count()) > 0, SIGN_IN_WAIT_S, 5000);
  if (!arrived) {
    console.log(`${w.name}: no sign-in within ${SIGN_IN_WAIT_S / 60} minutes`);
    return false;
  }
  let verified = (await badge.count()) > 0;
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS && !verified; attempt += 1) {
    await sleep(3000);
    await step.getByRole("button", { name: "I've signed in — check" }).click();
    await waitFor(async () => (await badge.count()) > 0 || (await step.getByText("Not signed in yet").count()) > 0, 150);
    verified = (await badge.count()) > 0;
    if (!verified) {
      console.log(`${w.name}: check ${attempt} did not find the sign-in yet`);
      await sleep(15_000);
    }
  }
  console.log(`${w.name}: ${verified ? "signed in and checked" : "NOT verified"}`);
  return verified;
}

type Supervisor = { state?: string; cycles?: number; submits_used?: number; recent?: unknown[]; error?: string | null };
const getJson = async <T>(page: Page, route: string): Promise<T> => (await page.evaluate(`fetch(${JSON.stringify(route)}).then((r) => r.json())`)) as T;

const PRICES: Record<string, { input: number; output: number; read: number; write: number }> = {
  opus: { input: 5, output: 25, read: 0.5, write: 6.25 },
  sonnet: { input: 3, output: 15, read: 0.3, write: 3.75 },
  haiku: { input: 1, output: 5, read: 0.1, write: 1.25 },
};
function ledgerReport(dataDir: string): string {
  const dir = path.join(dataDir, "artifacts", "llm");
  if (!fs.existsSync(dir)) return "no model calls recorded";
  const by: Record<string, { calls: number; cost: number; model: string }> = {};
  let calls = 0;
  let total = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let r: { proxy_surface?: string; surface?: string; model?: string; usage?: Record<string, number> };
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      const model = /haiku/.test(r.model ?? "") ? "haiku" : /sonnet/.test(r.model ?? "") ? "sonnet" : "opus";
      const p = PRICES[model] as (typeof PRICES)[string];
      const u = r.usage ?? {};
      const oneHour = (u as { cache_creation?: { ephemeral_1h_input_tokens?: number } }).cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const writes = u["cache_creation_input_tokens"] ?? 0;
      const cost =
        ((u["input_tokens"] ?? 0) * p.input + (u["output_tokens"] ?? 0) * p.output + (u["cache_read_input_tokens"] ?? 0) * p.read + (writes - oneHour) * p.write + oneHour * p.input * 2) / 1e6;
      const key = r.proxy_surface ?? (r.surface ?? "?").slice(0, 32);
      const b = (by[key] ??= { calls: 0, cost: 0, model });
      b.calls += 1;
      b.cost += cost;
      calls += 1;
      total += cost;
    }
  }
  const lines = Object.entries(by)
    .sort((a, z) => z[1].cost - a[1].cost)
    .map(([k, b]) => `    ${k.padEnd(28)} ${String(b.calls).padStart(4)} calls  $${b.cost.toFixed(3)}  (${b.model})`);
  return `${calls} model calls, $${total.toFixed(3)} at list prices (the proxy's own metering is the invoice):\n${lines.join("\n")}`;
}

function verificationEvents(dataDir: string): string[] {
  const out: string[] = [];
  const logs = path.join(dataDir, "logs");
  if (!fs.existsSync(logs)) return out;
  for (const f of fs.readdirSync(logs)) {
    for (const line of fs.readFileSync(path.join(logs, f), "utf8").split(/\r?\n/)) {
      if (/verification|otp|one-time code/i.test(line) && !/token/i.test(line)) out.push(line.replace(/\d{4,8}/g, "####").slice(0, 160));
    }
  }
  return out;
}

async function main(): Promise<void> {
  for (const kind of ["jobright", "gmail"] as const) {
    if (await windowOpen(kind)) throw new Error(`port ${WINDOW[kind].port} (${WINDOW[kind].name}) is already in use — close that browser first`);
  }
  if (!fs.existsSync(DEFAULT_EXE)) throw new Error(`no built app at ${DEFAULT_EXE}`);
  const dataDir = prepareDataDir();
  const slug = `apply-${Date.now().toString(36)}`;
  let app: RunningApp | null = null;
  let userId: string | null = null;
  let started = false;
  try {
    userId = (await createTestUser(slug)).userId;
    inFlight.userId = userId;
    app = await startApp({ dataDir, width: 1360, height: 900 });
    inFlight.app = app;
    const page = app.page;
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));

    // The tour is marked seen; straight to Setup.
    await page.goto(`${new URL(page.url()).origin}/setup`);
    await page.locator('[data-tour="sign-in"]').waitFor({ timeout: 20_000 });
    await signInOnTheAppsOwnScreen(page, testEmail(slug));
    console.log(`signed in as the throwaway account; ${await raiseAllowance(userId, Math.max(MAX_SUBMITS * 2, 10))}`);
    const device = await getJson<{ profile: boolean; default_resume: boolean; about_me: boolean; screener_bank: boolean }>(page, "/api/desktop/profile/status");
    console.log(`profile on the device: ${JSON.stringify(device)}`);
    if (!device.profile || !device.about_me || !device.screener_bank) throw new Error("the copied profile is not seen by the app");
    const flags = await getJson<{ flags: Array<{ key: string; state: string }>; settings: { live_mode: boolean } }>(page, "/api/desktop/settings");
    const on = flags.flags.filter((f) => f.state === "on").map((f) => f.key).sort();
    console.log(`capabilities on (${on.length}): ${on.join(", ")}; real applications: ${flags.settings.live_mode}`);
    const refused = flags.flags.filter((f) => FLAGS_ON.includes(f.key) && f.state !== "on").map((f) => f.key);
    if (refused.length > 0) console.log(`NOT on, though asked for: ${refused.join(", ")}`);

    if (!(await windowStep(page, "jobright"))) throw new Error("JobRight is not signed in; nothing to apply from");
    const gmail = await windowStep(page, "gmail");
    if (!gmail) console.log("Gmail is not signed in: verification codes and outreach drafts will not work this run");

    await page.goto(`${new URL(page.url()).origin}/`);
    const startCard = page.locator('[data-tour="start"]');
    await startCard.waitFor({ timeout: 20_000 });
    await page.locator("#supervisor-hours").fill(String(HOURS));
    await page.locator("#supervisor-submits").fill(String(MAX_SUBMITS));
    await startCard.getByRole("button", { name: "Start", exact: true }).click();
    started = await waitFor(async () => (await getJson<Supervisor>(page, "/api/supervisor/status")).state !== "idle", 30);
    if (!started) throw new Error("Start did not start the loop");
    say(`RUNNING: up to ${HOURS} hours and ${MAX_SUBMITS} submissions. Leave both browser windows alone; watch the app if you like.`);

    const deadline = Date.now() + (HOURS * 60 + 10) * 60_000;
    let lastLine = "";
    while (Date.now() < deadline) {
      const s = await getJson<Supervisor>(page, "/api/supervisor/status");
      const summary = await getJson<Record<string, unknown>>(page, "/api/summary").catch(() => ({}));
      const states = JSON.stringify((summary as { states?: unknown }).states ?? (summary as { counts?: unknown }).counts ?? {});
      const line = `${s.state} | cycles ${s.cycles ?? 0} | submits ${s.submits_used ?? 0}/${MAX_SUBMITS} | ${states}`;
      if (line !== lastLine) {
        console.log(`[${stamp()}] ${line}`);
        lastLine = line;
      }
      if (s.state === "idle" || s.state === "finished" || s.state === "stopped" || s.state === "failed") break;
      await sleep(30_000);
    }

    console.log("\n── what happened");
    const final = await getJson<Supervisor>(page, "/api/supervisor/status");
    console.log(`supervisor: ${final.state}, ${final.cycles ?? 0} cycles, ${final.submits_used ?? 0} submissions${final.error ? `, error: ${final.error}` : ""}`);
    const submissions = await getJson<unknown[]>(page, "/api/submissions").catch(() => []);
    console.log(`submissions recorded: ${Array.isArray(submissions) ? submissions.length : "?"}`);
    for (const s of (Array.isArray(submissions) ? submissions : []).slice(0, 20)) {
      const row = s as { company?: string; role?: string; title?: string; submitted?: unknown; verified?: unknown };
      console.log(`    ${row.company ?? "?"} — ${row.role ?? row.title ?? "?"} (submitted ${String(row.submitted)}${row.verified !== undefined ? `, verified ${String(row.verified)}` : ""})`);
    }
    const drafts = await getJson<unknown[]>(page, "/api/drafts").catch(() => []);
    console.log(`outreach drafts: ${Array.isArray(drafts) ? drafts.length : "?"}`);
    const review = await getJson<unknown[]>(page, "/api/review-items").catch(() => []);
    console.log(`needs you: ${Array.isArray(review) ? review.length : "?"}`);
    console.log(`verification-code events in the logs: ${verificationEvents(dataDir).length}`);
    for (const e of verificationEvents(dataDir).slice(0, 8)) console.log(`    ${e}`);
    console.log(`model calls: ${ledgerReport(dataDir)}`);
    if (errors.length > 0) console.log(`window errors: ${errors.slice(0, 3).join(" | ")}`);
  } finally {
    if (app && started) {
      // Finish nothing by force: stop the loop first, then close.
      const stop = app.page.locator('[data-tour="start"]').getByRole("button", { name: "Stop", exact: true });
      if ((await stop.count().catch(() => 0)) > 0) await stop.click().catch(() => undefined);
      await sleep(5000);
    }
    await closeWindow("jobright");
    await closeWindow("gmail");
    await app?.stop();
    if (userId) console.log(`cleanup: ${await removeUser(userId)}`);
    console.log(`the data folder is kept: ${dataDir}`);
    inFlight.app = null;
    inFlight.userId = null;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
