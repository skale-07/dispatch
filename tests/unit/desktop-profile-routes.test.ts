import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { ProfilePullReport } from "../../src/cloud/materializeLocal.js";
import { buildDesktopRoutes, type DesktopRouteDeps, type ProfileOnDevice } from "../../src/console/desktopRoutes.js";
import { defaultDesktopSettings } from "../../src/console/desktopEnv.js";
import type { RunManager } from "../../src/console/runManager.js";
import { findRoute } from "../../src/console/routes.js";

/**
 * The two profile routes of the desktop shell (UNIT_CONFIRMED; the pull
 * itself is a seam — it is tested in cloud-materialize-local.test.ts).
 * What is pinned: nothing is pulled while a run is reading the files, a
 * pull with nobody signed in is 401, a profile that is not ready is said
 * plainly, and a failure is reported without taking the console down.
 */
const TOKEN = "boot-token-0123456789abcdef0123456789abcdef";

const ON_DEVICE: ProfileOnDevice = {
  profile: true,
  about_me: true,
  persona: false,
  default_resume: true,
  screener_bank: true,
  pulled_at: "2026-09-28T12:00:00.000Z",
};

const REPORT: ProfilePullReport = {
  ready: true,
  reason: null,
  user_id: "11111111-2222-4333-8444-555555555555",
  candidate_dir: "C:\\data\\private\\candidate",
  written: ["public-profile.json", "about-me.md"],
  removed: [],
  downloaded: ["resumes/general.pdf"],
  unchanged: [],
  kept: ["screeners.json"],
  persona: "absent",
  persona_reason: "no projects",
  about_me: "present",
  resumes: ["general"],
  default_resume: true,
  sensitive_profile: "not_pulled",
  answer_aliases: "copied",
  notes: [],
};

function harness(over: { profile?: DesktopRouteDeps["profile"] | null; running?: boolean } = {}) {
  const pulls: Array<{ force: boolean }> = [];
  const profile: DesktopRouteDeps["profile"] =
    over.profile === null
      ? undefined
      : (over.profile ?? {
          status: () => ON_DEVICE,
          pull: async (options) => {
            pulls.push(options);
            return REPORT;
          },
        });
  const routes = buildDesktopRoutes({
    token: TOKEN,
    runManager: { activeRun: over.running ? { id: "run-1" } : null } as unknown as RunManager,
    settings: { read: () => ({ settings: defaultDesktopSettings(), problems: [] }), write: () => undefined },
    chrome: { probe: async () => false, launch: async () => ({ reachable: false, launched: false, notes: [] }), locate: () => null, profileExists: () => false },
    ...(profile ? { profile } : {}),
  });
  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const match = findRoute(routes, method, url);
    if (!match) return { status: 404, body: { error: "no route" } as Record<string, unknown> };
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Object.assign(
      (async function* () {
        for (const c of chunks) yield c;
      })(),
      { method, url, headers: { host: "127.0.0.1:51234", authorization: `Bearer ${TOKEN}` } },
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
  return { call, pulls };
}

describe("the profile on this device", () => {
  it("status says what is on the device", async () => {
    const r = await harness().call("GET", "/api/desktop/profile/status");
    expect(r).toEqual({ status: 200, body: ON_DEVICE });
  });

  it("a pull reports what it wrote, what it kept, and what is on the device afterwards", async () => {
    const h = harness();
    const r = await h.call("POST", "/api/desktop/profile/pull", {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ready: true, kept: ["screeners.json"], sensitive_profile: "not_pulled", on_device: ON_DEVICE });
    expect(h.pulls).toEqual([{ force: false }]);
  });

  it("force is only ever the boolean true", async () => {
    const h = harness();
    for (const body of [{ force: true }, { force: "true" }, { force: 1 }, {}]) await h.call("POST", "/api/desktop/profile/pull", body);
    expect(h.pulls).toEqual([{ force: true }, { force: false }, { force: false }, { force: false }]);
  });

  it("nothing is pulled while a run is reading the files", async () => {
    const h = harness({ running: true });
    const r = await h.call("POST", "/api/desktop/profile/pull", {});
    expect(r.status).toBe(409);
    expect(String(r.body["error"])).toMatch(/a run is in progress/);
    expect(h.pulls).toEqual([]);
    // reading what is there is still fine
    expect((await h.call("GET", "/api/desktop/profile/status")).status).toBe(200);
  });

  it("nobody signed in is 401", async () => {
    const h = harness({ profile: { status: () => ON_DEVICE, pull: async () => null } });
    expect(await h.call("POST", "/api/desktop/profile/pull", {})).toEqual({ status: 401, body: { error: "not signed in" } });
  });

  it("a profile that is not ready is a 409 with the reason", async () => {
    const notReady = { ...REPORT, ready: false, written: [], downloaded: [], kept: [], reason: "your profile is not finished — complete the last step on the web app first" };
    const h = harness({ profile: { status: () => ({ ...ON_DEVICE, profile: false, pulled_at: null }), pull: async () => notReady } });
    const r = await h.call("POST", "/api/desktop/profile/pull", {});
    expect(r.status).toBe(409);
    expect(String(r.body["reason"])).toMatch(/not finished/);
  });

  it("a failed pull is reported and does not throw", async () => {
    const h = harness({
      profile: {
        status: () => ON_DEVICE,
        pull: async () => {
          throw new Error("user_documents: the service answered 503");
        },
      },
    });
    expect(await h.call("POST", "/api/desktop/profile/pull", {})).toEqual({
      status: 502,
      body: { error: "user_documents: the service answered 503" },
    });
  });

  it("a build with no account service answers 409 on both", async () => {
    const h = harness({ profile: null });
    for (const [method, url] of [["GET", "/api/desktop/profile/status"], ["POST", "/api/desktop/profile/pull"]] as const) {
      const r = await h.call(method, url, method === "POST" ? {} : undefined);
      expect(r.status, url).toBe(409);
      expect(String(r.body["error"])).toMatch(/no account service/);
    }
  });
});
