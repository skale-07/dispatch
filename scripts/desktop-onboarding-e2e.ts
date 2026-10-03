/**
 * First-run onboarding, end to end, in a BUILT desktop app, for a set of
 * synthetic people (desktop-onboarding-profiles.ts). Live: real account
 * service, real database rules, real files on disk.
 *
 * For each person, on a fresh data folder: the tour appears; they sign in
 * on the app's own sign-in screen; they build their profile in the wizard
 * inside the app, step by step, through the real controls; they finish;
 * the profile is copied to the device; and the engine's own loaders are
 * asked whether they accept what landed.
 *
 * SIGN-IN IS NOT DISABLED. Each person is a real, confirmed account at a
 * reserved address that cannot receive mail (scripts/test-users.ts). The
 * one-time code a person would read from their inbox is instead issued to
 * this script by the admin API, and typed into the same field. No mail is
 * sent, so nothing bounces and the mail service's standing is untouched.
 * Every account, and every file it uploaded, is removed at the end.
 *
 *   npx tsx scripts/desktop-onboarding-e2e.ts [slug ...]     # default: everyone
 *
 * Operator-run; needs the repo-root .env (service-role key).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { parsePublicProfile } from "../src/candidate/publicProfile.js";
import { parseScreenerBank } from "../src/candidate/screeners.js";
import { newDataDir, removeDataDir, sleep, startApp, type RunningApp } from "./desktop-driver.js";
import { PROFILES, type SelfIdChoice, type Synthetic } from "./desktop-onboarding-profiles.js";
import { adminClient, createTestUser, testEmail } from "./test-users.js";

const SHOTS = process.env["DISPATCH_E2E_SHOTS"] ?? "";
const RUN = Date.now().toString(36);

type Check = { who: string; name: string; ok: boolean; detail: string };
const checks: Check[] = [];
function record(who: string, name: string, ok: boolean, detail = ""): void {
  checks.push({ who, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${who}] ${name}${detail ? `  — ${detail}` : ""}`);
}

/** A small, valid, one-page PDF whose text is `text`. */
function makePdf(text: string): Buffer {
  const safe = text.replace(/[^\x20-\x7e]/g, "?").replace(/([\\()])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const field = (page: Page, name: string) => page.locator(`[name="${name}"]`);
const byId = (page: Page, id: string) => page.locator(`[id="${id}"]`);
const idPart = (s: string): string => s.replace(/[^a-zA-Z0-9]+/g, "-");
export const card = (page: Page) => page.locator("[data-tour-card]");
const slugOf = (page: Page): string => new URL(page.url()).pathname.replace(/^\/onboarding\/?/, "");

async function fill(page: Page, name: string, value: string | undefined): Promise<void> {
  if (value === undefined) return;
  await field(page, name).fill(value);
}

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** Press the step's own "next" and wait until the wizard is on `expect`. */
async function next(page: Page, expect: string): Promise<void> {
  await page.getByRole("button", { name: "next", exact: true }).click();
  await page.waitForURL(new RegExp(`/onboarding/${expect}$`), { timeout: 20_000 });
  await page.locator("h1").first().waitFor({ timeout: 10_000 });
}

export async function signInOnTheAppsOwnScreen(page: Page, email: string): Promise<void> {
  // The code a person would read from their inbox, issued here instead. Nothing is mailed.
  const { data, error } = await adminClient().auth.admin.generateLink({ type: "magiclink", email });
  if (error || !data.properties?.email_otp) throw new Error(`could not issue a sign-in code: ${error?.message ?? "no code"}`);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "I already have a code" }).click();
  await page.locator("#setup-code").fill(data.properties.email_otp);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByText(`Signed in as ${email}.`).waitFor({ timeout: 20_000 });
}

async function stepIdentity(page: Page, p: Synthetic, preferred?: string): Promise<void> {
  await fill(page, "legal_first_name", p.identity.first);
  await fill(page, "legal_last_name", p.identity.last);
  await fill(page, "legal_middle_name", p.identity.middle);
  await fill(page, "preferred_name", preferred ?? p.identity.preferred);
  await fill(page, "contact_email", p.identity.contactEmail);
  await fill(page, "linkedin_url", p.identity.linkedin);
  await fill(page, "github_url", p.identity.github);
  await fill(page, "portfolio_url", p.identity.website);
}

async function stepContact(page: Page, p: Synthetic): Promise<void> {
  await fill(page, "phone", p.contact.phone);
  await fill(page, "address_line1", p.contact.address1);
  await fill(page, "address_line2", p.contact.address2);
  await fill(page, "location_city", p.contact.city);
  await fill(page, "location_region", p.contact.region);
  await fill(page, "postal_code", p.contact.postal);
  await fill(page, "location_country", p.contact.country);
}

async function stepEducation(page: Page, p: Synthetic): Promise<void> {
  const e = p.education;
  await fill(page, "school", e.school);
  await fill(page, "degree", e.degree);
  await fill(page, "field", e.field);
  await fill(page, "start_month", e.startMonth);
  await fill(page, "start_year", e.startYear);
  await fill(page, "grad_month", e.gradMonth);
  await fill(page, "grad_year", e.gradYear);
  await fill(page, "gpa", e.gpa);
  await fill(page, "additional_fields", e.additional);
  for (const [i, more] of (e.more ?? []).entries()) {
    await page.getByRole("button", { name: "add another school" }).click();
    await fill(page, `more_education.${i}.school`, more.school);
    await fill(page, `more_education.${i}.degree`, more.degree);
    await fill(page, `more_education.${i}.field`, more.field);
    await fill(page, `more_education.${i}.grad_year`, more.gradYear);
  }
}

async function stepExperience(page: Page, p: Synthetic): Promise<void> {
  const x = p.experience;
  if (!x) return;
  await fill(page, "current_company", x.currentCompany);
  await fill(page, "skills", x.skills);
  for (const [i, role] of (x.roles ?? []).entries()) {
    await page.getByRole("button", { name: "add a role" }).click();
    await fill(page, `employment_history.${i}.company`, role.company);
    await fill(page, `employment_history.${i}.title`, role.title);
    await fill(page, `employment_history.${i}.location`, role.location);
    await fill(page, `employment_history.${i}.start_month`, role.startMonth);
    await fill(page, `employment_history.${i}.start_year`, role.startYear);
    await fill(page, `employment_history.${i}.end_month`, role.endMonth);
    await fill(page, `employment_history.${i}.end_year`, role.endYear);
    await fill(page, `employment_history.${i}.summary`, role.summary);
    if (role.current) await page.getByRole("checkbox", { name: "I work here now" }).nth(i).click();
    if (role.remote) await page.getByRole("checkbox", { name: "remote role" }).nth(i).click();
  }
}

async function stepDocuments(page: Page, p: Synthetic, uploaded: Map<string, Buffer>): Promise<void> {
  for (const r of p.documents.resumes) {
    const bytes = makePdf(`${p.identity.first} ${p.identity.last} - resume (${r.variant}) ${RUN}`);
    uploaded.set(r.variant, bytes);
    await page.locator("#resume-variant").fill(r.variant);
    await page.locator("#resume-file").setInputFiles({ name: r.filename, mimeType: "application/pdf", buffer: bytes });
    await page.getByText(r.filename, { exact: true }).first().waitFor({ timeout: 30_000 });
  }
  const wanted = p.documents.defaultVariant;
  if (wanted && wanted !== p.documents.resumes[0]?.variant) {
    await page.getByRole("button", { name: "make default" }).first().click();
    await sleep(1500);
  }
  if (p.documents.transcript) {
    await page.locator("#transcript-file").setInputFiles({ name: p.documents.transcript, mimeType: "application/pdf", buffer: makePdf(`${p.identity.last} transcript`) });
    await page.getByText(p.documents.transcript, { exact: true }).first().waitFor({ timeout: 30_000 });
  }
}

async function stepEligibility(page: Page, p: Synthetic): Promise<void> {
  const e = p.eligibility;
  await byId(page, `f-work-authorization-${e.workAuth}`).click();
  // The profile's own three-way choices store lower case; the form questions below store the words as shown.
  await byId(page, `f-needs-sponsorship-${e.sponsorship.toLowerCase()}`).click();
  if (e.relocation) await byId(page, `f-open-to-relocation-${e.relocation.toLowerCase()}`).click();
  if (e.covenants) await byId(page, `f-restrictive-covenants-${e.covenants.toLowerCase()}`).click();
  for (const [key, answer] of Object.entries(e.yesNo ?? {})) await byId(page, `f-screeners-${idPart(key)}-${answer}`).click();
  for (const [key, answer] of Object.entries(e.text ?? {})) await fill(page, `screeners.${key}`, answer);
}

async function stepCompensation(page: Page, p: Synthetic): Promise<void> {
  const c = p.compensation;
  if (!c) return;
  await fill(page, "how_heard", c.howHeard);
  await fill(page, "how_heard_fallbacks", c.fallbacks);
  for (const [key, answer] of Object.entries(c.text ?? {})) await fill(page, `screeners.${key}`, answer);
}

async function chooseSelfId(page: Page, key: string, choice: SelfIdChoice): Promise<void> {
  if (choice === "prefer-not") {
    await byId(page, `selfid-${key}-prefer-not`).click();
  } else if ("answers" in choice) {
    await byId(page, `selfid-${key}-answer`).click();
    for (const a of choice.answers) await byId(page, `selfid-${key}-${idPart(`opt-${a}`)}`).click();
  } else {
    await byId(page, `selfid-${key}-${idPart(choice.answer)}`).click();
  }
}

async function stepSelfId(page: Page, p: Synthetic): Promise<void> {
  if (!p.selfId) return;
  await page.locator("#self-id-consent").click();
  for (const [key, choice] of Object.entries(p.selfId.fields)) await chooseSelfId(page, key, choice);
}

async function stepPersona(page: Page, p: Synthetic): Promise<void> {
  const a = p.persona;
  if (!a) return;
  await fill(page, "headline", a.headline);
  await fill(page, "school", a.school);
  await fill(page, "class_year", a.classYear);
  await fill(page, "majors", a.majors);
  for (const [i, proj] of a.projects.entries()) {
    await page.getByRole("button", { name: "add a project" }).click();
    await fill(page, `projects.${i}.name`, proj.name);
    await fill(page, `projects.${i}.tools`, proj.tools);
    await fill(page, `projects.${i}.summary`, proj.summary);
    await fill(page, `projects.${i}.relevance_tags`, proj.tags);
  }
  await fill(page, "skills", a.skills);
  await fill(page, "interests", a.interests);
}

async function stepPreferences(page: Page, p: Synthetic): Promise<void> {
  const f = p.preferences;
  await fill(page, "titles", f.titles);
  await fill(page, "locations", f.locations);
  if (f.remote) await byId(page, `f-remote-${f.remote}`).click();
  for (const t of f.types ?? []) await byId(page, `f-employment-types-${t}`).click();
  await fill(page, "min_salary_usd", f.minSalary);
}

/** The wizard, from whichever step it is on, to the last one. */
export async function walkWizard(page: Page, p: Synthetic, uploaded: Map<string, Buffer>, from: string, preferred?: string): Promise<void> {
  const order = ["identity", "contact", "education", "experience", "documents", "eligibility", "compensation", "about", "self-id", "persona", "integrations", "preferences", "review"];
  for (let i = order.indexOf(from); i < order.length - 1; i += 1) {
    const slug = order[i] as string;
    if (slugOf(page) !== slug) throw new Error(`expected the wizard on "${slug}", it is on "${slugOf(page)}"`);
    if (slug === "identity") await stepIdentity(page, p, preferred);
    if (slug === "contact") await stepContact(page, p);
    if (slug === "education") await stepEducation(page, p);
    if (slug === "experience") await stepExperience(page, p);
    if (slug === "documents") await stepDocuments(page, p, uploaded);
    if (slug === "eligibility") await stepEligibility(page, p);
    if (slug === "compensation") await stepCompensation(page, p);
    if (slug === "about") await fill(page, "about_me", p.about);
    if (slug === "self-id") await stepSelfId(page, p);
    if (slug === "persona") await stepPersona(page, p);
    if (slug === "preferences") await stepPreferences(page, p);
    await next(page, order[i + 1] as string);
  }
}

/** How a self-identification answer would read if it were ever written in the clear. */
const SELF_ID_WORDS = ["race_ethnicity", "veteran_status", "disability_status", "sexual_orientation", "hispanic_latino", "gender_identity", "prefer_not"];
/** This person's own answers, those long enough not to turn up in sealed bytes by chance. */
function selfIdAnswers(p: Synthetic): string[] {
  return Object.values(p.selfId?.fields ?? {})
    .flatMap((c) => (c === "prefer-not" ? [] : "answers" in c ? c.answers : [c.answer]))
    .filter((v) => v.length >= 4);
}

/** What is running now, so an interrupted run still cleans up after itself. */
export const inFlight: { app: RunningApp | null; userId: string | null; dataDir: string | null } = { app: null, userId: null, dataDir: null };
let interrupted = false;
process.on("SIGINT", () => {
  if (interrupted) return;
  interrupted = true;
  console.log("\ninterrupted — cleaning up");
  void (async () => {
    await inFlight.app?.stop().catch(() => undefined);
    if (inFlight.userId) console.log(`cleanup: ${await removeUser(inFlight.userId).catch((e: unknown) => String(e))}`);
    if (inFlight.dataDir) removeDataDir(inFlight.dataDir);
    process.exit(130);
  })();
});

export async function removeUser(userId: string): Promise<string> {
  const admin = adminClient();
  let files = 0;
  const problems: string[] = [];
  for (const bucket of ["resumes", "transcripts"]) {
    // <user id>/<kind>/<variant>/<file>: two levels of folders under the user.
    const paths: string[] = [];
    const { data: kinds, error: listError } = await admin.storage.from(bucket).list(userId, { limit: 100 });
    if (listError) problems.push(`${bucket}: ${listError.message}`);
    for (const kind of kinds ?? []) {
      const { data: variants } = await admin.storage.from(bucket).list(`${userId}/${kind.name}`, { limit: 100 });
      for (const variant of variants ?? []) {
        const { data: objects } = await admin.storage.from(bucket).list(`${userId}/${kind.name}/${variant.name}`, { limit: 100 });
        for (const o of objects ?? []) paths.push(`${userId}/${kind.name}/${variant.name}/${o.name}`);
      }
    }
    if (paths.length > 0) {
      const { error: removeError } = await admin.storage.from(bucket).remove(paths);
      if (removeError) problems.push(`${bucket}: ${removeError.message}`);
      else files += paths.length;
    }
  }
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error) problems.push(`account: ${error.message}`);
  return problems.length > 0 ? `INCOMPLETE — ${problems.join("; ")}` : `account deleted, ${files} uploaded file(s) removed`;
}

async function runOne(p: Synthetic): Promise<void> {
  const who = p.slug;
  const slug = `${p.slug}-${RUN}`;
  const email = testEmail(slug);
  const dataDir = newDataDir(`e2e-${p.slug}`);
  const uploaded = new Map<string, Buffer>();
  const errors: string[] = [];
  let app: RunningApp | null = null;
  let userId: string | null = null;
  const watch = (page: Page): void => {
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text().slice(0, 200));
    });
    page.on("pageerror", (e) => errors.push(`uncaught: ${String(e).slice(0, 200)}`));
  };
  console.log(`\n── ${p.slug} (${p.kind}): ${p.tests}`);
  try {
    userId = (await createTestUser(slug)).userId;
    inFlight.userId = userId;
    inFlight.dataDir = dataDir;
    app = await startApp({ dataDir, width: 1360, height: 900 });
    inFlight.app = app;
    let page = app.page;
    watch(page);

    // The tour, from a cold start.
    await card(page).waitFor({ timeout: 15_000 });
    record(who, "a first launch opens on the tour's welcome", (await card(page).getAttribute("data-tour-card")) === "welcome");
    await card(page).getByRole("button", { name: "Start setup" }).click();
    await page.waitForURL(/\/setup$/, { timeout: 10_000 });
    await page.locator('[data-tour-card="sign-in"]').waitFor({ timeout: 10_000 });

    await signInOnTheAppsOwnScreen(page, email);
    record(who, "signs in on the app's own sign-in screen, with a code", true);
    await page.locator('[data-tour-card="profile"]').waitFor({ timeout: 15_000 });
    record(who, "the tour ticks sign-in and moves to the profile by itself", true);
    await shot(page, `${who}-1-profile-step`);

    await page.getByRole("link", { name: "Build my profile" }).click();
    await page.waitForURL(/\/onboarding\/identity$/, { timeout: 20_000 });
    record(who, "the profile wizard opens inside the app, on its first step", true);

    if (p.interrupted) {
      await stepIdentity(page, p);
      await next(page, "contact");
      await stepContact(page, p);
      await next(page, "education");
      await stepEducation(page, p);
      await next(page, "experience");
      await sleep(1500); // the bookmark is saved on arrival
      await app.stop();
      app = null;
      app = await startApp({ dataDir, width: 1360, height: 900 });
      inFlight.app = app;
      page = app.page;
      watch(page);
      await card(page).waitFor({ timeout: 15_000 });
      const stillIn = await page.evaluate("window.dispatchDesktop.cloud.status().then((s) => s.signed_in)");
      record(who, "after closing and reopening the app, they are still signed in", stillIn === true);
      await card(page).getByRole("button", { name: "Start setup" }).click();
      await page.locator('[data-tour-card="profile"]').waitFor({ timeout: 15_000 });
      record(who, "…and the tour picks up at the profile, not at sign-in", true);
      await page.getByRole("link", { name: "Build my profile" }).click();
      await page.waitForURL(/\/onboarding\/experience$/, { timeout: 20_000 });
      record(who, "…and the wizard resumes at the step they left", true);
      const kept = await (async () => {
        await page.getByRole("link", { name: /Step 1 of 13/ }).click();
        await page.waitForURL(/\/onboarding\/identity$/, { timeout: 15_000 });
        return field(page, "legal_last_name").inputValue();
      })();
      record(who, "…with what they had typed still there", kept === p.identity.last, kept);
      await walkWizard(page, p, uploaded, "identity", p.secondThoughts?.preferred);
    } else {
      await walkWizard(page, p, uploaded, "identity");
    }
    record(who, "every step accepts their answers and saves", true);

    if (p.selfId?.withdrawBeforeFinishing) {
      await page.getByRole("link", { name: /Step 9 of 13/ }).click();
      await page.waitForURL(/\/onboarding\/self-id$/, { timeout: 15_000 });
      await page.locator("#self-id-consent").click();
      await next(page, "persona");
      await page.getByRole("link", { name: /Step 13 of 13/ }).click();
      await page.waitForURL(/\/onboarding\/review$/, { timeout: 15_000 });
    }

    await shot(page, `${who}-2-review`);
    await page.getByRole("button", { name: "finish — I'm ready to apply" }).click();
    await page.waitForURL(/\/setup$/, { timeout: 30_000 });
    record(who, "finishing is accepted and returns them to Setup", true);

    // Copied to this computer without being asked, and the tour moves on.
    await page.locator('[data-tour-card="jobright"]').waitFor({ timeout: 45_000 });
    record(who, "the profile is copied to the device and the tour moves on to JobRight", true);
    await shot(page, `${who}-3-after-copy`);

    // What landed, judged by the engine's own loaders.
    const dir = path.join(dataDir, "private", "candidate");
    const readJson = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
    const profile = parsePublicProfile(readJson("public-profile.json"));
    const expectedPreferred = p.secondThoughts?.preferred ?? p.identity.preferred ?? "";
    record(who, "the engine's loader accepts the profile, and the name is theirs", profile.legal_name.first === p.identity.first && profile.legal_name.last === p.identity.last, `${profile.legal_name.first} ${profile.legal_name.last}`);
    record(who, "…the preferred name is the last one they chose", (profile.preferred_name ?? "") === expectedPreferred, profile.preferred_name ?? "");
    record(who, "…the sign-in address is on it", profile.email === (p.identity.contactEmail ?? email).toLowerCase(), profile.email);
    const flat = JSON.stringify(profile);
    record(who, "…phone and city arrive as typed", flat.includes(p.contact.phone) && flat.includes(p.contact.city));
    let bankOk = true;
    try {
      parseScreenerBank(readJson("screeners.json"));
    } catch {
      bankOk = false;
    }
    record(who, "the engine's loader accepts the answer bank", bankOk);
    const about = fs.readFileSync(path.join(dir, "about-me.md"), "utf8");
    record(who, "about-me arrives whole", about.includes(p.about.slice(0, 60)) && about.includes(p.about.slice(-40)), `${about.trim().length} characters`);

    const wantDefault = p.documents.defaultVariant ?? p.documents.resumes[0]?.variant ?? "general";
    const onDisk = fs.readFileSync(path.join(dir, "resumes", "default.pdf"));
    record(who, "the default resume on the device is the one they chose, byte for byte", uploaded.get(wantDefault)?.equals(onDisk) === true, `variant "${wantDefault}"`);
    for (const r of p.documents.resumes) {
      record(who, `resume variant "${r.variant}" is on the device`, fs.existsSync(path.join(dir, "resumes", `${r.variant}.pdf`)));
    }
    if (p.documents.transcript) record(who, "the transcript is on the device", fs.existsSync(path.join(dir, "transcript.pdf")));
    record(who, "an outreach persona is on the device only if they wrote one", fs.existsSync(path.join(dir, "personas", "default.json")) === (p.persona !== undefined));

    const sealed = path.join(dir, "sensitive-profile.enc");
    const expectSealed = p.selfId !== undefined && !p.selfId.withdrawBeforeFinishing;
    record(who, expectSealed ? "self-identification is on the device, sealed" : "no self-identification is on the device", fs.existsSync(sealed) === expectSealed);
    if (expectSealed) {
      const bytes = fs.readFileSync(sealed, "latin1");
      const readable = [...SELF_ID_WORDS, ...selfIdAnswers(p)].filter((v) => bytes.includes(v));
      record(who, "…and neither a question's name nor an answer is readable in the file", readable.length === 0, readable.join(", "));
    }
    const everything = fs
      .readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile() && !e.name.endsWith(".pdf") && !e.name.endsWith(".enc"))
      .map((e) => fs.readFileSync(path.join(e.parentPath ?? e.path, e.name), "utf8"))
      .join("\n");
    const leaked = [...SELF_ID_WORDS, ...selfIdAnswers(p)].filter((v) => everything.includes(v));
    record(who, "no self-identification question or answer is in any plain file on the device", leaked.length === 0, leaked.join(", "));

    const done = await page.evaluate(`fetch("/api/desktop/profile/status").then((r) => r.json())`) as { profile: boolean; default_resume: boolean };
    record(who, "Setup shows the profile and the resume as on this computer", done.profile && done.default_resume);
    record(who, "nothing went wrong in the window (no errors in its console)", errors.length === 0, errors.slice(0, 3).join(" | "));
  } catch (err) {
    const where = app ? `on ${new URL(app.page.url()).pathname}` : "before the app started";
    if (app) await shot(app.page, `${who}-FAILED`);
    record(who, "the run completed", false, `${err instanceof Error ? err.message.split("\n")[0] : String(err)} (${where})`);
    if (errors.length > 0) console.log(`      console: ${errors.slice(0, 4).join(" | ")}`);
  } finally {
    await app?.stop();
    if (userId) console.log(`cleanup [${who}]: ${await removeUser(userId)}`);
    removeDataDir(dataDir);
    inFlight.app = null;
    inFlight.userId = null;
    inFlight.dataDir = null;
  }
}

async function main(): Promise<void> {
  const only = process.argv.slice(2);
  const people = only.length > 0 ? PROFILES.filter((p) => only.includes(p.slug)) : PROFILES;
  if (people.length === 0) throw new Error(`no such profile; known: ${PROFILES.map((p) => p.slug).join(", ")}`);
  for (const p of people) {
    if (interrupted) break;
    await runOne(p);
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed across ${people.length} people`);
  for (const f of failed) console.log(`  FAILED [${f.who}] ${f.name} — ${f.detail}`);
  if (failed.length > 0) process.exitCode = 1;
}

// Run only when started directly: desktop-tour-live.ts borrows the steps above.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
