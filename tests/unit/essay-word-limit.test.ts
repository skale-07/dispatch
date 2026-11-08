import { describe, expect, it } from "vitest";
import { MIN_WORDS_BY_SHAPE, minWordsForQuestion, statedWordLimit, validateDraft } from "../../src/applications/essayDraft.js";

/**
 * Live Insulet Workday (VM lanes 2026-11-06): "(60 word limit)" and
 * "(30 word limit)" prompts drew 36- and 11-word answers that honoured the
 * limit and were rejected "too short" against the 40-word essay floor; two
 * required questions stayed empty and the page refused Next.
 */
describe("a stated word limit bounds the essay floor (UNIT_CONFIRMED)", () => {
  it("reads the limit the question states", () => {
    expect(statedWordLimit("What makes you a strong fit for the Insulet internship program? (60 word limit)")).toBe(60);
    expect(statedWordLimit("How did you hear about this internship opportunity? (30 word limit)")).toBe(30);
    expect(statedWordLimit("Tell us about a project (max 150 words)")).toBe(150);
    expect(statedWordLimit("Describe your experience in 50 words or less.")).toBe(50);
    expect(statedWordLimit("Why do you want to work here?")).toBeNull();
  });

  it("the floor is a third of the limit, never above the shape floor, never below 2", () => {
    expect(minWordsForQuestion("What makes you a strong fit for the Insulet internship program? (60 word limit)")).toBe(20);
    expect(minWordsForQuestion("How did you hear about this internship opportunity? (30 word limit)")).toBe(10);
    expect(minWordsForQuestion("Explain your interest (max 3 words)")).toBe(2);
    expect(minWordsForQuestion("Describe a project (max 900 words)")).toBe(MIN_WORDS_BY_SHAPE.essay);
    expect(minWordsForQuestion("Why do you want to work here?")).toBe(MIN_WORDS_BY_SHAPE.essay);
  });

  it("a 36-word answer to a 60-word-limit prompt now passes", () => {
    const draft = Array.from({ length: 36 }, (_, i) => `word${i}`).join(" ");
    const q = "What makes you a strong fit for the Insulet internship program? (60 word limit)";
    expect(validateDraft(draft, { minWords: minWordsForQuestion(q) }).ok).toBe(true);
    expect(validateDraft(draft).ok).toBe(false);
  });
});
