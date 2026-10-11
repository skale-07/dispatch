/**
 * LLM proxy policy (plan valiant-orbiting-torvalds, Part B-A) — everything
 * the AWS proxy DECIDES, as pure functions with no I/O: which surfaces
 * exist, which model a call runs on, what request shape is admitted, what
 * a call costs, and whether a user may make it. The handler
 * (src/cloud/llmProxy/handler.ts) only sequences these and performs the
 * network calls; the Supabase RPC `proxy_admit` applies the same rules in
 * SQL, and `admitDecision` here is their executable specification.
 *
 * Two promises this module keeps:
 *   - Caching is preserved. `system` and `messages` are validated but
 *     never rewritten, re-ordered or re-serialised by policy — the prefix
 *     the client marked with cache_control reaches the provider as sent.
 *   - Not an open relay. One user turn, text plus at most one image, no
 *     tools, no streaming, no betas. The operator's key buys exactly the
 *     request shape the desktop engine builds and nothing else.
 */

// ---------------------------------------------------------------------------
// Surfaces and model routing
// ---------------------------------------------------------------------------

/** Every call site that may reach the proxy names itself with one of these. */
export const PROXY_SURFACES = [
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
] as const;

export type ProxySurface = (typeof PROXY_SURFACES)[number];

export function isProxySurface(value: unknown): value is ProxySurface {
  return typeof value === "string" && (PROXY_SURFACES as readonly string[]).includes(value);
}

export const ALLOWED_MODELS = [
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-haiku-4-5",
] as const;

export type AllowedModel = (typeof ALLOWED_MODELS)[number];

export function isAllowedModel(value: unknown): value is AllowedModel {
  return typeof value === "string" && (ALLOWED_MODELS as readonly string[]).includes(value);
}

export const DEFAULT_MODEL: AllowedModel = "claude-sonnet-5";

/**
 * Which model each surface runs on, whatever the client asked for
 * (operator, 2026-10-03). Two tiers, by what the call does:
 *
 *   Haiku   the surfaces that CHOOSE — navigation, triage, the screener
 *           mapping and the pick-from-a-list calls, the link chooser. What
 *           they return is checked against the page's own options or a
 *           closed list of actions before anything acts on it, so a worse
 *           answer is refused, not used.
 *   Sonnet  the surfaces that WRITE in the candidate's name — essays,
 *           outreach emails, screener predictions — and the healer.
 *
 * Measured on the operator's own ledger (3,004 priced calls, 136 verified
 * submissions, 2026-09-03..28), per verified submission in model calls:
 * all Opus $0.61-0.67, all Sonnet $0.36-0.41, this routing $0.26-0.29.
 *
 * Haiku 4.5 differs in two ways, both accounted for:
 *   - it rejects `output_config.effort`, which prepareUpstreamBody drops;
 *   - it caches a prefix only from 4096 tokens (Sonnet: 1024). These
 *     surfaces' prompts are shorter than that and were barely cached
 *     anyway (navigation 8% of input tokens read from cache, triage 1%,
 *     mapping 0-22%), and the figure above prices every one of their
 *     prefix tokens as plain input.
 *
 * NOT measured: answer quality on either model. If Haiku chooses worse,
 * the cost shows up as fewer applications finishing, and a failed attempt
 * is paid for too — watch the success rate, and move a surface back up by
 * changing its line here.
 *
 * A mapped surface never honours the requested model (the client's
 * ANTHROPIC_APPLIER_MODEL is advisory). The map is total, so no proxied
 * call can be made on a dearer model by asking for one; a surface left
 * out of it in future falls to the requested model, then the default.
 */
export const SURFACE_MODEL_MAP: Readonly<Partial<Record<ProxySurface, AllowedModel>>> = {
  // choose
  navigation: "claude-haiku-4-5",
  triage: "claude-haiku-4-5",
  screener_option_select: "claude-haiku-4-5",
  screener_llm_map: "claude-haiku-4-5",
  anchor_adjudicate: "claude-haiku-4-5",
  dup_adjudicate: "claude-haiku-4-5",
  link_chooser: "claude-haiku-4-5",
  // write
  essay: "claude-sonnet-5",
  outreach: "claude-sonnet-5",
  screener_predict: "claude-sonnet-5",
  healer: "claude-sonnet-5",
};

/** Mapped surface wins; else the requested model if allowed; else the default. */
export function resolveModel(surface: ProxySurface, requestedModel: unknown): AllowedModel {
  const mapped = SURFACE_MODEL_MAP[surface];
  if (mapped !== undefined) return mapped;
  return isAllowedModel(requestedModel) ? requestedModel : DEFAULT_MODEL;
}

/**
 * `output_config.effort` is rejected (400) by Haiku 4.5. Only the ids in
 * ALLOWED_MODELS are ever sent upstream, so the table is closed.
 */
export function modelSupportsEffort(model: string): boolean {
  return /^claude-(opus-5|sonnet-5)\b/.test(model);
}

// ---------------------------------------------------------------------------
// Request shape
// ---------------------------------------------------------------------------

export const MAX_TOKENS_CEILING = 8192;

export type ProxyCacheControl = { type: "ephemeral"; ttl?: "5m" | "1h" };

export type ProxyTextBlock = {
  type: "text";
  text: string;
  cache_control?: ProxyCacheControl;
};

export type ProxyImageBlock = {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
  cache_control?: ProxyCacheControl;
};

export type ProxyUserMessage = {
  role: "user";
  content: string | Array<ProxyTextBlock | ProxyImageBlock>;
};

/** The admitted request: the Anthropic Messages body the desktop client builds. */
export type ProxyRequestBody = {
  model?: string;
  max_tokens: number;
  system: ProxyTextBlock[];
  messages: [ProxyUserMessage];
  output_config?: { effort?: string };
};

/** What goes upstream: the admitted body with the proxy's model. */
export type UpstreamRequestBody = Omit<ProxyRequestBody, "model"> & { model: AllowedModel };

export type ShapeResult =
  | { ok: true; body: ProxyRequestBody }
  | { ok: false; reason: string };

/** Refused by name, each with its own reason, before anything else is read. */
export const BANNED_REQUEST_FIELDS = [
  "tools",
  "tool_choice",
  "stream",
  "mcp_servers",
  "thinking",
  "betas",
  "container",
] as const;

/** Everything else at the top level is refused too — the relay is closed. */
const ALLOWED_REQUEST_FIELDS: readonly string[] = [
  "model",
  "max_tokens",
  "system",
  "messages",
  "output_config",
];

const ALLOWED_IMAGE_MEDIA_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/** Reasons name the FIELD, never its value — they are logged and returned. */
function cacheControlProblem(value: unknown, where: string): string | null {
  if (!isPlainObject(value)) return `${where}.cache_control must be an object`;
  if (value["type"] !== "ephemeral") return `${where}.cache_control.type must be "ephemeral"`;
  const ttl = value["ttl"];
  if (ttl !== undefined && ttl !== "5m" && ttl !== "1h") {
    return `${where}.cache_control.ttl must be "5m" or "1h"`;
  }
  if (onlyKeys(value, ["type", "ttl"]) !== null) {
    return `${where}.cache_control carries an unsupported field`;
  }
  return null;
}

function textBlockProblem(block: unknown, where: string): string | null {
  if (!isPlainObject(block)) return `${where} must be an object`;
  if (block["type"] !== "text") return `${where} must be a text block`;
  if (typeof block["text"] !== "string") return `${where}.text must be a string`;
  if (onlyKeys(block, ["type", "text", "cache_control"]) !== null) {
    return `${where} carries an unsupported field`;
  }
  if (block["cache_control"] !== undefined) {
    return cacheControlProblem(block["cache_control"], where);
  }
  return null;
}

function imageBlockProblem(block: Record<string, unknown>, where: string): string | null {
  if (onlyKeys(block, ["type", "source", "cache_control"]) !== null) {
    return `${where} carries an unsupported field`;
  }
  const source = block["source"];
  if (!isPlainObject(source)) return `${where}.source must be an object`;
  if (source["type"] !== "base64") return `${where}.source.type must be "base64"`;
  const mediaType = source["media_type"];
  if (typeof mediaType !== "string" || !ALLOWED_IMAGE_MEDIA_TYPES.includes(mediaType)) {
    return `${where}.source.media_type is not a supported image type`;
  }
  const data = source["data"];
  if (typeof data !== "string" || data === "") return `${where}.source.data must be a base64 string`;
  if (onlyKeys(source, ["type", "media_type", "data"]) !== null) {
    return `${where}.source carries an unsupported field`;
  }
  if (block["cache_control"] !== undefined) {
    return cacheControlProblem(block["cache_control"], where);
  }
  return null;
}

/**
 * Admit or refuse a parsed request body. Validation only: on success the
 * returned `body` IS the input object (same reference), so nothing the
 * client marked for caching has been touched.
 */
export function validateRequestShape(body: unknown): ShapeResult {
  if (!isPlainObject(body)) return { ok: false, reason: "request body must be a JSON object" };

  for (const field of BANNED_REQUEST_FIELDS) {
    if (field in body) return { ok: false, reason: `${field} is not supported by this proxy` };
  }
  const unknownField = onlyKeys(body, ALLOWED_REQUEST_FIELDS);
  if (unknownField !== null) {
    // Own keys of a client object: bounded and sanitised before it is echoed.
    const shown = /^[A-Za-z0-9_]{1,40}$/.test(unknownField) ? unknownField : "(unnamed)";
    return { ok: false, reason: `${shown} is not supported by this proxy` };
  }

  const model = body["model"];
  if (model !== undefined && (typeof model !== "string" || !MODEL_ID_RE.test(model))) {
    return { ok: false, reason: "model must be a model id string" };
  }

  const maxTokens = body["max_tokens"];
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens <= 0) {
    return { ok: false, reason: "max_tokens must be a positive integer" };
  }

  const system = body["system"];
  if (!Array.isArray(system)) return { ok: false, reason: "system must be an array of text blocks" };
  for (let i = 0; i < system.length; i += 1) {
    const problem = textBlockProblem(system[i], `system[${i}]`);
    if (problem !== null) return { ok: false, reason: problem };
  }

  const messages = body["messages"];
  if (!Array.isArray(messages)) return { ok: false, reason: "messages must be an array" };
  for (const message of messages) {
    if (!isPlainObject(message)) return { ok: false, reason: "messages entries must be objects" };
    if (message["role"] !== "user") {
      return { ok: false, reason: "messages may only carry the user role" };
    }
  }
  if (messages.length !== 1) return { ok: false, reason: "messages must be exactly one user turn" };
  const message = messages[0] as Record<string, unknown>;
  if (onlyKeys(message, ["role", "content"]) !== null) {
    return { ok: false, reason: "messages[0] carries an unsupported field" };
  }

  const content = message["content"];
  if (typeof content !== "string") {
    if (!Array.isArray(content) || content.length === 0) {
      return { ok: false, reason: "messages[0].content must be text or an array of blocks" };
    }
    let images = 0;
    for (let i = 0; i < content.length; i += 1) {
      const where = `messages[0].content[${i}]`;
      const block: unknown = content[i];
      if (isPlainObject(block) && block["type"] === "image") {
        images += 1;
        if (images > 1) return { ok: false, reason: "messages[0].content may carry at most one image" };
        const problem = imageBlockProblem(block, where);
        if (problem !== null) return { ok: false, reason: problem };
        continue;
      }
      const problem = textBlockProblem(block, where);
      if (problem !== null) {
        return { ok: false, reason: `${problem} (only text and one base64 image are supported)` };
      }
    }
  }

  const outputConfig = body["output_config"];
  if (outputConfig !== undefined) {
    if (!isPlainObject(outputConfig)) return { ok: false, reason: "output_config must be an object" };
    if (onlyKeys(outputConfig, ["effort"]) !== null) {
      return { ok: false, reason: "output_config may only carry effort" };
    }
    const effort = outputConfig["effort"];
    if (effort !== undefined && (typeof effort !== "string" || !/^[a-z]{1,16}$/.test(effort))) {
      return { ok: false, reason: "output_config.effort must be an effort level" };
    }
  }

  return { ok: true, body: body as unknown as ProxyRequestBody };
}

/**
 * The upstream body: a NEW object, identical to the admitted one except
 * `model` (the proxy's choice), `max_tokens` (clamped) and `output_config`
 * (dropped when the routed model rejects effort). Key order is kept, and
 * `system` / `messages` are the SAME references — byte-identical
 * pass-through is what keeps the client's cache breakpoints valid.
 */
export function prepareUpstreamBody(
  body: ProxyRequestBody,
  model: AllowedModel,
): UpstreamRequestBody {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "output_config" && !modelSupportsEffort(model)) continue;
    if (key === "model") out[key] = model;
    else if (key === "max_tokens") out[key] = Math.min(body.max_tokens, MAX_TOKENS_CEILING);
    else out[key] = value;
  }
  if (!("model" in out)) out["model"] = model;
  return out as unknown as UpstreamRequestBody;
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

export type ModelPrice = {
  input: number;
  output: number;
  cacheRead: number;
  /** A 5-minute cache write (1.25x input). */
  cacheWrite: number;
};

/** USD per million tokens. */
export const MODEL_PRICES: Readonly<Record<AllowedModel, ModelPrice>> = {
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/**
 * USD per million tokens for the OpenAI models the proxy may run on when
 * its upstream is OpenAI (src/cloud/llmProxy/openaiUpstream.ts). OpenAI
 * has no billed cache write, so cacheWrite equals input. Figures are the
 * published list prices as of 2026-10 — verify against the invoice; they
 * drive the daily caps, not the bill.
 */
export const OPENAI_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
};

/**
 * The price of the model a call RAN on: an Anthropic tier, an OpenAI
 * model, or — for a model neither table knows (a dated alias such as
 * `gpt-5-mini-2026-08-07`) — the longest known prefix, else the default
 * tier's price so an unknown model is never metered at zero.
 */
export function priceForModel(model: string): ModelPrice {
  if (isAllowedModel(model)) return MODEL_PRICES[model];
  const exact = OPENAI_MODEL_PRICES[model];
  if (exact !== undefined) return exact;
  const prefix = Object.keys(OPENAI_MODEL_PRICES)
    .filter((known) => model.startsWith(`${known}-`))
    .sort((a, b) => b.length - a.length)[0];
  return prefix !== undefined ? OPENAI_MODEL_PRICES[prefix]! : MODEL_PRICES[DEFAULT_MODEL];
}

/** A 1-hour cache write bills at twice the input price. */
export const CACHE_WRITE_1H_INPUT_MULTIPLE = 2;

export type ProxyUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  /** ALL cache-write tokens, whatever their TTL. */
  cache_creation_input_tokens: number;
  /**
   * The part of `cache_creation_input_tokens` written with a 1h TTL, when
   * the provider broke it down. Absent ⇒ every write is priced at 5m.
   */
  cache_creation_1h_input_tokens?: number;
};

function tokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Estimated cost in micro-USD (1e-6 USD), rounded UP to a whole micro.
 * USD-per-million × tokens IS micro-USD, so the sum is done in integer
 * nano-USD per token (price × 1000) to keep 0.1 / 0.3 out of float drift.
 * An estimate, not the invoice: it drives the daily caps.
 */
export function estimateMicroUsd(model: string, usage: ProxyUsage): number {
  const price = priceForModel(model);
  const nano = (usdPerMillion: number): number => Math.round(usdPerMillion * 1000);
  const writes = tokenCount(usage.cache_creation_input_tokens);
  const writes1h = Math.min(tokenCount(usage.cache_creation_1h_input_tokens), writes);
  const total =
    tokenCount(usage.input_tokens) * nano(price.input) +
    tokenCount(usage.output_tokens) * nano(price.output) +
    tokenCount(usage.cache_read_input_tokens) * nano(price.cacheRead) +
    (writes - writes1h) * nano(price.cacheWrite) +
    writes1h * nano(price.input * CACHE_WRITE_1H_INPUT_MULTIPLE);
  return Math.ceil(total / 1000);
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

export const MAX_CALLS_PER_APPLICATION = 60;
export const MAX_CALLS_PER_USER_PER_DAY = 600;
export const MAX_USD_PER_USER_PER_DAY = 5;
/** Distinct LLM-touched applications may not exceed this multiple of the quota. */
export const APPLICATION_SPREAD_MULTIPLE = 4;

export const ADMIT_REFUSAL_REASONS = [
  "no_account",
  "quota_exhausted",
  "application_spread",
  "application_calls",
  "daily_calls",
  "daily_spend",
  "global_spend",
] as const;

export type AdmitRefusalReason = (typeof ADMIT_REFUSAL_REASONS)[number];

export function isAdmitRefusalReason(value: unknown): value is AdmitRefusalReason {
  return typeof value === "string" && (ADMIT_REFUSAL_REASONS as readonly string[]).includes(value);
}

export type AdmitDecision =
  | { allow: true; remaining: number }
  | { allow: false; reason: AdmitRefusalReason; remaining: number };

/** The counters `proxy_admit` reads, all taken BEFORE the call being admitted. */
export type AdmitInput = {
  /** An app_users row exists for the token's subject. */
  hasAccount: boolean;
  /** The user's whole application quota (free + invite + bonus). */
  quotaTotal: number;
  /** `user_quota_status.remaining`. */
  quotaRemaining: number;
  /** Distinct applications this user has spent LLM calls on, this one included. */
  distinctApplications: number;
  /** Calls already recorded against this application (0 when the call names none). */
  applicationCalls: number;
  userCallsToday: number;
  userMicroUsdToday: number;
  globalMicroUsdToday: number;
  /** The global daily kill switch in USD; 0 refuses everything, null = not configured. */
  globalDailyUsdLimit: number | null;
};

const MICRO = 1_000_000;

/**
 * The admission rules, in the plan's order — the first that fails names
 * the refusal. Quota is enforced HERE, server-side, because every
 * application needs LLM calls and nothing the client reports is trusted.
 */
export function admitDecision(input: AdmitInput): AdmitDecision {
  const remaining = Math.max(0, Math.floor(input.quotaRemaining));
  const refuse = (reason: AdmitRefusalReason, left = remaining): AdmitDecision => ({
    allow: false,
    reason,
    remaining: left,
  });

  if (!input.hasAccount) return refuse("no_account", 0);
  if (remaining <= 0) return refuse("quota_exhausted", 0);
  if (input.distinctApplications > APPLICATION_SPREAD_MULTIPLE * Math.max(0, input.quotaTotal)) {
    return refuse("application_spread");
  }
  if (input.applicationCalls >= MAX_CALLS_PER_APPLICATION) return refuse("application_calls");
  if (input.userCallsToday >= MAX_CALLS_PER_USER_PER_DAY) return refuse("daily_calls");
  if (input.userMicroUsdToday >= MAX_USD_PER_USER_PER_DAY * MICRO) return refuse("daily_spend");
  if (
    input.globalDailyUsdLimit !== null &&
    input.globalMicroUsdToday >= input.globalDailyUsdLimit * MICRO
  ) {
    return refuse("global_spend");
  }
  return { allow: true, remaining };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ProxyErrorType =
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "quota_exhausted"
  | "invalid_request_error"
  | "rate_limit_error"
  | "overloaded_error";

export type ErrorEnvelope = {
  type: "error";
  error: { type: string; message: string; [extra: string]: unknown };
};

/** The Anthropic error envelope, so the SDK on the desktop parses refusals natively. */
export function errorEnvelope(
  type: string,
  message: string,
  extra: Record<string, unknown> = {},
): ErrorEnvelope {
  // `extra` first: it may add fields, never replace type or message.
  return { type: "error", error: { ...extra, type, message } };
}

/** The error type each status the proxy answers with carries. */
export const ERROR_TYPE_BY_STATUS: Readonly<Record<number, ProxyErrorType>> = {
  401: "authentication_error",
  402: "quota_exhausted",
  403: "permission_error",
  404: "not_found_error",
  405: "invalid_request_error",
  422: "invalid_request_error",
  426: "invalid_request_error",
  429: "rate_limit_error",
  503: "overloaded_error",
};

/**
 * Refusal reason → HTTP status + error type. 402 is what the desktop
 * parks on (no retry can help until quota or the global ceiling changes);
 * 429 is a per-window cap that lifts by itself.
 */
export const REFUSAL_STATUS: Readonly<
  Record<AdmitRefusalReason, { status: 401 | 402 | 429; type: ProxyErrorType }>
> = {
  no_account: { status: 401, type: "authentication_error" },
  quota_exhausted: { status: 402, type: "quota_exhausted" },
  application_spread: { status: 402, type: "quota_exhausted" },
  application_calls: { status: 429, type: "rate_limit_error" },
  daily_calls: { status: 429, type: "rate_limit_error" },
  daily_spend: { status: 429, type: "rate_limit_error" },
  global_spend: { status: 402, type: "quota_exhausted" },
};

/** Operator-facing wording; never carries a user id or a request value. */
export const REFUSAL_MESSAGE: Readonly<Record<AdmitRefusalReason, string>> = {
  no_account: "no Dispatch account exists for this user",
  quota_exhausted: "application quota exhausted",
  application_spread: "too many distinct applications for this account's quota",
  application_calls: `per-application call limit reached (${MAX_CALLS_PER_APPLICATION})`,
  daily_calls: `daily call limit reached (${MAX_CALLS_PER_USER_PER_DAY})`,
  daily_spend: `daily spend limit reached ($${MAX_USD_PER_USER_PER_DAY})`,
  global_spend: "the service's daily spend ceiling is reached",
};
