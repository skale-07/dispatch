import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { setCdpWindowState } from "../../src/browser/cdpWindowState.js";

/**
 * The applying windows stay out of the person's way while the loop works,
 * and come back when they are needed (operator, 2026-10-03). UNIT_CONFIRMED
 * through an injected DevTools session; a real window is
 * LIVE-UNVERIFIED until the next attended run.
 *
 * Pinned: minimise and restore are the two DevTools commands and nothing
 * else; restore also brings the page forward; a window that is not there,
 * has no page, or does not answer is left alone and the caller is told;
 * nothing here is headless; the loop minimises only when the setting says
 * so, and the setting is on by default in the desktop app.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

function fakeSession(options: { targetId?: string | null; windowId?: unknown; fail?: string } = {}) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  let closed = 0;
  const connect = async () => ({
    firstPageTargetId: async () => (options.targetId === undefined ? "T1" : options.targetId),
    send: async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      if (options.fail && method === options.fail) throw new Error(`${method} refused`);
      if (method === "Browser.getWindowForTarget") return { windowId: options.windowId === undefined ? 7 : options.windowId };
      return {};
    },
    close: async () => {
      closed += 1;
    },
  });
  return { connect, sent, closed: () => closed };
}

describe("a debug Chrome window, minimised and restored over its own port (UNIT_CONFIRMED)", () => {
  it("minimises with exactly the two DevTools commands and closes its session", async () => {
    const s = fakeSession();
    const r = await setCdpWindowState("http://127.0.0.1:9222", "minimized", { connect: s.connect });
    expect(r).toEqual({ ok: true });
    expect(s.sent).toEqual([
      { method: "Browser.getWindowForTarget", params: { targetId: "T1" } },
      { method: "Browser.setWindowBounds", params: { windowId: 7, bounds: { windowState: "minimized" } } },
    ]);
    expect(s.closed()).toBe(1);
  });

  it("restoring also brings the page forward", async () => {
    const s = fakeSession();
    expect(await setCdpWindowState("http://127.0.0.1:9223", "normal", { connect: s.connect })).toEqual({ ok: true });
    expect(s.sent.map((c) => c.method)).toEqual(["Browser.getWindowForTarget", "Browser.setWindowBounds", "Target.activateTarget"]);
    expect(s.sent[1]?.params).toEqual({ windowId: 7, bounds: { windowState: "normal" } });
  });

  it("a window with no page, no identity, or a refusal is left alone and the caller is told", async () => {
    const noPage = fakeSession({ targetId: null });
    expect(await setCdpWindowState("http://127.0.0.1:9222", "minimized", { connect: noPage.connect })).toEqual({ ok: false, reason: "the window has no page" });
    expect(noPage.sent).toEqual([]);
    const noWindow = fakeSession({ windowId: "seven" });
    expect(await setCdpWindowState("http://127.0.0.1:9222", "minimized", { connect: noWindow.connect })).toMatchObject({ ok: false });
    expect(noWindow.sent.map((c) => c.method)).toEqual(["Browser.getWindowForTarget"]);
    const refused = fakeSession({ fail: "Browser.setWindowBounds" });
    expect(await setCdpWindowState("http://127.0.0.1:9222", "minimized", { connect: refused.connect })).toEqual({ ok: false, reason: "Browser.setWindowBounds refused" });
    expect(refused.closed()).toBe(1);
  });

  it("a window that does not answer is given up on within the bound", async () => {
    const hang = async () => ({
      firstPageTargetId: () => new Promise<string | null>(() => undefined),
      send: async () => ({}),
      close: async () => undefined,
    });
    const started = Date.now();
    const r = await setCdpWindowState("http://127.0.0.1:9222", "minimized", { connect: hang, timeoutMs: 200 });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/did not answer within 200 ms/) });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("is never headless: the launch arguments are unchanged and the state is a window state", () => {
    const launch = read("src/browser/chromeLocator.ts");
    expect(launch).not.toMatch(/--headless/);
    const src = read("src/browser/cdpWindowState.ts");
    expect(src).not.toMatch(/--headless/);
    expect(src).toContain('export type WindowState = "minimized" | "normal";');
  });

  it("the loop puts the windows away only when the setting says so, which the desktop app's default does", () => {
    const supervisor = read("src/console/supervisor.ts");
    expect(supervisor).toContain("await this.deps.windows?.putAway?.()");
    const env = read("src/console/desktopEnv.ts");
    expect(env).toContain("windows_out_of_the_way: z.boolean().default(true),");
    const shell = read("desktop/main/index.ts");
    expect(shell).toContain("windows: {");
    expect(shell).toContain("if (!settings.read().settings.windows_out_of_the_way) return;");
    // the person can always bring one back
    const routes = read("src/console/desktopRoutes.ts");
    expect(routes).toContain('windowStateRoute("normal")');
    expect(routes).toContain('windowStateRoute("minimized")');
    expect(routes).toContain('pattern: `/api/desktop/chrome/:kind/${state === "normal" ? "show" : "hide"}`');
  });
});
