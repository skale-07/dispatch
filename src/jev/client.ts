/**
 * A client for TypeSafe's Jev decisions API — scaffold (operator,
 * 2026-10-03: "claude → jev → refined context → claude").
 *
 * Jev is not a language model: it takes a state (text or JSON) and typed
 * questions and returns typed answers with probabilities. Input is priced
 * at a small fraction of a language model's and output is free, so it can
 * read a whole page snapshot and say which few parts matter, and the
 * language model then reads only those. It generates no text and takes
 * no action here: every answer it gives is a ranking over things this
 * code already found on the page, and the language model still chooses.
 *
 * Fail closed: no key, no flag, or any error ⇒ `null`, and the caller
 * proceeds exactly as before. Bounded: one request, one timeout, no
 * retries (a refinement that is late is worth less than none).
 *
 * Shape from the published docs (Cloudflare Workers AI page for
 * `typesafe/jev`, OpenRouter's decisions guide), 2026-10-03. The response
 * is validated before use; a field the docs did not promise is ignored.
 */
import { z } from "zod";

export const JEV_DEFAULT_URL = "https://openrouter.ai/api/alpha/decisions";
export const JEV_DEFAULT_MODEL = "typesafe/jev";
/** State plus questions must fit the documented window with room to spare. */
export const JEV_MAX_STATE_CHARS = 60_000;

export type JevQuestion =
  | { type: "noul"; instructions: string; criteria: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type JevRequest = {
  model: string;
  input: { state: string | Record<string, unknown>; questions: Record<string, JevQuestion> };
};

const answerSchema = z
  .object({
    type: z.enum(["noul", "choice", "score"]),
    noul: z.number().min(0).max(1).optional(),
    choice: z.string().optional(),
    score: z.number().optional(),
    confidence: z.number().min(0).max(1).optional(),
    probabilities: z.record(z.string(), z.number()).optional(),
  })
  .passthrough();

export const jevResponseSchema = z
  .object({
    model: z.string().optional(),
    answers: z.record(z.string(), answerSchema),
    usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(), cost: z.number().optional() }).partial().optional(),
  })
  .passthrough();

export type JevAnswer = z.infer<typeof answerSchema>;
export type JevResponse = z.infer<typeof jevResponseSchema>;

export type JevClientOptions = {
  apiKey: string;
  url?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Told about every call, for the ledger. Never given the key or the state. */
  onCall?: (record: { ok: boolean; ms: number; input_tokens: number | null; questions: number; error?: string }) => void;
};

export type JevResult = { ok: true; response: JevResponse; ms: number } | { ok: false; reason: string; ms: number };

export class JevClient {
  private readonly url: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: JevClientOptions) {
    if (!options.apiKey || options.apiKey.trim() === "") throw new Error("JevClient needs an API key");
    this.url = options.url ?? JEV_DEFAULT_URL;
    this.model = options.model ?? JEV_DEFAULT_MODEL;
    this.timeoutMs = options.timeoutMs ?? 4000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** One decisions request. Never throws: a failure is a result the caller can ignore. */
  async decide(input: JevRequest["input"]): Promise<JevResult> {
    const started = Date.now();
    const questions = Object.keys(input.questions).length;
    const stateChars = typeof input.state === "string" ? input.state.length : JSON.stringify(input.state).length;
    if (questions === 0) return { ok: false, reason: "no questions", ms: 0 };
    if (stateChars > JEV_MAX_STATE_CHARS) return { ok: false, reason: `state is ${stateChars} characters; the limit here is ${JEV_MAX_STATE_CHARS}`, ms: 0 };
    const body: JevRequest = { model: this.model, input };
    try {
      // The signal covers a real transport; the race covers one that ignores it.
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), this.timeoutMs).unref?.());
      const res = await Promise.race([
        this.fetchImpl(this.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.options.apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        }),
        timeout,
      ]);
      const ms = Date.now() - started;
      if (!res.ok) {
        const reason = `jev answered ${res.status}`;
        this.options.onCall?.({ ok: false, ms, input_tokens: null, questions, error: reason });
        return { ok: false, reason, ms };
      }
      const parsed = jevResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        this.options.onCall?.({ ok: false, ms, input_tokens: null, questions, error: "unexpected response shape" });
        return { ok: false, reason: "unexpected response shape", ms };
      }
      this.options.onCall?.({ ok: true, ms, input_tokens: parsed.data.usage?.input_tokens ?? null, questions });
      return { ok: true, response: parsed.data, ms };
    } catch (err) {
      const ms = Date.now() - started;
      const reason = err instanceof Error ? (err.name === "TimeoutError" ? `no answer within ${this.timeoutMs} ms` : err.message.split("\n")[0] ?? "failed") : String(err);
      this.options.onCall?.({ ok: false, ms, input_tokens: null, questions, error: reason });
      return { ok: false, reason, ms };
    }
  }
}
