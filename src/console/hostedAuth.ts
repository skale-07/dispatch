import type { IncomingMessage } from "node:http";
import {
  decodeJwtUnverified,
  fetchSupabaseJwks,
  JwksCache,
  supabaseIssuer,
  verifyJwt,
  type Jwk,
  type VerifiedJwt,
} from "../cloud/supabaseJwt.js";

/**
 * Hosted-mode request security for the operator console
 * (docs/roadmap/cloud-deploy.md, "Hosted-auth design"). ADDITIVE and
 * fail-closed: nothing here runs unless CONSOLE_HOSTED_MODE_ENABLED is
 * true; local mode (security.ts — loopback Host pin + per-boot token) is
 * untouched byte-for-byte and never learns about this module.
 *
 * Hosted mode replaces BOTH local checks:
 *   - Host header must match an explicit allowlist of deployed hostnames
 *     (config, not code) — the DNS-rebinding guard for a public bind.
 *   - EVERY /api request (GET included — no "reads are safe because
 *     loopback" assumption) must carry a Supabase Auth JWT whose signature
 *     verifies against the project's JWKS, whose issuer is the project,
 *     whose audience is `authenticated`, which is unexpired, and whose
 *     `sub` is in the operator allowlist. The engine DB is single-tenant
 *     (the operator's), so only the operator's own cloud account(s) pass.
 *   - Mutations are refused outright: the hosted console is read-only in
 *     v0 (the per-boot token path does not exist in hosted mode, and no
 *     JWT unlocks a POST).
 *
 * Zero dependencies: JWS verification uses node:crypto directly (ES256 —
 * what Supabase issues for asymmetric-key projects — and RS256). The pure
 * JWT primitives live in src/cloud/supabaseJwt.ts (the AWS LLM proxy
 * verifies the same tokens without importing the console); they are
 * re-exported here by name so every importer of this module is untouched.
 */

export {
  decodeJwtUnverified,
  jwkToKeyObject,
  verifyJwt,
  JwksCache,
  fetchSupabaseJwks,
  supabaseIssuer,
} from "../cloud/supabaseJwt.js";
export type {
  Jwk,
  JwtClaims,
  VerifiedJwt,
  JwtVerifyOptions,
} from "../cloud/supabaseJwt.js";

/** Comma/whitespace-separated list → trimmed, lowercased, de-duplicated. */
export function parseList(raw: string | undefined): string[] {
  return [...new Set((raw ?? "").split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/** Host header (port stripped, lowercased) must be one of the deployed hostnames. */
export function checkAllowedHost(req: IncomingMessage, allowedHosts: string[]): boolean {
  const host = req.headers.host;
  if (!host) return false;
  const name = host.replace(/:\d+$/, "").toLowerCase();
  return name !== "" && allowedHosts.includes(name);
}

export function bearerFromRequest(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token === "" ? null : token;
}

export type HostedAuthConfig = {
  supabaseUrl: string;
  allowedHosts: string[];
  allowedUserIds: string[];
};

export type HostedAuthResult =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 403; error: string };

/**
 * The hosted-mode gate for one API request. Pure over its inputs apart
 * from the JWKS cache; never throws for a bad token — it classifies.
 */
export class HostedAuthenticator {
  private readonly jwks: JwksCache;
  private readonly issuer: string;

  constructor(
    private readonly config: HostedAuthConfig,
    deps: { fetchJwks?: () => Promise<Jwk[]>; now?: () => number } = {},
  ) {
    this.issuer = supabaseIssuer(config.supabaseUrl);
    this.jwks = new JwksCache(
      deps.fetchJwks ?? (() => fetchSupabaseJwks(config.supabaseUrl)),
      { ...(deps.now ? { now: deps.now } : {}) },
    );
    this.now = deps.now ?? (() => Date.now());
  }

  private readonly now: () => number;

  async authenticate(req: IncomingMessage): Promise<HostedAuthResult> {
    const token = bearerFromRequest(req);
    if (token === null) return { ok: false, status: 401, error: "missing bearer token" };
    const decoded = decodeJwtUnverified(token);
    if (!decoded) return { ok: false, status: 401, error: "malformed token" };

    let keys: Jwk[];
    try {
      keys = await this.jwks.get();
      const kid = decoded.header.kid;
      if (kid !== undefined && !keys.some((k) => k.kid === kid)) {
        keys = await this.jwks.refreshForUnknownKid();
      }
    } catch (err) {
      return {
        ok: false,
        status: 401,
        error: `signing keys unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let verified: VerifiedJwt;
    try {
      verified = verifyJwt(token, keys, {
        issuer: this.issuer,
        audience: "authenticated",
        now: this.now,
      });
    } catch (err) {
      return { ok: false, status: 401, error: err instanceof Error ? err.message : String(err) };
    }
    if (!this.config.allowedUserIds.includes(verified.sub.toLowerCase())) {
      return { ok: false, status: 403, error: "user not allowed on this console" };
    }
    return { ok: true, userId: verified.sub };
  }
}
