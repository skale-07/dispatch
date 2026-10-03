/**
 * The Jev client the navigation supervisor uses, or null.
 *
 * Null unless three things are true: JEV_ENABLED (a fail-closed capability
 * flag), a JEV_API_KEY, and JEV_NAVIGATION_MODE other than "off". The
 * desktop build cannot grant the flag yet — the key would have to be
 * relayed by the model proxy, which does not relay Jev — so today this is
 * a checkout with the operator's own key, in shadow mode first.
 *
 * Every call is written to the same ledger as the model calls
 * (provider "jev"), so the cost analysis sees it beside what it saved.
 */
import { appendLlmCallRecord } from "../contacts/llmCallLedger.js";
import { getConfig } from "../config/index.js";
import { JEV_DEFAULT_MODEL, JEV_DEFAULT_URL, JevClient } from "./client.js";
import type { NavigationMode } from "./navigationRefiner.js";

export const JEV_NAVIGATION_SURFACE = "jev navigation refine: which control, which frame, is the form here";

export function jevNavigationClient(): JevClient | null {
  const cfg = getConfig();
  if (!cfg.jevEnabled || !cfg.jevApiKey || cfg.jevNavigationMode === "off") return null;
  const model = cfg.jevModel || JEV_DEFAULT_MODEL;
  return new JevClient({
    apiKey: cfg.jevApiKey,
    url: cfg.jevApiUrl || JEV_DEFAULT_URL,
    model,
    onCall: (r) =>
      appendLlmCallRecord({
        ts: new Date().toISOString(),
        provider: "jev",
        model,
        surface: JEV_NAVIGATION_SURFACE,
        input_chars: 0,
        output_chars: 0,
        duration_ms: r.ms,
        ok: r.ok,
        ...(r.error ? { error: r.error } : {}),
        ...(r.input_tokens !== null ? { usage: { input_tokens: r.input_tokens, output_tokens: 0 } } : {}),
      }),
  });
}

export function jevNavigationMode(): NavigationMode {
  return getConfig().jevNavigationMode;
}
