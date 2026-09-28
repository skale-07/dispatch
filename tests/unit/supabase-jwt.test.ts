import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeJwtUnverified, JwksCache, supabaseIssuer, verifyJwt, type Jwk } from "../../src/cloud/supabaseJwt.js";

/**
 * The token verifier the model proxy uses (src/cloud/supabaseJwt.ts).
 * These tests came from the hosted console's suite, which was removed
 * with the hosted engine (2026-09-28); the verifier itself did not
 * change. Tokens here are signed with a throwaway ES256 keypair — the
 * same JWS shape (alg/kid header, iss/aud/sub/exp claims) Supabase Auth
 * issues, verified by the same node:crypto path.
 */

const SUPABASE_URL = "https://testref.supabase.co";
const ISSUER = supabaseIssuer(SUPABASE_URL);
const OPERATOR_UID = "11111111-2222-3333-4444-555555555555";
const STRANGER_UID = "99999999-8888-7777-6666-555555555555";

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

function keypair(kid: string): { jwk: Jwk; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as Jwk;
  return { jwk: { ...jwk, kid, alg: "ES256", use: "sig" }, privateKey };
}

function sign(
  privateKey: KeyObject,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(claims));
  const signer = createSign("sha256");
  signer.update(`${h}.${p}`);
  const sig = signer.sign({ key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64url(sig)}`;
}

const NOW = 1_800_000_000_000; // fixed clock (ms)
function claimsFor(sub: string, overrides: Record<string, unknown> = {}) {
  return {
    iss: ISSUER,
    aud: "authenticated",
    sub,
    role: "authenticated",
    iat: NOW / 1000 - 60,
    exp: NOW / 1000 + 3600,
    ...overrides,
  };
}

const KEY = keypair("kid-1");
const OTHER = keypair("kid-other");

describe("verifyJwt (UNIT_CONFIRMED)", () => {
  const opts = { issuer: ISSUER, audience: "authenticated", now: () => NOW };

  it("accepts a well-formed ES256 token from a JWKS key", () => {
    const token = sign(KEY.privateKey, { alg: "ES256", kid: "kid-1", typ: "JWT" }, claimsFor(OPERATOR_UID));
    const out = verifyJwt(token, [KEY.jwk], opts);
    expect(out.sub).toBe(OPERATOR_UID);
    expect(out.claims.role).toBe("authenticated");
  });

  it("rejects a token signed by a different key, and a tampered payload", () => {
    const foreign = sign(OTHER.privateKey, { alg: "ES256", kid: "kid-1" }, claimsFor(OPERATOR_UID));
    expect(() => verifyJwt(foreign, [KEY.jwk], opts)).toThrow(/bad signature/);
    const good = sign(KEY.privateKey, { alg: "ES256", kid: "kid-1" }, claimsFor(STRANGER_UID));
    const [h, , s] = good.split(".") as [string, string, string];
    const tampered = `${h}.${b64url(JSON.stringify(claimsFor(OPERATOR_UID)))}.${s}`;
    expect(() => verifyJwt(tampered, [KEY.jwk], opts)).toThrow(/bad signature/);
  });

  it("rejects alg=none, HS256, unknown kid, expiry, wrong issuer, wrong audience, missing sub", () => {
    const none = `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(claimsFor(OPERATOR_UID)))}.`;
    expect(() => verifyJwt(none, [KEY.jwk], opts)).toThrow(/malformed|unsupported/);
    const hs = `${b64url(JSON.stringify({ alg: "HS256" }))}.${b64url(JSON.stringify(claimsFor(OPERATOR_UID)))}.${b64url("x")}`;
    expect(() => verifyJwt(hs, [KEY.jwk], opts)).toThrow(/unsupported alg: HS256/);
    const unknownKid = sign(KEY.privateKey, { alg: "ES256", kid: "nope" }, claimsFor(OPERATOR_UID));
    expect(() => verifyJwt(unknownKid, [KEY.jwk], opts)).toThrow(/no matching signing key/);
    const expired = sign(KEY.privateKey, { alg: "ES256", kid: "kid-1" }, claimsFor(OPERATOR_UID, { exp: NOW / 1000 - 120 }));
    expect(() => verifyJwt(expired, [KEY.jwk], opts)).toThrow(/expired/);
    const issuer = sign(KEY.privateKey, { alg: "ES256", kid: "kid-1" }, claimsFor(OPERATOR_UID, { iss: "https://evil.example/auth/v1" }));
    expect(() => verifyJwt(issuer, [KEY.jwk], opts)).toThrow(/issuer/);
    const aud = sign(KEY.privateKey, { alg: "ES256", kid: "kid-1" }, claimsFor(OPERATOR_UID, { aud: "anon" }));
    expect(() => verifyJwt(aud, [KEY.jwk], opts)).toThrow(/audience/);
    const nosub = sign(KEY.privateKey, { alg: "ES256", kid: "kid-1" }, claimsFor(OPERATOR_UID, { sub: "" }));
    expect(() => verifyJwt(nosub, [KEY.jwk], opts)).toThrow(/sub/);
  });

  it("decodeJwtUnverified rejects non-JWS shapes", () => {
    expect(decodeJwtUnverified("abc")).toBeNull();
    expect(decodeJwtUnverified("a.b")).toBeNull();
    expect(decodeJwtUnverified("a.b.c.d")).toBeNull();
    expect(decodeJwtUnverified("!!.b.c")).toBeNull();
  });
});

describe("JwksCache (UNIT_CONFIRMED, bounded refresh)", () => {
  it("fetches once within the TTL and rate-limits unknown-kid refreshes", async () => {
    let clock = NOW;
    let fetches = 0;
    const cache = new JwksCache(
      async () => {
        fetches += 1;
        return [KEY.jwk];
      },
      { ttlMs: 10_000, minRefreshMs: 5_000, now: () => clock },
    );
    await cache.get();
    await cache.get();
    expect(fetches).toBe(1);
    await cache.refreshForUnknownKid();
    await cache.refreshForUnknownKid(); // within minRefreshMs ⇒ no fetch
    expect(fetches).toBe(2);
    clock += 11_000;
    await cache.get(); // TTL elapsed
    expect(fetches).toBe(3);
  });
});
