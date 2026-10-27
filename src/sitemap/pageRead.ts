import type { SitemapExportRouteRecord } from "./schema.js";

/**
 * Phase A2 (zero mutation): read the href behind the map's apply-shaped
 * control by its STABLE selector, so a registry name regex that drifted
 * still resolves while the map is fresh. Typed against the one method it
 * needs so the unit test stays in the fast project.
 */
export type HrefReaderPage = { evaluate: (script: string) => Promise<unknown> };

export type SitemapHrefRead = { href: string | null; control: string | null; note: string | null };

const READ_HREFS_FN = `(selectors) => {
  const out = [];
  for (const sel of selectors) {
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(sel)); } catch (e) { continue; }
    for (const el of nodes) {
      const a = el.closest("a[href]") || el.querySelector("a[href]");
      const href = a ? a.href : (el.tagName === "A" ? el.href : null);
      if (typeof href === "string" && href.startsWith("https://")) out.push({ sel, href });
      if (out.length >= 10) return out;
    }
  }
  return out;
}`;

const APPLY_SHAPED = /apply/i;
const NOT_THE_EMPLOYER_LINK = /already applied|easy apply|without customizing|apply anyway|applied/i;

function jobrightHost(href: string): boolean {
  try {
    return /(^|[.])jobright[.]ai$/i.test(new URL(href).hostname);
  } catch {
    return true;
  }
}

/** The map's apply-shaped controls that carry a stable selector, most specific first. */
export function applyControlsWithSelectors(route: SitemapExportRouteRecord): Array<{ name: string; selector: string }> {
  return route.controls
    .filter((c) => c.stable_selector && APPLY_SHAPED.test(c.name) && !NOT_THE_EMPLOYER_LINK.test(c.name))
    .map((c) => ({ name: c.name, selector: c.stable_selector! }));
}

export async function readHrefViaSitemapControl(page: HrefReaderPage, route: SitemapExportRouteRecord): Promise<SitemapHrefRead> {
  const controls = applyControlsWithSelectors(route);
  if (controls.length === 0) return { href: null, control: null, note: "sitemap: no apply-shaped control with a stable selector on this route" };
  const found = (await page.evaluate(`(${READ_HREFS_FN})(${JSON.stringify(controls.map((c) => c.selector))})`).catch(() => [])) as Array<{ sel: string; href: string }>;
  for (const hit of found) {
    if (jobrightHost(hit.href)) continue;
    const control = controls.find((c) => c.selector === hit.sel);
    return { href: hit.href, control: control?.name ?? hit.sel, note: null };
  }
  return { href: null, control: null, note: `sitemap: ${controls.length} apply-shaped control(s) matched nothing with an external href` };
}
