/**
 * The rest of the first-run tour, live, with a person present: JobRight,
 * Gmail, what Dispatch may do, where it runs, wrap-up — the steps
 * desktop-onboarding-e2e.ts cannot do alone, because they need someone's
 * own accounts.
 *
 * This script does the app's side. THE PERSON signs in: when a browser
 * window opens, they type their own credentials into it. The script never
 * types into those windows and never reads a page in them — it looks only
 * at the addresses of their tabs, to see when sign-in has finished.
 *
 * The Dispatch account is a disposable one (as in the e2e run), with an
 * ordinary synthetic profile, so the tour arrives at JobRight the way it
 * would for a new person. The data folder is a throwaway: at the end the
 * app and both browser windows are closed and the folder — browser
 * sign-ins included — is deleted.
 *
 *   npx tsx scripts/desktop-tour-live.ts [--tick-permissions] [--hold <seconds>]
 *
 * --tick-permissions  the script ticks "Open application pages" and "Fill
 *                     forms" itself. Without it, it waits for the person
 *                     to. Either way Real applications stays off and
 *                     nothing is started: practice mode, no run.
 * --hold <seconds>    leave everything open this long at the end, to look.
 *
 * Operator-run and attended; needs the repo-root .env (service-role key).
 */
import fs from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { newDataDir, removeDataDir, sleep, startApp, type RunningApp } from "./desktop-driver.js";
import { card, inFlight, removeUser, signInOnTheAppsOwnScreen, walkWizard } from "./desktop-onboarding-e2e.js";
import { PROFILES } from "./desktop-onboarding-profiles.js";
import { createTestUser, testEmail } from "./test-users.js";

const SHOTS = process.env["DISPATCH_E2E_SHOTS"] ?? "";
const TICK = process.argv.includes("--tick-permissions");
const holdAt = process.argv.indexOf("--hold");
const HOLD_S = holdAt > 0 ? Math.max(0, Math.min(Number(process.argv[holdAt + 1]) || 0, 1800)) : 0;

/** How long a person gets to sign in, per window. */
const SIGN_IN_WAIT_S = 20 * 60;
const CHECK_ATTEMPTS = 3;

type Kind = "jobright" | "gmail";
const WINDOW: Record<Kind, { port: number; name: string; signedIn: RegExp }> = {
  jobright: { port: 9222, name: "JobRight", signedIn: /^https:\/\/(www\.)?jobright\.ai\/jobs\b/ },
  gmail: { port: 9223, name: "Gmail", signedIn: /^https:\/\/mail\.google\.com\/mail\// },
};

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function record(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
const say = (line: string): void => console.log(`\n>>> ${line}\n`);

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `live-${name}.png`) }).catch(() => undefined);
}

/** The addresses of the window's tabs — nothing else about them. Empty when the window is not open. */
async function tabAddresses(kind: Kind): Promise<string[]> {
  try {
    const res = await fetch(`http://127.0.0.1:${WINDOW[kind].port}/json/list`, { signal: AbortSignal.timeout(3000) });
    const tabs = (await res.json()) as Array<{ type?: string; url?: string }>;
    return tabs.filter((t) => t.type === "page").map((t) => t.url ?? "");
  } catch {
    return [];
  }
}

const windowOpen = async (kind: Kind): Promise<boolean> => {
  try {
    return (await fetch(`http://127.0.0.1:${WINDOW[kind].port}/json/version`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
};

const ticks = (page: Page): Promise<boolean[]> =>
  card(page)
    .locator("li[data-done]")
    .evaluateAll((els) => els.map((e) => e.getAttribute("data-done") === "true"));

async function waitFor(what: () => Promise<boolean>, seconds: number, everyMs = 2000): Promise<boolean> {
  const tries = Math.ceil((seconds * 1000) / everyMs);
  for (let i = 0; i < tries; i += 1) {
    if (await what()) return true;
    await sleep(everyMs);
  }
  return false;
}

/** One browser-window step of the tour. Returns whether the person ended up signed in. */
async function windowStep(page: Page, kind: Kind): Promise<boolean> {
  const w = WINDOW[kind];
  const step = page.locator(`[data-tour="${kind}"]`);
  await page.locator(`[data-tour-card="${kind}"]`).waitFor({ timeout: 30_000 });
  record(`the tour is on ${w.name}, with nothing ticked`, (await ticks(page)).every((t) => !t));
  record(`…and no ${w.name} window is open yet`, !(await windowOpen(kind)));

  await step.getByRole("button", { name: "Open the window" }).click();
  const opened = await waitFor(() => windowOpen(kind), 60);
  record(`"Open the window" opens a ${w.name} browser window`, opened);
  if (!opened) {
    await shot(page, `${kind}-not-opened`);
    return false;
  }
  record("…and the tour ticks it by itself", await waitFor(async () => (await ticks(page))[0] === true, 15));
  record("…but does not tick sign-in for an open window", (await ticks(page))[1] === false);
  await shot(page, `${kind}-1-window-open`);

  say(`YOUR TURN: sign in to ${w.name} in the browser window that just opened. Nothing else — the script continues by itself.`);
  const badge = step.getByText("signed in", { exact: true });
  const signedInAddress = async (): Promise<boolean> => (await tabAddresses(kind)).some((u) => w.signedIn.test(u));
  // Either the window reaches a signed-in address, or the person pressed the check themselves.
  const arrived = await waitFor(async () => (await signedInAddress()) || (await badge.count()) > 0, SIGN_IN_WAIT_S, 5000);
  if (!arrived) {
    record(`a person signed in to ${w.name} within ${SIGN_IN_WAIT_S / 60} minutes`, false, "no signed-in address was reached");
    return false;
  }

  let verified = (await badge.count()) > 0;
  let lastProblem = "";
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS && !verified; attempt += 1) {
    await sleep(3000); // let the page settle after the redirect
    await step.getByRole("button", { name: "I've signed in — check" }).click();
    verified = await waitFor(async () => (await badge.count()) > 0 || (await step.getByText("Not signed in yet").count()) > 0, 150);
    verified = (await badge.count()) > 0;
    if (!verified) {
      lastProblem = ((await step.getByRole("alert").allInnerTexts()).join(" ") || "the check did not finish").replace(/\s+/g, " ").slice(0, 240);
      console.log(`      check ${attempt} of ${CHECK_ATTEMPTS}: ${lastProblem}`);
      await shot(page, `${kind}-check-${attempt}-refused`);
      await sleep(15_000);
    }
  }
  record(`the app's own check finds the ${w.name} sign-in`, verified, lastProblem);
  if (verified) {
    record("…and the tour ticks it", await waitFor(async () => (await ticks(page)).every((t) => t), 10));
    await shot(page, `${kind}-2-signed-in`);
  }
  return verified;
}

async function settings(page: Page): Promise<{ settings: { live_mode: boolean; tour_done?: boolean }; flags: Array<{ key: string; state: string }> }> {
  return (await page.evaluate(`fetch("/api/desktop/settings").then((r) => r.json())`)) as never;
}

/** End a browser window this run opened. It holds a real sign-in and its folder is about to be deleted. */
async function closeWindow(kind: Kind): Promise<void> {
  if (!(await windowOpen(kind))) return;
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${WINDOW[kind].port}`, { timeout: 5000 });
    const session = await browser.newBrowserCDPSession();
    await session.send("Browser.close").catch(() => undefined);
    await browser.close().catch(() => undefined);
  } catch {
    // already gone
  }
}

async function main(): Promise<void> {
  for (const kind of ["jobright", "gmail"] as const) {
    if (await windowOpen(kind)) {
      throw new Error(`something is already listening on port ${WINDOW[kind].port} (${WINDOW[kind].name}). Close that browser first: this run must open its own.`);
    }
  }
  const person = PROFILES.find((p) => p.slug === "maya");
  if (!person) throw new Error("the synthetic profile is missing");
  const slug = `live-${Date.now().toString(36)}`;
  const email = testEmail(slug);
  const dataDir = newDataDir("tour-live");
  let app: RunningApp | null = null;
  let userId: string | null = null;
  const errors: string[] = [];
  try {
    userId = (await createTestUser(slug)).userId;
    inFlight.userId = userId;
    inFlight.dataDir = dataDir;
    app = await startApp({ dataDir, width: 1360, height: 900 });
    inFlight.app = app;
    const page = app.page;
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text().slice(0, 200));
    });
    page.on("pageerror", (e) => errors.push(`uncaught: ${String(e).slice(0, 200)}`));

    // To the JobRight step the way a new person gets there.
    console.log("getting to the JobRight step: sign-in and a synthetic profile (about two minutes)…");
    await card(page).waitFor({ timeout: 15_000 });
    await card(page).getByRole("button", { name: "Start setup" }).click();
    await page.locator('[data-tour-card="sign-in"]').waitFor({ timeout: 10_000 });
    await signInOnTheAppsOwnScreen(page, email);
    await page.locator('[data-tour-card="profile"]').waitFor({ timeout: 15_000 });
    await page.getByRole("link", { name: "Build my profile" }).click();
    await page.waitForURL(/\/onboarding\/identity$/, { timeout: 20_000 });
    await walkWizard(page, person, new Map(), "identity");
    await page.getByRole("button", { name: "finish — I'm ready to apply" }).click();
    await page.waitForURL(/\/setup$/, { timeout: 30_000 });
    record("signed in, profile built and copied; the tour moves to JobRight by itself", await waitFor(async () => (await page.locator('[data-tour-card="jobright"]').count()) > 0, 45));

    const jobright = await windowStep(page, "jobright");
    if (!jobright) throw new Error("JobRight is a needed step; the tour cannot go past it without a sign-in");

    record("the tour moves to Gmail by itself", await waitFor(async () => (await page.locator('[data-tour-card="gmail"]').count()) > 0, 15));
    record('Gmail is optional: the card offers "Skip this one"', (await card(page).getByRole("button", { name: "Skip this one" }).count()) === 1);
    const gmail = await windowStep(page, "gmail");
    if (!gmail) {
      await card(page).getByRole("button", { name: "Skip this one" }).click();
      console.log("      Gmail was not connected; skipped, as the tour allows");
    }

    // What Dispatch may do.
    await page.locator('[data-tour-card="permissions"]').waitFor({ timeout: 20_000 });
    record("the tour moves to Settings for what Dispatch may do", new URL(page.url()).pathname === "/settings");
    const before = await settings(page);
    record("everything is off before anyone touches it", before.flags.every((f) => f.state !== "on") && before.settings.live_mode === false);
    record("…and the tour has no Next button until the two are on", (await card(page).getByRole("button", { name: "Next" }).count()) === 0);
    await shot(page, "permissions-1-before");
    if (TICK) {
      await page.locator("#desktop-flag-NAVIGATION_ENABLED").click();
      await waitFor(async () => (await ticks(page))[0] === true, 15);
      await page.locator("#desktop-flag-FORM_FILL_ENABLED").click();
    } else {
      say('YOUR TURN: tick "Open application pages" and "Fill forms" in the app. Leave Real applications off.');
    }
    const ticked = await waitFor(async () => (await ticks(page)).every((t) => t) || (await page.locator('[data-tour-card="start"]').count()) > 0, TICK ? 20 : 600);
    record("the tour ticks both when they are switched on", ticked);
    await shot(page, "permissions-2-after");
    const after = await settings(page);
    const on = after.flags.filter((f) => f.state === "on").map((f) => f.key).sort();
    record("exactly those two are on, and nothing else", on.join(",") === "FORM_FILL_ENABLED,NAVIGATION_ENABLED", on.join(", "));
    record("Real applications is still off: practice only", after.settings.live_mode === false);

    // Where it runs. Read, not pressed: this run starts nothing.
    await page.locator('[data-tour-card="start"]').waitFor({ timeout: 20_000 });
    // The page arrives a moment after the step does; the card shows nothing until its control is found.
    const beside = await waitFor(async () => new URL(page.url()).pathname === "/" && (await page.locator('[data-tour="start"][data-tour-active="true"]').count()) === 1 && (await card(page).getAttribute("data-compact")) === "false", 10, 250);
    record("the tour moves to Home, beside the Start card", beside);
    const supervisor = (await page.evaluate(`fetch("/api/supervisor/status").then((r) => r.json())`)) as { state?: string };
    record("nothing is running, and the tour did not start anything", supervisor.state === "idle", String(supervisor.state));
    await shot(page, "start");
    await card(page).getByRole("button", { name: "Next" }).click();
    await page.locator('[data-tour-card="wrap-up"]').waitFor({ timeout: 10_000 });
    await shot(page, "wrap-up");
    await card(page).getByRole("button", { name: "Wrap up" }).click();
    record("Wrap up ends the tour", await waitFor(async () => (await card(page).count()) === 0, 10));
    record("…and this computer remembers it was seen", (await settings(page)).settings.tour_done === true);
    const stillIdle = (await page.evaluate(`fetch("/api/supervisor/status").then((r) => r.json())`)) as { state?: string };
    record("still nothing running at the end", stillIdle.state === "idle");
    record("nothing went wrong in the window (no errors in its console)", errors.length === 0, errors.slice(0, 3).join(" | "));

    if (HOLD_S > 0) {
      say(`Done. Everything stays open for ${HOLD_S} seconds so you can look; then it is all closed and deleted.`);
      await sleep(HOLD_S * 1000);
    }
  } catch (err) {
    const where = app ? `on ${new URL(app.page.url()).pathname}` : "before the app started";
    if (app) await shot(app.page, "FAILED");
    record("the run completed", false, `${err instanceof Error ? err.message.split("\n")[0] : String(err)} (${where})`);
    if (errors.length > 0) console.log(`      console: ${errors.slice(0, 4).join(" | ")}`);
  } finally {
    await closeWindow("jobright");
    await closeWindow("gmail");
    await app?.stop();
    await sleep(2000);
    for (const kind of ["jobright", "gmail"] as const) {
      if (await windowOpen(kind)) console.log(`cleanup: the ${WINDOW[kind].name} window is STILL OPEN — close it by hand`);
    }
    if (userId) console.log(`cleanup: ${await removeUser(userId)}`);
    removeDataDir(dataDir);
    console.log(`cleanup: data folder ${fs.existsSync(dataDir) ? "COULD NOT be fully removed: " + dataDir : "removed (browser sign-ins included)"}`);
    inFlight.app = null;
    inFlight.userId = null;
    inFlight.dataDir = null;
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed`);
  for (const f of failed) console.log(`  FAILED ${f.name} — ${f.detail}`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
