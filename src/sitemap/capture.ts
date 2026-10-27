import type { Page } from "playwright";
import { extractA11ySnapshot, extractIframes } from "../recorder/pageExtract.js";
import { sanitizeText } from "../recorder/sanitize.js";
import { getServiceAuthConfig } from "../auth/serviceRegistry.js";
import { detectAuthLossOnPage } from "../auth/authLossDetect.js";
import { classifyClickTarget, sitemapClickPolicyV1 } from "./selectors/v1.js";
import { EXTRACT_SECTIONS_FN, EXTRACT_STRUCTURE_FN, type CaptureScriptArgs, type RawSection, type RawStructure } from "./captureScript.js";
import { sectionArgs } from "./sections.js";
import { PAGE_STRUCTURE_CAPS, type AuthState, type PageStructure, type SitemapControl } from "./types.js";

/**
 * One page -> one PageStructure. Read-only: one evaluate for the structure,
 * the recorder's a11y and iframe extractors, and the auth-loss check.
 * Overlays are filled in by explore.ts afterwards.
 */
export async function capturePageStructure(page: Page, routeTemplate: string): Promise<PageStructure> {
  const args: CaptureScriptArgs = {
    hashedSrc: sitemapClickPolicyV1.hashedClassPattern.source,
    openOverlay: sitemapClickPolicyV1.openOverlay,
    triggers: sitemapClickPolicyV1.allowTriggers.map((t) => ({
      id: t.id,
      ...(t.selector ? { selector: t.selector } : {}),
      ...(t.role ? { role: t.role } : {}),
      ...(t.namePattern ? { nameSrc: t.namePattern.source } : {}),
    })),
    caps: {
      controls: PAGE_STRUCTURE_CAPS.controls,
      prefixes: PAGE_STRUCTURE_CAPS.class_prefixes,
      hrefs: PAGE_STRUCTURE_CAPS.external_hrefs,
    },
  };
  const raw = (await page.evaluate(`(${EXTRACT_STRUCTURE_FN})(${JSON.stringify(args)})`)) as RawStructure | undefined;
  const structure: RawStructure = raw ?? {
    title: "",
    landmarks: [],
    heading_levels: [],
    controls: [],
    class_prefixes: [],
    external_hrefs: [],
  };
  const controls: SitemapControl[] = structure.controls.map((c) => ({
    role: c.role,
    name: c.name,
    tag: c.tag,
    href: c.href,
    disabled: c.disabled,
    class_prefix: c.class_prefix,
    in_overlay: c.in_overlay,
    policy: classifyClickTarget({
      name: c.name,
      tag: c.tag,
      href: c.href,
      target: c.target,
      type: c.type,
      ...(c.trigger_id ? { triggerId: c.trigger_id } : {}),
    }).verdict,
  }));
  const sectionsRaw = (await page
    .evaluate(`(${EXTRACT_SECTIONS_FN})(${JSON.stringify({ hashedSrc: args.hashedSrc, sections: sectionArgs(routeTemplate) })})`)
    .catch(() => [])) as RawSection[];
  const a11y = await extractA11ySnapshot(page).catch(() => "");
  const iframes = await extractIframes(page).catch(() => []);
  return sanitizePageStructure({
    url: page.url(),
    route_template: routeTemplate,
    title: structure.title,
    landmarks: structure.landmarks,
    heading_levels: structure.heading_levels,
    controls,
    class_prefixes: structure.class_prefixes.map((p) => p.prefix),
    stable_selectors: structure.class_prefixes.map((p) => ({
      prefix: p.prefix,
      selector: `[class*="${p.prefix}"]`,
      count: p.count,
    })),
    external_hrefs: structure.external_hrefs,
    iframes: iframes.map((f) => ({ name: f.name, src: f.src })),
    a11y_outline: a11y.slice(0, PAGE_STRUCTURE_CAPS.a11y_outline_chars),
    overlays: [],
    sections: sectionsRaw.map((x) => ({
      id: x.id,
      found: x.found,
      selector: x.prefix ? `[class*="${x.prefix}"]` : null,
      tag: x.tag,
      order: x.order,
      label_seen: x.label_seen,
      count: x.count,
    })),
    auth_state: await readAuthState(page),
    known_not_explored: [],
  });
}

export async function readAuthState(page: Page): Promise<AuthState> {
  const url = page.url();
  const cfg = getServiceAuthConfig("jobright");
  if (cfg.checkpointUrlPatterns.some((re) => re.test(url))) return "checkpoint";
  const lost = await detectAuthLossOnPage(page, "jobright").catch(() => false);
  return lost ? "auth_lost" : "ok";
}

const clean = (s: string): string => sanitizeText(s);

/** The recorder's scrubber on every string; never HTML, never a screenshot. */
export function sanitizePageStructure(s: PageStructure): PageStructure {
  return {
    ...s,
    url: clean(s.url),
    title: clean(s.title),
    landmarks: s.landmarks.map((l) => ({ ...l, name: l.name ? clean(l.name) : null })),
    controls: s.controls.map((c) => ({ ...c, name: clean(c.name), href: c.href ? clean(c.href) : null })),
    external_hrefs: s.external_hrefs.map(clean),
    iframes: s.iframes.map((f) => ({ name: f.name ? clean(f.name) : null, src: f.src ? clean(f.src) : null })),
    a11y_outline: clean(s.a11y_outline),
    sections: s.sections.map((x) => ({ ...x, label_seen: x.label_seen ? clean(x.label_seen) : null })),
    overlays: s.overlays.map((o) => ({
      ...o,
      trigger_name: clean(o.trigger_name),
      items: o.items.map((i) => ({ ...i, name: clean(i.name) })),
    })),
    known_not_explored: s.known_not_explored.map(clean),
  };
}
