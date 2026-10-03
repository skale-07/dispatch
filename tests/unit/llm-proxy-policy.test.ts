import { describe, expect, it } from "vitest";
import {
  ADMIT_REFUSAL_REASONS,
  ALLOWED_MODELS,
  APPLICATION_SPREAD_MULTIPLE,
  BANNED_REQUEST_FIELDS,
  DEFAULT_MODEL,
  MAX_CALLS_PER_APPLICATION,
  MAX_CALLS_PER_USER_PER_DAY,
  MAX_TOKENS_CEILING,
  MAX_USD_PER_USER_PER_DAY,
  MODEL_PRICES,
  PROXY_SURFACES,
  REFUSAL_STATUS,
  SURFACE_MODEL_MAP,
  admitDecision,
  errorEnvelope,
  estimateMicroUsd,
  modelSupportsEffort,
  prepareUpstreamBody,
  resolveModel,
  validateRequestShape,
  type AdmitInput,
  type ProxyRequestBody,
} from "../../src/cloud/llmProxyPolicy.js";

/**
 * The LLM proxy's policy module is pure, so every rule is pinned here
 * without a network, a key, or a clock.
 */

/** The request AnthropicLlmClient.generateJson builds (src/contacts/emailLlm.ts). */
function clientBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-5",
    max_tokens: 4096,
    system: [
      { type: "text", text: "You pick one option.\n\nRespond with ONLY the JSON object — no prose, no code fences." },
      { type: "text", text: "about-me block", cache_control: { type: "ephemeral" } },
      { type: "text", text: "answer bank block", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "the per-call question" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        ],
      },
    ],
    output_config: { effort: "low" },
    ...overrides,
  };
}

function admitted(body: unknown): ProxyRequestBody {
  const result = validateRequestShape(body);
  if (!result.ok) throw new Error(`expected the body to be admitted: ${result.reason}`);
  return result.body;
}

function refusal(body: unknown): string {
  const result = validateRequestShape(body);
  if (result.ok) throw new Error("expected the body to be refused");
  return result.reason;
}

describe("model routing (UNIT_CONFIRMED)", () => {
  it("lists the surfaces and models the plan names", () => {
    expect(PROXY_SURFACES).toEqual([
      "screener_option_select",
      "screener_llm_map",
      "anchor_adjudicate",
      "dup_adjudicate",
      "screener_predict",
      "essay",
      "navigation",
      "triage",
      "outreach",
      "link_chooser",
      "healer",
    ]);
    expect(ALLOWED_MODELS).toEqual(["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"]);
    expect(DEFAULT_MODEL).toBe("claude-sonnet-5");
    // Every surface, by name (operator, 2026-10-03): the map is total, and it is exactly this.
    expect(Object.keys(SURFACE_MODEL_MAP).sort()).toEqual([...PROXY_SURFACES].sort());
    expect(SURFACE_MODEL_MAP).toEqual({
      // the surfaces that choose, whose answers are checked before anything acts on them
      navigation: "claude-haiku-4-5",
      triage: "claude-haiku-4-5",
      screener_option_select: "claude-haiku-4-5",
      screener_llm_map: "claude-haiku-4-5",
      anchor_adjudicate: "claude-haiku-4-5",
      dup_adjudicate: "claude-haiku-4-5",
      link_chooser: "claude-haiku-4-5",
      // the surfaces that write in the candidate's name
      essay: "claude-sonnet-5",
      outreach: "claude-sonnet-5",
      screener_predict: "claude-sonnet-5",
      healer: "claude-sonnet-5",
    });
  });

  it("each surface runs on its own model, whatever the client asks for", () => {
    for (const surface of PROXY_SURFACES) {
      for (const asked of ["claude-opus-5", "claude-haiku-4-5", "claude-sonnet-5", "claude-opus-4-1", "gpt-5", undefined, 42]) {
        expect(resolveModel(surface, asked), `${surface} asked ${String(asked)}`).toBe(SURFACE_MODEL_MAP[surface]);
      }
    }
    // what is written in a person's name is never written by the smallest model because a client asked
    for (const surface of ["essay", "outreach", "screener_predict"] as const) {
      expect(resolveModel(surface, "claude-haiku-4-5")).toBe("claude-sonnet-5");
    }
  });

  it("no proxied call can be made dearer by asking: nothing resolves to Opus", () => {
    const resolved = PROXY_SURFACES.flatMap((s) => ALLOWED_MODELS.map((m) => resolveModel(s, m)));
    expect(resolved).not.toContain("claude-opus-5");
    // and what a call is charged at: Sonnet 40% under Opus, Haiku 80% under, on every kind of token
    for (const kind of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      expect(MODEL_PRICES["claude-sonnet-5"][kind] / MODEL_PRICES["claude-opus-5"][kind]).toBeCloseTo(0.6, 5);
      expect(MODEL_PRICES["claude-haiku-4-5"][kind] / MODEL_PRICES["claude-opus-5"][kind]).toBeCloseTo(0.2, 5);
    }
    // a surface routed to Haiku has its effort setting dropped rather than refused upstream
    expect(modelSupportsEffort("claude-haiku-4-5")).toBe(false);
    expect(modelSupportsEffort("claude-sonnet-5")).toBe(true);
  });

  it("knows which models accept effort", () => {
    expect(modelSupportsEffort("claude-opus-5")).toBe(true);
    expect(modelSupportsEffort("claude-sonnet-5")).toBe(true);
    expect(modelSupportsEffort("claude-haiku-4-5")).toBe(false);
  });
});

describe("validateRequestShape (UNIT_CONFIRMED)", () => {
  it("accepts the exact shape the desktop client builds, cache_control and one image included", () => {
    const body = clientBody();
    const out = admitted(body);
    // Validation only: the admitted body IS the input.
    expect(out).toBe(body);
  });

  it("accepts the image-less form, where the user turn is a plain string", () => {
    admitted(clientBody({ messages: [{ role: "user", content: "the per-call question" }] }));
    const { output_config: _dropped, ...withoutEffort } = clientBody();
    admitted(withoutEffort);
  });

  it("refuses each banned field by name", () => {
    const values: Record<(typeof BANNED_REQUEST_FIELDS)[number], unknown> = {
      tools: [{ name: "t", input_schema: { type: "object" } }],
      tool_choice: { type: "auto" },
      stream: true,
      mcp_servers: [],
      thinking: { type: "adaptive" },
      betas: ["x"],
      container: "c",
    };
    expect(Object.keys(values).sort()).toEqual([...BANNED_REQUEST_FIELDS].sort());
    for (const field of BANNED_REQUEST_FIELDS) {
      const reason = refusal(clientBody({ [field]: values[field] }));
      expect(reason).toContain(field);
    }
    // Present-but-falsy is still present.
    expect(refusal(clientBody({ stream: false }))).toContain("stream");
  });

  it("refuses any other top-level field: the relay is closed, not merely filtered", () => {
    expect(refusal(clientBody({ temperature: 0 }))).toContain("temperature");
    expect(refusal(clientBody({ metadata: { user_id: "u" } }))).toContain("metadata");
  });

  it("refuses two messages, an assistant role, and two images", () => {
    const turn = { role: "user", content: "again" };
    expect(refusal(clientBody({ messages: [turn, turn] }))).toMatch(/exactly one user turn/);
    expect(refusal(clientBody({ messages: [] }))).toMatch(/exactly one user turn/);
    expect(refusal(clientBody({ messages: [{ role: "assistant", content: "prefill" }] }))).toMatch(
      /user role/,
    );
    expect(
      refusal(clientBody({ messages: [turn, { role: "assistant", content: "prefill" }] })),
    ).toMatch(/user role/);
    const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "aGVsbG8=" } };
    expect(
      refusal(clientBody({ messages: [{ role: "user", content: [{ type: "text", text: "q" }, image, image] }] })),
    ).toMatch(/at most one image/);
  });

  it("refuses non-text system blocks, URL images, other block types and bad max_tokens", () => {
    expect(refusal(clientBody({ system: "a string system prompt" }))).toMatch(/system must be an array/);
    expect(refusal(clientBody({ system: [{ type: "image", source: {} }] }))).toMatch(/system\[0\]/);
    expect(
      refusal(clientBody({ system: [{ type: "text", text: "x", cache_control: { type: "persistent" } }] })),
    ).toMatch(/cache_control/);
    expect(
      refusal(
        clientBody({
          messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }],
        }),
      ),
    ).toMatch(/base64/);
    expect(
      refusal(clientBody({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t" }] }] })),
    ).toMatch(/text block/);
    for (const bad of [0, -1, 1.5, "4096", null]) {
      expect(refusal(clientBody({ max_tokens: bad }))).toMatch(/max_tokens/);
    }
    expect(refusal([])).toMatch(/JSON object/);
    expect(refusal(null)).toMatch(/JSON object/);
  });

  it("never echoes a value in a refusal reason", () => {
    const marker = "PROMPT-MARKER-7f3a";
    const reasons = [
      refusal(clientBody({ system: [{ type: "text", text: marker, extra: marker }] })),
      refusal(clientBody({ messages: [{ role: marker, content: marker }] })),
      refusal(clientBody({ model: `${marker} with spaces` })),
      refusal(clientBody({ output_config: { effort: `${marker} ` } })),
      refusal(clientBody({ [`${marker} key`]: marker })),
    ];
    for (const reason of reasons) expect(reason).not.toContain(marker);
  });
});

describe("prepareUpstreamBody (UNIT_CONFIRMED)", () => {
  it("passes system and messages through as the same references", () => {
    const body = admitted(clientBody());
    const before = JSON.stringify({ system: body.system, messages: body.messages });
    const out = prepareUpstreamBody(body, "claude-sonnet-5");
    expect(out).not.toBe(body);
    expect(out.system).toBe(body.system);
    expect(out.messages).toBe(body.messages);
    expect(JSON.stringify({ system: out.system, messages: out.messages })).toBe(before);
    expect(out.model).toBe("claude-sonnet-5");
    // The input is not mutated.
    expect(body.model).toBe("claude-opus-5");
    expect(Object.keys(out)).toEqual(Object.keys(body));
  });

  it("clamps max_tokens and leaves a smaller value alone", () => {
    expect(prepareUpstreamBody(admitted(clientBody({ max_tokens: 64000 })), "claude-opus-5").max_tokens).toBe(
      MAX_TOKENS_CEILING,
    );
    expect(MAX_TOKENS_CEILING).toBe(8192);
    expect(prepareUpstreamBody(admitted(clientBody()), "claude-opus-5").max_tokens).toBe(4096);
  });

  it("drops output_config for haiku and keeps it for sonnet", () => {
    const body = admitted(clientBody());
    const haiku = prepareUpstreamBody(body, "claude-haiku-4-5");
    expect("output_config" in haiku).toBe(false);
    const sonnet = prepareUpstreamBody(body, "claude-sonnet-5");
    expect(sonnet.output_config).toBe(body.output_config);
    expect(body.output_config).toEqual({ effort: "low" });
  });

  it("sets the model even when the client sent none", () => {
    const { model: _none, ...noModel } = clientBody();
    expect(prepareUpstreamBody(admitted(noModel), "claude-opus-5").model).toBe("claude-opus-5");
  });
});

describe("estimateMicroUsd (UNIT_CONFIRMED)", () => {
  it("carries the price table the plan was costed with (USD per million tokens)", () => {
    expect(MODEL_PRICES).toEqual({
      "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      "claude-sonnet-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    });
  });

  it("matches a hand-computed example", () => {
    // sonnet: 1000 in × 3 + 200 out × 15 + 10000 read × 0.3 + 2000 write × 3.75
    //       = 3000 + 3000 + 3000 + 7500 = 16500 micro-USD ($0.0165)
    expect(
      estimateMicroUsd("claude-sonnet-5", {
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_input_tokens: 10_000,
        cache_creation_input_tokens: 2000,
      }),
    ).toBe(16_500);
    // opus: 1 000 000 of each = 5 + 25 + 0.5 + 6.25 USD
    expect(
      estimateMicroUsd("claude-opus-5", {
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
      }),
    ).toBe(36_750_000);
  });

  it("stays exact on fractional prices, rounds up, and prices 1h writes at twice input", () => {
    // haiku: 30 cache reads × 0.1 = 3 micro-USD exactly (not 3.0000000000000004 → 4)
    const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    expect(estimateMicroUsd("claude-haiku-4-5", { ...zero, cache_read_input_tokens: 30 })).toBe(3);
    // 1 read × 0.1 = 0.1 micro-USD → 1
    expect(estimateMicroUsd("claude-haiku-4-5", { ...zero, cache_read_input_tokens: 1 })).toBe(1);
    expect(estimateMicroUsd("claude-haiku-4-5", zero)).toBe(0);
    // opus: 1000 writes, 400 of them 1h → 600 × 6.25 + 400 × 10 = 7750
    expect(
      estimateMicroUsd("claude-opus-5", {
        ...zero,
        cache_creation_input_tokens: 1000,
        cache_creation_1h_input_tokens: 400,
      }),
    ).toBe(7750);
  });
});

describe("admitDecision (UNIT_CONFIRMED)", () => {
  const ok: AdmitInput = {
    hasAccount: true,
    quotaTotal: 5,
    quotaRemaining: 3,
    distinctApplications: 2,
    applicationCalls: 10,
    userCallsToday: 100,
    userMicroUsdToday: 1_000_000,
    globalMicroUsdToday: 10_000_000,
    globalDailyUsdLimit: 25,
  };

  it("names the limits", () => {
    expect(MAX_CALLS_PER_APPLICATION).toBe(60);
    expect(MAX_CALLS_PER_USER_PER_DAY).toBe(600);
    expect(MAX_USD_PER_USER_PER_DAY).toBe(5);
    expect(APPLICATION_SPREAD_MULTIPLE).toBe(4);
  });

  it("admits a user inside every limit, reporting the quota left", () => {
    expect(admitDecision(ok)).toEqual({ allow: true, remaining: 3 });
    expect(admitDecision({ ...ok, globalDailyUsdLimit: null, globalMicroUsdToday: 9e12 })).toEqual({
      allow: true,
      remaining: 3,
    });
    // At the limit is still inside it for the spread rule (≤ 4 × quota).
    expect(admitDecision({ ...ok, distinctApplications: 20 }).allow).toBe(true);
    expect(admitDecision({ ...ok, applicationCalls: 59, userCallsToday: 599 }).allow).toBe(true);
  });

  it("refuses for every reason, in the plan's order", () => {
    // Everything wrong at once; each step repairs the rule that just fired.
    const steps: Array<[Partial<AdmitInput>, (typeof ADMIT_REFUSAL_REASONS)[number]]> = [
      [{}, "no_account"],
      [{ hasAccount: true }, "quota_exhausted"],
      [{ quotaRemaining: 1 }, "application_spread"],
      [{ distinctApplications: 20 }, "application_calls"],
      [{ applicationCalls: 59 }, "daily_calls"],
      [{ userCallsToday: 599 }, "daily_spend"],
      [{ userMicroUsdToday: 4_999_999 }, "global_spend"],
    ];
    let input: AdmitInput = {
      hasAccount: false,
      quotaTotal: 5,
      quotaRemaining: 0,
      distinctApplications: 21,
      applicationCalls: 60,
      userCallsToday: 600,
      userMicroUsdToday: 5_000_000,
      globalMicroUsdToday: 25_000_000,
      globalDailyUsdLimit: 25,
    };
    const seen: string[] = [];
    for (const [repair, expected] of steps) {
      input = { ...input, ...repair };
      const decision = admitDecision(input);
      expect(decision.allow).toBe(false);
      if (!decision.allow) seen.push(decision.reason);
      expect(seen[seen.length - 1]).toBe(expected);
    }
    expect(seen).toEqual([...ADMIT_REFUSAL_REASONS]);
    expect(admitDecision({ ...input, globalMicroUsdToday: 24_999_999 })).toEqual({
      allow: true,
      remaining: 1,
    });
  });

  it("reports remaining 0 when there is no account or no quota, and a zero ceiling stops everyone", () => {
    expect(admitDecision({ ...ok, hasAccount: false })).toEqual({
      allow: false,
      reason: "no_account",
      remaining: 0,
    });
    expect(admitDecision({ ...ok, quotaRemaining: 0 })).toEqual({
      allow: false,
      reason: "quota_exhausted",
      remaining: 0,
    });
    expect(admitDecision({ ...ok, quotaRemaining: -2 }).remaining).toBe(0);
    expect(admitDecision({ ...ok, globalDailyUsdLimit: 0, globalMicroUsdToday: 0 })).toEqual({
      allow: false,
      reason: "global_spend",
      remaining: 3,
    });
  });
});

describe("error envelope (UNIT_CONFIRMED)", () => {
  it("is the Anthropic envelope, with extras beside type and message", () => {
    expect(errorEnvelope("invalid_request_error", "tools is not supported by this proxy")).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "tools is not supported by this proxy" },
    });
    expect(errorEnvelope("quota_exhausted", "application quota exhausted", { remaining: 0 })).toEqual({
      type: "error",
      error: { type: "quota_exhausted", message: "application quota exhausted", remaining: 0 },
    });
    // An extra can add a field, never replace the two that define the error.
    expect(errorEnvelope("rate_limit_error", "slow down", { type: "x", message: "y" }).error).toEqual({
      type: "rate_limit_error",
      message: "slow down",
    });
  });

  it("maps every refusal reason to a status and an error type", () => {
    expect(Object.keys(REFUSAL_STATUS).sort()).toEqual([...ADMIT_REFUSAL_REASONS].sort());
    expect(REFUSAL_STATUS.no_account).toEqual({ status: 401, type: "authentication_error" });
    expect(REFUSAL_STATUS.quota_exhausted).toEqual({ status: 402, type: "quota_exhausted" });
    expect(REFUSAL_STATUS.global_spend.status).toBe(402);
    expect(REFUSAL_STATUS.daily_calls).toEqual({ status: 429, type: "rate_limit_error" });
    for (const { status } of Object.values(REFUSAL_STATUS)) {
      expect([401, 402, 429]).toContain(status);
    }
  });
});
