import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { getConfig, type AppConfig } from "../config/index.js";
import type { ProxySurface } from "../cloud/llmProxyPolicy.js";
import {
  buildAnthropicRequest,
  JSON_ONLY,
  readAnthropicResponse,
  stripJsonFences,
  type CacheTtl,
} from "./anthropicRequest.js";
import { withLlmCallLedger } from "./llmCallLedger.js";
import { ProxyLlmClient } from "./proxyLlmClient.js";

// The request builders moved to ./anthropicRequest.ts (one request, two
// clients). Re-exported so every existing import of this module still works.
export {
  anthropicModelSupportsEffort,
  buildAnthropicRequest,
  buildCachedSystemBlocks,
  MAX_CACHE_BREAKPOINTS,
  type CacheTtl,
} from "./anthropicRequest.js";
export {
  isLlmProxyRefusal,
  LlmProxyUnavailableError,
  LlmQuotaExhaustedError,
  ProxyLlmClient,
} from "./proxyLlmClient.js";

/**
 * One of the sanctioned LLM boundaries in this codebase — all of which
 * reuse this client interface: outreach email generation (here), offline
 * selector-patch PROPOSALS (heal/submitInventoryHealer.ts), screener
 * label→key MAPPING (applications/screenerLlmMap.ts — never answers), and
 * essay generation, and bounded navigation decisions. Callers validate
 * model output before a gated executor acts. Never demographics.
 * Tests use stubs; no test ever calls out.
 *
 * Three providers, one preference order: Anthropic when ANTHROPIC_API_KEY
 * is set (the operator's better-funded account), then OpenAI, then Kimi
 * (Moonshot). LLM_PROVIDER, when set, names the provider explicitly and a
 * missing key for it is a loud refusal — never a silent fallback. Every
 * production call site goes through makeLlmClient()/hasLlmKey() so the
 * preference can never drift per-surface.
 *
 * A fourth, `proxy` (plan B2), is never chosen by key presence: it is the
 * desktop app's only route to a model, selected explicitly with
 * LLM_PROVIDER=proxy + LLM_PROXY_URL, and identified by the signed-in
 * user's session instead of a key (./proxyLlmClient.ts).
 */
export type LlmEffort = "low" | "medium" | "high";

export interface LlmGenerateInput {
  system: string;
  /** The per-call part: the questions, the posting, the contact. */
  user: string;
  /**
   * Stable material the same surface resends call after call (about-me,
   * answer bank, profile facts, the screener registry). Sent AFTER the
   * system prompt and BEFORE `user`, most-stable block first, so a
   * prefix-caching provider serves it at cache-read rates instead of
   * billing it in full every call. Ledger 2026-09-03: predict + essay
   * carried the same ~25K chars 237 times in one day. Providers without
   * caching fold the blocks into the system message verbatim — the model
   * sees identical text either way.
   */
  context?: string[];
  /**
   * Reasoning depth. Constrained pick-from-options tasks want "low";
   * prose that a human reads ("essay", outreach) keeps the provider
   * default when unset. Thinking tokens bill as output, so an unset
   * default on a reasoning model is a hidden line item.
   */
  effort?: LlmEffort;
  /** Current page only; navigation masks entered values before capture. */
  image?: { base64: string; mediaType: "image/png" | "image/jpeg" };
  signal?: AbortSignal;
}

/** Token counts when the provider reports them — cache reads included. */
export type LlmUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  thinking_tokens?: number;
};

export interface LlmGenerateOutput {
  text: string;
  model: string;
  usage?: LlmUsage;
}

export interface EmailLlmClient {
  /** Returns the raw model output string (expected to be JSON). */
  generateJson(input: LlmGenerateInput): Promise<LlmGenerateOutput>;
}

/**
 * Which pipeline a client serves — selects the Anthropic model. Outreach
 * is the default so every existing call site keeps its model; the applier
 * surfaces opt in explicitly.
 */
export type LlmPipeline = "outreach" | "applier" | "navigation";

/** Providers without prefix caching get the context inline, same order. */
function foldContext(system: string, context: string[] | undefined): string {
  if (!context || context.length === 0) return system;
  return `${system}\n\n${context.join("\n\n")}`;
}

export class OpenAiEmailClient implements EmailLlmClient {
  private readonly client: OpenAI;
  private readonly model: string;

  constructor(model?: string) {
    const cfg = getConfig();
    if (!cfg.openaiApiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set — outreach generation needs it in .env",
      );
    }
    this.client = new OpenAI({ apiKey: cfg.openaiApiKey });
    this.model = model ?? cfg.emailLlmModel;
  }

  async generateJson(input: LlmGenerateInput): Promise<LlmGenerateOutput> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      response_format: { type: "json_object" },
      ...(input.effort ? { reasoning_effort: input.effort } : {}),
      messages: [
        { role: "system", content: foldContext(input.system, input.context) },
        { role: "user", content: input.image ? [
          { type: "text", text: input.user },
          { type: "image_url", image_url: { url: `data:${input.image.mediaType};base64,${input.image.base64}` } },
        ] : input.user },
      ],
    }, { signal: input.signal });
    const text = response.choices[0]?.message?.content ?? "";
    const u = response.usage;
    return {
      text,
      model: response.model ?? this.model,
      ...(u
        ? {
            usage: {
              input_tokens: u.prompt_tokens,
              output_tokens: u.completion_tokens,
              ...(u.prompt_tokens_details?.cached_tokens !== undefined
                ? { cache_read_input_tokens: u.prompt_tokens_details.cached_tokens }
                : {}),
            },
          }
        : {}),
    };
  }
}

export class AnthropicLlmClient implements EmailLlmClient {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly cacheTtl: CacheTtl | undefined;

  constructor(model?: string, cacheTtl?: CacheTtl) {
    const cfg = getConfig();
    if (!cfg.anthropicApiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is not set — the Anthropic LLM client needs it in .env",
      );
    }
    this.client = new Anthropic({ apiKey: cfg.anthropicApiKey });
    this.model = model ?? cfg.anthropicLlmModel;
    this.cacheTtl = cacheTtl;
  }

  async generateJson(input: LlmGenerateInput): Promise<LlmGenerateOutput> {
    const response = await this.client.messages.create(
      buildAnthropicRequest(input, this.model, this.cacheTtl),
      { signal: input.signal },
    );
    return readAnthropicResponse(response, this.model);
  }
}

/**
 * Kimi K3 (Moonshot AI) via its OpenAI-compatible chat-completions API.
 * K3 specifics honored here: sampling params (temperature/top_p) are fixed
 * server-side and must be omitted; reasoning is always on, so effort is
 * pinned LOW — every consumer sends short structured-JSON tasks where max
 * (the default) only burns paid reasoning tokens; reasoning arrives in a
 * separate `reasoning_content` field, so `message.content` is already the
 * clean answer (fence-stripping kept as cheap defense).
 */
export class KimiLlmClient implements EmailLlmClient {
  private readonly client: OpenAI;
  private readonly model: string;

  constructor(model?: string) {
    const cfg = getConfig();
    if (!cfg.moonshotApiKey) {
      throw new Error(
        "MOONSHOT_API_KEY is not set — the Kimi LLM client needs it in .env",
      );
    }
    this.client = new OpenAI({
      apiKey: cfg.moonshotApiKey,
      baseURL: "https://api.moonshot.ai/v1",
    });
    this.model = model ?? cfg.kimiLlmModel;
  }

  async generateJson(input: LlmGenerateInput): Promise<LlmGenerateOutput> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      response_format: { type: "json_object" },
      reasoning_effort: input.effort ?? "low",
      max_completion_tokens: 8192,
      messages: [
        {
          role: "system",
          content: foldContext(`${input.system}\n\n${JSON_ONLY}`, input.context),
        },
        { role: "user", content: input.image ? [
          { type: "text", text: input.user },
          { type: "image_url", image_url: { url: `data:${input.image.mediaType};base64,${input.image.base64}` } },
        ] : input.user },
      ],
    }, { signal: input.signal });
    const text = response.choices[0]?.message?.content ?? "";
    const u = response.usage;
    return {
      text: stripJsonFences(text),
      model: response.model ?? this.model,
      ...(u
        ? {
            usage: {
              input_tokens: u.prompt_tokens,
              output_tokens: u.completion_tokens,
            },
          }
        : {}),
    };
  }
}

/**
 * True when a model is REACHABLE — a provider key, or the proxy — the
 * shared precondition every flag-gated LLM surface checks before
 * constructing a client. With the proxy this says "configured", not
 * "signed in": a missing session surfaces as a parked surface with its
 * real reason, which is more useful than "no key".
 */
export function hasLlmKey(
  cfg?: Pick<AppConfig, "anthropicApiKey" | "openaiApiKey" | "moonshotApiKey"> &
    Partial<Pick<AppConfig, "llmProvider" | "llmProxyUrl">>,
): boolean {
  const c = cfg ?? getConfig();
  if (c.llmProvider === "proxy") return Boolean(c.llmProxyUrl);
  return Boolean(c.anthropicApiKey ?? c.openaiApiKey ?? c.moonshotApiKey);
}

/** Human-readable name of what hasLlmKey() looks for, for skip notes. */
export const LLM_KEY_HINT =
  "ANTHROPIC_API_KEY, OPENAI_API_KEY, or MOONSHOT_API_KEY (or LLM_PROVIDER=proxy with LLM_PROXY_URL)";

/** What the proxy meters a call as when the call site did not say. Never a routed-down surface. */
function defaultSurface(pipeline: LlmPipeline): ProxySurface {
  if (pipeline === "navigation") return "navigation";
  if (pipeline === "applier") return "screener_predict";
  return "outreach";
}

/**
 * The one production client factory. LLM_PROVIDER, when set, wins and its
 * key must exist (loud refusal otherwise — a forced provider silently
 * swapped for another would falsify every artifact's model attribution).
 * Unset: Anthropic preferred, then OpenAI, then Kimi. Throws when no key
 * is configured (callers gate with hasLlmKey()).
 *
 * `pipeline` picks the Anthropic model only: "applier" (screener + essay
 * surfaces) runs ANTHROPIC_APPLIER_MODEL, "outreach" (the default, so an
 * unqualified call keeps today's behavior) runs ANTHROPIC_LLM_MODEL. The
 * OpenAI and Kimi providers have one model each.
 *
 * `surface` names the call for the metering proxy and the ledger. It
 * changes nothing for the direct providers. Through the proxy it is what
 * lets the server route the four pick-from-a-list surfaces to a cheaper
 * model; an unnamed call falls back to a surface that is never routed
 * down, so forgetting it costs money, not quality.
 */
export function makeLlmClient(pipeline: LlmPipeline = "outreach", surface?: ProxySurface): EmailLlmClient {
  const cfg = getConfig();
  const anthropicModel =
    pipeline === "navigation" ? cfg.navAgentModel ?? cfg.anthropicLlmModel : pipeline === "applier" ? cfg.anthropicApplierModel : cfg.anthropicLlmModel;
  const openaiModel = pipeline === "navigation" ? cfg.navAgentModel ?? cfg.emailLlmModel : cfg.emailLlmModel;
  const kimiModel = pipeline === "navigation" ? cfg.navAgentModel ?? cfg.kimiLlmModel : cfg.kimiLlmModel;
  const named = surface ?? defaultSurface(pipeline);
  // The applier resends the same about-me and answer bank form after form.
  const cacheTtl = pipeline === "applier" ? cfg.llmCacheTtlApplier : undefined;
  const ledger = (client: EmailLlmClient, provider: string, model: string) =>
    withLlmCallLedger(client, provider, model, named);
  if (cfg.llmProvider === "proxy") {
    if (!cfg.llmProxyUrl) {
      throw new Error("LLM_PROVIDER=proxy requires LLM_PROXY_URL");
    }
    return ledger(
      new ProxyLlmClient({
        baseUrl: cfg.llmProxyUrl,
        model: anthropicModel,
        surface: named,
        ...(cacheTtl ? { cacheTtl } : {}),
        ...(process.env["CODE_VERSION"] ? { clientVersion: process.env["CODE_VERSION"] } : {}),
      }),
      "proxy",
      anthropicModel,
    );
  }
  if (cfg.llmProvider === "anthropic")
    return ledger(new AnthropicLlmClient(anthropicModel, cacheTtl), "anthropic", anthropicModel);
  if (cfg.llmProvider === "openai")
    return ledger(new OpenAiEmailClient(openaiModel), "openai", openaiModel);
  if (cfg.llmProvider === "kimi")
    return ledger(new KimiLlmClient(kimiModel), "kimi", kimiModel);
  if (cfg.anthropicApiKey)
    return ledger(new AnthropicLlmClient(anthropicModel, cacheTtl), "anthropic", anthropicModel);
  if (cfg.openaiApiKey)
    return ledger(new OpenAiEmailClient(openaiModel), "openai", openaiModel);
  if (cfg.moonshotApiKey)
    return ledger(new KimiLlmClient(kimiModel), "kimi", kimiModel);
  throw new Error(
    `no LLM provider key configured — set ${LLM_KEY_HINT} in .env`,
  );
}
