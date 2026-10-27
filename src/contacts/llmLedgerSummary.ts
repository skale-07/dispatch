/**
 * Pure summary over LLM call-ledger lines (artifacts/llm/calls-*.jsonl,
 * src/contacts/llmCallLedger.ts): calls, tokens and list-price dollars per
 * surface and per application. The desktop live check and
 * `sitemap:savings` both read it; the proxy's own metering is the invoice.
 */
export const LIST_PRICES_PER_MTOK: Record<string, { input: number; output: number; read: number; write: number }> = {
  opus: { input: 5, output: 25, read: 0.5, write: 6.25 },
  sonnet: { input: 3, output: 15, read: 0.3, write: 3.75 },
  haiku: { input: 1, output: 5, read: 0.1, write: 1.25 },
};

export type LedgerLine = {
  ts?: string;
  provider?: string;
  model?: string;
  surface?: string;
  proxy_surface?: string;
  application_id?: string;
  ok?: boolean;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_creation?: { ephemeral_1h_input_tokens?: number };
  };
};

export type LedgerBucket = {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  model: string;
};

export type LedgerSummary = {
  calls: number;
  cost_usd: number;
  by_surface: Record<string, LedgerBucket>;
  by_application: Record<string, LedgerBucket>;
};

export function modelFamily(model: string | undefined): "haiku" | "sonnet" | "opus" {
  return /haiku/i.test(model ?? "") ? "haiku" : /sonnet/i.test(model ?? "") ? "sonnet" : "opus";
}

export function lineCostUsd(line: LedgerLine): number {
  const p = LIST_PRICES_PER_MTOK[modelFamily(line.model)]!;
  const u = line.usage ?? {};
  const oneHour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const writes = u.cache_creation_input_tokens ?? 0;
  return (
    ((u.input_tokens ?? 0) * p.input +
      (u.output_tokens ?? 0) * p.output +
      (u.cache_read_input_tokens ?? 0) * p.read +
      (writes - oneHour) * p.write +
      oneHour * p.input * 2) /
    1e6
  );
}

export function parseLedgerLines(text: string): LedgerLine[] {
  const out: LedgerLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LedgerLine);
    } catch {
      // a torn line is dropped, like the desktop report always did
    }
  }
  return out;
}

export function summarizeLlmLedger(lines: LedgerLine[], window: { since?: string; until?: string } = {}): LedgerSummary {
  const summary: LedgerSummary = { calls: 0, cost_usd: 0, by_surface: {}, by_application: {} };
  const bump = (bucket: Record<string, LedgerBucket>, key: string, line: LedgerLine, cost: number): void => {
    const b = (bucket[key] ??= { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, model: modelFamily(line.model) });
    const u = line.usage ?? {};
    b.calls += 1;
    b.input_tokens += u.input_tokens ?? 0;
    b.output_tokens += u.output_tokens ?? 0;
    b.cache_read_tokens += u.cache_read_input_tokens ?? 0;
    b.cache_write_tokens += u.cache_creation_input_tokens ?? 0;
    b.cost_usd += cost;
  };
  for (const line of lines) {
    if (window.since && (line.ts ?? "") < window.since) continue;
    if (window.until && (line.ts ?? "") > window.until) continue;
    const cost = lineCostUsd(line);
    summary.calls += 1;
    summary.cost_usd += cost;
    bump(summary.by_surface, line.proxy_surface ?? (line.surface ?? "?").slice(0, 32), line, cost);
    bump(summary.by_application, line.application_id ?? "(none)", line, cost);
  }
  return summary;
}

export function renderLedgerSummary(summary: LedgerSummary): string {
  const lines = Object.entries(summary.by_surface)
    .sort((a, z) => z[1].cost_usd - a[1].cost_usd)
    .map(([k, b]) => `    ${k.padEnd(28)} ${String(b.calls).padStart(4)} calls  $${b.cost_usd.toFixed(3)}  (${b.model})`);
  return `${summary.calls} model calls, $${summary.cost_usd.toFixed(3)} at list prices (the proxy's own metering is the invoice):\n${lines.join("\n")}`;
}
