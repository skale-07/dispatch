import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consoleSessionProvider,
  fileSessionProvider,
  SESSION_REFRESH_MARGIN_S,
  SessionUnavailableError,
} from "../../src/cloud/session.js";

/**
 * The signed-in user's session as the engine sees it (UNIT_CONFIRMED, no
 * network). Two sources, one rule: a token is handed out only while it has
 * more than the refresh margin left, so a form that takes twelve minutes
 * never outlives the token it started with.
 */
const NOW_MS = Date.parse("2026-09-27T12:00:00Z");
const NOW_S = Math.floor(NOW_MS / 1000);
const ACCESS_A = "access-aaaaaaaaaaaaaaaaaaaaaaaa";
const ACCESS_B = "access-bbbbbbbbbbbbbbbbbbbbbbbb";

type Call = { url: string; method: string; headers: Headers; body: string };

function scripted(answers: Array<() => Response>): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl = (async (input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers((init?.headers ?? {}) as Record<string, string>),
      body: String(init?.body ?? ""),
    });
    const next = answers[Math.min(i, answers.length - 1)];
    i += 1;
    if (!next) throw new Error("no scripted answer");
    return next();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

describe("the desktop shell's session (the shell is the only refresher)", () => {
  it("asks the shell once and reuses the token while it is fresh", async () => {
    const { calls, fetchImpl } = scripted([() => ok({ access_token: ACCESS_A, expires_at: NOW_S + 3600 })]);
    const s = consoleSessionProvider({ consoleUrl: "http://127.0.0.1:51234/", consoleToken: "boot", fetchImpl, now: () => NOW_MS });
    expect(await s.getAccessToken()).toBe(ACCESS_A);
    expect(await s.getAccessToken()).toBe(ACCESS_A);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:51234/api/desktop/session/token");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer boot");
  });

  it("asks again once the token is inside the refresh margin", async () => {
    const { calls, fetchImpl } = scripted([
      () => ok({ access_token: ACCESS_A, expires_at: NOW_S + SESSION_REFRESH_MARGIN_S - 1 }),
      () => ok({ access_token: ACCESS_B, expires_at: NOW_S + 3600 }),
    ]);
    const s = consoleSessionProvider({ consoleUrl: "http://127.0.0.1:51234", consoleToken: "boot", fetchImpl, now: () => NOW_MS });
    expect(await s.getAccessToken()).toBe(ACCESS_A);
    expect(await s.getAccessToken()).toBe(ACCESS_B);
    expect(calls).toHaveLength(2);
  });

  it("refresh is a POST the shell performs, and its token replaces the cached one", async () => {
    const { calls, fetchImpl } = scripted([
      () => ok({ access_token: ACCESS_A, expires_at: NOW_S + 3600 }),
      () => ok({ access_token: ACCESS_B, expires_at: NOW_S + 3600 }),
    ]);
    const s = consoleSessionProvider({ consoleUrl: "http://127.0.0.1:51234", consoleToken: "boot", fetchImpl, now: () => NOW_MS });
    await s.getAccessToken();
    await s.refresh();
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.url).toBe("http://127.0.0.1:51234/api/desktop/session/refresh");
    expect(await s.getAccessToken()).toBe(ACCESS_B);
  });

  it("not signed in is said plainly, and an unusable answer is refused", async () => {
    const signedOut = scripted([() => new Response("{}", { status: 401 })]);
    const a = consoleSessionProvider({ consoleUrl: "http://127.0.0.1:1", consoleToken: "boot", fetchImpl: signedOut.fetchImpl });
    await expect(a.getAccessToken()).rejects.toThrow(/not signed in/);

    const empty = scripted([() => ok({ expires_at: NOW_S + 3600 })]);
    const b = consoleSessionProvider({ consoleUrl: "http://127.0.0.1:1", consoleToken: "boot", fetchImpl: empty.fetchImpl });
    await expect(b.getAccessToken()).rejects.toBeInstanceOf(SessionUnavailableError);
  });
});

describe("a checkout's session file", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-session-"));
    file = path.join(dir, "cloud", "session.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (value: unknown): void => fs.writeFileSync(file, JSON.stringify(value));
  const make = (fetchImpl: typeof fetch) =>
    fileSessionProvider({ file, supabaseUrl: "https://project.example.test/", anonKey: "publishable", fetchImpl, now: () => NOW_MS });

  it("a fresh token is returned without touching the network", async () => {
    write({ access_token: ACCESS_A, refresh_token: "refresh-1", expires_at: NOW_S + 3600 });
    const { calls, fetchImpl } = scripted([() => ok({})]);
    expect(await make(fetchImpl).getAccessToken()).toBe(ACCESS_A);
    expect(calls).toHaveLength(0);
  });

  it("a stale token is renewed with the publishable key, and the file keeps the new pair", async () => {
    write({ access_token: ACCESS_A, refresh_token: "refresh-1", expires_at: NOW_S + 10 });
    const { calls, fetchImpl } = scripted([
      () => ok({ access_token: ACCESS_B, refresh_token: "refresh-2", expires_at: NOW_S + 3600 }),
    ]);
    expect(await make(fetchImpl).getAccessToken()).toBe(ACCESS_B);
    expect(calls[0]?.url).toBe("https://project.example.test/auth/v1/token?grant_type=refresh_token");
    expect(calls[0]?.headers.get("apikey")).toBe("publishable");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ refresh_token: "refresh-1" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      access_token: ACCESS_B,
      refresh_token: "refresh-2",
      expires_at: NOW_S + 3600,
    });
  });

  it("a refused renewal says to sign in again and leaves the file alone", async () => {
    const before = { access_token: ACCESS_A, refresh_token: "refresh-1", expires_at: NOW_S + 10 };
    write(before);
    const { fetchImpl } = scripted([() => new Response("{}", { status: 400 })]);
    await expect(make(fetchImpl).getAccessToken()).rejects.toThrow(/sign in again/);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(before);
  });

  it("no file, a broken file and a file without a refresh token are each named", async () => {
    const { fetchImpl } = scripted([() => ok({})]);
    await expect(make(fetchImpl).getAccessToken()).rejects.toThrow(/no session file/);
    fs.writeFileSync(file, "{not json");
    await expect(make(fetchImpl).getAccessToken()).rejects.toThrow(/not JSON/);
    write({ access_token: ACCESS_A, expires_at: NOW_S + 3600 });
    await expect(make(fetchImpl).getAccessToken()).rejects.toThrow(/no refresh token/);
  });

  it("no message carries a token", async () => {
    write({ access_token: ACCESS_A, refresh_token: "refresh-secret-value", expires_at: NOW_S + 10 });
    const { fetchImpl } = scripted([() => new Response("{}", { status: 500 })]);
    const err = (await make(fetchImpl)
      .getAccessToken()
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(ACCESS_A);
    expect(err.message).not.toContain("refresh-secret-value");
  });
});
