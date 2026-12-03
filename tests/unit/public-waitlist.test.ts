import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  joinWaitlist,
  normalizeWaitlistEmail,
  WAITLIST_FAILED,
  WAITLIST_UNAVAILABLE,
  waitlistEmailProblem,
} from "../../frontend/src/public/waitlist.js";
import {
  FACTS,
  HOURS_APPLYING,
  OPERATOR_SUPPLIED,
  SHARE_OF_SEMESTER,
  SOURCES,
  WEEKS_OF_WORK,
} from "../../frontend/src/public/waitlistFacts.js";

/**
 * What is on the web until the product opens: a waitlist, and nothing
 * else (operator, 2026-09-28). UNIT_CONFIRMED for the logic; the page and
 * the live table are proven by hand, recorded in the commit.
 *
 * Pinned: the page can add an address and do nothing else; its answer
 * does not reveal who is already on the list; nothing the service says
 * reaches the page; and a build that sets nothing is the waitlist, with
 * sign-in mounted only when a build asks for it by name.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const DEPS = { supabaseUrl: "https://project.example.test/", anonKey: "publishable" };

type Call = { url: string; method: string; headers: Headers; body: string };
function recorder(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers((init?.headers ?? {}) as Record<string, string>),
      body: String(init?.body ?? ""),
    });
    return answer();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const status = (code: number, body = ""): Response => new Response(code === 201 || code === 204 ? null : body, { status: code });

describe("the address", () => {
  it("is trimmed and lowercased before anything else looks at it", () => {
    expect(normalizeWaitlistEmail("  Maya.Okafor@Pitt.EDU \n")).toBe("maya.okafor@pitt.edu");
  });

  it("is refused in words when it could not be an email address", () => {
    expect(waitlistEmailProblem("")).toMatch(/Enter your email/);
    expect(waitlistEmailProblem("   ")).toMatch(/Enter your email/);
    for (const bad of ["maya", "maya@", "@pitt.edu", "maya@pitt", "maya okafor@pitt.edu", "maya@pitt .edu", "a@b@c.edu"]) {
      expect(waitlistEmailProblem(bad), bad).toMatch(/doesn't look like an email/);
    }
    expect(waitlistEmailProblem(`${"a".repeat(250)}@pitt.edu`)).toMatch(/too long/);
    for (const ok of ["maya@pitt.edu", " Maya@Pitt.edu ", "m.o+jobs@mail.pitt.edu", "x@y.co"]) {
      expect(waitlistEmailProblem(ok), ok).toBeNull();
    }
  });

  it("accepts what the table's own rule accepts, and refuses what it refuses", () => {
    const sql = read("supabase/migrations/20260901000100_invites_users_waitlist.sql");
    expect(sql).toContain("check (email ~* '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$')");
    const logic = read("frontend/src/public/waitlist.ts");
    expect(logic).toContain("const EMAIL_SHAPE = /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/;");
  });
});

describe("joining", () => {
  it("adds one row: a POST to the waitlist table with the normalized address and nothing else", async () => {
    const { calls, fetchImpl } = recorder(() => status(201));
    expect(await joinWaitlist("  Maya@Pitt.EDU ", "", { ...DEPS, fetchImpl })).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://project.example.test/rest/v1/waitlist");
    expect(call.method).toBe("POST");
    expect(JSON.parse(call.body)).toEqual({ email: "maya@pitt.edu" });
    expect(call.headers.get("apikey")).toBe("publishable");
    expect(call.headers.get("authorization")).toBe("Bearer publishable");
    // it does not ask for the row back: this page may not read the table
    expect(call.headers.get("prefer")).toBe("return=minimal");
  });

  it("answers the same whether the address was new or already on the list", async () => {
    const fresh = await joinWaitlist("maya@pitt.edu", "", { ...DEPS, fetchImpl: recorder(() => status(201)).fetchImpl });
    const again = await joinWaitlist(
      "maya@pitt.edu",
      "",
      { ...DEPS, fetchImpl: recorder(() => status(409, '{"code":"23505","message":"duplicate key value violates unique constraint"}')).fetchImpl },
    );
    expect(again).toEqual(fresh);
    expect(again).toEqual({ ok: true });
  });

  it("an address that could not be one is never sent", async () => {
    const { calls, fetchImpl } = recorder(() => status(201));
    const result = await joinWaitlist("maya@pitt", "", { ...DEPS, fetchImpl });
    expect(result).toMatchObject({ ok: false, kind: "invalid" });
    expect(calls).toEqual([]);
  });

  it("a script that fills the hidden field is told it worked, and nothing is sent", async () => {
    const { calls, fetchImpl } = recorder(() => status(201));
    expect(await joinWaitlist("bot@example.com", "Acme Inc", { ...DEPS, fetchImpl })).toEqual({ ok: true });
    expect(calls).toEqual([]);
    // but a bad address is still a bad address, whoever typed it
    expect(await joinWaitlist("nope", "Acme Inc", { ...DEPS, fetchImpl })).toMatchObject({ ok: false, kind: "invalid" });
  });

  it("a build without the service, or pointed at anything but https, sends nothing and says so", async () => {
    const { calls, fetchImpl } = recorder(() => status(201));
    for (const deps of [
      { supabaseUrl: undefined, anonKey: "k" },
      { supabaseUrl: "https://project.example.test", anonKey: undefined },
      { supabaseUrl: "", anonKey: "" },
      { supabaseUrl: "http://project.example.test", anonKey: "k" },
      { supabaseUrl: "project.example.test", anonKey: "k" },
    ]) {
      expect(await joinWaitlist("maya@pitt.edu", "", { ...deps, fetchImpl })).toEqual({
        ok: false,
        kind: "unavailable",
        message: WAITLIST_UNAVAILABLE,
      });
    }
    expect(calls).toEqual([]);
  });

  it("nothing the service says reaches the page: a failure is one fixed sentence", async () => {
    const leaky = '{"message":"new row violates row-level security policy for table \\"waitlist\\"","hint":"Zzmarker"}';
    for (const code of [401, 403, 404, 429, 500, 503]) {
      const result = await joinWaitlist("maya@pitt.edu", "", { ...DEPS, fetchImpl: recorder(() => status(code, leaky)).fetchImpl });
      expect(result, String(code)).toEqual({ ok: false, kind: "failed", message: WAITLIST_FAILED });
    }
    const offline = (async () => {
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND project.example.test");
    }) as unknown as typeof fetch;
    expect(await joinWaitlist("maya@pitt.edu", "", { ...DEPS, fetchImpl: offline })).toEqual({
      ok: false,
      kind: "failed",
      message: WAITLIST_FAILED,
    });
    // the table's own refusal of a shape this page let through
    const refused = await joinWaitlist("maya@pitt.edu", "", { ...DEPS, fetchImpl: recorder(() => status(400, leaky)).fetchImpl });
    expect(refused).toMatchObject({ ok: false, kind: "invalid" });
    expect(JSON.stringify(refused)).not.toMatch(/Zzmarker|row-level/);
  });

  it("the module can only add: one request, one verb, one table, and it reads no answer", () => {
    const logic = read("frontend/src/public/waitlist.ts");
    expect([...logic.matchAll(/method: "([A-Z]+)"/g)].map((m) => m[1])).toEqual(["POST"]);
    expect([...logic.matchAll(/\/rest\/v1\/\$\{([A-Z_]+)\}/g)].map((m) => m[1])).toEqual(["WAITLIST_TABLE"]);
    expect(logic).toContain('export const WAITLIST_TABLE = "waitlist";');
    expect(logic).not.toMatch(/\.json\(\)|\.text\(\)|localStorage|sessionStorage|document\.cookie|supabase-js|createClient/);
    expect(logic).not.toMatch(/^import /m);
  });
});

describe("what a build is", () => {
  const app = read("frontend/src/App.tsx");
  const config = read("frontend/src/lib/appConfig.ts");
  const page = read("frontend/src/public/WaitlistApp.tsx");

  it("a build that sets nothing is the waitlist; sign-in mounts only when asked for by name", () => {
    expect(config).toContain('!CONSOLE_ENABLED && import.meta.env.VITE_PUBLIC_APP_ENABLED === "true";');
    expect(app.trimEnd().endsWith("return <WaitlistApp />;\n}")).toBe(true);
    expect(app.indexOf("if (PublicApp) {")).toBeGreaterThan(app.indexOf("if (ConsoleApp) {"));
    // the other surfaces exist only behind their own flag, never imported outright
    expect(app).toMatch(/const ConsoleApp = CONSOLE_ENABLED\s+\? lazy\(\(\) => import\("\.\/ConsoleApp"\)/);
    expect(app).toMatch(/const PublicApp = PUBLIC_APP_ENABLED\s+\? lazy\(\(\) => import\("\.\/public\/PublicApp"\)/);
    expect([...app.matchAll(/^import .* from "(\.[^"]+)";$/gm)].map((m) => m[1]).sort()).toEqual([
      "./lib/appConfig",
      "./public/WaitlistApp",
    ]);
  });

  it("the waitlist page has no sign-in, no account and no way to either", () => {
    const imports = [...page.matchAll(/^import [^;]*? from "([^"]+)";$/gms)].map((m) => m[1] ?? "");
    for (const banned of ["AuthContext", "supabaseClient", "react-router", "./data", "SignupPage", "PublicApp", "dashboard", "onboarding"]) {
      expect(imports.filter((i) => i.includes(banned)), banned).toEqual([]);
    }
    // what the page says and links to, its own comments aside
    const shown = page.replace(/\{\/\*[\s\S]*?\*\/\}|\/\*\*[\s\S]*?\*\//g, "");
    expect(shown).not.toMatch(/\/signup|\/redeem|\/dashboard|\/onboarding|\/settings|sign[- ]in|sign[- ]up|log[- ]in|account|password/i);
    // every written link on it stays on it ...
    const hrefs = [...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^(\/|#[a-z]+)$/);
    // ... and the one link that leaves is the installer, taken from the release file, not typed here
    const computed = [...page.matchAll(/href=\{([^}]+)\}/g)].map((m) => m[1]);
    expect(computed).toEqual(["build.url"]);
    expect(page).toContain("const build = DESKTOP_RELEASE.windows;");
    expect(page).toContain('from "./desktopRelease";');
  });

  it("the form is usable without sight or a mouse, and the trap is hidden from both", () => {
    expect(page).toContain("<Label htmlFor={fieldId}>Your email</Label>");
    expect(page).toContain('type="email"');
    expect(page).toContain('autoComplete="email"');
    expect(page).toContain("aria-describedby={noteId}");
    expect(page).toContain('role="status" aria-live="polite"');
    const trap = page.slice(page.indexOf("{/* Not for people"), page.indexOf('{phase.name === "problem" ? ('));
    expect(trap).toContain('aria-hidden="true"');
    expect(trap).toContain("tabIndex={-1}");
    expect(trap).toContain('autoComplete="off"');
  });

  it("promises no date and quotes no number of people", () => {
    const copy = page.replace(/\{\/\*[\s\S]*?\*\/\}|\/\*\*[\s\S]*?\*\//g, "");
    expect(copy).not.toMatch(/\b(20\d\d|next week|next month|this (fall|spring|summer|winter)|days?\b.*\bleft)\b/i);
    expect(copy).not.toMatch(/\b\d[\d,]*\+?\s+(students|people|users|applicants|on the list)\b/i);
  });

  it("shows no figure that is not in the facts file, beside where it came from", () => {
    const copy = page.replace(/\{\/\*[\s\S]*?\*\/\}|\/\*\*[\s\S]*?\*\//g, "");
    // The figures themselves are never typed into the page: they are read from the one file.
    for (const literal of ["135", "175", "109", "152", "1 in 16", "2×", "43"]) {
      expect(copy, literal).not.toContain(literal);
    }
    expect(page).toContain('from "./waitlistFacts";');
    // Every fact says where it is from; the two the operator supplied are marked as that, by name,
    // so a new figure cannot arrive without a source and pass.
    const unsourced = Object.entries(FACTS)
      .filter(([, f]) => f.source === OPERATOR_SUPPLIED)
      .map(([key]) => key);
    expect(unsourced.sort()).toEqual(["business", "hours"]);
    for (const [key, fact] of Object.entries(FACTS)) {
      expect(fact.source.length, key).toBeGreaterThan(10);
      expect(fact.value.length, key).toBeGreaterThan(0);
    }
    // The published sources are printed, once each, and the marker is not one of them.
    expect(SOURCES).toHaveLength(3);
    expect(SOURCES).not.toContain(OPERATOR_SUPPLIED);
    expect(page).toContain("{SOURCES.map((s) => (");
    // What the headline number is in working time is arithmetic, not a claim.
    expect(HOURS_APPLYING).toBe(135);
    expect(WEEKS_OF_WORK).toBe(3);
    expect(SHARE_OF_SEMESTER).toBe(23);
  });

  it("says nothing about Dispatch's own numbers in the facts, and promises no date there either", () => {
    const facts = read("frontend/src/public/waitlistFacts.ts").replace(/\/\*\*[\s\S]*?\*\//g, "");
    expect(facts).not.toMatch(/next week|next month|this (fall|spring|summer|winter)|launch|waitlist of|on the list/i);
    expect(facts).not.toMatch(/Dispatch (users|students)|our users/i);
  });

  it("puts the two things Dispatch does at the centre, and does not claim it sends mail", () => {
    const copy = page.replace(/\{\/\*[\s\S]*?\*\/\}|\/\*\*[\s\S]*?\*\//g, "");
    expect(copy).toContain("01 · applies for you");
    expect(copy).toContain("02 · gets you the referral");
    expect(copy).toContain("saved as a draft in your own Gmail");
    expect(copy).toContain("Dispatch cannot");
    expect(copy).toContain("send mail.");
    // It drafts; the person sends.
    expect(copy).not.toMatch(/\b(sends|emails) (employers|recruiters|them) for you\b/i);
    // No promise of an outcome: Dispatch does the applying, not the hiring.
    expect(copy).not.toMatch(/guarantee|Dispatch (will )?(gets?|lands?) you (hired|the job|an offer|the role)/i);
  });

  it("the older helper that needed a signed-in client is gone, so there is one way onto the list", () => {
    expect(read("frontend/src/public/data.ts")).not.toMatch(/export async function joinWaitlist|WaitlistOutcome/);
  });
});
