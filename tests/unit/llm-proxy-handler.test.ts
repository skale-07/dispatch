import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createProxyHandler,
  type AdmitRequest,
  type ProxyDeps,
  type ProxyLogEntry,
  type ProxyRequest,
  type UsageRow,
} from "../../src/cloud/llmProxy/handler.js";
import {
  eventToProxyRequest,
  loadProxyConfig,
  parseAdmitResult,
  parseEnvFile,
  proxyResponseToResult,
} from "../../src/cloud/llmProxy/lambdaAdapter.js";
import type { UpstreamRequestBody } from "../../src/cloud/llmProxyPolicy.js";
import { supabaseIssuer, verifyJwt, type Jwk } from "../../src/cloud/supabaseJwt.js";

/**
 * The LLM proxy handler with every dep faked: no network, no provider
 * key, no Supabase. Tokens are signed with a throwaway ES256 keypair
 * generated per run and verified by the real verifyJwt — the same JWS
 * shape Supabase Auth issues. The origin secret is random per run.
 */

const SUPABASE_URL = "https://testref.supabase.co";
const ISSUER = supabaseIssuer(SUPABASE_URL);
const USER_ID = "11111111-2222-3333-4444-555555555555";
const APPLICATION_ID = "0b3e671c-4efb-4475-8a50-66c182a340a0";
const NOW = 1_800_000_000_000; // fixed clock (ms)
const ORIGIN_SECRET = randomBytes(24).toString("hex");

/** Unique strings that must never reach a log line. */
const PROMPT_MARKER = "PROMPT-MARKER-c41d9e";
const RESPONSE_MARKER = "RESPONSE-MARKER-5b7a20";

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

function keypair(kid: string): { jwk: Jwk; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as Jwk;
  return { jwk: { ...jwk, kid, alg: "ES256", use: "sig" }, privateKey };
}

function sign(privateKey: KeyObject, claims: Record<string, unknown>): string {
  const h = b64url(JSON.stringify({ alg: "ES256", kid: "kid-1", typ: "JWT" }));
  const p = b64url(JSON.stringify(claims));
  const signer = createSign("sha256");
  signer.update(`${h}.${p}`);
  const sig = signer.sign({ key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64url(sig)}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: "authenticated",
    sub: USER_ID,
    role: "authenticated",
    iat: NOW / 1000 - 60,
    exp: NOW / 1000 + 3600,
    ...overrides,
  };
}

const KEY = keypair("kid-1");
const FORGER = keypair("kid-1");
const GOOD_TOKEN = sign(KEY.privateKey, claims());

/** Odd spacing on purpose: a re-serialised body would not be byte-identical. */
const UPSTREAM_BODY =
  `{"id":"msg_01",  "type":"message","role":"assistant","model":"claude-sonnet-5",` +
  `"content":[{"type":"text","text":"{\\"pick\\": 2, \\"why\\": \\"${RESPONSE_MARKER}\\"}"}],\n` +
  `"stop_reason":"end_turn","usage":{"input_tokens":120,"output_tokens":30,` +
  `"cache_read_input_tokens":4000,"cache_creation_input_tokens":500}}`;

function clientBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-5",
    max_tokens: 4096,
    system: [
      { type: "text", text: `You pick one option. ${PROMPT_MARKER}` },
      { type: "text", text: `answer bank ${PROMPT_MARKER}`, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: `which option? ${PROMPT_MARKER}` },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        ],
      },
    ],
    output_config: { effort: "low" },
    ...overrides,
  };
}

type Harness = {
  handle: (req: ProxyRequest) => Promise<{ status: number; headers: Record<string, string>; body: string }>;
  logs: ProxyLogEntry[];
  usage: UsageRow[];
  admits: AdmitRequest[];
  upstream: UpstreamRequestBody[];
};

function harness(overrides: Partial<ProxyDeps> = {}): Harness {
  const logs: ProxyLogEntry[] = [];
  const usage: UsageRow[] = [];
  const admits: AdmitRequest[] = [];
  const upstream: UpstreamRequestBody[] = [];
  let clock = NOW;
  const deps: ProxyDeps = {
    verifyToken: async (bearer) => {
      try {
        const verified = verifyJwt(bearer, [KEY.jwk], {
          issuer: ISSUER,
          audience: "authenticated",
          now: () => NOW,
        });
        return { userId: verified.sub };
      } catch {
        return null;
      }
    },
    admit: async (request) => {
      admits.push(request);
      return { allow: true, remaining: 4 };
    },
    recordUsage: async (row) => {
      usage.push(row);
    },
    callUpstream: async (body) => {
      upstream.push(body);
      return {
        status: 200,
        headers: { "content-type": "application/json", "request-id": "req_abc" },
        body: UPSTREAM_BODY,
      };
    },
    originVerifySecret: ORIGIN_SECRET,
    blockedClientVersions: ["0.0.9"],
    now: () => {
      clock += 7;
      return clock;
    },
    log: (entry) => {
      logs.push(entry);
    },
    ...overrides,
  };
  return { handle: createProxyHandler(deps), logs, usage, admits, upstream };
}

function request(
  options: {
    method?: string;
    path?: string;
    body?: string;
    headers?: Record<string, string | undefined>;
  } = {},
): ProxyRequest {
  const merged: Record<string, string | undefined> = {
    "content-type": "application/json",
    "x-origin-verify": ORIGIN_SECRET,
    authorization: `Bearer ${GOOD_TOKEN}`,
    "x-dispatch-surface": "screener_option_select",
    "x-dispatch-application-id": APPLICATION_ID,
    "x-dispatch-client-version": "0.1.0",
    ...(options.headers ?? {}),
  };
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(merged)) {
    if (value !== undefined) headers[name] = value;
  }
  return {
    method: options.method ?? "POST",
    path: options.path ?? "/v1/messages",
    headers,
    body: options.body ?? JSON.stringify(clientBody()),
  };
}

function only<T>(items: T[]): T {
  expect(items).toHaveLength(1);
  return items[0] as T;
}

function envelope(body: string): { type: string; error: Record<string, unknown> } {
  return JSON.parse(body) as { type: string; error: Record<string, unknown> };
}

describe("LLM proxy handler: the gates (UNIT_CONFIRMED)", () => {
  it("serves one route: anything else is 404, another method 405", async () => {
    const h = harness();
    expect((await h.handle(request({ path: "/v1/models" }))).status).toBe(404);
    expect((await h.handle(request({ path: "/" }))).status).toBe(404);
    const get = await h.handle(request({ method: "GET" }));
    expect(get.status).toBe(405);
    expect(get.headers["allow"]).toBe("POST");
    expect(h.upstream).toHaveLength(0);
    expect(h.logs).toHaveLength(3);
  });

  it("refuses a missing or wrong origin header with 403, before looking at the token", async () => {
    let verifications = 0;
    const h = harness({
      verifyToken: async () => {
        verifications += 1;
        return { userId: USER_ID };
      },
    });
    const missing = await h.handle(request({ headers: { "x-origin-verify": undefined } }));
    expect(missing.status).toBe(403);
    expect(envelope(missing.body)).toEqual({
      type: "error",
      error: { type: "permission_error", message: "forbidden" },
    });
    const wrong = await h.handle(request({ headers: { "x-origin-verify": `${ORIGIN_SECRET}x` } }));
    expect(wrong.status).toBe(403);
    const prefix = await h.handle(request({ headers: { "x-origin-verify": ORIGIN_SECRET.slice(0, -1) } }));
    expect(prefix.status).toBe(403);
    expect(verifications).toBe(0);
    expect(h.upstream).toHaveLength(0);
  });

  it("an unconfigured origin secret refuses everyone (fail-closed)", async () => {
    const h = harness({ originVerifySecret: "" });
    expect((await h.handle(request({ headers: { "x-origin-verify": "" } }))).status).toBe(403);
    expect((await h.handle(request())).status).toBe(403);
  });

  it("answers 401 without a bearer token", async () => {
    const h = harness();
    const res = await h.handle(request({ headers: { authorization: undefined } }));
    expect(res.status).toBe(401);
    expect(envelope(res.body).error["type"]).toBe("authentication_error");
    expect((await h.handle(request({ headers: { authorization: "Basic abc" } }))).status).toBe(401);
    expect(h.admits).toHaveLength(0);
    expect(h.upstream).toHaveLength(0);
  });

  it("answers 401 for a forged, expired or malformed token", async () => {
    const h = harness();
    const forged = sign(FORGER.privateKey, claims());
    const expired = sign(KEY.privateKey, claims({ exp: NOW / 1000 - 600 }));
    const wrongAudience = sign(KEY.privateKey, claims({ aud: "anon" }));
    for (const token of [forged, expired, wrongAudience, "not-a-jwt"]) {
      const res = await h.handle(request({ headers: { authorization: `Bearer ${token}` } }));
      expect(res.status).toBe(401);
      expect(envelope(res.body).error["type"]).toBe("authentication_error");
    }
    expect(h.admits).toHaveLength(0);
    expect(h.upstream).toHaveLength(0);
    for (const entry of h.logs) expect(entry.user).toBeNull();
  });

  it("a verifier outage is 503, never a pass", async () => {
    const h = harness({
      verifyToken: async () => {
        throw new Error("JWKS fetch failed: HTTP 500");
      },
    });
    const res = await h.handle(request());
    expect(res.status).toBe(503);
    expect(h.upstream).toHaveLength(0);
    expect(only(h.logs).refusal).toBe("auth_unavailable");
  });

  it("refuses a body with tools, an oversized body and a non-JSON body with 422", async () => {
    const h = harness();
    const tools = await h.handle(
      request({ body: JSON.stringify(clientBody({ tools: [{ name: "t", input_schema: { type: "object" } }] })) }),
    );
    expect(tools.status).toBe(422);
    expect(envelope(tools.body).error["type"]).toBe("invalid_request_error");
    expect(String(envelope(tools.body).error["message"])).toContain("tools");

    const big = await h.handle(
      request({ body: JSON.stringify(clientBody({ system: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] })) }),
    );
    expect(big.status).toBe(422);

    const broken = await h.handle(request({ body: `{"system": "${PROMPT_MARKER}` }));
    expect(broken.status).toBe(422);
    expect(broken.body).not.toContain(PROMPT_MARKER);

    expect(h.admits).toHaveLength(0);
    expect(h.upstream).toHaveLength(0);
  });

  it("refuses an unknown or missing surface with 422", async () => {
    const h = harness();
    for (const surface of ["chat", "ESSAY", "", undefined]) {
      const res = await h.handle(request({ headers: { "x-dispatch-surface": surface } }));
      expect(res.status).toBe(422);
      expect(envelope(res.body).error["type"]).toBe("invalid_request_error");
    }
    expect(h.admits).toHaveLength(0);
    expect(h.upstream).toHaveLength(0);
  });

  it("refuses a blocked client version with 426", async () => {
    const h = harness();
    const res = await h.handle(request({ headers: { "x-dispatch-client-version": "0.0.9" } }));
    expect(res.status).toBe(426);
    expect(h.admits).toHaveLength(0);
    expect((await h.handle(request({ headers: { "x-dispatch-client-version": undefined } }))).status).toBe(200);
  });

  it("answers a quota refusal with 402, the Anthropic envelope and remaining 0", async () => {
    const h = harness({
      admit: async () => ({ allow: false, reason: "quota_exhausted", remaining: 0 }),
    });
    const res = await h.handle(request());
    expect(res.status).toBe(402);
    expect(envelope(res.body)).toEqual({
      type: "error",
      error: {
        type: "quota_exhausted",
        message: "application quota exhausted",
        reason: "quota_exhausted",
        remaining: 0,
      },
    });
    expect(res.headers["x-dispatch-remaining"]).toBe("0");
    expect(h.upstream).toHaveLength(0);
    expect(h.usage).toHaveLength(0);
    const entry = only(h.logs);
    expect(entry.refusal).toBe("quota_exhausted");
    expect(entry.status).toBe(402);
  });

  it("maps the window caps to 429 and an admission outage to 503", async () => {
    const capped = harness({
      admit: async () => ({ allow: false, reason: "daily_calls", remaining: 3 }),
    });
    const res = await capped.handle(request());
    expect(res.status).toBe(429);
    expect(envelope(res.body).error).toMatchObject({ type: "rate_limit_error", reason: "daily_calls", remaining: 3 });

    const down = harness({
      admit: async () => {
        throw new Error("proxy_admit failed: HTTP 503");
      },
    });
    expect((await down.handle(request())).status).toBe(503);
    expect(down.upstream).toHaveLength(0);
  });
});

describe("LLM proxy handler: a served call (UNIT_CONFIRMED)", () => {
  it("passes the upstream body through byte-identical and routes the pick surface to haiku", async () => {
    const h = harness();
    const sent = clientBody();
    const res = await h.handle(request({ body: JSON.stringify(sent) }));

    expect(res.status).toBe(200);
    expect(res.body).toBe(UPSTREAM_BODY);
    // The client asked for opus; the surface routes down.
    expect(res.headers["x-dispatch-model"]).toBe("claude-haiku-4-5");
    expect(res.headers["x-dispatch-remaining"]).toBe("4");
    expect(res.headers["request-id"]).toBe("req_abc");

    const up = only(h.upstream);
    expect(up.model).toBe("claude-haiku-4-5");
    expect(up.max_tokens).toBe(4096);
    // Haiku refuses an effort setting, so the one the client sent is dropped rather than passed on.
    expect(sent["output_config"]).toEqual({ effort: "low" });
    expect("output_config" in up).toBe(false);
    expect(JSON.stringify(up.system)).toBe(JSON.stringify(sent["system"]));
    expect(JSON.stringify(up.messages)).toBe(JSON.stringify(sent["messages"]));

    expect(only(h.admits)).toEqual({
      userId: USER_ID,
      applicationId: APPLICATION_ID,
      surface: "screener_option_select",
    });
  });

  it("runs a free-text surface on Sonnet whatever was asked for, effort kept and output capped", async () => {
    // Every surface is routed (operator, 2026-10-03): asking for another model changes nothing.
    for (const asked of ["claude-haiku-4-5", "claude-opus-5"]) {
      const each = harness();
      const answered = await each.handle(
        request({
          headers: { "x-dispatch-surface": "essay", "x-dispatch-application-id": undefined },
          body: JSON.stringify(clientBody({ model: asked, max_tokens: 20_000 })),
        }),
      );
      expect(answered.status, asked).toBe(200);
      expect(answered.headers["x-dispatch-model"], asked).toBe("claude-sonnet-5");
      expect(only(each.upstream).model, asked).toBe("claude-sonnet-5");
    }
    const h = harness();
    const res = await h.handle(
      request({
        headers: { "x-dispatch-surface": "essay", "x-dispatch-application-id": undefined },
        body: JSON.stringify(clientBody({ model: "claude-haiku-4-5", max_tokens: 20_000 })),
      }),
    );
    expect(res.status).toBe(200);
    const up = only(h.upstream);
    // Sonnet accepts effort, so it is not dropped (it was, for Haiku).
    expect("output_config" in up).toBe(true);
    expect(up.max_tokens).toBe(8192);
    expect(only(h.admits).applicationId).toBeNull();
  });

  it("records usage with the upstream token counts and a positive cost", async () => {
    const h = harness();
    await h.handle(request());
    const row = only(h.usage);
    expect(row).toMatchObject({
      userId: USER_ID,
      applicationId: APPLICATION_ID,
      surface: "screener_option_select",
      model: "claude-haiku-4-5",
      inputTokens: 120,
      outputTokens: 30,
      cacheReadInputTokens: 4000,
      cacheCreationInputTokens: 500,
    });
    // haiku: 120×1 + 30×5 + 4000×0.1 + 500×1.25 = 120 + 150 + 400 + 625
    expect(row.estimatedMicroUsd).toBe(1295);
    expect(row.estimatedMicroUsd).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(row.at))).toBe(false);
  });

  it("still returns 200 when recordUsage throws, and logs the failure", async () => {
    const h = harness({
      recordUsage: async () => {
        throw new Error("proxy_record_usage failed: HTTP 500");
      },
    });
    const res = await h.handle(request());
    expect(res.status).toBe(200);
    expect(res.body).toBe(UPSTREAM_BODY);
    const entry = only(h.logs);
    expect(entry.status).toBe(200);
    expect(entry.refusal).toBeNull();
    expect(entry.note).toMatch(/recordUsage: proxy_record_usage failed/);
  });

  it("a throwing log sink does not fail the call either", async () => {
    const h = harness({
      log: () => {
        throw new Error("log sink down");
      },
    });
    expect((await h.handle(request())).status).toBe(200);
  });

  it("turns upstream 529, 429 and 5xx into 503 with retry-after passed through", async () => {
    for (const status of [529, 429, 500]) {
      const h = harness({
        callUpstream: async () => ({
          status,
          headers: { "retry-after": "12" },
          body: `{"type":"error","error":{"type":"overloaded_error","message":"${RESPONSE_MARKER}"}}`,
        }),
      });
      const res = await h.handle(request());
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBe("12");
      expect(envelope(res.body).error["type"]).toBe("overloaded_error");
      expect(res.body).not.toContain(RESPONSE_MARKER);
      expect(h.usage).toHaveLength(0);
      expect(only(h.logs).upstream_status).toBe(status);
    }
  });

  it("an upstream that throws, or rejects the proxy's own key, is 503 — never the user's 401", async () => {
    const thrown = harness({
      callUpstream: async () => {
        throw new Error("fetch failed");
      },
    });
    expect((await thrown.handle(request())).status).toBe(503);
    expect(only(thrown.logs).refusal).toBe("upstream_unavailable");

    const rejected = harness({
      callUpstream: async () => ({ status: 401, headers: {}, body: '{"type":"error"}' }),
    });
    expect((await rejected.handle(request())).status).toBe(503);
    expect(rejected.usage).toHaveLength(0);
  });

  it("hands the upstream call an abort signal", async () => {
    let seen: AbortSignal | null = null;
    const h = harness({
      callUpstream: async (_body, signal) => {
        seen = signal;
        return { status: 200, headers: {}, body: UPSTREAM_BODY };
      },
    });
    await h.handle(request());
    expect(seen).not.toBeNull();
    expect((seen as unknown as AbortSignal).aborted).toBe(false);
  });
});

describe("LLM proxy handler: the log (UNIT_CONFIRMED)", () => {
  it("writes one entry per call with a hashed user id and the counts", async () => {
    const h = harness();
    await h.handle(request());
    const entry = only(h.logs);
    expect(entry).toMatchObject({
      user: createHash("sha256").update(USER_ID, "utf8").digest("hex"),
      surface: "screener_option_select",
      application_id: APPLICATION_ID,
      model_requested: "claude-opus-5",
      model_used: "claude-haiku-4-5",
      input_tokens: 120,
      output_tokens: 30,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 500,
      estimated_micro_usd: 1295,
      status: 200,
      refusal: null,
      upstream_status: 200,
    });
    expect(entry.ms).toBeGreaterThan(0);
    expect(JSON.stringify(entry)).not.toContain(USER_ID);
  });

  it("never contains the prompt, the system blocks or the response text", async () => {
    const scenarios: Array<[Partial<ProxyDeps>, ProxyRequest]> = [
      [{}, request()],
      [{}, request({ headers: { "x-dispatch-surface": "navigation" } })],
      [{}, request({ body: JSON.stringify(clientBody({ tools: [{ name: PROMPT_MARKER }] })) })],
      [{}, request({ body: JSON.stringify(clientBody({ [PROMPT_MARKER]: PROMPT_MARKER })) })],
      [{}, request({ body: JSON.stringify(clientBody({ model: `${PROMPT_MARKER} x` })) })],
      [{}, request({ body: `{"system": [{"type":"text","text":"${PROMPT_MARKER}` })],
      [{}, request({ headers: { "x-dispatch-surface": "unknown" } })],
      [{}, request({ headers: { authorization: undefined } })],
      [{ admit: async () => ({ allow: false, reason: "quota_exhausted", remaining: 0 }) }, request()],
      [
        {
          callUpstream: async () => ({
            status: 400,
            headers: {},
            body: `{"type":"error","error":{"type":"invalid_request_error","message":"${RESPONSE_MARKER}"}}`,
          }),
        },
        request(),
      ],
      [
        {
          recordUsage: async () => {
            throw new Error("meter down");
          },
        },
        request(),
      ],
    ];
    let entries = 0;
    for (const [overrides, req] of scenarios) {
      expect(req.body).toContain(PROMPT_MARKER);
      const h = harness(overrides);
      await h.handle(req);
      expect(h.logs).toHaveLength(1);
      for (const entry of h.logs) {
        entries += 1;
        const line = JSON.stringify(entry);
        expect(line).not.toContain(PROMPT_MARKER);
        expect(line).not.toContain(RESPONSE_MARKER);
        expect(line).not.toContain(GOOD_TOKEN);
        expect(line).not.toContain(ORIGIN_SECRET);
      }
    }
    expect(entries).toBe(scenarios.length);
  });
});

describe("Lambda adapter mapping (UNIT_CONFIRMED)", () => {
  it("maps a Function URL event to a ProxyRequest and back", () => {
    const req = eventToProxyRequest({
      version: "2.0",
      rawPath: "/v1/messages",
      rawQueryString: "",
      headers: { "X-Dispatch-Surface": "essay", authorization: "Bearer t", skipped: undefined },
      requestContext: { http: { method: "POST", path: "/v1/messages" } },
      body: Buffer.from('{"a":1}', "utf8").toString("base64"),
      isBase64Encoded: true,
    });
    expect(req).toEqual({
      method: "POST",
      path: "/v1/messages",
      headers: { "x-dispatch-surface": "essay", authorization: "Bearer t" },
      body: '{"a":1}',
    });
    expect(eventToProxyRequest({})).toEqual({ method: "", path: "", headers: {}, body: "" });
    expect(proxyResponseToResult({ status: 402, headers: { a: "b" }, body: "x" })).toEqual({
      statusCode: 402,
      headers: { a: "b" },
      body: "x",
      isBase64Encoded: false,
    });
  });

  it("parses env-file text and refuses an incomplete config by key name", () => {
    const upstreamKey = randomBytes(12).toString("hex");
    const serviceKey = randomBytes(12).toString("hex");
    const parsed = parseEnvFile(
      [
        "# proxy settings",
        "",
        `ANTHROPIC_API_KEY=${upstreamKey}`,
        `export SUPABASE_SERVICE_ROLE_KEY="${serviceKey}"`,
        "SUPABASE_URL = https://testref.supabase.co/",
        `ORIGIN_VERIFY_SECRET='${ORIGIN_SECRET}'`,
        "PROXY_BLOCKED_CLIENT_VERSIONS=0.0.9, 0.1.0-beta.1",
        "not a setting",
      ].join("\r\n"),
    );
    expect(Object.keys(parsed).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "ORIGIN_VERIFY_SECRET",
      "PROXY_BLOCKED_CLIENT_VERSIONS",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_URL",
    ]);
    expect(loadProxyConfig(parsed)).toEqual({
      upstream: "anthropic",
      anthropicApiKey: upstreamKey,
      openaiApiKey: "",
      openaiChooseModel: "gpt-5-mini",
      openaiWriteModel: "gpt-5-mini",
      supabaseUrl: SUPABASE_URL,
      supabaseServiceRoleKey: serviceKey,
      originVerifySecret: ORIGIN_SECRET,
      blockedClientVersions: ["0.0.9", "0.1.0-beta.1"],
    });

    const { SUPABASE_SERVICE_ROLE_KEY: _gone, ...incomplete } = parsed;
    let message = "";
    try {
      loadProxyConfig({ ...incomplete, ORIGIN_VERIFY_SECRET: "  " });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/SUPABASE_SERVICE_ROLE_KEY, ORIGIN_VERIFY_SECRET/);
    expect(message).not.toContain(upstreamKey);
  });

  it("reads a proxy_admit answer strictly: an unrecognised decision is an outage", () => {
    expect(parseAdmitResult({ allow: true, remaining: 3 })).toEqual({ allow: true, remaining: 3 });
    expect(parseAdmitResult([{ allow: false, reason: "daily_spend", remaining: 2 }])).toEqual({
      allow: false,
      reason: "daily_spend",
      remaining: 2,
    });
    expect(parseAdmitResult({ allow: true })).toEqual({ allow: true, remaining: 0 });
    expect(() => parseAdmitResult({ allow: false, reason: "because" })).toThrow(/unrecognised/);
    expect(() => parseAdmitResult({ allow: "true", remaining: 3 })).toThrow(/unrecognised/);
    expect(() => parseAdmitResult(null)).toThrow(/no row/);
    expect(() => parseAdmitResult([])).toThrow(/no row/);
  });
});
