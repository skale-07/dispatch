import { describe, expect, it } from "vitest";
import {
  BULLET_MAX_SENTENCES,
  BULLET_MAX_TOOLS,
  BULLET_MAX_WORDS,
  bulletsOf,
  readabilityViolations,
  toolsNamedIn,
} from "../../src/contacts/emailGenerate.js";
import { personaSchema, type Persona } from "../../src/candidate/personas.js";

/**
 * Outreach v4 readability rules (2026-09-18).
 *
 * A product manager at OpenGov replied to a v3 email: "it seemed like
 * technical buzzword soup … demonstrating that you understand people,
 * their problems, and how to solve them with the right model and tech is
 * going to stand out more than a list of the technologies you've used."
 * The live bullet he was reacting to is REAL_V3_BULLET below — seven
 * tools, 42 words, no reader. v3 had asked for exactly that.
 *
 * These pin the mechanical half of the fix, which is the only half a
 * machine can judge: bullet length, sentence count, and how many of the
 * persona's OWN tool names one bullet may carry. Whether a bullet leads
 * with a person and ends on an outcome stays with the prompt and a human.
 * UNIT_CONFIRMED.
 */

const persona: Persona = personaSchema.parse({
  persona_id: "test",
  headline: "Rising sophomore at Johns Hopkins",
  education: { school: "Johns Hopkins University", class_year: 2029, majors: ["Applied Mathematics & Statistics"] },
  projects: [
    {
      name: "Summer Atlantic Capital / SAC Nexus Anomaly Detection System",
      summary: "ML core of a security and compliance anomaly-detection system",
      tools: ["Python", "FastAPI", "RNNs", "Transformers", "RAG", "LLMs", "CI"],
      relevance_tags: ["ml_systems"],
    },
    {
      name: "tSearch",
      summary: "Talent discovery engine",
      tools: ["TypeScript", "Neo4j", "GitHub API", "Express", "Vite", "LLMs"],
      relevance_tags: ["graph_search"],
    },
  ],
});

/** Verbatim from the email that drew the critique (2026-09-18). */
const REAL_V3_BULLET =
  "For Summer Atlantic Capital / SAC Nexus Anomaly Detection System, I built the ML core of a security and compliance anomaly-detection system, shipped as a versioned FastAPI microservice in Python with event ingestion, temporal modeling (RNNs/Transformers), and alert ranking.";

/** The same real project, written for a human. */
const V4_BULLET =
  "At Summer Atlantic Capital I built the system that flags suspicious activity for the compliance team, and ranks what it finds so the reviewer starts with what matters.";

const body = (...bullets: string[]): string =>
  ["Hi Jordan,", "", "Three things I've built:", ...bullets.map((b) => `- ${b}`), "", "Best,"].join("\n");

describe("outreach v4 readability (UNIT_CONFIRMED)", () => {
  it("rejects the exact bullet that drew the critique", () => {
    const violations = readabilityViolations(body(REAL_V3_BULLET), persona);
    // Tool density is the headline failure: four of the persona's own tools.
    expect(violations.join(" ")).toMatch(/names 4 technologies/);
    // The message has to be actionable, not just a refusal.
    expect(violations.join(" ")).toContain("at most");
    // Rejection is what matters, and tool density alone carries it.
    expect(violations.length).toBeGreaterThan(0);
  });

  it("keeps the hard ceiling ABOVE the prompt's target, on live evidence", () => {
    // This cap used to equal the prompt's own "under 30 words" target. The
    // two coinciding meant any imprecision cost the whole email: live
    // 2026-09-23, 10 of 15 generations were rejected and EVERY violation
    // was a bullet at 31 or 32 words, so two thirds of the night's referral
    // emails were discarded for being one word over the target. The prompt
    // still asks for under 30 (examples at 22-27); this is the ceiling that
    // actually throws an email away, and it leaves a tolerance band.
    expect(BULLET_MAX_WORDS).toBeGreaterThan(30);
    // v3's bullets ran 36-41 words of prose — still refused.
    const words = (n: number): string => Array.from({ length: n }, () => "word").join(" ");
    expect(readabilityViolations(body(words(36)), persona)).toHaveLength(1);
    // A 31-word bullet, the case that was being thrown away, now passes.
    expect(readabilityViolations(body(words(31)), persona)).toEqual([]);
  });

  it("accepts the same project written for a human", () => {
    expect(readabilityViolations(body(V4_BULLET), persona)).toEqual([]);
  });

  it("counts only the persona's own tool names, on word boundaries", () => {
    expect(toolsNamedIn(REAL_V3_BULLET, persona).sort()).toEqual(
      ["FastAPI", "Python", "RNNs", "Transformers"].sort(),
    );
    expect(toolsNamedIn(V4_BULLET, persona)).toEqual([]);
    // "CI" must not fire inside "efficient"/"decision", nor "RAG" in "storage".
    expect(toolsNamedIn("an efficient decision about storage", persona)).toEqual([]);
    // A tool that IS the point is still allowed — one is fine.
    expect(toolsNamedIn("a phone app built in TypeScript", persona)).toEqual(["TypeScript"]);
  });

  it("allows up to the caps and rejects one past each", () => {
    const words = (n: number): string => Array.from({ length: n }, () => "word").join(" ");
    expect(readabilityViolations(body(words(BULLET_MAX_WORDS)), persona)).toEqual([]);
    expect(readabilityViolations(body(words(BULLET_MAX_WORDS + 1)), persona)).toHaveLength(1);
  });

  it("does not charge the writer for the project name it is required to include", () => {
    // Live 2026-09-18: the first v4 generation was rejected at 36 and 38
    // words for tight prose, because the mandatory project name is eight
    // words by itself. Counting it pushed the model toward dropping the
    // name — a worse email and a different violation.
    const name = "Summer Atlantic Capital / SAC Nexus Anomaly Detection System";
    // "At" + "I" are the writer's, so the prose budget is the cap minus 2.
    const prose = (n: number): string => Array.from({ length: n }, () => "word").join(" ");
    expect(readabilityViolations(body(`At ${name} I ${prose(BULLET_MAX_WORDS - 2)}`), persona)).toEqual([]);
    // Without the exemption this same bullet would count the nine-word name
    // and fail; the writer's own words are still capped.
    expect(readabilityViolations(body(`At ${name} I ${prose(BULLET_MAX_WORDS - 1)}`), persona)).toHaveLength(1);

    const sentences = (n: number): string => Array.from({ length: n }, () => "It shipped.").join(" ");
    expect(readabilityViolations(body(sentences(BULLET_MAX_SENTENCES)), persona)).toEqual([]);
    expect(readabilityViolations(body(sentences(BULLET_MAX_SENTENCES + 1)), persona)).toHaveLength(1);

    expect(readabilityViolations(body("Built with Python and FastAPI for the compliance team."), persona)).toEqual([]);
    expect(
      readabilityViolations(body("Built with Python, FastAPI and Transformers for the compliance team."), persona),
    ).toHaveLength(1);
    expect(BULLET_MAX_TOOLS).toBe(2);
  });

  it("does not mistake an abbreviation or a decimal for a sentence end", () => {
    expect(
      readabilityViolations(body("I built it for Acme Robotics Inc. and the review team now sees ranked alerts."), persona),
    ).toEqual([]);
    expect(readabilityViolations(body("It cut review time by 1.5 hours a day for the team."), persona)).toEqual([]);
  });

  it("requires bullets and caps them at three", () => {
    expect(readabilityViolations("Hi Jordan,\n\nno bullets here\n\nBest,", persona)).toEqual([
      "body has no bullets — the template's three bullets are missing",
    ]);
    expect(readabilityViolations(body("one", "two", "three"), persona)).toEqual([]);
    expect(readabilityViolations(body("one", "two", "three", "four"), persona)).toContain(
      "body has 4 bullets — the template allows at most 3",
    );
  });

  it("reads bullets written with any marker, and ignores the prose around them", () => {
    expect(bulletsOf("- a\n* b\n• c\nnot a bullet")).toEqual(["a", "b", "c"]);
    expect(bulletsOf("  -   padded  \n")).toEqual(["padded"]);
    expect(bulletsOf("no bullets at all")).toEqual([]);
  });
});
