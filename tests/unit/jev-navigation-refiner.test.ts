import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JEV_DEFAULT_URL, JevClient } from "../../src/jev/client.js";
import {
  applyRefinement,
  buildNavigationQuestions,
  MAX_CHOICE_OPTIONS,
  rankingFrom,
  refineNavigationObservation,
  shadowAgreement,
  type RefinableObservation,
} from "../../src/jev/navigationRefiner.js";

/**
 * claude → jev → refined context → claude (operator, 2026-10-03), scaffold.
 * UNIT_CONFIRMED with an injected transport; no Jev call has been made
 * live, so what Jev actually ranks is UNVERIFIED.
 *
 * Pinned: Jev is asked typed questions over what the page already has,
 * never for text or an action; apply- and sign-in-shaped controls are
 * never dropped; no ranking means the whole page is shown as before;
 * shadow mode changes nothing the model sees; every failure falls back
 * to the original observation and says why; the key goes in a header and
 * nowhere else; and the whole thing is off unless JEV_ENABLED, a key and
 * a mode say otherwise.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const control = (i: number, text: string, extra: Partial<RefinableObservation["controls"][number]> = {}) => ({
  id: `control-${i}`,
  frame: "frame-0",
  text,
  href: null,
  tag: "button",
  type: null,
  ...extra,
});

const page: RefinableObservation = {
  url: "https://careers.example.com/jobs/123",
  classification: { page_class: "posting" },
  frames: [
    { id: "frame-0", url: "https://careers.example.com/jobs/123", text: "Senior Engineer. ".repeat(400), page_class: "posting" },
    { id: "frame-1", url: "https://boards.example.com/embed/123", text: "Application for Senior Engineer. First name. Last name. ".repeat(60), page_class: "form" },
  ],
  controls: [
    control(0, "Home", { tag: "a", href: "/" }),
    control(1, "Careers", { tag: "a", href: "/careers" }),
    control(2, "Share"),
    control(3, "Accept cookies"),
    control(4, "Apply now", { tag: "a", href: "https://boards.example.com/embed/123#app" }),
    control(5, "Search jobs", { tag: "input", type: "submit" }),
    control(6, "See similar jobs", { tag: "a", href: "/jobs?similar=123" }),
    control(7, "Continue"),
    control(8, "Sign in", { tag: "a", href: "/login" }),
    ...Array.from({ length: 20 }, (_, i) => control(9 + i, `Footer link ${i}`, { tag: "a", href: `/footer/${i}` })),
  ],
};

function server(handler: (init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return handler(init ?? {});
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the questions Jev is asked (UNIT_CONFIRMED)", () => {
  it("are typed questions over the page's own controls and frames, never a request for text", () => {
    const { state, questions } = buildNavigationQuestions(page);
    expect(Object.keys(questions).sort()).toEqual(["form_here", "main_frame", "next_control"]);
    const next = questions["next_control"];
    expect(next?.type).toBe("choice");
    expect(Object.keys((next as { criteria: Record<string, string> }).criteria)).toEqual(page.controls.map((c) => c.id));
    expect((next as { criteria: Record<string, string> }).criteria["control-4"]).toContain("Apply now");
    expect(questions["main_frame"]?.type).toBe("choice");
    expect(questions["form_here"]?.type).toBe("noul");
    // the state is the page as found, cut to size: nothing of the applicant, nothing to write
    expect(JSON.stringify(state)).not.toMatch(/resume|about-me|answer bank|write|compose/i);
    for (const f of (state as { frames: Array<{ text: string }> }).frames) expect(f.text.length).toBeLessThanOrEqual(1500);
  });

  it("asks about at most the number of options Jev takes, and skips the frame question for one frame", () => {
    const many = { ...page, frames: [page.frames[0]!], controls: Array.from({ length: 300 }, (_, i) => control(i, `Link ${i}`)) };
    const { questions } = buildNavigationQuestions(many);
    expect(Object.keys((questions["next_control"] as { criteria: Record<string, string> }).criteria)).toHaveLength(MAX_CHOICE_OPTIONS);
    expect(questions["main_frame"]).toBeUndefined();
  });
});

describe("what the model is shown afterwards (UNIT_CONFIRMED)", () => {
  const answers = {
    next_control: {
      type: "choice" as const,
      choice: "control-4",
      confidence: 0.8,
      probabilities: Object.fromEntries(page.controls.map((c, i) => [c.id, c.id === "control-4" ? 0.6 : c.id === "control-7" ? 0.2 : 0.2 / (page.controls.length - 2) - i * 1e-6])),
    },
    main_frame: { type: "choice" as const, choice: "frame-1", confidence: 0.9 },
    form_here: { type: "noul" as const, noul: 0.15 },
  };

  it("keeps Jev's top controls plus every apply- or sign-in-shaped one, in page order, and cuts the other frames short", () => {
    const r = applyRefinement(page, answers, { keepControls: 4 });
    const ids = r.observation.controls.map((c) => c.id);
    expect(ids).toContain("control-4"); // ranked first
    expect(ids).toContain("control-7"); // ranked second
    expect(ids).toContain("control-8"); // "Sign in": never dropped, whatever the rank
    expect(ids.indexOf("control-4")).toBeLessThan(ids.indexOf("control-7")); // page order, not rank order
    expect(ids.length).toBeLessThanOrEqual(4 + 2);
    expect(ids).not.toContain("control-20");
    expect(r.observation.frames.find((f) => f.id === "frame-1")?.text.length).toBe(2500);
    expect(r.observation.frames.find((f) => f.id === "frame-0")?.text.length).toBe(300);
    expect(r.jev).toMatchObject({ main_frame: "frame-1", form_here_p: 0.15, dropped: page.controls.length - ids.length });
    expect(r.jev?.ranking[0]).toEqual({ id: "control-4", p: 0.6 });
    expect(r.note).toMatch(/kept \d+ of 29 controls/);
  });

  it("with no ranking the whole page is shown, exactly as before", () => {
    const r = applyRefinement(page, { form_here: { type: "noul", noul: 0.5 } });
    expect(r.observation.controls).toEqual(page.controls);
    expect(r.note).toMatch(/no ranking/);
  });

  it("ignores ids the page does not have, and falls back to the single choice when no probabilities came", () => {
    expect(rankingFrom({ type: "choice", choice: "control-4", confidence: 0.7, probabilities: { ghost: 0.9 } }, page.controls)).toEqual([{ id: "control-4", p: 0.7 }]);
    expect(rankingFrom({ type: "noul", noul: 0.5 }, page.controls)).toEqual([]);
  });

  it("measures where the model's choice sat in Jev's ranking", () => {
    const ranking = [
      { id: "control-4", p: 0.6 },
      { id: "control-7", p: 0.2 },
      { id: "control-0", p: 0.1 },
    ];
    expect(shadowAgreement(ranking, "control-4", 2)).toEqual({ rank: 1, in_kept: true });
    expect(shadowAgreement(ranking, "control-0", 2)).toEqual({ rank: 3, in_kept: false });
    expect(shadowAgreement(ranking, "control-99", 2)).toEqual({ rank: null, in_kept: false });
    expect(shadowAgreement(ranking, null)).toEqual({ rank: null, in_kept: false });
  });
});

describe("the client and the fallbacks (UNIT_CONFIRMED)", () => {
  const good = {
    model: "typesafe/jev",
    answers: {
      next_control: { type: "choice", choice: "control-4", confidence: 0.8, probabilities: { "control-4": 0.8, "control-7": 0.2 } },
      main_frame: { type: "choice", choice: "frame-1", confidence: 0.9 },
      form_here: { type: "noul", noul: 0.1 },
    },
    usage: { input_tokens: 1200, output_tokens: 20 },
  };

  it("sends one decisions request with the key in the header and nowhere else", async () => {
    const s = server(() => json(200, good));
    const calls: unknown[] = [];
    const client = new JevClient({ apiKey: "sk-test-key", fetchImpl: s.fetchImpl, onCall: (r) => calls.push(r) });
    const r = await refineNavigationObservation(client, page, { mode: "refine", keepControls: 3 });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]?.url).toBe(JEV_DEFAULT_URL);
    const headers = s.calls[0]?.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer sk-test-key");
    const body = JSON.parse(String(s.calls[0]?.init.body)) as { model: string; input: { questions: Record<string, unknown> } };
    expect(body.model).toBe("typesafe/jev");
    expect(Object.keys(body.input.questions).sort()).toEqual(["form_here", "main_frame", "next_control"]);
    expect(String(s.calls[0]?.init.body)).not.toContain("sk-test-key");
    expect(r.observation.controls.map((c) => c.id)).toEqual(["control-4", "control-7", "control-8"]);
    expect(calls).toEqual([{ ok: true, ms: expect.any(Number), input_tokens: 1200, questions: 3 }]);
  });

  it("shadow mode asks, records, and changes nothing the model sees", async () => {
    const s = server(() => json(200, good));
    const client = new JevClient({ apiKey: "k", fetchImpl: s.fetchImpl });
    const r = await refineNavigationObservation(client, page, { mode: "shadow" });
    expect(r.observation).toEqual(page);
    expect(r.jev?.ranking[0]).toEqual({ id: "control-4", p: 0.8 });
    expect(r.note).toMatch(/^jev shadow:/);
  });

  it("off, no client, a refusal, a bad shape, or a timeout all hand back the page as it was, with the reason", async () => {
    expect(await refineNavigationObservation(null, page, { mode: "refine" })).toEqual({ observation: page, note: "jev off" });
    const refused = new JevClient({ apiKey: "k", fetchImpl: server(() => json(429, { error: "slow down" })).fetchImpl });
    expect(await refineNavigationObservation(refused, page, { mode: "refine" })).toEqual({ observation: page, note: "jev not used: jev answered 429" });
    const odd = new JevClient({ apiKey: "k", fetchImpl: server(() => json(200, { nope: true })).fetchImpl });
    expect((await refineNavigationObservation(odd, page, { mode: "refine" })).note).toBe("jev not used: unexpected response shape");
    const slow = new JevClient({ apiKey: "k", timeoutMs: 50, fetchImpl: server(() => new Promise(() => undefined)).fetchImpl });
    const r = await refineNavigationObservation(slow, page, { mode: "refine" });
    expect(r.observation).toEqual(page);
    expect(r.note).toMatch(/no answer within 50 ms/);
    expect(() => new JevClient({ apiKey: "" })).toThrow(/needs an API key/);
  });

  it("refuses a state larger than the window rather than sending it", async () => {
    const s = server(() => json(200, good));
    const client = new JevClient({ apiKey: "k", fetchImpl: s.fetchImpl });
    const huge = { ...page, frames: Array.from({ length: 6 }, (_, i) => ({ id: `frame-${i}`, url: "u", text: "x".repeat(1500), page_class: "posting" })), controls: Array.from({ length: 255 }, (_, i) => control(i, "y".repeat(180), { href: "z".repeat(200) })) };
    const r = await refineNavigationObservation(client, huge, { mode: "refine" });
    expect(s.calls).toHaveLength(0);
    expect(r.note).toMatch(/state is \d+ characters/);
  });
});

describe("how it is switched on (UNIT_CONFIRMED)", () => {
  it("is a fail-closed flag with a key and a mode, off by default, and the desktop build cannot grant it yet", () => {
    const env = read("src/config/env.ts");
    expect(env).toContain("JEV_ENABLED: boolFromEnv.default(false),");
    expect(env).toContain('JEV_NAVIGATION_MODE: z.enum(["off", "shadow", "refine"]).default("off"),');
    expect(read("src/console/flagCeiling.ts")).toContain('"JEV_ENABLED",');
    expect(read("src/console/desktopEnv.ts")).toMatch(/JEV_ENABLED: "/);
    for (const rules of ["CLAUDE.md", ".cursor/rules/house-rules.mdc"]) expect(read(rules)).toContain("`JEV_ENABLED`");
    expect(read(".env.example")).toContain("# JEV_ENABLED=true");
    expect(read("docs/knowledge-graph/graph.json")).toContain('"JEV_ENABLED"');
  });

  it("the supervisor asks only when the flag, the key and the mode all say so, and records what Jev said", () => {
    const sup = read("src/navigation/applicationSupervisor.ts");
    expect(sup).toContain("jevNavigationClient()");
    expect(sup).toContain("refineNavigationObservation(");
    expect(sup).toContain("shadowAgreement(");
    const factory = read("src/jev/config.ts");
    expect(factory).toContain("if (!cfg.jevEnabled || !cfg.jevApiKey || cfg.jevNavigationMode === \"off\") return null;");
  });
});
