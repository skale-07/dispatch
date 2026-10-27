import { describe, expect, it } from "vitest";
import { lineCostUsd, modelFamily, parseLedgerLines, renderLedgerSummary, summarizeLlmLedger } from "../../src/contacts/llmLedgerSummary.js";

import type { LedgerLine } from "../../src/contacts/llmLedgerSummary.js";

const LINES: LedgerLine[] = [
  { ts: "2026-10-16T10:00:00.000Z", model: "claude-sonnet-4-5", proxy_surface: "navigation", application_id: "a1", usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 4000 } },
  { ts: "2026-10-16T11:00:00.000Z", model: "claude-sonnet-4-5", proxy_surface: "navigation", application_id: "a1", usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 4500 } },
  { ts: "2026-10-17T09:00:00.000Z", model: "claude-haiku-4-5", surface: "You choose screener options for a job application form", application_id: "a2", usage: { input_tokens: 2000, output_tokens: 20, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000 } } },
];

describe("LLM ledger summary (UNIT_CONFIRMED)", () => {
  it("parses torn lines away and prices by model family at list prices", () => {
    const parsed = parseLedgerLines(`${LINES.map((l) => JSON.stringify(l)).join("\n")}\n{not json\n`);
    expect(parsed).toHaveLength(3);
    expect(modelFamily("claude-haiku-4-5")).toBe("haiku");
    expect(modelFamily(undefined)).toBe("opus");
    // sonnet: 1000*3 + 100*15 + 4000*0.3 = 5700 / 1e6
    expect(lineCostUsd(LINES[0]!)).toBeCloseTo(0.0057, 6);
    // haiku with a 1h cache write: 2000*1 + 20*5 + (1000-1000)*1.25 + 1000*1*2 = 4100 / 1e6
    expect(lineCostUsd(LINES[2]!)).toBeCloseTo(0.0041, 6);
  });

  it("groups by surface and application and honours a time window", () => {
    const all = summarizeLlmLedger(LINES);
    expect(all.calls).toBe(3);
    expect(all.by_surface["navigation"]).toMatchObject({ calls: 2, input_tokens: 1500, cache_read_tokens: 8500, model: "sonnet" });
    expect(Object.keys(all.by_surface)).toContain("You choose screener options for a job application form".slice(0, 32));
    expect(all.by_application["a1"]!.calls).toBe(2);
    const day17 = summarizeLlmLedger(LINES, { since: "2026-10-17T00:00:00.000Z" });
    expect(day17.calls).toBe(1);
    expect(renderLedgerSummary(all)).toMatch(/^3 model calls, \$0\.01\d at list prices/);
  });
});
