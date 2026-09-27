import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";

/**
 * Supabase Auth JWT verification — the pure primitives, extracted from
 * src/console/hostedAuth.ts (plan valiant-orbiting-torvalds, B1) so the
 * AWS LLM proxy can verify a user's access token without importing the
 * console. hostedAuth.ts re-exports every name here, unchanged in
 * behaviour, so its importers and its test never notice the move.
 *
 * Zero dependencies: JWS verification uses node:crypto directly (ES256 —
 * what Supabase issues for asymmetric-key projects — and RS256). Nothing
 * here touches an IncomingMessage, the config, or the filesystem; the one
 * network call (fetchSupabaseJwks) is injected into JwksCache by callers.
 */

export type Jwk = {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
};

export type JwtClaims = {
  sub?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  iat?: number;
  role?: string;
  email?: string;
  [key: string]: unknown;
};

export type VerifiedJwt = {
  sub: string;
  claims: JwtClaims;
};

export type JwtVerifyOptions = {
  issuer: string;
  audience: string;
  /** Seconds of clock skew tolerated on `exp`. */
  leewaySeconds?: number;
  now?: () => number;
};

const SUPPORTED_ALGS: Record<string, { hash: string; kty: string }> = {
  ES256: { hash: "sha256", kty: "EC" },
  RS256: { hash: "sha256", kty: "RSA" },
};

function b64urlDecode(s: string): Buffer {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

function parseJson(buf: Buffer): unknown {
  return JSON.parse(buf.toString("utf8"));
}

/** Split a compact JWS; returns null unless the shape is exactly three base64url parts. */
export function decodeJwtUnverified(
  token: string,
): { header: { alg?: string; kid?: string; typ?: string }; claims: JwtClaims; signingInput: string; signature: Buffer } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(h) || !/^[A-Za-z0-9_-]+$/.test(p) || !/^[A-Za-z0-9_-]+$/.test(s)) {
    return null;
  }
  try {
    const header = parseJson(b64urlDecode(h));
    const claims = parseJson(b64urlDecode(p));
    if (typeof header !== "object" || header === null) return null;
    if (typeof claims !== "object" || claims === null) return null;
    return {
      header: header as { alg?: string; kid?: string; typ?: string },
      claims: claims as JwtClaims,
      signingInput: `${h}.${p}`,
      signature: b64urlDecode(s),
    };
  } catch {
    return null;
  }
}

export function jwkToKeyObject(jwk: Jwk): KeyObject {
  return createPublicKey({ key: jwk as unknown as import("node:crypto").JsonWebKey, format: "jwk" });
}

/**
 * Verify a compact JWS against a key set. Returns the subject + claims or
 * throws with a specific, non-secret reason. Algorithm comes from the
 * TOKEN header but must be one of SUPPORTED_ALGS and must match the JWK's
 * key type — `alg: none` and HS* are rejected outright.
 */
export function verifyJwt(
  token: string,
  keys: Jwk[],
  options: JwtVerifyOptions,
): VerifiedJwt {
  const decoded = decodeJwtUnverified(token);
  if (!decoded) throw new Error("malformed token");
  const alg = decoded.header.alg ?? "";
  const spec = SUPPORTED_ALGS[alg];
  if (!spec) throw new Error(`unsupported alg: ${alg || "(none)"}`);

  const candidates = keys.filter(
    (k) =>
      k.kty === spec.kty &&
      (k.use === undefined || k.use === "sig") &&
      (k.alg === undefined || k.alg === alg) &&
      (decoded.header.kid === undefined || k.kid === decoded.header.kid),
  );
  if (candidates.length === 0) throw new Error("no matching signing key");

  const data = Buffer.from(decoded.signingInput, "utf8");
  const ok = candidates.some((jwk) => {
    try {
      const key = jwkToKeyObject(jwk);
      return alg === "ES256"
        ? cryptoVerify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, decoded.signature)
        : cryptoVerify("sha256", data, key, decoded.signature);
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error("bad signature");

  const c = decoded.claims;
  const now = Math.floor((options.now ?? (() => Date.now()))() / 1000);
  const leeway = options.leewaySeconds ?? 30;
  if (typeof c.exp !== "number") throw new Error("token has no exp");
  if (c.exp + leeway <= now) throw new Error("token expired");
  if (c.iss !== options.issuer) throw new Error("wrong issuer");
  const aud = Array.isArray(c.aud) ? c.aud : c.aud === undefined ? [] : [c.aud];
  if (!aud.includes(options.audience)) throw new Error("wrong audience");
  if (typeof c.sub !== "string" || c.sub === "") throw new Error("token has no sub");
  return { sub: c.sub, claims: c };
}

/**
 * JWKS cache with a TTL and a bounded refetch-on-unknown-kid (at most one
 * forced refresh per `minRefreshMs`) — no unbounded polling.
 */
export class JwksCache {
  private keys: Jwk[] = [];
  private fetchedAt = 0;
  private lastForcedRefresh = 0;

  constructor(
    private readonly fetchJwks: () => Promise<Jwk[]>,
    private readonly options: { ttlMs?: number; minRefreshMs?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return (this.options.now ?? (() => Date.now()))();
  }

  async get(): Promise<Jwk[]> {
    const ttl = this.options.ttlMs ?? 10 * 60_000;
    if (this.keys.length === 0 || this.now() - this.fetchedAt > ttl) {
      await this.refresh();
    }
    return this.keys;
  }

  /** Called when a token names a kid we do not hold; rate-limited. */
  async refreshForUnknownKid(): Promise<Jwk[]> {
    const min = this.options.minRefreshMs ?? 60_000;
    if (this.now() - this.lastForcedRefresh < min) return this.keys;
    this.lastForcedRefresh = this.now();
    await this.refresh();
    return this.keys;
  }

  private async refresh(): Promise<void> {
    const keys = await this.fetchJwks();
    if (!Array.isArray(keys)) throw new Error("JWKS response is not a key array");
    this.keys = keys;
    this.fetchedAt = this.now();
  }
}

export async function fetchSupabaseJwks(supabaseUrl: string): Promise<Jwk[]> {
  const base = supabaseUrl.replace(/\/+$/, "");
  const r = await fetch(`${base}/auth/v1/.well-known/jwks.json`);
  if (!r.ok) throw new Error(`JWKS fetch failed: HTTP ${r.status}`);
  const body = (await r.json()) as { keys?: Jwk[] };
  return body.keys ?? [];
}

export function supabaseIssuer(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/auth/v1`;
}
