import type Anthropic from "@anthropic-ai/sdk";
import type { LlmGenerateInput, LlmGenerateOutput, LlmUsage } from "./emailLlm.js";

/**
 * The Anthropic Messages request this codebase sends, built in ONE place.
 *
 * Two clients send it: `AnthropicLlmClient` straight to the provider (a repo
 * checkout with the operator's own key) and `ProxyLlmClient` through the
 * metering proxy (the desktop app, which holds no key). They must not drift
 * — the proxy refuses any shape it does not recognise, and prompt caching is
 * a byte-prefix match — so neither client assembles a request itself.
 */

export const JSON_ONLY = "Respond with ONLY the JSON object — no prose, no code fences.";

/** Anthropic allows at most 4 cache breakpoints per request; a 5th is a 400. */
export const MAX_CACHE_BREAKPOINTS = 4;

/**
 * How long a cache entry lives. The default (5 minutes) is free to write at
 * 1.25x; one hour costs 2x to write and pays back when the same prefix is
 * re-read across gaps longer than five minutes — which is the applier's
 * shape: the about-me and answer-bank blocks are identical form after form,
 * and forms are 5–60 minutes apart (ledger 2026-09-16: 306K cache-WRITE
 * tokens in a day against 632K reads).
 */
export type CacheTtl = "5m" | "1h";

/**
 * The system array for one call, with the cache breakpoints placed.
 *
 * Caching is a PREFIX match rendered tools → system → messages, so
 * everything stable belongs here and the per-call payload stays in the
 * user turn where it cannot invalidate anything.
 *
 * Operator directive 2026-09-17 ("start using prompt caching to save api
 * costs"): the surface's own system prompt now carries a breakpoint too.
 * It is fixed text reused by every call of that kind and is rendered
 * first, so it hits even when a later context block changes — and for the
 * surfaces that pass NO context (failure triage, answer mapping, the link
 * chooser: 162k uncached input tokens over 2026-09-16..18 with zero cache
 * reads) it is the only thing that can be cached at all.
 *
 * The cap is the reason this is a function: one breakpoint per context
 * block plus the system prompt would have been 4 today and a 400 the day
 * a caller passed a 4th context entry. Breakpoints go to the system
 * prompt and then to the LAST context blocks, because a prefix hit is
 * decided by the last breakpoint at or before the change — the unmarked
 * early blocks are still inside the cached prefix.
 *
 * Reads bill ~0.1x and a write ~1.25x, so the first call of a kind costs
 * slightly more and every repeat inside the TTL is far cheaper. A prefix
 * under the model's minimum (512–4096 tokens, model-dependent) silently
 * does not cache, which is harmless. The read-back is
 * `usage.cache_read_input_tokens`, recorded per call in the LLM ledger.
 *
 * The TTL is uniform across one request: mixing is only legal when the
 * longer entries precede the shorter ones, and uniform cannot get that
 * wrong.
 */
export function buildCachedSystemBlocks(
  systemPrompt: string,
  context: readonly string[] | undefined,
  options: { ttl?: CacheTtl } = {},
): Anthropic.TextBlockParam[] {
  const blocks = context ?? [];
  // Keep the last (MAX - 1) context blocks marked; the system prompt takes one.
  const firstMarked = Math.max(0, blocks.length - (MAX_CACHE_BREAKPOINTS - 1));
  const marker = (): Anthropic.CacheControlEphemeral =>
    options.ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  return [
    // Every consumer's system prompt already demands a JSON object and
    // deterministically re-validates the output; the reinforcement here
    // covers models that would otherwise preface JSON with prose.
    {
      type: "text",
      text: `${systemPrompt}\n\n${JSON_ONLY}`,
      cache_control: marker(),
    },
    ...blocks.map((text, i): Anthropic.TextBlockParam => ({
      type: "text",
      text,
      ...(i >= firstMarked ? { cache_control: marker() } : {}),
    })),
  ];
}

/**
 * `output_config.effort` is accepted on the 4.6+ generation and rejected
 * (400) by older ids and Haiku 4.5. Match the ids we would ever configure
 * rather than hoping; an unmatched model just gets the provider default.
 */
export function anthropicModelSupportsEffort(model: string): boolean {
  return /^claude-(fable-5|mythos-5|opus-5|opus-4-[678]|sonnet-5|sonnet-4-6)\b/.test(
    model,
  );
}

export const ANTHROPIC_MAX_TOKENS = 4096;

/**
 * Prefix order is system → messages, so the stable blocks go into the
 * system array behind the surface prompt, each with its own breakpoint:
 * when a later block changes (the bank learned an answer) the earlier
 * ones still hit. The per-call JSON stays in the user turn, after the
 * last breakpoint, where it cannot invalidate anything.
 */
export function buildAnthropicRequest(
  input: LlmGenerateInput,
  model: string,
  cacheTtl?: CacheTtl,
): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: ANTHROPIC_MAX_TOKENS,
    system: buildCachedSystemBlocks(input.system, input.context, cacheTtl ? { ttl: cacheTtl } : {}),
    messages: [
      {
        role: "user",
        content: input.image
          ? [
              { type: "text", text: input.user },
              {
                type: "image",
                source: { type: "base64", media_type: input.image.mediaType, data: input.image.base64 },
              },
            ]
          : input.user,
      },
    ],
    ...(input.effort && anthropicModelSupportsEffort(model)
      ? { output_config: { effort: input.effort } }
      : {}),
  };
}

/** Models sometimes fence JSON despite instructions; unwrap deterministically. */
export function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced?.[1] ?? trimmed;
}

/** The text, the model that actually ran, and the invoice. */
export function readAnthropicResponse(response: Anthropic.Message, fallbackModel: string): LlmGenerateOutput {
  const text = response.content
    .filter(
      (block): block is Extract<typeof block, { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("");
  const u = response.usage;
  const usage: LlmUsage = {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
  };
  if (u.cache_read_input_tokens != null)
    usage.cache_read_input_tokens = u.cache_read_input_tokens;
  if (u.cache_creation_input_tokens != null)
    usage.cache_creation_input_tokens = u.cache_creation_input_tokens;
  if (u.output_tokens_details?.thinking_tokens != null)
    usage.thinking_tokens = u.output_tokens_details.thinking_tokens;
  return {
    text: stripJsonFences(text),
    model: response.model ?? fallbackModel,
    usage,
  };
}
