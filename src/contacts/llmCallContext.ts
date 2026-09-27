import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which application a model call belongs to (plan B2).
 *
 * The metering proxy counts calls and cost per application — that is how the
 * free quota and the per-application ceiling are enforced on the server —
 * but a call site deep inside a form fill does not know which application
 * it is serving and should not have to be told through every signature.
 * The pipeline sets this once where it starts working an application, and
 * the proxy client and the ledger read it.
 *
 * Absent context is normal and means "no application": the outreach worker,
 * failure triage sweeps and the healer run outside any one application, and
 * the proxy meters those against the daily ceilings only.
 */
export type LlmCallContext = {
  applicationId: string;
};

const storage = new AsyncLocalStorage<LlmCallContext>();

export function withLlmContext<T>(context: LlmCallContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentLlmContext(): LlmCallContext | null {
  return storage.getStore() ?? null;
}
