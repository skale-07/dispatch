import {
  createProxyHandler,
  type AdmitRequest,
  type AdmitResult,
  type ProxyDeps,
  type ProxyLogEntry,
  type ProxyRequest,
  type ProxyResponse,
  type UpstreamResponse,
  type UsageRow,
} from "./handler.js";
import { errorEnvelope, isAdmitRefusalReason, type UpstreamRequestBody } from "../llmProxyPolicy.js";
import { DEFAULT_OPENAI_MODEL, buildOpenAiUpstream } from "./openaiUpstream.js";
import {
  JwksCache,
  decodeJwtUnverified,
  fetchSupabaseJwks,
  supabaseIssuer,
  verifyJwt,
} from "../supabaseJwt.js";

/**
 * AWS Lambda adapter for the LLM proxy (plan valiant-orbiting-torvalds,
 * Part B-A "Compute"): Function URL event (payload format 2.0) in,
 * ProxyRequest to the handler, ProxyResponse back out.
 *
 * Secrets: the Lambda's environment holds only the NAME of a Secrets
 * Manager secret (`PROXY_SECRET_NAME`) — never a key. The secret's value
 * is env-file text (KEY=VALUE lines), read once per cold start.
 *
 * Reading it needs SigV4, which means the AWS SDK. It is NOT an npm
 * dependency of this repo: the Lambda nodejs22.x runtime provides AWS SDK
 * v3, so `@aws-sdk/client-secrets-manager` is imported dynamically at
 * first use and must stay EXTERNAL in the bundle (deploy/aws/proxy/
 * build.mjs marks `@aws-sdk/*` external). The specifier is held in a
 * constant so neither the typechecker nor a bundler tries to resolve a
 * package that is not installed locally.
 *
 * Importing this module does nothing: every dep is built inside the
 * first invocation (`handler`), and a failed cold start is retried by the
 * next invocation rather than cached.
 */

// ---------------------------------------------------------------------------
// Event mapping
// ---------------------------------------------------------------------------

/** The part of a Function URL (payload 2.0) event the proxy reads. */
export type LambdaFunctionUrlEvent = {
  version?: string;
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string; path?: string } };
  body?: string | null;
  isBase64Encoded?: boolean;
};

export type LambdaFunctionUrlResult = {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: false;
};

export function eventToProxyRequest(event: LambdaFunctionUrlEvent): ProxyRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (typeof value === "string") headers[name.toLowerCase()] = value;
  }
  const raw = event.body ?? "";
  return {
    method: event.requestContext?.http?.method ?? "",
    path: event.rawPath ?? event.requestContext?.http?.path ?? "",
    headers,
    body: event.isBase64Encoded === true ? Buffer.from(raw, "base64").toString("utf8") : raw,
  };
}

export function proxyResponseToResult(response: ProxyResponse): LambdaFunctionUrlResult {
  return {
    statusCode: response.status,
    headers: { ...response.headers },
    body: response.body,
    isBase64Encoded: false,
  };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** KEY=VALUE lines → a map. Comments, blanks and `export ` prefixes are tolerated. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = (match[2] ?? "").trim();
    if (key === undefined) continue;
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2] ?? "";
    out[key] = value;
  }
  return out;
}

/** Where model calls go. `UPSTREAM` in the secret; unset means anthropic. */
export const PROXY_UPSTREAMS = ["anthropic", "openai"] as const;
export type ProxyUpstream = (typeof PROXY_UPSTREAMS)[number];

export type ProxyConfig = {
  upstream: ProxyUpstream;
  /** Present when upstream is anthropic. */
  anthropicApiKey: string;
  /** Present when upstream is openai. */
  openaiApiKey: string;
  /** OpenAI models behind the two routing tiers (openai upstream only). */
  openaiChooseModel: string;
  openaiWriteModel: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  originVerifySecret: string;
  blockedClientVersions: string[];
};

export const REQUIRED_PROXY_CONFIG_KEYS = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "ORIGIN_VERIFY_SECRET",
] as const;

/** The provider key each upstream needs; the other provider's key may be absent. */
export const UPSTREAM_KEY_NAME: Readonly<Record<ProxyUpstream, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

/** Refuses to build a config with a hole in it; names the KEYS, never a value. */
export function loadProxyConfig(values: Record<string, string | undefined>): ProxyConfig {
  const read = (key: string): string => (values[key] ?? "").trim();
  const upstreamRaw = read("UPSTREAM") || "anthropic";
  if (!(PROXY_UPSTREAMS as readonly string[]).includes(upstreamRaw)) {
    throw new Error(`UPSTREAM must be one of ${PROXY_UPSTREAMS.join(", ")}`);
  }
  const upstream = upstreamRaw as ProxyUpstream;
  const required = [UPSTREAM_KEY_NAME[upstream], ...REQUIRED_PROXY_CONFIG_KEYS];
  const missing = required.filter((key) => read(key) === "");
  if (missing.length > 0) {
    throw new Error(`LLM proxy config is missing: ${missing.join(", ")}`);
  }
  const supabaseUrl = read("SUPABASE_URL").replace(/\/+$/, "");
  if (!/^https:\/\//.test(supabaseUrl)) throw new Error("SUPABASE_URL must be an https URL");
  const modelId = (key: string, fallback: string): string => {
    const value = read(key) || fallback;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error(`${key} must be a model id`);
    return value;
  };
  return {
    upstream,
    anthropicApiKey: read("ANTHROPIC_API_KEY"),
    openaiApiKey: read("OPENAI_API_KEY"),
    openaiChooseModel: modelId("OPENAI_MODEL_CHOOSE", DEFAULT_OPENAI_MODEL),
    openaiWriteModel: modelId("OPENAI_MODEL_WRITE", DEFAULT_OPENAI_MODEL),
    supabaseUrl,
    supabaseServiceRoleKey: read("SUPABASE_SERVICE_ROLE_KEY"),
    originVerifySecret: read("ORIGIN_VERIFY_SECRET"),
    blockedClientVersions: read("PROXY_BLOCKED_CLIENT_VERSIONS")
      .split(/[,\s]+/)
      .map((v) => v.trim())
      .filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Real deps
// ---------------------------------------------------------------------------

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";
const JWKS_TTL_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = 8_000;

type FetchLike = typeof fetch;

async function callRpc(
  fetchImpl: FetchLike,
  config: ProxyConfig,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: config.supabaseServiceRoleKey,
      authorization: `Bearer ${config.supabaseServiceRoleKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  // The status is the whole diagnosis we keep; the body may echo arguments.
  if (!response.ok) throw new Error(`${name} failed: HTTP ${response.status}`);
  const text = await response.text();
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${name} returned a non-JSON body`);
  }
}

/** `proxy_admit` answers one JSON object (or a one-row set); anything else is an outage. */
export function parseAdmitResult(raw: unknown): AdmitResult {
  const row: unknown = Array.isArray(raw) ? raw[0] : raw;
  if (typeof row !== "object" || row === null) throw new Error("proxy_admit returned no row");
  const r = row as Record<string, unknown>;
  const remainingRaw = r["remaining"];
  const remaining =
    typeof remainingRaw === "number" && Number.isFinite(remainingRaw) && remainingRaw > 0
      ? Math.floor(remainingRaw)
      : 0;
  const reason: unknown = r["reason"];
  if (r["allow"] === true) return { allow: true, remaining };
  if (r["allow"] === false && isAdmitRefusalReason(reason)) {
    return { allow: false, reason, remaining };
  }
  throw new Error("proxy_admit returned an unrecognised decision");
}

/**
 * The production deps over one config. `fetchImpl` is injectable so the
 * wiring can be exercised without a network.
 */
export function buildProxyDeps(config: ProxyConfig, fetchImpl: FetchLike = fetch): ProxyDeps {
  const issuer = supabaseIssuer(config.supabaseUrl);
  const jwks = new JwksCache(() => fetchSupabaseJwks(config.supabaseUrl), { ttlMs: JWKS_TTL_MS });

  const verifyToken = async (bearer: string): Promise<{ userId: string } | null> => {
    const decoded = decodeJwtUnverified(bearer);
    if (!decoded) return null;
    // A JWKS fetch failure throws: that is an outage (503), not a bad token.
    let keys = await jwks.get();
    const kid = decoded.header.kid;
    if (kid !== undefined && !keys.some((k) => k.kid === kid)) {
      keys = await jwks.refreshForUnknownKid();
    }
    try {
      const verified = verifyJwt(bearer, keys, { issuer, audience: "authenticated" });
      return { userId: verified.sub };
    } catch {
      return null;
    }
  };

  const admit = async (request: AdmitRequest): Promise<AdmitResult> =>
    parseAdmitResult(
      // Argument names are the SQL function's own (supabase/proposals/
      // 20260924000200_llm_proxy_metering.sql); llm-proxy-contract.test.ts
      // pins the two together.
      await callRpc(fetchImpl, config, "proxy_admit", {
        p_user: request.userId,
        p_application: request.applicationId,
        p_surface: request.surface,
      }),
    );

  const recordUsage = async (row: UsageRow): Promise<void> => {
    // The day is the database's (UTC), so no timestamp is sent.
    await callRpc(fetchImpl, config, "proxy_record_usage", {
      p_user: row.userId,
      p_application: row.applicationId,
      p_surface: row.surface,
      p_model: row.model,
      p_input: row.inputTokens,
      p_output: row.outputTokens,
      p_cache_read: row.cacheReadInputTokens,
      p_cache_write: row.cacheCreationInputTokens,
      p_est_microusd: row.estimatedMicroUsd,
    });
  };

  const callAnthropic = async (
    body: UpstreamRequestBody,
    signal: AbortSignal,
  ): Promise<UpstreamResponse> => {
    // The proxy sets every upstream header itself. Nothing the client sent
    // is forwarded — in particular no anthropic-beta.
    const response = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
      method: "POST",
      headers: {
        "x-api-key": config.anthropicApiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    return { status: response.status, headers, body: await response.text() };
  };

  const callUpstream =
    config.upstream === "openai"
      ? buildOpenAiUpstream(
          { apiKey: config.openaiApiKey, chooseModel: config.openaiChooseModel, writeModel: config.openaiWriteModel },
          fetchImpl,
        )
      : callAnthropic;

  return {
    verifyToken,
    admit,
    recordUsage,
    callUpstream,
    originVerifySecret: config.originVerifySecret,
    blockedClientVersions: config.blockedClientVersions,
    now: () => Date.now(),
    // One JSON line per call → CloudWatch Logs (metric filters read it).
    // Written raw: in Lambda's text log format console.* prefixes every
    // line (timestamp, request id, level), which breaks the JSON metric
    // filters in deploy/aws/observability.yaml.
    log: (entry: ProxyLogEntry) => {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    },
  };
}

// ---------------------------------------------------------------------------
// Cold start
// ---------------------------------------------------------------------------

/** The slice of AWS SDK v3 this module uses, typed structurally. */
type SecretsManagerModule = {
  SecretsManagerClient: new (config: Record<string, unknown>) => {
    send: (command: unknown) => Promise<{ SecretString?: string }>;
  };
  GetSecretValueCommand: new (input: { SecretId: string }) => unknown;
};

/**
 * Provided by the Lambda nodejs22.x runtime; external to the bundle.
 * Typed `string` (not the literal) so the import below is not resolved at
 * typecheck time against a package this repo does not install.
 */
const AWS_SECRETS_MANAGER_MODULE: string = "@aws-sdk/client-secrets-manager";

export async function readSecretEnvFile(secretName: string): Promise<string> {
  const sdk = (await import(AWS_SECRETS_MANAGER_MODULE)) as SecretsManagerModule;
  const client = new sdk.SecretsManagerClient({});
  const result = await client.send(new sdk.GetSecretValueCommand({ SecretId: secretName }));
  if (typeof result.SecretString !== "string" || result.SecretString === "") {
    throw new Error("the proxy secret has no SecretString");
  }
  return result.SecretString;
}

type Handle = (req: ProxyRequest) => Promise<ProxyResponse>;

let cold: Promise<Handle> | null = null;

async function coldStart(): Promise<Handle> {
  const secretName = (process.env["PROXY_SECRET_NAME"] ?? "").trim();
  if (secretName === "") throw new Error("PROXY_SECRET_NAME is not set");
  const config = loadProxyConfig(parseEnvFile(await readSecretEnvFile(secretName)));
  return createProxyHandler(buildProxyDeps(config));
}

export async function handler(event: LambdaFunctionUrlEvent): Promise<LambdaFunctionUrlResult> {
  let handle: Handle;
  try {
    cold ??= coldStart();
    handle = await cold;
  } catch (err) {
    // Not cached: the next invocation tries again (one attempt each).
    cold = null;
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        status: 503,
        refusal: "cold_start",
        note: (err instanceof Error ? err.message : String(err)).slice(0, 160),
      }),
    );
    return proxyResponseToResult({
      status: 503,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(errorEnvelope("overloaded_error", "the proxy is not configured")),
    });
  }
  return proxyResponseToResult(await handle(eventToProxyRequest(event)));
}
