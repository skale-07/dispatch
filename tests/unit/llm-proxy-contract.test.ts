import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildProxyDeps,
  loadProxyConfig,
  REQUIRED_PROXY_CONFIG_KEYS,
  UPSTREAM_KEY_NAME,
} from "../../src/cloud/llmProxy/lambdaAdapter.js";
import type { ProxyLogEntry } from "../../src/cloud/llmProxy/handler.js";

/**
 * The proxy's three contracts (UNIT_CONFIRMED). The adapter, the SQL and the
 * infrastructure were written separately; each of these has already been
 * wrong once (2026-09-27: the adapter sent `p_user_id` to a function that
 * takes `p_user`, read a secret key the env file does not define, and logged
 * a field the metric filters do not read). Nothing here touches a network.
 */
const repoRoot = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), "utf8").replace(/\r\n/g, "\n");

/** The parameter names of `public.<name>(...)` as the SQL declares them. */
function sqlParams(sql: string, name: string): string[] {
  const start = sql.indexOf(`create or replace function public.${name}(`);
  expect(start, `${name} is declared`).toBeGreaterThanOrEqual(0);
  const open = sql.indexOf("(", start);
  const close = sql.indexOf(")", open);
  return sql
    .slice(open + 1, close)
    .split(",")
    .map((p) => p.trim().split(/\s+/)[0] ?? "")
    .filter((p) => p !== "");
}

describe("adapter ↔ SQL: the RPC arguments are the function's own parameters", () => {
  const sql = read("supabase/migrations/20260924000200_llm_proxy_metering.sql");
  const config = loadProxyConfig({
    ANTHROPIC_API_KEY: randomBytes(24).toString("hex"),
    SUPABASE_URL: "https://project.example.test",
    SUPABASE_SERVICE_ROLE_KEY: randomBytes(24).toString("hex"),
    ORIGIN_VERIFY_SECRET: randomBytes(24).toString("hex"),
  });

  function capture(): { calls: { url: string; keys: string[] }[]; fetchImpl: typeof fetch } {
    const calls: { url: string; keys: string[] }[] = [];
    const fetchImpl = (async (input: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: String(input), keys: Object.keys(body) });
      return new Response(JSON.stringify({ allow: true, reason: null, remaining: 3 }), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("proxy_admit", async () => {
    const { calls, fetchImpl } = capture();
    const deps = buildProxyDeps(config, fetchImpl);
    const decision = await deps.admit({ userId: "u", applicationId: "a", surface: "essay" });
    expect(decision.allow).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://project.example.test/rest/v1/rpc/proxy_admit");
    expect([...(calls[0]?.keys ?? [])].sort()).toEqual([...sqlParams(sql, "proxy_admit")].sort());
  });

  it("proxy_record_usage", async () => {
    const { calls, fetchImpl } = capture();
    const deps = buildProxyDeps(config, fetchImpl);
    await deps.recordUsage({
      userId: "u",
      applicationId: null,
      surface: "outreach",
      model: "claude-sonnet-5",
      inputTokens: 1,
      outputTokens: 2,
      cacheReadInputTokens: 3,
      cacheCreationInputTokens: 4,
      estimatedMicroUsd: 5,
      at: new Date(0).toISOString(),
    });
    expect(calls[0]?.url).toBe("https://project.example.test/rest/v1/rpc/proxy_record_usage");
    expect([...(calls[0]?.keys ?? [])].sort()).toEqual([...sqlParams(sql, "proxy_record_usage")].sort());
  });
});

describe("adapter ↔ infra: the secret and the log line", () => {
  it("every key the adapter requires is named in the example env file, with no value", () => {
    const example = read("deploy/aws/proxy.env.example");
    const names = example
      .split("\n")
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => l.slice(0, l.indexOf("=")));
    for (const key of REQUIRED_PROXY_CONFIG_KEYS) expect(names, key).toContain(key);
    // The provider key of EACH upstream the function accepts, and the switch itself.
    for (const key of [...Object.values(UPSTREAM_KEY_NAME), "UPSTREAM"]) expect(names, key).toContain(key);
    for (const line of example.split("\n").filter((l) => /^[A-Z_]+=/.test(l))) {
      const value = line.slice(line.indexOf("=") + 1).trim();
      expect(["", "anthropic"], line).toContain(value);
    }
  });

  it("every field a metric filter reads is a field the proxy logs", () => {
    const logged: Record<keyof ProxyLogEntry, true> = {
      at: true,
      user: true,
      surface: true,
      application_id: true,
      model_requested: true,
      model_used: true,
      input_tokens: true,
      output_tokens: true,
      cache_read_input_tokens: true,
      cache_creation_input_tokens: true,
      estimated_micro_usd: true,
      ms: true,
      status: true,
      refusal: true,
      upstream_status: true,
      note: true,
    };
    const yaml = read("deploy/aws/observability.yaml");
    const referenced = new Set([...yaml.matchAll(/\$\.([a-z_]+)/g)].map((m) => m[1] ?? ""));
    expect(referenced.size).toBeGreaterThan(0);
    for (const field of referenced) expect(Object.keys(logged), `$.${field}`).toContain(field);
  });
});
