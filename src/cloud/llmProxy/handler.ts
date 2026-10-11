import { createHash, timingSafeEqual } from "node:crypto";
import {
  ERROR_TYPE_BY_STATUS,
  REFUSAL_MESSAGE,
  REFUSAL_STATUS,
  errorEnvelope,
  estimateMicroUsd,
  isProxySurface,
  prepareUpstreamBody,
  resolveModel,
  validateRequestShape,
  type AdmitDecision,
  type AllowedModel,
  type ProxySurface,
  type ProxyUsage,
  type UpstreamRequestBody,
} from "../llmProxyPolicy.js";

/**
 * The LLM proxy request handler (plan valiant-orbiting-torvalds, Part
 * B-A): a plain `(ProxyRequest) => Promise<ProxyResponse>` so the same
 * code runs behind a Lambda Function URL (lambdaAdapter.ts), a local
 * node:http server (localServer.ts), or App Runner should the 60 s
 * CloudFront origin timeout ever bind.
 *
 * It sequences the policy in src/cloud/llmProxyPolicy.ts and owns no
 * decision itself. Every effect — token verification, admission, the
 * upstream call, metering, the clock, the log — is an injected dep, so
 * the tests run with no network and no key.
 *
 * What it guarantees:
 *   - Fail closed. No origin secret, no verified user, no admission ⇒ no
 *     upstream call. A dep that throws is an outage (503), never a pass.
 *   - Pass-through. The request's `system`/`messages` reach the provider
 *     as sent; the provider's response body reaches the client VERBATIM
 *     (so `usage.cache_*` lands in the desktop ledger untouched).
 *   - Nothing readable is logged. One structured entry per call: hashed
 *     user id, surface, models, token counts, timing, status. Never the
 *     prompt, the system blocks, or the response text — and never a JSON
 *     parse error's message, which quotes the text it failed on.
 */

export const PROXY_PATH = "/v1/messages";
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Under CloudFront's 60 s origin read timeout and the Lambda's 70 s. */
export const UPSTREAM_TIMEOUT_MS = 55_000;

export const HEADER_ORIGIN_VERIFY = "x-origin-verify";
export const HEADER_SURFACE = "x-dispatch-surface";
export const HEADER_APPLICATION_ID = "x-dispatch-application-id";
export const HEADER_CLIENT_VERSION = "x-dispatch-client-version";
export const HEADER_MODEL = "x-dispatch-model";
export const HEADER_REMAINING = "x-dispatch-remaining";

export type ProxyRequest = {
  method: string;
  path: string;
  /** Keys lower-cased by the adapter. */
  headers: Record<string, string>;
  body: string;
};

export type ProxyResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

/** What the provider answered, as the adapter read it (header keys lower-cased). */
export type UpstreamResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
  /**
   * The model the call actually ran on, when the adapter translated the
   * routed tier to another provider's model (OpenAI upstream). Absent ⇒
   * the routed tier itself ran.
   */
  model?: string;
};

export type AdmitResult = AdmitDecision;

export type AdmitRequest = {
  userId: string;
  /** Null for calls that belong to no application (outreach, triage sweeps). */
  applicationId: string | null;
  surface: ProxySurface;
};

/** One metered call, as handed to `proxy_record_usage`. */
export type UsageRow = {
  userId: string;
  applicationId: string | null;
  surface: ProxySurface;
  /** The model the call actually ran on: a routed tier, or the upstream's own model id. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  estimatedMicroUsd: number;
  /** ISO timestamp from the injected clock. */
  at: string;
};

/** The whole log surface. Adding a field here is a privacy decision. */
export type ProxyLogEntry = {
  at: string;
  /** SHA-256 of the user id; null before a token verified. */
  user: string | null;
  surface: ProxySurface | null;
  application_id: string | null;
  model_requested: string | null;
  /** The routed tier until the upstream answers; then the model that ran. */
  model_used: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  estimated_micro_usd: number;
  ms: number;
  status: number;
  /** Why the call was refused (a fixed vocabulary), null when it was served. */
  refusal: string | null;
  upstream_status: number | null;
  /** A dep's failure message, truncated. Never request or response text. */
  note?: string;
};

export type ProxyDeps = {
  /** A verified user, or null for any token that does not verify. Throws only on an outage. */
  verifyToken: (bearer: string) => Promise<{ userId: string } | null>;
  admit: (request: AdmitRequest) => Promise<AdmitResult>;
  recordUsage: (row: UsageRow) => Promise<void>;
  callUpstream: (body: UpstreamRequestBody, signal: AbortSignal) => Promise<UpstreamResponse>;
  /** The CloudFront-injected shared secret; empty refuses every request. */
  originVerifySecret: string;
  blockedClientVersions: string[];
  /** Milliseconds since the epoch. */
  now: () => number;
  log: (entry: ProxyLogEntry) => void;
};

const NOTE_CHARS = 160;
const APPLICATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CLIENT_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/;

function errorNote(prefix: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `${prefix}: ${message}`.replace(/\s+/g, " ").slice(0, NOTE_CHARS);
}

/** Both sides are hashed first, so length never leaks and the compare is fixed-width. */
function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export function hashUserId(userId: string): string {
  return createHash("sha256").update(userId, "utf8").digest("hex");
}

function bearerFrom(headers: Record<string, string>): string | null {
  const header = headers["authorization"];
  if (header === undefined) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

function errorResponse(
  status: number,
  message: string,
  options: { type?: string; extra?: Record<string, unknown>; headers?: Record<string, string> } = {},
): ProxyResponse {
  const type = options.type ?? ERROR_TYPE_BY_STATUS[status] ?? "api_error";
  return {
    status,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
    body: JSON.stringify(errorEnvelope(type, message, options.extra ?? {})),
  };
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Token counts from the provider's response. Null when the body is not
 * the JSON we expect — the body is still passed through; only the meter
 * records zeros (and the log says so).
 */
function readUsage(upstreamBody: string): ProxyUsage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(upstreamBody);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const usage = (parsed as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return null;
  const u = usage as Record<string, unknown>;
  const breakdown = u["cache_creation"];
  const oneHour =
    typeof breakdown === "object" && breakdown !== null
      ? nonNegativeInt((breakdown as Record<string, unknown>)["ephemeral_1h_input_tokens"])
      : 0;
  return {
    input_tokens: nonNegativeInt(u["input_tokens"]),
    output_tokens: nonNegativeInt(u["output_tokens"]),
    cache_read_input_tokens: nonNegativeInt(u["cache_read_input_tokens"]),
    cache_creation_input_tokens: nonNegativeInt(u["cache_creation_input_tokens"]),
    ...(oneHour > 0 ? { cache_creation_1h_input_tokens: oneHour } : {}),
  };
}

async function handle(
  deps: ProxyDeps,
  req: ProxyRequest,
  entry: ProxyLogEntry,
): Promise<ProxyResponse> {
  const refuse = (
    status: number,
    refusal: string,
    message: string,
    options: Parameters<typeof errorResponse>[2] = {},
  ): ProxyResponse => {
    entry.refusal = refusal;
    return errorResponse(status, message, options);
  };

  // 1. One route.
  if (req.path !== PROXY_PATH) return refuse(404, "not_found", "not found");
  if (req.method.toUpperCase() !== "POST") {
    return refuse(405, "method_not_allowed", "only POST is supported", {
      headers: { allow: "POST" },
    });
  }

  // 2. The request came through CloudFront (the Function URL itself is public).
  const presented = req.headers[HEADER_ORIGIN_VERIFY];
  if (
    deps.originVerifySecret === "" ||
    presented === undefined ||
    !constantTimeEqual(presented, deps.originVerifySecret)
  ) {
    return refuse(403, "origin", "forbidden");
  }

  // 3. A signed-in user.
  const bearer = bearerFrom(req.headers);
  if (bearer === null) return refuse(401, "no_token", "missing bearer token");
  let userId: string;
  try {
    const verified = await deps.verifyToken(bearer);
    if (verified === null) return refuse(401, "bad_token", "invalid or expired token");
    userId = verified.userId;
  } catch (err) {
    entry.note = errorNote("verifyToken", err);
    return refuse(503, "auth_unavailable", "sign-in verification is unavailable");
  }
  entry.user = hashUserId(userId);

  // 4. The admitted request shape, and nothing else.
  if (Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES) {
    return refuse(422, "body_too_large", "request body exceeds 2 MB");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.body);
  } catch {
    // The parser's message quotes the text it failed on — never surface it.
    return refuse(422, "body_not_json", "request body is not valid JSON");
  }
  const shape = validateRequestShape(parsed);
  if (!shape.ok) return refuse(422, "shape", shape.reason);
  entry.model_requested = shape.body.model ?? null;

  const surface = req.headers[HEADER_SURFACE];
  if (!isProxySurface(surface)) {
    return refuse(422, "surface", `${HEADER_SURFACE} must name a known surface`);
  }
  entry.surface = surface;

  const applicationHeader = req.headers[HEADER_APPLICATION_ID];
  let applicationId: string | null = null;
  if (applicationHeader !== undefined && applicationHeader !== "") {
    if (!APPLICATION_ID_RE.test(applicationHeader)) {
      return refuse(422, "application_id", `${HEADER_APPLICATION_ID} is not an application id`);
    }
    applicationId = applicationHeader;
  }
  entry.application_id = applicationId;

  // 5. The kill switch for a client build that must stop calling.
  const clientVersion = req.headers[HEADER_CLIENT_VERSION];
  if (clientVersion !== undefined && clientVersion !== "") {
    if (!CLIENT_VERSION_RE.test(clientVersion)) {
      return refuse(422, "client_version", `${HEADER_CLIENT_VERSION} is not a version`);
    }
    if (deps.blockedClientVersions.includes(clientVersion)) {
      return refuse(426, "client_blocked", "this version of Dispatch must be updated", {
        headers: { upgrade: "dispatch-desktop" },
      });
    }
  }

  // 6. Quota and caps — server-side, from the meter, never from the client.
  let admitted: AdmitResult;
  try {
    admitted = await deps.admit({ userId, applicationId, surface });
  } catch (err) {
    entry.note = errorNote("admit", err);
    return refuse(503, "admission_unavailable", "admission is unavailable");
  }
  if (!admitted.allow) {
    const mapped = REFUSAL_STATUS[admitted.reason];
    return refuse(mapped.status, admitted.reason, REFUSAL_MESSAGE[admitted.reason], {
      type: mapped.type,
      extra: { reason: admitted.reason, remaining: admitted.remaining },
      headers: { [HEADER_REMAINING]: String(admitted.remaining) },
    });
  }

  // 7. Route, then call — `system` and `messages` go up as they came in.
  const model = resolveModel(surface, shape.body.model);
  entry.model_used = model;
  const upstreamBody = prepareUpstreamBody(shape.body, model);
  const dispatchHeaders: Record<string, string> = {
    [HEADER_MODEL]: model,
    [HEADER_REMAINING]: String(admitted.remaining),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream: UpstreamResponse;
  try {
    upstream = await deps.callUpstream(upstreamBody, controller.signal);
  } catch (err) {
    entry.note = errorNote("callUpstream", err);
    return refuse(
      503,
      controller.signal.aborted ? "upstream_timeout" : "upstream_unavailable",
      "the model provider did not answer",
      { headers: dispatchHeaders },
    );
  } finally {
    clearTimeout(timer);
  }
  entry.upstream_status = upstream.status;
  // The model that ran: the routed tier, or what the upstream mapped it to.
  const ran: string = upstream.model ?? model;
  entry.model_used = ran;
  dispatchHeaders[HEADER_MODEL] = ran;

  // 8. Provider trouble is ONE answer to the client: 503, retry-after kept.
  if (upstream.status === 429 || upstream.status >= 500) {
    const retryAfter = upstream.headers["retry-after"];
    return refuse(503, "upstream_overloaded", "the model provider is overloaded", {
      headers: {
        ...dispatchHeaders,
        ...(retryAfter !== undefined && retryAfter !== "" ? { "retry-after": retryAfter } : {}),
      },
    });
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    // The provider's verdict on the REQUEST (too long, malformed image) is
    // the client's to read. Its verdict on the proxy's own credentials or
    // routing (401/403/404) is ours: never relayed as the user's 401.
    if (upstream.status === 400 || upstream.status === 413 || upstream.status === 422) {
      entry.refusal = "upstream_invalid_request";
      return {
        status: upstream.status,
        headers: { "content-type": "application/json", ...dispatchHeaders },
        body: upstream.body,
      };
    }
    return refuse(503, "upstream_rejected", "the model provider refused the proxy", {
      headers: dispatchHeaders,
    });
  }

  // 9. Served. Meter it; a meter failure is logged, never the user's problem.
  const usage = readUsage(upstream.body);
  if (usage === null) entry.note = "upstream body carried no usage";
  const counted: ProxyUsage = usage ?? {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const estimatedMicroUsd = estimateMicroUsd(ran, counted);
  entry.input_tokens = counted.input_tokens;
  entry.output_tokens = counted.output_tokens;
  entry.cache_read_input_tokens = counted.cache_read_input_tokens;
  entry.cache_creation_input_tokens = counted.cache_creation_input_tokens;
  entry.estimated_micro_usd = estimatedMicroUsd;

  try {
    await deps.recordUsage({
      userId,
      applicationId,
      surface,
      model: ran,
      inputTokens: counted.input_tokens,
      outputTokens: counted.output_tokens,
      cacheReadInputTokens: counted.cache_read_input_tokens,
      cacheCreationInputTokens: counted.cache_creation_input_tokens,
      estimatedMicroUsd,
      at: new Date(deps.now()).toISOString(),
    });
  } catch (err) {
    entry.note = errorNote("recordUsage", err);
  }

  const requestId = upstream.headers["request-id"];
  return {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers["content-type"] ?? "application/json",
      ...(requestId !== undefined && requestId !== "" ? { "request-id": requestId } : {}),
      ...dispatchHeaders,
    },
    body: upstream.body,
  };
}

export function createProxyHandler(
  deps: ProxyDeps,
): (req: ProxyRequest) => Promise<ProxyResponse> {
  return async (req) => {
    const startedAt = deps.now();
    const entry: ProxyLogEntry = {
      at: new Date(startedAt).toISOString(),
      user: null,
      surface: null,
      application_id: null,
      model_requested: null,
      model_used: null,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      estimated_micro_usd: 0,
      ms: 0,
      status: 0,
      refusal: null,
      upstream_status: null,
    };

    let response: ProxyResponse;
    try {
      response = await handle(deps, req, entry);
    } catch (err) {
      entry.refusal = "internal_error";
      entry.note = errorNote("handler", err);
      response = errorResponse(500, "internal error", { type: "api_error" });
    }

    entry.status = response.status;
    entry.ms = Math.max(0, deps.now() - startedAt);
    try {
      deps.log(entry);
    } catch {
      // the log is telemetry — never a reason for a served call to fail
    }
    return response;
  };
}
