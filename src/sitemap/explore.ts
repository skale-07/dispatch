import type { Locator, Page } from "playwright";
import { classifyClickTarget, sitemapClickPolicyV1, type AllowedTrigger } from "./selectors/v1.js";
import { overlayDigest } from "./digest.js";
import { normalizeToRouteTemplate } from "./routes.js";
import type { OverlayItem, OverlayRecord } from "./types.js";

/**
 * Exploration: open an allowlisted trigger, inventory what it reveals,
 * close it. This file holds the ONLY Playwright click call in src/sitemap
 * (pinned by tests/unit/sitemap-policy.test.ts); every click passes the policy first.
 */
export class SitemapPolicyViolation extends Error {}

export type ExploreMode = "zero_click" | "explore";

type ClickMeta = { name: string; tag: string; href: string | null; target: string | null; type: string | null; triggerId: string };

/**
 * An ANONYMOUS arrow, not a string: locator.evaluate evaluates a string as a
 * bare expression and never invokes it (the named-function trap is tsx's
 * __name wrapper; an anonymous arrow serialises cleanly). `el` is untyped
 * because tsconfig has no DOM lib.
 */
async function readMeta(loc: Locator, triggerId: string): Promise<ClickMeta> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return loc.evaluate((el: any) => ({
    name: String(el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
    tag: String(el.tagName).toLowerCase(),
    href: String(el.tagName).toLowerCase() === "a" ? (el.href || null) : null,
    target: el.getAttribute("target"),
    type: el.getAttribute("type"),
  })).then((m) => ({ ...(m as Omit<ClickMeta, "triggerId">), triggerId }));
}

/** The single click seam. DRY_RUN (zero_click) refuses everything; a non-allowed verdict throws. */
async function safeClick(loc: Locator, meta: ClickMeta, mode: ExploreMode): Promise<void> {
  if (mode !== "explore") throw new SitemapPolicyViolation(`zero_click mode refuses "${meta.name}"`);
  const verdict = classifyClickTarget(meta);
  if (verdict.verdict !== "allowed") throw new SitemapPolicyViolation(`${verdict.rule} refuses "${meta.name}"`);
  await loc.click({ timeout: 5_000 });
}

const TAG_ATTR = "data-dispatch-sitemap-click";

/** Tags the dismiss control of every visible onboarding overlay (never clicks). */
const TAG_ONBOARDING_FN = `(args) => {
  const visible = (el) => el.getClientRects().length > 0;
  for (const el of Array.from(document.querySelectorAll("[" + args.attr + "]"))) el.removeAttribute(args.attr);
  const tagged = [];
  args.overlays.forEach((o, idx) => {
    const marker = new RegExp(o.marker, "i");
    const dismiss = new RegExp(o.dismiss, "i");
    const carriers = Array.from(document.querySelectorAll("*")).filter(
      (el) => marker.test(el.textContent || "") && (el.textContent || "").trim().length < 300 && visible(el),
    );
    const carrier = carriers[carriers.length - 1] || null;
    if (!carrier) return;
    for (let node = carrier, hops = 0; node && node !== document.body && hops < 8; node = node.parentElement, hops += 1) {
      const hit = Array.from(node.querySelectorAll('button, [role="button"], [aria-label]')).find((b) => {
        const text = (b.textContent || "").trim();
        const label = (b.getAttribute("aria-label") || "").trim();
        return visible(b) && (dismiss.test(text) || dismiss.test(label));
      });
      if (hit) { const id = "onboarding:" + idx; hit.setAttribute(args.attr, id); tagged.push({ id, name: (hit.getAttribute("aria-label") || hit.textContent || "").trim() }); return; }
    }
  });
  return tagged;
}`;

export const MAX_ONBOARDING_PASSES = 4;

/** #253-style first-run overlays: dismissed (never accepted), at most 4 passes. Returns the markers dismissed. */
export async function dismissOnboarding(page: Page, mode: ExploreMode): Promise<string[]> {
  if (mode !== "explore") return [];
  const dismissed: string[] = [];
  const args = {
    attr: TAG_ATTR,
    overlays: sitemapClickPolicyV1.onboardingOverlays.map((o) => ({ marker: o.marker.source, dismiss: o.dismiss.source })),
  };
  for (let pass = 0; pass < MAX_ONBOARDING_PASSES; pass += 1) {
    const tagged = (await page.evaluate(`(${TAG_ONBOARDING_FN})(${JSON.stringify(args)})`).catch(() => [])) as Array<{ id: string; name: string }>;
    if (tagged.length === 0) break;
    for (const t of tagged) {
      const loc = page.locator(`[${TAG_ATTR}="${t.id}"]`).first();
      await safeClick(loc, await readMeta(loc, "onboarding.dismiss"), mode);
      dismissed.push(t.name);
    }
    await page.waitForTimeout(400);
  }
  return dismissed;
}

const INVENTORY_FN = `(sel) => Array.from(document.querySelectorAll(sel))
  .filter((el) => el.getClientRects().length > 0)
  .map((el) => ((el.getAttribute("aria-label") || el.innerText || el.textContent || "") + "").replace(/\\s+/g, " ").trim().slice(0, 120))
  .filter((t) => t.length > 0).slice(0, 30)`;

/** Page-wide visible control names (same name shape as INVENTORY_FN). */
const VISIBLE_CONTROLS_FN = INVENTORY_FN.replace("(sel) =>", "() =>").replace("querySelectorAll(sel)", "querySelectorAll('button, a, [role=\"button\"], [role=\"menuitem\"], [role=\"tab\"], [role=\"link\"]')").replace("slice(0, 30)", "slice(0, 300)");

async function visibleControlNames(page: Page): Promise<string[]> {
  return (await page.evaluate(`(${VISIBLE_CONTROLS_FN})()`).catch(() => [])) as string[];
}

function overlayItemSelector(): string {
  return sitemapClickPolicyV1.openOverlay
    .split(",")
    .map((s) => `${s.trim()} :is(button, a, [role="menuitem"], [role="button"], [role="tab"], li)`)
    .join(", ");
}

function candidates(page: Page, t: AllowedTrigger): Locator | null {
  if (t.selector) return page.locator(t.selector).filter({ visible: true });
  if (t.role && t.namePattern) return page.getByRole(t.role, { name: t.namePattern }).filter({ visible: true });
  return null;
}

export type ExploreCaps = { maxTriggers: number; settleMs: number };

/**
 * For each allowlisted trigger on this route: open, inventory, close, and
 * check the page did not navigate away. Items are never clicked.
 */
export async function exploreOverlays(page: Page, routeTemplate: string, mode: ExploreMode, caps: ExploreCaps): Promise<OverlayRecord[]> {
  const records: OverlayRecord[] = [];
  if (mode !== "explore") return records;
  let clicks = 0;
  for (const t of sitemapClickPolicyV1.allowTriggers) {
    if (t.internal) continue;
    if (t.onlyOnTemplates.length > 0 && !t.onlyOnTemplates.includes(routeTemplate)) continue;
    const loc = candidates(page, t);
    if (!loc) continue;
    const n = Math.min(await loc.count().catch(() => 0), t.maxPerPage);
    for (let i = 0; i < n && clicks < caps.maxTriggers; i += 1) {
      const target = loc.nth(i);
      const meta = await readMeta(target, t.id).catch(() => null);
      if (!meta || classifyClickTarget(meta).verdict !== "allowed") continue;
      clicks += 1;
      const record: OverlayRecord = { trigger_id: t.id, trigger_name: meta.name, kind: t.kind, opened: false, closed_by: "none", items: [], digest: "", navigated_away: false };
      try {
        const reveals = t.kind === "tab" || t.kind === "panel";
        const before = reveals ? new Set(await visibleControlNames(page)) : new Set<string>();
        await safeClick(target, meta, mode);
        const overlay = page.locator(sitemapClickPolicyV1.openOverlay).first();
        if (reveals) await page.waitForTimeout(Math.min(caps.settleMs, 500));
        else await overlay.waitFor({ state: "visible", timeout: caps.settleMs }).catch(() => undefined);
        // A menu/dialog is inventoried inside the overlay; a tab/panel reveals controls in place, so its inventory is what became visible.
        const names = reveals
          ? (await visibleControlNames(page)).filter((n) => !before.has(n))
          : ((await page.evaluate(`(${INVENTORY_FN})(${JSON.stringify(overlayItemSelector())})`).catch(() => [])) as string[]);
        record.opened = reveals ? names.length > 0 : await overlay.isVisible().catch(() => false);
        record.items = names.map((name): OverlayItem => ({ name, policy: classifyClickTarget({ name, tag: "button" }).verdict }));
        record.digest = overlayDigest(t.id, record.items);
        record.closed_by = await closeOverlay(page, t, mode);
      } catch (err) {
        record.closed_by = "failed";
        record.items.push({ name: `error: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`, policy: "unknown" });
      }
      const nowTemplate = normalizeToRouteTemplate(page.url(), { allowUnmapped: true }).template;
      record.navigated_away = nowTemplate !== routeTemplate;
      records.push(record);
      if (record.navigated_away) return records;
    }
  }
  return records;
}

async function closeOverlay(page: Page, t: AllowedTrigger, mode: ExploreMode): Promise<OverlayRecord["closed_by"]> {
  if (t.close === "none") return "none";
  if (t.close === "escape") {
    await page.keyboard.press("Escape");
    return "escape";
  }
  const overlay = page.locator(sitemapClickPolicyV1.openOverlay).first();
  const control = overlay.locator(sitemapClickPolicyV1.closeControl).first();
  const byName = overlay.getByRole("button", { name: sitemapClickPolicyV1.cancelNames }).first();
  const loc = (await control.count().catch(() => 0)) > 0 ? control : byName;
  if ((await loc.count().catch(() => 0)) === 0) return "failed";
  await safeClick(loc, await readMeta(loc, "overlay.close"), mode);
  return "close_control";
}
