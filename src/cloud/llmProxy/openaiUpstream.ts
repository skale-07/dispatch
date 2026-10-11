import { errorEnvelope, type AllowedModel, type UpstreamRequestBody } from "../llmProxyPolicy.js";
import type { UpstreamResponse } from "./handler.js";

/**
 * OpenAI as the proxy's model provider (operator directive 2026-10-10:
 * "it should use the openai api key instead of anthropic").
 *
 * The desktop client speaks the Anthropic Messages shape and the policy
 * admits exactly that shape, so nothing changes on the wire to the
 * client: this module translates the admitted body into one OpenAI
 * chat-completions request and the completion back into a Message body
 * the client's SDK, the ledger and the proxy's own meter already read.
 *
 * Routing keeps the policy's two tiers. The policy resolves a surface to
 * an Anthropic tier id (haiku for the surfaces that choose, sonnet for
 * the ones that write); here each tier maps to the OpenAI model the
 * secret names for it. The model that actually ran is reported back on
 * the response (`model`) so the meter prices it and the client's ledger
 * records it.
 *
 * Pure except `buildOpenAiUpstream`, which performs the one fetch.
 */

export const OPENAI_CHAT_COMPLETIONS_URL = "https://api.openai.com/v1/chat/completions";
export const DEFAULT_OPENAI_MODEL = "gpt-5-mini";

/**
 * Output headroom. The admitted `max_tokens` (≤ 8192) was sized for a
 * model whose reasoning is not billed as output; OpenAI's reasoning
 * models count reasoning tokens against `max_completion_tokens`, so the
 * bound is doubled rather than passed through. Daily caps bound spend.
 */
export const OPENAI_MAX_COMPLETION_TOKENS = 16_384;

/** Effort the surfaces that CHOOSE run at when the client sent none (see engine's Kimi client). */
export const OPENAI_DEFAULT_REASONING_EFFORT = "low";

export type OpenAiUpstreamConfig = {
  apiKey: string;
  /** The model behind the choosing tier (policy: claude-haiku-4-5). */
  chooseModel: string;
  /** The model behind the writing tier (policy: claude-sonnet-5 / claude-opus-5). */
  writeModel: string;
};

/** The two policy tiers, by the Anthropic id the policy resolved. */
export function openAiModelForTier(tier: AllowedModel, config: Pick<OpenAiUpstreamConfig, "chooseModel" | "writeModel">): string {
  return tier === "claude-haiku-4-5" ? config.chooseModel : config.writeModel;
}

/** Only the reasoning families accept `reasoning_effort`; others reject the field. */
export function openAiModelSupportsReasoningEffort(model: string): boolean {
  return /^(gpt-5|o[1-9])/.test(model);
}

type OpenAiTextPart = { type: "text"; text: string };
type OpenAiImagePart = { type: "image_url"; image_url: { url: string } };

export type OpenAiChatRequest = {
  model: string;
  messages: Array<
    | { role: "system"; content: string }
    | { role: "user"; content: string | Array<OpenAiTextPart | OpenAiImagePart> }
  >;
  max_completion_tokens: number;
  response_format: { type: "json_object" };
  reasoning_effort?: string;
};

/**
 * The admitted body → one OpenAI request. System blocks become one
 * system message in their order; the user turn keeps its text and its
 * at-most-one image as a data URL. Cache markers have no OpenAI
 * equivalent and are dropped (OpenAI caches prefixes on its own).
 */
export function toOpenAiRequest(body: UpstreamRequestBody, model: string): OpenAiChatRequest {
  const system = body.system.map((block) => block.text).join("\n\n");
  const content = body.messages[0].content;
  const user: string | Array<OpenAiTextPart | OpenAiImagePart> =
    typeof content === "string"
      ? content
      : content.map((block) =>
          block.type === "text"
            ? { type: "text" as const, text: block.text }
            : {
                type: "image_url" as const,
                image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
              },
        );
  const out: OpenAiChatRequest = {
    model,
    messages: [
      ...(system !== "" ? [{ role: "system" as const, content: system }] : []),
      { role: "user", content: user },
    ],
    max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS,
    response_format: { type: "json_object" },
  };
  if (openAiModelSupportsReasoningEffort(model)) {
    out.reasoning_effort = body.output_config?.effort ?? OPENAI_DEFAULT_REASONING_EFFORT;
  }
  return out;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STOP_REASON: Readonly<Record<string, string>> = {
  stop: "end_turn",
  length: "max_tokens",
  content_filter: "refusal",
};

/**
 * A chat completion → an Anthropic-shaped Message body (as JSON text).
 * `usage.input_tokens` excludes the cached part, the way Anthropic
 * reports it, so the meter and the ledger price a cache hit as a hit.
 * Returns null when the body is not a completion at all.
 */
export function fromOpenAiResponse(completionJson: string, fallbackModel: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(completionJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const choices = parsed["choices"];
  if (!Array.isArray(choices)) return null;
  const first = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(first["message"]) ? first["message"] : {};
  const text = typeof message["content"] === "string" ? message["content"] : "";
  const finish = typeof first["finish_reason"] === "string" ? first["finish_reason"] : "stop";
  const usage = isRecord(parsed["usage"]) ? parsed["usage"] : {};
  const promptDetails = isRecord(usage["prompt_tokens_details"]) ? usage["prompt_tokens_details"] : {};
  const completionDetails = isRecord(usage["completion_tokens_details"])
    ? usage["completion_tokens_details"]
    : {};
  const prompt = nonNegativeInt(usage["prompt_tokens"]);
  const cached = Math.min(nonNegativeInt(promptDetails["cached_tokens"]), prompt);
  const output = nonNegativeInt(usage["completion_tokens"]);
  const reasoning = nonNegativeInt(completionDetails["reasoning_tokens"]);
  const body = {
    id: typeof parsed["id"] === "string" ? parsed["id"] : "chatcmpl",
    type: "message",
    role: "assistant",
    model: typeof parsed["model"] === "string" ? parsed["model"] : fallbackModel,
    content: [{ type: "text", text }],
    stop_reason: STOP_REASON[finish] ?? "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: prompt - cached,
      output_tokens: output,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
      ...(reasoning > 0 ? { output_tokens_details: { thinking_tokens: reasoning } } : {}),
    },
  };
  return JSON.stringify(body);
}

const OPENAI_ERROR_TYPE: Readonly<Record<number, string>> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "invalid_request_error",
  422: "invalid_request_error",
  429: "rate_limit_error",
};

/**
 * An OpenAI error body → the Anthropic error envelope the client's SDK
 * parses. Only the provider's message is carried (bounded); the status
 * itself is the handler's to interpret.
 */
export function fromOpenAiError(status: number, errorJson: string): string {
  let message = "the model provider refused the request";
  try {
    const parsed: unknown = JSON.parse(errorJson);
    const err = isRecord(parsed) && isRecord(parsed["error"]) ? parsed["error"] : null;
    if (err && typeof err["message"] === "string" && err["message"] !== "") {
      message = err["message"].slice(0, 300);
    }
  } catch {
    // not JSON: the generic message stands
  }
  return JSON.stringify(errorEnvelope(OPENAI_ERROR_TYPE[status] ?? "api_error", message));
}

type FetchLike = typeof fetch;

/** The production `callUpstream` over OpenAI. The key never leaves this closure. */
export function buildOpenAiUpstream(
  config: OpenAiUpstreamConfig,
  fetchImpl: FetchLike = fetch,
): (body: UpstreamRequestBody, signal: AbortSignal) => Promise<UpstreamResponse> {
  return async (body, signal) => {
    const model = openAiModelForTier(body.model, config);
    const response = await fetchImpl(OPENAI_CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(toOpenAiRequest(body, model)),
      signal,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    // The handler relays `request-id`; OpenAI names its own `x-request-id`.
    if (headers["request-id"] === undefined && headers["x-request-id"] !== undefined) {
      headers["request-id"] = headers["x-request-id"];
    }
    const text = await response.text();
    if (response.status < 200 || response.status >= 300) {
      return { status: response.status, headers, body: fromOpenAiError(response.status, text), model };
    }
    const translated = fromOpenAiResponse(text, model);
    if (translated === null) {
      // A 2xx that is not a completion: an outage, not a served call.
      return { status: 502, headers, body: fromOpenAiError(502, ""), model };
    }
    return { status: response.status, headers: { ...headers, "content-type": "application/json" }, body: translated, model };
  };
}
