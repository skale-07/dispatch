import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  NO_FACTS,
  TOUR_STEPS,
  TOUR_CARD,
  advanceLabel,
  cardPlacement,
  firstUnfinishedStep,
  tourProgress,
  type TourFacts,
} from "../../frontend/src/lib/tour.js";
import { storageObjectName } from "../../frontend/src/public/storageName.js";
import { PROFILES } from "../../scripts/desktop-onboarding-profiles.js";
import { defaultDesktopSettings, parseDesktopSettings } from "../../src/console/desktopEnv.js";

/**
 * The first-run tour and the onboarding it walks a new person through
 * (operator, 2026-10-03). UNIT_CONFIRMED for the rules here; the tour in
 * a built app, and six synthetic people going through it against the real
 * account service, are LIVE_MUTATION_CONFIRMED by
 * scripts/desktop-onboarding-e2e.ts (recorded in docs/desktop-proof.md).
 *
 * Pinned: a tick is ticked only by what the app can see; a step that is
 * needed cannot be stepped past, and the one that is not can; the tour
 * never blocks the app; a file name a person may really have is stored
 * under a key storage accepts; and the live run keeps sign-in ON and
 * never asks the mail service to send anything.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const facts = (over: Partial<TourFacts>): TourFacts => ({ ...NO_FACTS, ...over });
const indexOf = (id: string): number => TOUR_STEPS.findIndex((s) => s.id === id);

const EVERYTHING_NEEDED: Partial<TourFacts> = {
  signedIn: true,
  profileFinished: true,
  profileOnDevice: true,
  resumeOnDevice: true,
  jobrightOpen: true,
  jobrightVerified: true,
  mayOpenPages: true,
  mayFillForms: true,
};

describe("the first-run tour: its rules (UNIT_CONFIRMED)", () => {
  it("is eight steps, in the order a new person needs them", () => {
    expect(TOUR_STEPS.map((s) => s.id)).toEqual(["welcome", "sign-in", "profile", "jobright", "gmail", "permissions", "start", "wrap-up"]);
    expect(TOUR_STEPS.filter((s) => s.optional).map((s) => s.id)).toEqual(["gmail"]);
  });

  it("ticks nothing it cannot see", () => {
    for (let i = 0; i < TOUR_STEPS.length; i += 1) {
      expect(tourProgress(i, NO_FACTS).tasks.every((t) => !t.done), TOUR_STEPS[i]?.id).toBe(true);
    }
  });

  it("ticks each task from the one fact that proves it", () => {
    const signIn = indexOf("sign-in");
    expect(tourProgress(signIn, facts({ codeRequested: true })).tasks.map((t) => t.done)).toEqual([true, false]);
    expect(tourProgress(signIn, facts({ signedIn: true })).tasks.map((t) => t.done)).toEqual([true, true]);

    const profile = indexOf("profile");
    expect(tourProgress(profile, facts({ profileFinished: true })).tasks.map((t) => t.done)).toEqual([true, false, false]);
    // Files already on this computer may be someone else's: they do not say THIS person has a profile.
    expect(tourProgress(profile, facts({ profileOnDevice: true, resumeOnDevice: true })).tasks.map((t) => t.done)).toEqual([false, true, true]);
    expect(firstUnfinishedStep(facts({ signedIn: true, profileOnDevice: true, resumeOnDevice: true }))).toBe(profile);
    expect(tourProgress(profile, facts({ profileFinished: true, profileOnDevice: true })).complete).toBe(false);
    expect(tourProgress(profile, facts({ profileFinished: true, profileOnDevice: true, resumeOnDevice: true })).complete).toBe(true);

    // An open window is not a signed-in one.
    const jobright = indexOf("jobright");
    expect(tourProgress(jobright, facts({ jobrightOpen: true })).tasks.map((t) => t.done)).toEqual([true, false]);
    expect(tourProgress(jobright, facts({ jobrightOpen: true })).complete).toBe(false);
    // One window says nothing about the other.
    expect(tourProgress(indexOf("gmail"), facts({ jobrightVerified: true })).tasks.every((t) => !t.done)).toBe(true);

    const permissions = indexOf("permissions");
    expect(tourProgress(permissions, facts({ mayOpenPages: true })).complete).toBe(false);
    expect(tourProgress(permissions, facts({ mayOpenPages: true, mayFillForms: true })).complete).toBe(true);
  });

  it("does not let a needed step be stepped past, and lets the optional one", () => {
    for (const id of ["sign-in", "profile", "jobright", "permissions"]) {
      expect(tourProgress(indexOf(id), NO_FACTS).mayAdvance, id).toBe(false);
    }
    const gmail = tourProgress(indexOf("gmail"), NO_FACTS);
    expect(gmail.mayAdvance).toBe(true);
    expect(advanceLabel(gmail)).toBe("Skip this one");
    expect(advanceLabel(tourProgress(indexOf("gmail"), facts({ gmailOpen: true, gmailVerified: true })))).toBe("Next");
    // Steps with nothing to detect are read, then passed.
    for (const id of ["welcome", "start", "wrap-up"]) expect(tourProgress(indexOf(id), NO_FACTS).mayAdvance, id).toBe(true);
    expect(tourProgress(indexOf("start"), NO_FACTS).complete).toBe(false);
  });

  it("names its buttons for what they do", () => {
    expect(advanceLabel(tourProgress(0, NO_FACTS))).toBe("Start setup");
    expect(advanceLabel(tourProgress(TOUR_STEPS.length - 1, NO_FACTS))).toBe("Wrap up");
    expect(advanceLabel(tourProgress(indexOf("sign-in"), facts({ signedIn: true })))).toBe("Next");
  });

  it("returns a person to the first thing still to do", () => {
    expect(firstUnfinishedStep(NO_FACTS)).toBe(indexOf("sign-in"));
    expect(firstUnfinishedStep(facts({ signedIn: true }))).toBe(indexOf("profile"));
    expect(firstUnfinishedStep(facts({ signedIn: true, profileFinished: true, profileOnDevice: true, resumeOnDevice: true }))).toBe(indexOf("jobright"));
    // Gmail left undone is not returned to.
    expect(firstUnfinishedStep(facts({ ...EVERYTHING_NEEDED, mayFillForms: false }))).toBe(indexOf("permissions"));
    expect(firstUnfinishedStep(facts(EVERYTHING_NEEDED))).toBe(TOUR_STEPS.length - 1);
  });

  it("puts the card where all of it can be seen", () => {
    const view = { width: 1360, height: 900 };
    // Room on the right: beside it.
    expect(cardPlacement({ left: 240, right: 900, top: 100, bottom: 300 }, view)).toBe("right");
    // A centred column, as on Setup: no room on the right, room on the left.
    expect(cardPlacement({ left: 397, right: 1165, top: 320, bottom: 520 }, view)).toBe("left");
    // Full width and short, as the Start card on Home: under it.
    expect(cardPlacement({ left: 248, right: 1328, top: 24, bottom: 216 }, view)).toBe("below");
    // Full width and tall, as the permissions card on Settings: the window's corner. Beside it, the card
    // lost its left half off the edge of the window (live run, 2026-10-03).
    expect(cardPlacement({ left: 248, right: 1314, top: 76, bottom: 1900 }, view)).toBe("corner");
    // The smallest window the app allows still gets a whole card.
    expect(cardPlacement({ left: 232, right: 944, top: 24, bottom: 216 }, { width: 960, height: 640 })).toBe("below");
    expect(cardPlacement({ left: 232, right: 944, top: 24, bottom: 400 }, { width: 960, height: 640 })).toBe("corner");
    // One pixel short of fitting beside is not beside.
    const need = TOUR_CARD.width + TOUR_CARD.gap + TOUR_CARD.margin;
    expect(cardPlacement({ left: 0, right: view.width - need, top: 0, bottom: 100 }, view)).toBe("right");
    expect(cardPlacement({ left: 0, right: view.width - need + 1, top: 0, bottom: 100 }, view)).not.toBe("right");
  });

  it("keeps a nonsense step number inside the tour", () => {
    expect(tourProgress(-5, NO_FACTS).index).toBe(0);
    expect(tourProgress(99, NO_FACTS).index).toBe(TOUR_STEPS.length - 1);
    expect(tourProgress(Number.NaN, NO_FACTS).index).toBe(0);
    expect(tourProgress(2.9, NO_FACTS).index).toBe(2);
  });
});

describe("the first-run tour: how it is wired (UNIT_CONFIRMED)", () => {
  const tour = read("frontend/src/components/desktop/Tour.tsx");
  const app = read("frontend/src/ConsoleApp.tsx");
  const setup = read("frontend/src/pages/desktop/SetupPage.tsx");

  it("points every step at a control that exists, on a page that exists", () => {
    const sources = [
      setup,
      read("frontend/src/components/desktop/DesktopFlagsCard.tsx"),
      read("frontend/src/components/desktop/SupervisorCard.tsx"),
    ].join("\n");
    for (const step of TOUR_STEPS) {
      if (step.target === null) continue;
      const literal = sources.includes(`data-tour="${step.target}"`);
      // The two browser-window cards share one component and take their name from its kind.
      const byKind = (step.target === "jobright" || step.target === "gmail") && sources.includes("data-tour={props.kind}");
      expect(literal || byKind, step.id).toBe(true);
    }
    expect([...new Set(TOUR_STEPS.map((s) => s.route))].sort()).toEqual(["/", "/settings", "/setup", null].sort());
  });

  it("is shown on a first launch and remembered on this computer, off by default", () => {
    expect(defaultDesktopSettings().tour_done).toBe(false);
    expect(parseDesktopSettings({ tour_done: true }).settings.tour_done).toBe(true);
    expect(parseDesktopSettings({ tour_done: "true" }).settings.tour_done).toBe(false);
    expect(tour).toContain("if (alive && body.settings.tour_done !== true) setActive(true);");
    expect(tour).toContain('apiPost("/api/desktop/settings", { tour_done: true })');
    expect(tour).toContain('apiPost("/api/desktop/settings", { tour_done: false })');
    // What the page remembers does not survive a launch (its address changes every time).
    expect(tour).not.toMatch(/localStorage|sessionStorage/);
  });

  it("never blocks the app: no dialog, no stolen focus, nothing it closes", () => {
    expect(tour).not.toMatch(/Dialog|aria-modal/);
    expect(tour).toContain("onOpenAutoFocus={(e) => e.preventDefault()}");
    expect(tour).toContain("onInteractOutside={(e) => e.preventDefault()}");
    // Away from its control it waits small in the sidebar, never over the page's own buttons.
    expect(tour).toContain('className="pointer-events-none fixed bottom-4 left-3 z-50 w-48"');
    expect(tour).toContain("Skip the tour");
    expect(app).toContain("replay the tour");
    // Arriving at a step never pulls a person out of the profile wizard.
    expect(tour).toContain('if (route !== null && !pathname.current.startsWith("/onboarding")) navigate(route);');
  });

  it("observes what Dispatch may do and never changes it: the only thing it writes is that it was seen", () => {
    const writes = [...tour.matchAll(/apiPost\(([^)]*)\)/g)].map((m) => m[1]);
    expect(writes).toEqual(['"/api/desktop/settings", { tour_done: true }', '"/api/desktop/settings", { tour_done: false }']);
    expect(tour).not.toMatch(/live_mode|share_status|_ENABLED: /);
  });

  it("exists only in the desktop app, and the profile is built inside it", () => {
    expect(app).toContain("if (!DESKTOP) return <ConsoleShell />;");
    expect(app.indexOf("if (!DESKTOP) return <ConsoleShell />;")).toBeLessThan(app.indexOf("<TourProvider>"));
    expect(app).toContain("<ProfileWizardPage />");
    // Finishing the profile comes back to Setup, which copies it to the device.
    expect(app).toContain('<Navigate to="/setup" replace state={{ profileSaved: true }} />');
    expect(read("frontend/src/public/onboarding/OnboardingPage.tsx")).toContain("DESKTOP ? <DesktopAccountsStep");
  });

  it("drops the previous person's client and token before anything else, and never puts them back", () => {
    const session = read("frontend/src/lib/desktopSession.tsx");
    const effect = session.slice(session.indexOf("const userId = status?.signed_in"), session.indexOf("const setStatus = useCallback"));
    // First thing on any change of who is signed in, and again when the effect is torn down.
    expect(effect.indexOf("setHostSession(null);")).toBeLessThan(effect.indexOf("if (!bridge || !userId) return;"));
    expect(effect.split("setHostSession(null);")).toHaveLength(3);
    expect(effect.split("forgetToken();")).toHaveLength(3);
    // A reply that arrives for the previous person installs nothing.
    expect(effect.indexOf("if (!alive) return;")).toBeLessThan(effect.indexOf("setHostSession({ client:"));
    expect(effect.indexOf("if (!alive) return;")).toBeGreaterThan(effect.indexOf("await bridge.cloud.config();"));
    // A token asked for before the change is not kept after it.
    expect(session).toContain('if (asked !== generation) throw new Error("The signed-in account changed. Try again.");');
    expect(session.indexOf("if (asked !== generation)")).toBeLessThan(session.indexOf("cached = { access_token: body.access_token"));
  });

  it("leaves the web app's own sign-in in charge when no desktop session is set", () => {
    const client = read("frontend/src/lib/supabaseClient.ts");
    const data = read("frontend/src/public/data.ts");
    expect(client).toMatch(/export function dataClient\(\)[^{]*\{\s*return host\?\.client \?\? /);
    expect(data).toMatch(/const fromHost = hostUserId\(\);\s*if \(fromHost\) return fromHost;\s*const \{ data \} = await client\(\)\.auth\.getSession\(\);/);
  });

  it("gives the window a short-lived token and stores it nowhere", () => {
    const session = read("frontend/src/lib/desktopSession.tsx");
    expect(session).toContain("/api/desktop/session/token");
    expect(session).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    expect(session).not.toContain("refresh_token");
  });

  it("lets a person with a code in hand type it without another email being sent", () => {
    const at = setup.indexOf("I already have a code");
    expect(at).toBeGreaterThan(0);
    const button = setup.slice(setup.lastIndexOf("<Button", at), at);
    expect(button).toContain('onClick={() => setStage("code")}');
    expect(button).toContain('type="button"');
  });
});

describe("the name an upload is stored under (UNIT_CONFIRMED)", () => {
  it("is a key storage accepts, whatever the file was called", () => {
    expect(storageObjectName("Zoë O'Connor – CV (final) #2.pdf")).toBe("Zoe_O_Connor_CV_final_2.pdf");
    expect(storageObjectName("My Resume #2.pdf")).toBe("My_Resume_2.pdf");
    expect(storageObjectName("Nguyễn-Văn_An.résumé.PDF")).toBe("Nguyen-Van_An.resume.pdf");
    for (const name of ["履歴書.pdf", ".pdf", "", "###.pdf", "résumé", "a/b\\c?.pdf", "x".repeat(400) + ".pdf"]) {
      const key = storageObjectName(name);
      expect(key, name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.pdf$/);
    }
    expect(storageObjectName("履歴書.pdf")).toBe("document.pdf");
  });

  it("leaves an ordinary name as it was", () => {
    expect(storageObjectName("Maya_Okafor_Resume.pdf")).toBe("Maya_Okafor_Resume.pdf");
    expect(storageObjectName("Aisha-Rahman-CV.pdf")).toBe("Aisha-Rahman-CV.pdf");
  });

  it("is what the upload uses for the key, while the row keeps the name as written", () => {
    const data = read("frontend/src/public/data.ts");
    expect(data).toContain("const path = `${uid}/${input.kind}/${variant}/${storageObjectName(input.file.name)}`;");
    expect(data).not.toContain("${variant}/${input.file.name}");
    expect(data).toContain("filename: input.file.name,");
  });
});

describe("the live onboarding run (UNIT_CONFIRMED for its shape)", () => {
  const run = read("scripts/desktop-onboarding-e2e.ts");
  const smoke = read("scripts/desktop-smoke.ts");

  it("is six invented people: three ordinary, three chosen to break things", () => {
    expect(PROFILES).toHaveLength(6);
    expect(PROFILES.filter((p) => p.kind === "normal")).toHaveLength(3);
    expect(PROFILES.filter((p) => p.kind === "edge")).toHaveLength(3);
    expect(new Set(PROFILES.map((p) => p.slug)).size).toBe(6);
    for (const p of PROFILES) {
      expect(p.about.trim().length, p.slug).toBeGreaterThanOrEqual(80);
      expect(p.about.length, p.slug).toBeLessThanOrEqual(8000);
      expect(p.documents.resumes.length, p.slug).toBeGreaterThan(0);
      // Nobody here can receive mail: every address is at a reserved domain.
      if (p.identity.contactEmail) expect(p.identity.contactEmail, p.slug).toMatch(/@example\.(com|org|net|co\.uk)$/);
    }
    // The least the wizard accepts, exactly.
    expect(PROFILES.find((p) => p.slug === "min")?.about.length).toBe(80);
    expect(PROFILES.some((p) => p.interrupted)).toBe(true);
    expect(PROFILES.some((p) => p.selfId?.withdrawBeforeFinishing)).toBe(true);
    expect(PROFILES.some((p) => /[^\x00-\x7f]/.test(p.documents.resumes[0]?.filename ?? ""))).toBe(true);
  });

  it("keeps sign-in on, and never asks the mail service to send", () => {
    for (const script of [run, smoke]) {
      // The call that sends a code by mail. A test address would bounce it.
      expect(script).not.toContain("signInWithOtp");
      expect(script).not.toMatch(/inviteUserByEmail|resetPasswordForEmail/);
    }
    // The code comes from the admin API and is typed into the app's own field.
    expect(run).toContain('auth.admin.generateLink({ type: "magiclink", email })');
    expect(run).toContain('page.getByRole("button", { name: "I already have a code" }).click()');
    expect(run).toContain('page.locator("#setup-code").fill(');
  });

  it("leaves the sign-ins to the person in the attended run, and starts nothing", () => {
    const live = read("scripts/desktop-tour-live.ts");
    // It never opens, types into, or reads a page of the windows that hold a person's own accounts:
    // only the addresses of their tabs.
    expect(live).not.toMatch(/contexts\(\)|\.pages\(\)|newPage\(/);
    expect(live).toContain("/json/list");
    // Permissions are the person's unless they said otherwise on the command line, and only these two.
    expect(live).toContain('const TICK = process.argv.includes("--tick-permissions");');
    expect([...live.matchAll(/#desktop-flag-([A-Z_]+)/g)].map((m) => m[1]).sort()).toEqual(["FORM_FILL_ENABLED", "NAVIGATION_ENABLED"]);
    expect(live).not.toMatch(/SUBMIT_ENABLED|AUTOMATION_ENABLED|live_mode: true/);
    // It reads the Start card and never presses it.
    expect(live).not.toMatch(/supervisor\/start|name: "Start"/);
    expect(live).not.toContain("signInWithOtp");
    expect(live).toContain("removeUser(userId)");
  });

  it("removes every account it made, whatever happened", () => {
    const body = run.slice(run.indexOf("async function runOne("));
    const cleanup = body.slice(body.indexOf("} finally {"));
    expect(cleanup).toContain("removeUser(userId)");
    expect(cleanup).toContain("removeDataDir(dataDir)");
    expect(run).toContain("auth.admin.deleteUser(userId)");
    expect(smoke).toContain("deleteUser");
  });

  it("judges what landed with the engine's own loaders, not its own idea of the shape", () => {
    expect(run).toContain('import { parsePublicProfile } from "../src/candidate/publicProfile.js";');
    expect(run).toContain('import { parseScreenerBank } from "../src/candidate/screeners.js";');
  });
});
