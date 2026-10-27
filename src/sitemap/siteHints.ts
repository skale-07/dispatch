import { findAnnotation, findRoute, sitemapAgeDays } from "./read.js";
import { AGENT_HINTS_MAX_CHARS, ASCII_TEXT, type SitemapAnnotationsFile, type SitemapExportFile, type SitemapExportRouteRecord } from "./schema.js";

/**
 * Phase C never explores jobright.ai: the map's reviewed hints ride the
 * navigate task as a separate bounded field, and when the job page provably
 * holds no employer form the agent starts on the employer link instead.
 * Pure; runNavigation.ts wires it. A missing or stale map ⇒ null ⇒ the run
 * behaves exactly as before.
 */
export type SiteHints = { route_template: string; captured_at: string; text: string };

export const SITE_HINTS_MAX_AGE_DAYS = 45;

export function buildJobRightSiteHints(input: {
  sitemap: SitemapExportFile | null;
  annotations: SitemapAnnotationsFile | null;
  startUrl: string;
  maxAgeDays?: number;
  now?: Date;
}): { hints: SiteHints | null; note: string } {
  const route = findRoute(input.sitemap, input.startUrl);
  if (!route) return { hints: null, note: "sitemap: no route record for the agent start page" };
  const age = sitemapAgeDays(route, input.now);
  if (age > (input.maxAgeDays ?? SITE_HINTS_MAX_AGE_DAYS)) {
    return { hints: null, note: `sitemap: ${route.route_template} captured ${Math.floor(age)} days ago, hints withheld as stale` };
  }
  const annotation = findAnnotation(input.annotations, route.route_template);
  if (!annotation) return { hints: null, note: `sitemap: ${route.route_template} has no reviewed annotation` };
  if (annotation.crawl_digest !== route.structural_digest) {
    return { hints: null, note: `sitemap: ${route.route_template} annotation predates the current crawl digest` };
  }
  // Defense in depth over the validator: the task rides stdin into Python.
  const text = annotation.agent_hints.trim();
  if (!text || text.length > AGENT_HINTS_MAX_CHARS || !ASCII_TEXT.test(text)) {
    return { hints: null, note: `sitemap: ${route.route_template} hints rejected (empty, too long or non-ASCII)` };
  }
  return {
    hints: { route_template: route.route_template, captured_at: route.captured_at, text },
    note: `sitemap: agent task carries ${route.route_template} hints (captured ${route.captured_at.slice(0, 10)}, ${text.length} chars)`,
  };
}

function jobrightHost(url: string): boolean {
  try {
    return /(^|\.)jobright\.ai$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** The posting page holds no employer form when the map's record for it carries no form-shaped control. */
export function routeHoldsNoForm(route: SitemapExportRouteRecord | null): boolean {
  if (!route) return false;
  return !route.controls.some((c) => c.role === "textbox" || c.role === "combobox" || /^(submit application|submit|next|continue)$/i.test(c.name.trim()));
}

export function chooseAgentStartUrl(input: {
  startUrl: string;
  candidateLinks: string[];
  route: SitemapExportRouteRecord | null;
  isAtsKnown: (url: string) => boolean;
}): { startUrl: string; moved: boolean; note: string } {
  if (!jobrightHost(input.startUrl)) return { startUrl: input.startUrl, moved: false, note: "agent start already off jobright.ai" };
  if (!input.route || input.route.route_template !== "/jobs/info/{id}") {
    return { startUrl: input.startUrl, moved: false, note: "sitemap: start page is not a mapped job page, agent starts there" };
  }
  if (!routeHoldsNoForm(input.route)) return { startUrl: input.startUrl, moved: false, note: "sitemap: job page record shows form-shaped controls, agent starts there" };
  const first = input.candidateLinks.find((u) => /^https:\/\//i.test(u) && !jobrightHost(u) && input.isAtsKnown(u));
  if (!first) return { startUrl: input.startUrl, moved: false, note: "sitemap: no ATS-known candidate link to start the agent on" };
  let host = first;
  try {
    host = new URL(first).hostname;
  } catch {
    // keep the url
  }
  return { startUrl: first, moved: true, note: `agent start moved off jobright.ai to ${host} (sitemap: the job page holds no employer form)` };
}
