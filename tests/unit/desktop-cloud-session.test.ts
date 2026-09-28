import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CloudSession, SHELL_REFRESH_MARGIN_S, type Sealer } from "../../desktop/main/cloudSession.js";
import { SESSION_REFRESH_MARGIN_S } from "../../src/cloud/session.js";

/**
 * The session the desktop shell holds (UNIT_CONFIRMED; no network, no
 * Electron — the sealer is a stand-in). What is pinned: nothing is kept
 * without the operating system's store; who the user is comes from the
 * identity service, not from the page; one renewal at a time; and a
 * refused renewal signs out while an unreachable service does not.
 */
const NOW_MS = Date.parse("2026-09-27T12:00:00Z");
const NOW_S = Math.floor(NOW_MS / 1000);
const ACCESS_A = "access-aaaaaaaaaaaaaaaaaaaaaaaa";
const ACCESS_B = "access-bbbbbbbbbbbbbbbbbbbbbbbb";
const USER = { id: "0e5517ec-6e15-4fc6-98d4-c44a8eb18e73", email: "person@example.test" };

/** Reversible and recognisable: a sealed file must not contain the plain text. */
const sealer = (available = true): Sealer => ({
  available: () => available,
  seal: (plain) => Buffer.from(`sealed:${Buffer.from(plain, "utf8").toString("hex")}`, "utf8"),
  open: (sealed) => {
    const text = sealed.toString("utf8");
    if (!text.startsWith("sealed:")) throw new Error("not sealed by this store");
    return Buffer.from(text.slice("sealed:".length), "hex").toString("utf8");
  },
});

type Call = { url: string; method: string; headers: Headers; body: string };

function scripted(answers: Array<() => Response | Promise<Response>>): { calls: Call[]; fetchImpl: typeof fetch } {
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

describe("the desktop shell's session", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-shell-session-"));
    file = path.join(dir, "auth", "cloud-session.safestorage");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const make = (fetchImpl: typeof fetch, over: { sealer?: Sealer; supabaseUrl?: string; anonKey?: string } = {}) =>
    new CloudSession({
      file,
      sealer: over.sealer ?? sealer(),
      supabaseUrl: over.supabaseUrl ?? "https://project.example.test/",
      anonKey: over.anonKey ?? "publishable",
      fetchImpl,
      now: () => NOW_MS,
    });

  const handover = (expiresAt = NOW_S + 3600) => ({
    access_token: ACCESS_A,
    refresh_token: "refresh-1",
    expires_at: expiresAt,
    // what a page might add; none of it is trusted
    user: { id: "someone-else", email: "attacker@example.test" },
  });

  it("keeps a session only after the identity service says who it is", async () => {
    const { calls, fetchImpl } = scripted([() => ok(USER)]);
    const s = make(fetchImpl);
    const status = await s.set(handover());
    expect(status).toMatchObject({ signed_in: true, email: USER.email, user_id: USER.id, problem: null });
    expect(calls[0]?.url).toBe("https://project.example.test/auth/v1/user");
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${ACCESS_A}`);
    expect(calls[0]?.headers.get("apikey")).toBe("publishable");
  });

  it("what reaches the disk is sealed, and a new launch reads it back", async () => {
    const { fetchImpl } = scripted([() => ok(USER)]);
    await make(fetchImpl).set(handover());
    const onDisk = fs.readFileSync(file, "utf8");
    expect(onDisk.startsWith("sealed:")).toBe(true);
    for (const secret of [ACCESS_A, "refresh-1", USER.email]) expect(onDisk).not.toContain(secret);

    const next = make(scripted([() => ok({})]).fetchImpl);
    next.load();
    expect(next.status()).toMatchObject({ signed_in: true, email: USER.email });
    expect(await next.current()).toEqual({ access_token: ACCESS_A, expires_at: NOW_S + 3600 });
  });

  it("a refused or unreadable hand-over keeps nothing", async () => {
    const refused = make(scripted([() => new Response("{}", { status: 401 })]).fetchImpl);
    await expect(refused.set(handover())).rejects.toThrow(/refused this session/);
    expect(refused.status().signed_in).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    const s = make(scripted([() => ok(USER)]).fetchImpl);
    for (const bad of [null, "token", {}, { access_token: ACCESS_A }, { ...handover(), expires_at: "soon" }]) {
      await expect(s.set(bad), JSON.stringify(bad)).rejects.toThrow(/not a session/);
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it("without the operating system's store nothing is kept and the reason is given", async () => {
    const { calls, fetchImpl } = scripted([() => ok(USER)]);
    const s = make(fetchImpl, { sealer: sealer(false) });
    expect(s.status().problem).toMatch(/secure storage is not available/);
    await expect(s.set(handover())).rejects.toThrow(/secure storage is not available/);
    expect(calls).toHaveLength(0);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a build with no identity service says so instead of trying", async () => {
    const { calls, fetchImpl } = scripted([() => ok(USER)]);
    expect(make(fetchImpl, { supabaseUrl: "" }).status().problem).toMatch(/no identity service/);
    expect(make(fetchImpl, { supabaseUrl: "http://project.example.test" }).status().problem).toMatch(/no identity service/);
    expect(make(fetchImpl, { anonKey: " " }).status().problem).toMatch(/no publishable key/);
    expect(calls).toHaveLength(0);
  });

  it("hands out a token only while it has more than the margin left, and the margin exceeds the engine's", async () => {
    expect(SHELL_REFRESH_MARGIN_S).toBeGreaterThan(SESSION_REFRESH_MARGIN_S);
    const { calls, fetchImpl } = scripted([
      () => ok(USER),
      () => ok({ access_token: ACCESS_B, refresh_token: "refresh-2", expires_in: 3600 }),
    ]);
    const s = make(fetchImpl);
    await s.set(handover(NOW_S + SHELL_REFRESH_MARGIN_S - 1));
    expect(await s.current()).toEqual({ access_token: ACCESS_B, expires_at: NOW_S + 3600 });
    expect(calls[1]?.url).toBe("https://project.example.test/auth/v1/token?grant_type=refresh_token");
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ refresh_token: "refresh-1" });
    // the renewed pair replaced the old one on disk
    const reread = make(scripted([() => ok({})]).fetchImpl);
    reread.load();
    expect(await reread.current()).toEqual({ access_token: ACCESS_B, expires_at: NOW_S + 3600 });
  });

  it("concurrent callers share one renewal", async () => {
    let release: (r: Response) => void = () => undefined;
    const { calls, fetchImpl } = scripted([
      () => ok(USER),
      () => new Promise<Response>((resolve) => (release = resolve)),
    ]);
    const s = make(fetchImpl);
    await s.set(handover(NOW_S + 10));
    const all = Promise.all([s.current(), s.refresh(), s.current()]);
    await new Promise((r) => setTimeout(r, 5));
    release(ok({ access_token: ACCESS_B, refresh_token: "refresh-2", expires_at: NOW_S + 3600 }));
    const results = await all;
    expect(results.map((r) => r?.access_token)).toEqual([ACCESS_B, ACCESS_B, ACCESS_B]);
    expect(calls.filter((c) => c.url.includes("grant_type=refresh_token"))).toHaveLength(1);
  });

  it("a refused renewal signs out; an unreachable service does not", async () => {
    const refused = scripted([() => ok(USER), () => new Response("{}", { status: 400 })]);
    const a = make(refused.fetchImpl);
    await a.set(handover(NOW_S + 10));
    expect(await a.current()).toBeNull();
    expect(a.status().signed_in).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    const offline = scripted([
      () => ok(USER),
      () => {
        throw new Error("getaddrinfo ENOTFOUND");
      },
    ]);
    const b = make(offline.fetchImpl);
    await b.set(handover(NOW_S + 10));
    expect(await b.current()).toBeNull(); // nothing stale is handed out
    expect(b.status().signed_in).toBe(true); // and the user is not thrown out
    expect(fs.existsSync(file)).toBe(true);
  });

  it("signing out while a renewal is in flight does not bring the session back", async () => {
    let release: (r: Response) => void = () => undefined;
    const { fetchImpl } = scripted([() => ok(USER), () => new Promise<Response>((resolve) => (release = resolve))]);
    const s = make(fetchImpl);
    await s.set(handover(NOW_S + 10));
    const pending = s.refresh();
    await new Promise((r) => setTimeout(r, 5));
    s.clear();
    release(ok({ access_token: ACCESS_B, refresh_token: "refresh-2", expires_at: NOW_S + 3600 }));
    expect(await pending).toBeNull();
    expect(s.status().signed_in).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a file this store did not seal, or that holds something else, is signed out — not a crash", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const content of ["garbage", "sealed:zz", `sealed:${Buffer.from('{"user_id":"x"}').toString("hex")}`]) {
      fs.writeFileSync(file, content);
      const s = make(scripted([() => ok({})]).fetchImpl);
      expect(() => s.load()).not.toThrow();
      expect(s.status().signed_in, content).toBe(false);
    }
  });

  it("not signed in is null, and no request is made", async () => {
    const { calls, fetchImpl } = scripted([() => ok({})]);
    const s = make(fetchImpl);
    s.load();
    expect(await s.current()).toBeNull();
    expect(await s.refresh()).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
