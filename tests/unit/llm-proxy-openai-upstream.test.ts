import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPENAI_MODEL,
  OPENAI_CHAT_COMPLETIONS_URL,
  OPENAI_DEFAULT_REASONING_EFFORT,
  OPENAI_MAX_COMPLETION_TOKENS,
  buildOpenAiUpstream,
  fromOpenAiError,
  fromOpenAiResponse,
  openAiModelForTier,
  openAiModelSupportsReasoningEffort,
  toOpenAiRequest,
} from "../../src/cloud/llmProxy/openaiUpstream.js";
import { createProxyHandler, type ProxyDeps } from "../../src/cloud/llmProxy/handler.js";
import { loadProxyConfig } from "../../src/cloud/llmProxy/lambdaAdapter.js";
import {
  OPENAI_MODEL_PRICES,
  estimateMicroUsd,
  priceForModel,
  type UpstreamRequestBody,
} from "../../src/cloud/llmProxyPolicy.js";

/**
 * The proxy's OpenAI upstream (operator, 2026-10-10: the proxy runs on the
 * OpenAI key, not the Anthropic one). The client still speaks the
 * Anthropic Messages shape; these tests pin the translation both ways,
 * the tier → model mapping, the metering, and the config switch.
 */

const IMAGE = "iVBORw0KGgo=";

function admitted(overrides: Partial<UpstreamRequestBody> = {}): UpstreamRequestBody {
  return {
    model: "claude-haiku-4-5",
    max_tokens: 4096,
    system: [
      { type: "text", text: "You choose. Answer with a JSON object.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "About the candidate.", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [{ role: "user", content: "Which option?" }],
    ...overrides,
  };
}

const COMPLETION = JSON.stringify({
  id: "chatcmpl-123",
  object: "chat.completion",
  model: "gpt-5-mini-2026-08-07",
  choices: [{ index: 0, message: { role: "assistant", content: '{"pick":"b"}' }, finish_reason: "stop" }],
  usage: {
    prompt_tokens: 1200,
    completion_tokens: 90,
    total_tokens: 1290,
    prompt_tokens_details: { cached_tokens: 1000 },
    completion_tokens_details: { reasoning_tokens: 60 },
  },
});

describe("OpenAI upstream: request translation", () => {
  it("folds the system blocks into one system message, keeps the user turn, bounds output, asks for JSON", () => {
    const out = toOpenAiRequest(admitted(), "gpt-5-mini");
    expect(out.model).toBe("gpt-5-mini");
    expect(out.messages).toEqual([
      { role: "system", content: "You choose. Answer with a JSON object.\n\nAbout the candidate." },
      { role: "user", content: "Which option?" },
    ]);
    expect(out.max_completion_tokens).toBe(OPENAI_MAX_COMPLETION_TOKENS);
    expect(out.response_format).toEqual({ type: "json_object" });
    // No cache markers, no Anthropic fields, leak through.
    expect(JSON.stringify(out)).not.toContain("cache_control");
    expect(JSON.stringify(out)).not.toContain("max_tokens\"");
  });

  it("carries the one image as a data URL and the text beside it", () => {
    const out = toOpenAiRequest(
      admitted({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What does the page show?" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE } },
            ],
          },
        ],
      }),
      "gpt-5-mini",
    );
    expect(out.messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "What does the page show?" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${IMAGE}` } },
      ],
    });
  });

  it("passes the client's effort to a reasoning model, defaults the choosing tier to low, and sends none to other families", () => {
    expect(toOpenAiRequest(admitted({ output_config: { effort: "high" } }), "gpt-5").reasoning_effort).toBe("high");
    expect(toOpenAiRequest(admitted(), "gpt-5-mini").reasoning_effort).toBe(OPENAI_DEFAULT_REASONING_EFFORT);
    expect("reasoning_effort" in toOpenAiRequest(admitted(), "gpt-4.1-mini")).toBe(false);
    expect(openAiModelSupportsReasoningEffort("o3-mini")).toBe(true);
    expect(openAiModelSupportsReasoningEffort("gpt-4o")).toBe(false);
  });

  it("maps the policy's two tiers to the configured models", () => {
    const models = { chooseModel: "gpt-5-nano", writeModel: "gpt-5" };
    expect(openAiModelForTier("claude-haiku-4-5", models)).toBe("gpt-5-nano");
    expect(openAiModelForTier("claude-sonnet-5", models)).toBe("gpt-5");
    expect(openAiModelForTier("claude-opus-5", models)).toBe("gpt-5");
    expect(DEFAULT_OPENAI_MODEL).toBe("gpt-5-mini");
  });
});

describe("OpenAI upstream: response translation", () => {
  it("answers an Anthropic-shaped message with the cached part taken out of input_tokens", () => {
    const body = JSON.parse(fromOpenAiResponse(COMPLETION, "gpt-5-mini") ?? "null") as Record<string, unknown>;
    expect(body).toMatchObject({
      id: "chatcmpl-123",
      type: "message",
      role: "assistant",
      model: "gpt-5-mini-2026-08-07",
      content: [{ type: "text", text: '{"pick":"b"}' }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: 200,
        output_tokens: 90,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 0,
        output_tokens_details: { thinking_tokens: 60 },
      },
    });
  });

  it("maps a cut-off answer to max_tokens and tolerates a bare completion", () => {
    const cut = JSON.stringify({
      choices: [{ message: { content: "{" }, finish_reason: "length" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    const body = JSON.parse(fromOpenAiResponse(cut, "gpt-5-mini") ?? "null") as Record<string, unknown>;
    expect(body["stop_reason"]).toBe("max_tokens");
    expect(body["model"]).toBe("gpt-5-mini");
    expect(body["usage"]).toEqual({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    expect(fromOpenAiResponse("not json", "gpt-5-mini")).toBeNull();
    expect(fromOpenAiResponse('{"error":{"message":"x"}}', "gpt-5-mini")).toBeNull();
  });

  it("turns an OpenAI error into the Anthropic envelope the client's SDK parses, message bounded", () => {
    const long = "x".repeat(500);
    const env = JSON.parse(
      fromOpenAiError(400, JSON.stringify({ error: { message: long, type: "invalid_request_error", code: null } })),
    ) as { type: string; error: { type: string; message: string } };
    expect(env.type).toBe("error");
    expect(env.error.type).toBe("invalid_request_error");
    expect(env.error.message).toHaveLength(300);
    expect(JSON.parse(fromOpenAiError(401, "nope")) ).toEqual({
      type: "error",
      error: { type: "authentication_error", message: "the model provider refused the request" },
    });
  });
});

describe("OpenAI upstream: the call and the meter", () => {
  function capture(reply: { status: number; body: string; headers?: Record<string, string> }) {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(reply.body, {
        status: reply.status,
        headers: { "content-type": "application/json", "x-request-id": "req_openai_1", ...(reply.headers ?? {}) },
      });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("posts to chat completions with the key, the tier's model, and reports the model that ran", async () => {
    const { calls, fetchImpl } = capture({ status: 200, body: COMPLETION });
    const call = buildOpenAiUpstream({ apiKey: "sk-test", chooseModel: "gpt-5-nano", writeModel: "gpt-5" }, fetchImpl);
    const res = await call(admitted({ model: "claude-sonnet-5" }), new AbortController().signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(OPENAI_CHAT_COMPLETIONS_URL);
    expect(calls[0]!.headers["authorization"]).toBe("Bearer sk-test");
    expect((calls[0]!.body as { model: string }).model).toBe("gpt-5");
    expect(res.status).toBe(200);
    expect(res.model).toBe("gpt-5");
    expect(res.headers["request-id"]).toBe("req_openai_1");
    expect((JSON.parse(res.body) as { usage: { input_tokens: number } }).usage.input_tokens).toBe(200);
  });

  it("relays a provider refusal as its status with an envelope body, and a non-completion 2xx as 502", async () => {
    const refused = capture({ status: 429, body: JSON.stringify({ error: { message: "slow down" } }), headers: { "retry-after": "3" } });
    const call = buildOpenAiUpstream({ apiKey: "k", chooseModel: "gpt-5-mini", writeModel: "gpt-5-mini" }, refused.fetchImpl);
    const res = await call(admitted(), new AbortController().signal);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("3");
    expect(JSON.parse(res.body)).toEqual({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });

    const odd = capture({ status: 200, body: '{"object":"list"}' });
    const res2 = await buildOpenAiUpstream({ apiKey: "k", chooseModel: "gpt-5-mini", writeModel: "gpt-5-mini" }, odd.fetchImpl)(
      admitted(),
      new AbortController().signal,
    );
    expect(res2.status).toBe(502);
  });

  it("prices the OpenAI model that ran, by exact id or dated alias, never at zero", () => {
    expect(OPENAI_MODEL_PRICES["gpt-5-mini"]).toEqual({ input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 });
    expect(priceForModel("gpt-5-mini-2026-08-07")).toEqual(OPENAI_MODEL_PRICES["gpt-5-mini"]);
    expect(priceForModel("gpt-5-nano-2026-08-07")).toEqual(OPENAI_MODEL_PRICES["gpt-5-nano"]);
    expect(priceForModel("gpt-5-2026-08-07")).toEqual(OPENAI_MODEL_PRICES["gpt-5"]);
    expect(priceForModel("claude-haiku-4-5").input).toBe(1);
    // something the tables never heard of is priced as the default tier, not free
    expect(priceForModel("mystery-model").input).toBe(3);
    // gpt-5-mini: 200 × 0.25 + 90 × 2 + 1000 × 0.025 = 50 + 180 + 25 = 255 micro-USD
    expect(
      estimateMicroUsd("gpt-5-mini-2026-08-07", {
        input_tokens: 200,
        output_tokens: 90,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 0,
      }),
    ).toBe(255);
  });

  it("through the handler: the meter and the x-dispatch-model header carry the model that ran", async () => {
    const usage: Array<{ model: string; estimatedMicroUsd: number }> = [];
    const logs: Array<{ model_used: string | null }> = [];
    const deps: ProxyDeps = {
      verifyToken: async () => ({ userId: "user-1" }),
      admit: async () => ({ allow: true, remaining: 3 }),
      recordUsage: async (row) => {
        usage.push({ model: row.model, estimatedMicroUsd: row.estimatedMicroUsd });
      },
      callUpstream: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: fromOpenAiResponse(COMPLETION, "gpt-5-mini") ?? "",
        model: "gpt-5-mini",
      }),
      originVerifySecret: "origin-secret-value-0123456789abcdef",
      blockedClientVersions: [],
      now: () => 1_700_000_000_000,
      log: (entry) => {
        logs.push({ model_used: entry.model_used });
      },
    };
    const handle = createProxyHandler(deps);
    const res = await handle({
      method: "POST",
      path: "/v1/messages",
      headers: {
        "x-origin-verify": "origin-secret-value-0123456789abcdef",
        authorization: "Bearer any",
        "x-dispatch-surface": "triage",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...admitted(), model: "claude-opus-5" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers["x-dispatch-model"]).toBe("gpt-5-mini");
    expect(usage).toEqual([{ model: "gpt-5-mini", estimatedMicroUsd: 255 }]);
    expect(logs[0]?.model_used).toBe("gpt-5-mini");
  });
});

describe("OpenAI upstream: config", () => {
  const base = {
    SUPABASE_URL: "https://testref.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    ORIGIN_VERIFY_SECRET: "origin-secret-value-0123456789abcdef",
  };

  it("UPSTREAM=openai needs the OpenAI key and not the Anthropic one; unset stays anthropic", () => {
    const cfg = loadProxyConfig({ ...base, UPSTREAM: "openai", OPENAI_API_KEY: "sk-x", OPENAI_MODEL_WRITE: "gpt-5" });
    expect(cfg.upstream).toBe("openai");
    expect(cfg.openaiChooseModel).toBe("gpt-5-mini");
    expect(cfg.openaiWriteModel).toBe("gpt-5");
    expect(cfg.anthropicApiKey).toBe("");

    expect(() => loadProxyConfig({ ...base, UPSTREAM: "openai" })).toThrow(/OPENAI_API_KEY/);
    expect(() => loadProxyConfig({ ...base, OPENAI_API_KEY: "sk-x" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => loadProxyConfig({ ...base, UPSTREAM: "bedrock", OPENAI_API_KEY: "sk-x" })).toThrow(/UPSTREAM/);
    expect(() => loadProxyConfig({ ...base, UPSTREAM: "openai", OPENAI_API_KEY: "sk-x", OPENAI_MODEL_CHOOSE: "bad model" })).toThrow(
      /OPENAI_MODEL_CHOOSE/,
    );
    expect(loadProxyConfig({ ...base, ANTHROPIC_API_KEY: "ant" }).upstream).toBe("anthropic");
  });
});
