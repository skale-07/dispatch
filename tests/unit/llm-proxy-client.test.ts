import { describe, expect, it } from "vitest";
import { buildAnthropicRequest } from "../../src/contacts/anthropicRequest.js";
import { withLlmContext } from "../../src/contacts/llmCallContext.js";
import {
  LlmProxyUnavailableError,
  LlmQuotaExhaustedError,
  PROXY_MAX_ATTEMPTS,
  ProxyLlmClient,
} from "../../src/contacts/proxyLlmClient.js";
import { validateRequestShape } from "../../src/cloud/llmProxyPolicy.js";
import type { SessionProvider } from "../../src/cloud/session.js";
import type { LlmGenerateInput } from "../../src/contacts/emailLlm.js";

/**
 * The model through the metering proxy (UNIT_CONFIRMED, no network). The
 * claims: the request is byte-for-byte the one the direct client sends; the
 * identity is the user's session, never a provider key; and a refusal is one
 * of two named errors — so a form parks with a reason instead of crashing.
 */
const BASE = "https://api.example.test";
const INPUT: LlmGenerateInput = {
  system: "Pick one option.",
  context: ["about me", "answer bank"],
  user: JSON.stringify({ question: "Are you authorized to work?", options: ["Yes", "No"] }),
  effort: "low",
};

type Call = { url: string; headers: Headers; body: unknown };

function okMessage(model: string): Record<string, unknown> {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: '{"choice":"Yes"}' }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function refusal(status: number, type: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return json(status, { type: "error", error: { type, message: "refused", ...extra } }, headers);
}

/** A scripted server: answers in order, records what it was sent. */
function server(answers: Array<() => Response>): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl = (async (input: unknown, init?: { headers?: unknown; body?: unknown }) => {
    calls.push({
      url: String(input),
      headers: new Headers((init?.headers ?? {}) as Record<string, string>),
      body: JSON.parse(String(init?.body ?? "null")) as unknown,
    });
    const next = answers[Math.min(i, answers.length - 1)];
    i += 1;
    if (!next) throw new Error("no scripted answer");
    return next();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function session(tokens: string[] = ["token-one-aaaaaaaaaaaaaaaa", "token-two-bbbbbbbbbbbbbbbb"]): SessionProvider & { refreshes: number } {
  let current = 0;
  return {
    refreshes: 0,
    async getAccessToken() {
      return tokens[Math.min(current, tokens.length - 1)] ?? "";
    },
    async refresh() {
      this.refreshes += 1;
      current += 1;
    },
  };
}

function client(fetchImpl: typeof fetch, s: SessionProvider, waits: number[] = []): ProxyLlmClient {
  return new ProxyLlmClient({
    baseUrl: `${BASE}/`,
    model: "claude-opus-5",
    surface: "screener_option_select",
    clientVersion: "0.1.0",
    session: s,
    fetchImpl,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
}

describe("what is sent", () => {
  it("is the request the direct client builds, identified by the session and named by surface", async () => {
    const { calls, fetchImpl } = server([() => json(200, okMessage("claude-sonnet-5"), { "x-dispatch-model": "claude-sonnet-5" })]);
    const out = await client(fetchImpl, session()).generateJson(INPUT);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/v1/messages`);
    expect(calls[0]?.body).toEqual(JSON.parse(JSON.stringify(buildAnthropicRequest(INPUT, "claude-opus-5"))));
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer token-one-aaaaaaaaaaaaaaaa");
    expect(calls[0]?.headers.get("x-dispatch-surface")).toBe("screener_option_select");
    expect(calls[0]?.headers.get("x-dispatch-client-version")).toBe("0.1.0");
    // no application in scope ⇒ no application header
    expect(calls[0]?.headers.get("x-dispatch-application-id")).toBeNull();
    // the only "key" that ever leaves is the SDK's placeholder
    expect(calls[0]?.headers.get("x-api-key")).toBe("proxy");

    // the model that RAN is what the artifact records, not what was asked for
    expect(out.model).toBe("claude-sonnet-5");
    expect(out.text).toBe('{"choice":"Yes"}');
    expect(out.usage?.cache_read_input_tokens).toBe(900);
  });

  it("carries the application the pipeline is working", async () => {
    const { calls, fetchImpl } = server([() => json(200, okMessage("claude-opus-5"))]);
    const c = client(fetchImpl, session());
    await withLlmContext({ applicationId: "0e5517ec-6e15-4fc6-98d4-c44a8eb18e73" }, () => c.generateJson(INPUT));
    expect(calls[0]?.headers.get("x-dispatch-application-id")).toBe("0e5517ec-6e15-4fc6-98d4-c44a8eb18e73");
  });

  it("the proxy's own shape check accepts it — plain, with a screenshot, and with a one-hour cache", () => {
    const wire = (input: LlmGenerateInput, ttl?: "5m" | "1h"): unknown =>
      JSON.parse(JSON.stringify(buildAnthropicRequest(input, "claude-opus-5", ttl)));
    for (const body of [
      wire(INPUT),
      wire({ ...INPUT, image: { base64: "aGVsbG8=", mediaType: "image/png" } }),
      wire(INPUT, "1h"),
      wire({ system: "No context at all.", user: "{}" }),
    ]) {
      const checked = validateRequestShape(body);
      expect(checked.ok, checked.ok ? "" : checked.reason).toBe(true);
    }
  });
});

describe("what a refusal becomes", () => {
  it("402 is the quota: named, never retried", async () => {
    const { calls, fetchImpl } = server([() => refusal(402, "quota_exhausted", { remaining: 0 })]);
    const waits: number[] = [];
    await expect(client(fetchImpl, session(), waits).generateJson(INPUT)).rejects.toBeInstanceOf(LlmQuotaExhaustedError);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("401 renews the session once and tries again with the new token", async () => {
    const { calls, fetchImpl } = server([
      () => refusal(401, "authentication_error"),
      () => json(200, okMessage("claude-opus-5")),
    ]);
    const s = session();
    const out = await client(fetchImpl, s).generateJson(INPUT);
    expect(out.text).toBe('{"choice":"Yes"}');
    expect(s.refreshes).toBe(1);
    expect(calls.map((c) => c.headers.get("authorization"))).toEqual([
      "Bearer token-one-aaaaaaaaaaaaaaaa",
      "Bearer token-two-bbbbbbbbbbbbbbbb",
    ]);
  });

  it("a second 401 is an outage, not a loop", async () => {
    const { calls, fetchImpl } = server([() => refusal(401, "authentication_error")]);
    const s = session();
    await expect(client(fetchImpl, s).generateJson(INPUT)).rejects.toBeInstanceOf(LlmProxyUnavailableError);
    expect(s.refreshes).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it("an overloaded provider is retried a bounded number of times, honouring retry-after", async () => {
    const { calls, fetchImpl } = server([() => refusal(503, "overloaded_error", {}, { "retry-after": "3" })]);
    const waits: number[] = [];
    const err = await client(fetchImpl, session(), waits)
      .generateJson(INPUT)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmProxyUnavailableError);
    expect((err as LlmProxyUnavailableError).status).toBe(503);
    expect(calls).toHaveLength(PROXY_MAX_ATTEMPTS);
    expect(waits).toEqual([3000, 3000]);
  });

  it("recovers when the provider comes back inside the budget", async () => {
    const { calls, fetchImpl } = server([
      () => refusal(529, "overloaded_error"),
      () => json(200, okMessage("claude-opus-5")),
    ]);
    const waits: number[] = [];
    const out = await client(fetchImpl, session(), waits).generateJson(INPUT);
    expect(out.text).toBe('{"choice":"Yes"}');
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it("429 with no retry-after is a daily ceiling: waiting cannot help, so it is not retried", async () => {
    const { calls, fetchImpl } = server([() => refusal(429, "rate_limit_error")]);
    const waits: number[] = [];
    await expect(client(fetchImpl, session(), waits).generateJson(INPUT)).rejects.toBeInstanceOf(LlmQuotaExhaustedError);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("no session ⇒ no request at all, and the reason is the session's", async () => {
    const { calls, fetchImpl } = server([() => json(200, okMessage("claude-opus-5"))]);
    const broken: SessionProvider = {
      async getAccessToken() {
        throw new Error("not signed in — open the desktop app and sign in");
      },
      async refresh() {},
    };
    const err = await client(fetchImpl, broken)
      .generateJson(INPUT)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmProxyUnavailableError);
    expect((err as Error).message).toMatch(/not signed in/);
    expect(calls).toHaveLength(0);
  });

  it("no error message ever carries the token", async () => {
    const { fetchImpl } = server([() => refusal(500, "api_error")]);
    const err = (await client(fetchImpl, session())
      .generateJson(INPUT)
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain("token-one");
    expect(err.message).not.toContain("token-two");
  });
});
