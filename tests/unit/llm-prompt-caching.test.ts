import { describe, expect, it } from "vitest";
import { MAX_CACHE_BREAKPOINTS, buildCachedSystemBlocks } from "../../src/contacts/emailLlm.js";

/**
 * Prompt-caching placement at the one LLM boundary (operator directive
 * 2026-09-17: "start using prompt caching to save api costs").
 *
 * Caching is a prefix match rendered tools → system → messages. What this
 * pins: the surface's own system prompt always carries a breakpoint (for
 * the surfaces that pass no context it is the ONLY cacheable thing — the
 * ledger for 2026-09-16..18 shows failure triage, answer mapping and the
 * link chooser at 162k uncached input tokens and zero cache reads), the
 * per-call payload never appears here, and the request can never exceed
 * Anthropic's 4-breakpoint cap, which is a 400 not a degradation.
 * UNIT_CONFIRMED.
 */

const marks = (blocks: ReturnType<typeof buildCachedSystemBlocks>): boolean[] =>
  blocks.map((b) => b.cache_control !== undefined);

describe("buildCachedSystemBlocks (UNIT_CONFIRMED)", () => {
  it("caches the system prompt even when the caller passes no context", () => {
    for (const context of [undefined, []]) {
      const blocks = buildCachedSystemBlocks("You are the failure-triage layer.", context);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.cache_control).toEqual({ type: "ephemeral" });
      expect(blocks[0]!.text).toContain("You are the failure-triage layer.");
      // The JSON-only reinforcement rides inside the cached block, so it
      // costs nothing on a repeat call.
      expect(blocks[0]!.text).toMatch(/ONLY the JSON object/);
    }
  });

  it("marks the system prompt and every context block while under the cap", () => {
    expect(marks(buildCachedSystemBlocks("s", ["a"]))).toEqual([true, true]);
    expect(marks(buildCachedSystemBlocks("s", ["a", "b"]))).toEqual([true, true, true]);
    // 3 context blocks is today's maximum (essayAutofill with an approved context).
    expect(marks(buildCachedSystemBlocks("s", ["a", "b", "c"]))).toEqual([true, true, true, true]);
  });

  it("never exceeds the 4-breakpoint cap, keeping the LAST blocks marked", () => {
    for (const n of [4, 5, 9]) {
      const context = Array.from({ length: n }, (_, i) => `c${i}`);
      const blocks = buildCachedSystemBlocks("s", context);
      const m = marks(blocks);
      expect(m.filter(Boolean)).toHaveLength(MAX_CACHE_BREAKPOINTS);
      // The system prompt keeps its breakpoint...
      expect(m[0]).toBe(true);
      // ...and the marked context blocks are the trailing ones, because a
      // prefix hit is decided by the last breakpoint at or before a change.
      expect(m.slice(1)).toEqual(context.map((_, i) => i >= n - (MAX_CACHE_BREAKPOINTS - 1)));
      expect(m.at(-1)).toBe(true);
    }
  });

  it("keeps every context block in order and verbatim, and adds none of its own", () => {
    const context = ["first", "second", "third"];
    const blocks = buildCachedSystemBlocks("sys", context);
    expect(blocks.slice(1).map((b) => b.text)).toEqual(context);
    expect(blocks.every((b) => b.type === "text")).toBe(true);
  });

  it("the cap is Anthropic's documented maximum", () => {
    expect(MAX_CACHE_BREAKPOINTS).toBe(4);
  });
});
