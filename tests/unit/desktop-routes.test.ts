import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { buildDesktopRoutes, type DesktopRouteDeps } from "../../src/console/desktopRoutes.js";
import { defaultDesktopSettings, type DesktopSettings } from "../../src/console/desktopEnv.js";
import { AlreadyRunningError, type RunManager } from "../../src/console/runManager.js";
import { findRoute } from "../../src/console/routes.js";
import { isRunKind, RUN_KINDS } from "../../src/console/runRoutes.js";

/**
 * The desktop shell's own routes (UNIT_CONFIRMED; every dependency is a
 * seam, no browser and no network). What is pinned: the user's access token
 * is never readable without the console's bearer — GET included; settings
 * cannot grant a flag this build does not offer; and a sign-in check is
 * only started against a window that is open.
 */
const TOKEN = "boot-token-0123456789abcdef0123456789abcdef";

type Answer = { status: number; body: Record<string, unknown> };

type Harness = {
  call: (method: "GET" | "POST", url: string, body?: unknown, auth?: string | null) => Promise<Answer>;
  written: DesktopSettings[];
  started: Array<{ kind: string; params: Record<string, unknown> }>;
  launched: string[];
};

function harness(over: Partial<DesktopRouteDeps> & { reachable?: boolean; busy?: boolean; browser?: boolean } = {}): Harness {
  let stored = defaultDesktopSettings();
  const written: DesktopSettings[] = [];
  const started: Harness["started"] = [];
  const launched: string[] = [];
  const runManager = {
    start(input: { kind: string; params: Record<string, unknown> }) {
      if (over.busy) throw new AlreadyRunningError("run-busy");
      started.push({ kind: input.kind, params: input.params });
      return { id: "run-1", status: "pending" };
    },
  } as unknown as RunManager;
  const routes = buildDesktopRoutes({
    token: TOKEN,
    runManager,
    settings: {
      read: () => ({ settings: stored, problems: [] }),
      write: (next) => {
        stored = next;
        written.push(next);
      },
    },
    chrome: {
      probe: async () => over.reachable ?? false,
      launch: async (kind) => {
        launched.push(kind);
        return { reachable: true, launched: true, notes: [] };
      },
      locate: () => (over.browser === false ? null : { channel: "chrome", path: "/fake/browser" }),
      profileExists: () => false,
    },
    ...(over.session ? { session: over.session } : {}),
  });

  const call: Harness["call"] = async (method, url, body, auth = `Bearer ${TOKEN}`) => {
    const match = findRoute(routes, method, url);
    if (!match) return { status: 404, body: { error: "no route" } };
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Object.assign(
      (async function* () {
        for (const c of chunks) yield c;
      })(),
      { method, url, headers: { host: "127.0.0.1:51234", ...(auth ? { authorization: auth } : {}) } },
    ) as unknown as IncomingMessage;
    const out = { status: 0, text: "" };
    const res = {
      headersSent: false,
      writeHead(status: number) {
        out.status = status;
        return this;
      },
      end(chunk?: string | Buffer) {
        out.text = chunk === undefined ? "" : chunk.toString();
      },
    } as unknown as ServerResponse;
    await match.route.handler({ req, res, params: match.params, searchParams: new URLSearchParams() });
    return { status: out.status, body: JSON.parse(out.text || "{}") as Record<string, unknown> };
  };
  return { call, written, started, launched };
}

const session = (token: string | null) => ({
  current: async () => (token ? { access_token: token, expires_at: 1_900_000_000, refresh_token: "never-leaves" } : null),
  refresh: async () => (token ? { access_token: `${token}-renewed`, expires_at: 1_900_003_600 } : null),
});

describe("the user's session token", () => {
  it("is refused without the console's bearer, on GET as well as POST", async () => {
    const h = harness({ session: session("access-aaaa") });
    for (const auth of [null, "Bearer wrong", `Bearer ${TOKEN}x`, TOKEN]) {
      const get = await h.call("GET", "/api/desktop/session/token", undefined, auth);
      expect(get.status, String(auth)).toBe(401);
      expect(JSON.stringify(get.body)).not.toContain("access-aaaa");
      const post = await h.call("POST", "/api/desktop/session/refresh", {}, auth);
      expect(post.status, String(auth)).toBe(401);
      expect(JSON.stringify(post.body)).not.toContain("access-aaaa");
    }
  });

  it("with the bearer, returns the access token and its expiry — and nothing else", async () => {
    const h = harness({ session: session("access-aaaa") });
    const get = await h.call("GET", "/api/desktop/session/token");
    expect(get).toEqual({ status: 200, body: { access_token: "access-aaaa", expires_at: 1_900_000_000 } });
    const post = await h.call("POST", "/api/desktop/session/refresh", {});
    expect(post).toEqual({ status: 200, body: { access_token: "access-aaaa-renewed", expires_at: 1_900_003_600 } });
  });

  it("not signed in, or no sign-in in this shell at all, is 401 'not signed in'", async () => {
    for (const h of [harness({ session: session(null) }), harness()]) {
      const get = await h.call("GET", "/api/desktop/session/token");
      expect(get).toEqual({ status: 401, body: { error: "not signed in" } });
    }
  });
});

describe("settings", () => {
  it("start with everything off, and report one row per flag", async () => {
    const got = await harness().call("GET", "/api/desktop/settings");
    expect(got.status).toBe(200);
    expect((got.body["settings"] as DesktopSettings).live_mode).toBe(false);
    const rows = got.body["flags"] as Array<{ key: string; state: string }>;
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter((r) => r.state === "on")).toEqual([]);
    expect(rows.find((r) => r.key === "ARTIFACT_AUTOPUSH_ENABLED")?.state).toBe("forced_off");
  });

  it("a partial update keeps what it did not name", async () => {
    const h = harness();
    await h.call("POST", "/api/desktop/settings", { flags: { NAVIGATION_ENABLED: true } });
    const second = await h.call("POST", "/api/desktop/settings", { flags: { FORM_FILL_ENABLED: true }, ats_focus: "greenhouse" });
    expect(second.status).toBe(200);
    expect(h.written.at(-1)).toMatchObject({
      flags: { NAVIGATION_ENABLED: true, FORM_FILL_ENABLED: true },
      ats_focus: "greenhouse",
      live_mode: false,
    });
  });

  it("refuses a flag this build cannot grant, and writes nothing", async () => {
    const h = harness();
    for (const key of ["ARTIFACT_AUTOPUSH_ENABLED", "TRIAGE_ACT_ENABLED", "REMOTE_BROWSER_ENABLED", "NOT_A_FLAG"]) {
      const r = await h.call("POST", "/api/desktop/settings", { flags: { [key]: true } });
      expect(r.status, key).toBe(400);
      expect(JSON.stringify(r.body["problems"])).toContain(key);
    }
    expect(h.written).toEqual([]);
  });

  it("refuses a malformed value, and writes nothing", async () => {
    const h = harness();
    for (const body of [{ agent_cdp_port: 80 }, { browser_channel: "firefox" }, { live_mode: "yes" }, { flags: { NAVIGATION_ENABLED: "true" } }]) {
      expect((await h.call("POST", "/api/desktop/settings", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(h.written).toEqual([]);
  });
});

describe("the two browser windows", () => {
  it("status says where the window is, whether it answers, and which browser would be used", async () => {
    const r = await harness({ reachable: true }).call("GET", "/api/desktop/chrome/gmail/status");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: "gmail", reachable: true, profile_exists: false, browser: { channel: "chrome" } });
    expect(String(r.body["cdp_url"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("no browser installed is said plainly, and open does not try", async () => {
    const h = harness({ browser: false });
    const status = await h.call("GET", "/api/desktop/chrome/jobright/status");
    expect(status.body["browser"]).toBeNull();
    expect(String(status.body["problem"])).toMatch(/Install Google Chrome/);
    const open = await h.call("POST", "/api/desktop/chrome/jobright/open", {});
    expect(open.status).toBe(409);
    expect(h.launched).toEqual([]);
  });

  it("open starts that window", async () => {
    const h = harness();
    const r = await h.call("POST", "/api/desktop/chrome/jobright/open", {});
    expect(r.status).toBe(200);
    expect(h.launched).toEqual(["jobright"]);
  });

  it("any other name is not a window", async () => {
    const h = harness({ reachable: true });
    for (const name of ["linkedin", "outlook", "everyday", "jobright-cdp"]) {
      expect((await h.call("GET", `/api/desktop/chrome/${name}/status`)).status, name).toBe(404);
      expect((await h.call("POST", `/api/desktop/chrome/${name}/open`, {})).status, name).toBe(404);
      expect((await h.call("POST", `/api/desktop/chrome/${name}/verify`, {})).status, name).toBe(404);
    }
    expect(h.launched).toEqual([]);
    expect(h.started).toEqual([]);
  });
});

describe("checking a sign-in", () => {
  it("starts one run of the sign-in check for that window", async () => {
    const h = harness({ reachable: true });
    const r = await h.call("POST", "/api/desktop/chrome/gmail/verify", {});
    expect(r).toEqual({ status: 201, body: { run_id: "run-1", status: "pending" } });
    expect(h.started).toEqual([{ kind: "login_verify", params: { service: "gmail" } }]);
  });

  it("is not started against a window that is not open, or while another run is active", async () => {
    const closed = harness({ reachable: false });
    expect((await closed.call("POST", "/api/desktop/chrome/jobright/verify", {})).status).toBe(409);
    expect(closed.started).toEqual([]);
    const busy = harness({ reachable: true, busy: true });
    expect((await busy.call("POST", "/api/desktop/chrome/jobright/verify", {})).status).toBe(409);
  });

  it("the check is a kind the console and the runner both know", () => {
    expect(isRunKind("login_verify")).toBe(true);
    expect(RUN_KINDS).toEqual([
      "nav",
      "submit",
      "pipeline",
      "discover",
      "automation",
      "contacts",
      "email",
      "gmail_draft",
      "outreach",
      "login_verify",
      "outreach_tail",
    ]);
    for (const no of ["login", "verify", "", "__proto__", undefined, 1]) expect(isRunKind(no)).toBe(false);
  });
});
