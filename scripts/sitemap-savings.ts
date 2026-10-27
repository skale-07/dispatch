import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../src/config/index.js";
import { closeDatabase, migrate, openDatabase } from "../src/storage/db/client.js";
import { parseLedgerLines, summarizeLlmLedger } from "../src/contacts/llmLedgerSummary.js";

/**
 * npm run sitemap:savings -- --split-at <iso> [--before <iso>] [--after <iso>]
 *
 * Scores the site-map predictions against the record, per window:
 *   phase C   navigation_attempts rows with an agent: runs that started on
 *             jobright.ai, median/max jobright steps (sidecar counter after
 *             the change; recomputed from agent-trace.jsonl hosts before it),
 *             mean agent steps, resolved rate, start moves, hints, tokens.
 *   supervisor ledger lines whose surface is navigation: input vs cache-read
 *             tokens and the cache-read share.
 * Nothing here changes state; it reads SQLite, artifacts/llm and
 * artifacts/navigation.
 */
const args = process.argv.slice(2);
const flag = (k: string): string | undefined => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};
const splitAt = flag("split-at");
const before = { since: flag("before") ?? "1970-01-01T00:00:00.000Z", until: splitAt ?? flag("after") ?? new Date().toISOString() };
const after = { since: splitAt ?? flag("after") ?? new Date().toISOString(), until: "9999-12-31T23:59:59.999Z" };
if (!splitAt && !flag("after")) {
  console.error("sitemap:savings: give --split-at <iso> (the commit time) or --after <iso>");
  process.exit(2);
}
const cfg = getConfig();

type Row = {
  created_at: string;
  run_id: string;
  start_host: string | null;
  resolved: number;
  agent_steps: number | null;
  agent_jobright_steps: number | null;
  agent_start_moved: number | null;
  agent_site_hints: number | null;
  agent_input_tokens: number | null;
  agent_cache_read_tokens: number | null;
  trace_relpath: string | null;
};

function jobrightStepsFromTrace(relpath: string | null): number | null {
  if (!relpath) return null;
  const file = path.join(cfg.artifactsDir, relpath);
  if (!fs.existsSync(file)) return null;
  let n = 0;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { event?: string; host?: string };
      if (e.event === "step" && typeof e.host === "string" && e.host.endsWith("jobright.ai")) n += 1;
    } catch {
      // torn line
    }
  }
  return n;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function phaseC(rows: Row[]) {
  const agentRuns = rows.filter((r) => r.agent_steps !== null);
  const fromJobright = agentRuns.filter((r) => (r.start_host ?? "").endsWith("jobright.ai"));
  const jr = fromJobright.map((r) => r.agent_jobright_steps ?? jobrightStepsFromTrace(r.trace_relpath)).filter((n): n is number => n !== null);
  const tokens = agentRuns.map((r) => r.agent_input_tokens).filter((n): n is number => n !== null);
  return {
    agent_runs: agentRuns.length,
    started_on_jobright: fromJobright.length,
    jobright_steps: { n: jr.length, median: median(jr), max: jr.length ? Math.max(...jr) : null, zero: jr.filter((x) => x === 0).length },
    mean_agent_steps: agentRuns.length ? agentRuns.reduce((a, r) => a + (r.agent_steps ?? 0), 0) / agentRuns.length : null,
    resolved_rate: agentRuns.length ? agentRuns.filter((r) => r.resolved === 1).length / agentRuns.length : null,
    start_moved: agentRuns.filter((r) => r.agent_start_moved === 1).length,
    with_hints: agentRuns.filter((r) => r.agent_site_hints === 1).length,
    sidecar_input_tokens: tokens.length ? { runs: tokens.length, mean: tokens.reduce((a, b) => a + b, 0) / tokens.length } : null,
  };
}

function supervisor(window: { since: string; until: string }) {
  const dir = path.join(cfg.artifactsDir, "llm");
  if (!fs.existsSync(dir)) return null;
  const lines = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .flatMap((f) => parseLedgerLines(fs.readFileSync(path.join(dir, f), "utf8")))
    .filter((l) => /navigation/i.test(l.proxy_surface ?? l.surface ?? ""));
  const s = summarizeLlmLedger(lines, window);
  const totals = Object.values(s.by_surface).reduce((a, b) => ({ input: a.input + b.input_tokens, read: a.read + b.cache_read_tokens, write: a.write + b.cache_write_tokens }), { input: 0, read: 0, write: 0 });
  return { calls: s.calls, cost_usd: Number(s.cost_usd.toFixed(4)), input_tokens: totals.input, cache_read_tokens: totals.read, cache_write_tokens: totals.write, cache_read_share: totals.input + totals.read > 0 ? Number((totals.read / (totals.input + totals.read)).toFixed(3)) : null };
}

const db = openDatabase();
migrate(db);
try {
  const all = db.prepare(`SELECT created_at, run_id, start_host, resolved, agent_steps, agent_jobright_steps, agent_start_moved, agent_site_hints, agent_input_tokens, agent_cache_read_tokens, trace_relpath FROM navigation_attempts ORDER BY created_at`).all() as Row[];
  const inWindow = (w: { since: string; until: string }) => all.filter((r) => r.created_at >= w.since && r.created_at <= w.until);
  const out = {
    windows: { before, after },
    phase_c: { before: phaseC(inWindow(before)), after: phaseC(inWindow(after)) },
    supervisor: { before: supervisor(before), after: supervisor(after) },
    predictions: [
      "1. after: jobright_steps.median <= 2 (0 where start_moved) and mean_agent_steps down >= 30% vs before",
      "2. after: supervisor cache_read_share >= 0.6",
      "3. after: at least one A2_sitemap_control resolution in artifacts/navigation/*/report.json phase_trace",
    ],
  };
  console.log(JSON.stringify(out, null, 2));
} finally {
  closeDatabase(db);
}
