import Anthropic from "@anthropic-ai/sdk";
import type { ProxySurface } from "../cloud/llmProxyPolicy.js";
import { resolveSessionProvider, type SessionProvider } from "../cloud/session.js";
import { buildAnthropicRequest, readAnthropicResponse, type CacheTtl } from "./anthropicRequest.js";
import type { EmailLlmClient, LlmGenerateInput, LlmGenerateOutput } from "./emailLlm.js";
import { currentLlmContext } from "./llmCallContext.js";

/**
 * The model, through the metering proxy (plan B2).
 *
 * The desktop app holds no provider key. It sends the SAME request the
 * direct client sends (`buildAnthropicRequest`) to the proxy, identified by
 * the signed-in user's own session token; the proxy meters it, enforces the
 * quota, may route a pick-from-a-list surface to a cheaper model, and
 * passes the provider's answer back untouched.
 *
 * What the engine must never do is crash a form because the proxy said no.
 * Every refusal here is one of two named errors, and every model surface
 * already parks its work on a thrown client error:
 *
 *   LlmQuotaExhaustedError    the user is out of free applications, or hit
 *                             a ceiling. Retrying cannot help.
 *   LlmProxyUnavailableError  the proxy or the provider is down, or the
 *                             session could not be renewed. Bounded retries
 *                             happened already.
 */
export class LlmQuotaExhaustedError extends Error {
  readonly remaining: number;
  constructor(message: string, remaining = 0) {
    super(message);
    this.name = "LlmQuotaExhaustedError";
    this.remaining = remaining;
  }
}

export class LlmProxyUnavailableError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "LlmProxyUnavailableError";
    this.status = status;
  }
}

/** True for the two errors that mean "the model is not available to this user right now". */
export function isLlmProxyRefusal(err: unknown): err is LlmQuotaExhaustedError | LlmProxyUnavailableError {
  return err instanceof LlmQuotaExhaustedError || err instanceof LlmProxyUnavailableError;
}

export const PROXY_MAX_ATTEMPTS = 3;
const PROXY_BACKOFF_MS = [2_000, 4_000, 8_000] as const;
const PROXY_MAX_RETRY_AFTER_MS = 30_000;
/** Under the proxy's own 60 s edge ceiling plus its 55 s provider budget. */
const PROXY_REQUEST_TIMEOUT_MS = 70_000;

export const HEADER_SURFACE = "x-dispatch-surface";
export const HEADER_APPLICATION_ID = "x-dispatch-application-id";
export const HEADER_CLIENT_VERSION = "x-dispatch-client-version";
export const HEADER_MODEL = "x-dispatch-model";

export type ProxyLlmClientOptions = {
  baseUrl: string;
  /** Advisory: the proxy decides what actually runs. */
  model: string;
  surface: ProxySurface;
  cacheTtl?: CacheTtl;
  clientVersion?: string;
  session?: SessionProvider;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** `retry-after` in seconds, as milliseconds; null when absent or unusable. */
function retryAfterMs(headers: Headers | undefined): number | null {
  const raw = headers?.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(PROXY_MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
}

function remainingFrom(err: InstanceType<typeof Anthropic.APIError>): number {
  const body = err.error as { error?: { remaining?: unknown } } | undefined;
  const n = body?.error?.remaining;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export class ProxyLlmClient implements EmailLlmClient {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly surface: ProxySurface;
  private readonly cacheTtl: CacheTtl | undefined;
  private readonly clientVersion: string | undefined;
  private readonly sessionOverride: SessionProvider | undefined;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private session: SessionProvider | null = null;

  constructor(options: ProxyLlmClientOptions) {
    this.client = new Anthropic({
      baseURL: options.baseUrl.replace(/\/+$/, ""),
      // The SDK insists on a credential; the proxy ignores this one. The
      // real identity is the per-request Authorization header below.
      apiKey: "proxy",
      // Retries are ours: bounded, and they must renew the session.
      maxRetries: 0,
      timeout: PROXY_REQUEST_TIMEOUT_MS,
      ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    });
    this.model = options.model;
    this.surface = options.surface;
    this.cacheTtl = options.cacheTtl;
    this.clientVersion = options.clientVersion;
    this.sessionOverride = options.session;
    this.sleep = options.sleep ?? defaultSleep;
  }

  private sessionProvider(): SessionProvider {
    // Resolved on first use, so constructing a client never touches a file
    // or the network.
    this.session ??= this.sessionOverride ?? resolveSessionProvider();
    return this.session;
  }

  private async token(): Promise<string> {
    try {
      return await this.sessionProvider().getAccessToken();
    } catch (err) {
      throw new LlmProxyUnavailableError(
        `no usable session for the model proxy: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async generateJson(input: LlmGenerateInput): Promise<LlmGenerateOutput> {
    const params = buildAnthropicRequest(input, this.model, this.cacheTtl);
    const applicationId = currentLlmContext()?.applicationId;
    let refreshed = false;

    for (let attempt = 1; ; attempt++) {
      const token = await this.token();
      try {
        const { data, response } = await this.client.messages
          .create(params, {
            ...(input.signal ? { signal: input.signal } : {}),
            headers: {
              Authorization: `Bearer ${token}`,
              [HEADER_SURFACE]: this.surface,
              ...(applicationId ? { [HEADER_APPLICATION_ID]: applicationId } : {}),
              ...(this.clientVersion ? { [HEADER_CLIENT_VERSION]: this.clientVersion } : {}),
            },
          })
          .withResponse();
        const out = readAnthropicResponse(data, this.model);
        const ran = response.headers.get(HEADER_MODEL);
        return ran ? { ...out, model: ran } : out;
      } catch (err) {
        if (input.signal?.aborted) throw err;
        if (!(err instanceof Anthropic.APIError)) {
          throw new LlmProxyUnavailableError(
            `the model proxy could not be reached: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`,
          );
        }
        const status = typeof err.status === "number" ? err.status : null;

        if (status === 402) {
          throw new LlmQuotaExhaustedError(
            "the model proxy refused this call: the free quota or a spending ceiling is used up",
            remainingFrom(err),
          );
        }
        if (status === 401 && !refreshed) {
          // The token expired between the check and the call: renew once.
          refreshed = true;
          try {
            await this.sessionProvider().refresh();
          } catch (refreshErr) {
            throw new LlmProxyUnavailableError(
              `the session could not be renewed: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`,
              401,
            );
          }
          attempt -= 1;
          continue;
        }

        const wait = retryAfterMs(err.headers as Headers | undefined);
        // A 429 with no retry-after is a daily ceiling, not a burst limit:
        // waiting a few seconds cannot help, so it is not retried.
        const retryable = status === 503 || status === 529 || (status === 429 && wait !== null);
        if (retryable && attempt < PROXY_MAX_ATTEMPTS) {
          await this.sleep(wait ?? PROXY_BACKOFF_MS[attempt - 1] ?? 8_000, input.signal);
          continue;
        }
        if (status === 429) {
          throw new LlmQuotaExhaustedError("the model proxy refused this call: a daily ceiling was reached");
        }
        throw new LlmProxyUnavailableError(
          `the model proxy answered HTTP ${status ?? "?"} after ${attempt} attempt(s)`,
          status,
        );
      }
    }
  }
}
