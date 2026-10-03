/**
 * Put a debug Chrome window out of the way, or bring it back.
 *
 * Operator, 2026-10-03: in the deployed app the applying windows should
 * not be in the person's face except when they are needed (signing in,
 * a CAPTCHA, a code). Not headless — the sites must see an ordinary
 * browser, the window holds the person's sign-in, and forms pause their
 * scripts in a hidden page — but minimised to the taskbar while the loop
 * works, and restored to the front on request.
 *
 * Done over the window's own debugging port with two DevTools commands
 * (`Browser.getWindowForTarget`, `Browser.setWindowBounds`), so it works
 * for a window this process did not start. Best effort and bounded: a
 * window that is not there, or that does not answer, is left alone and
 * the caller is told.
 */

export type WindowState = "minimized" | "normal";

export type CdpWindowSeams = {
  /** The browser's `/json/version`, `/json/list` and a session to send commands on. Injected by tests. */
  connect?: (cdpUrl: string) => Promise<{
    firstPageTargetId: () => Promise<string | null>;
    send: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    close: () => Promise<void>;
  }>;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 5000;

async function connectWithPlaywright(cdpUrl: string, timeoutMs: number) {
  const { chromium } = await import("playwright");
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
  const session = await browser.newBrowserCDPSession();
  return {
    firstPageTargetId: async (): Promise<string | null> => {
      const res = await fetch(`${cdpUrl.replace(/\/$/, "")}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
      const tabs = (await res.json()) as Array<{ type?: string; id?: string }>;
      return tabs.find((t) => t.type === "page")?.id ?? null;
    },
    send: (method: string, params: Record<string, unknown>) =>
      session.send(method as never, params as never) as unknown as Promise<Record<string, unknown>>,
    close: async (): Promise<void> => {
      await Promise.race([browser.close().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 1500))]);
    },
  };
}

/**
 * Minimise or restore the window that holds the browser's first page.
 * Restoring also brings that page to the front.
 */
export async function setCdpWindowState(
  cdpUrl: string,
  state: WindowState,
  seams: CdpWindowSeams = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const timeoutMs = seams.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let conn: Awaited<ReturnType<typeof connectWithPlaywright>> | null = null;
  const deadline = new Promise<{ ok: false; reason: string }>((resolve) =>
    setTimeout(() => resolve({ ok: false, reason: `the window did not answer within ${timeoutMs} ms` }), timeoutMs).unref?.(),
  );
  const work = (async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
    try {
      conn = await (seams.connect ?? ((url) => connectWithPlaywright(url, timeoutMs)))(cdpUrl);
      const targetId = await conn.firstPageTargetId();
      if (!targetId) return { ok: false, reason: "the window has no page" };
      const found = await conn.send("Browser.getWindowForTarget", { targetId });
      const windowId = found["windowId"];
      if (typeof windowId !== "number") return { ok: false, reason: "the window could not be identified" };
      await conn.send("Browser.setWindowBounds", { windowId, bounds: { windowState: state } });
      if (state === "normal") {
        // Minimised → normal is not always enough to bring it forward; the page's own request is.
        await conn.send("Target.activateTarget", { targetId }).catch(() => undefined);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message.split("\n")[0] ?? "failed" : String(err) };
    } finally {
      await conn?.close().catch(() => undefined);
    }
  })();
  return Promise.race([work, deadline]);
}
