import { jobrightSelectorsV1, JOBRIGHT_SELECTOR_REGISTRY_VERSION } from "../jobright/selectors/v1.js";
import type { SitemapExportFile, SitemapExportRouteRecord } from "./schema.js";

/**
 * Propose-only drift guard: does the live-crawled map still show what the
 * JobRight selector registry (and jobFeed.ts's inline hashed-class regexes)
 * expect? Never edits the registry; a missing entry becomes a proposal the
 * operator applies by hand. A route the crawl did not visit is
 * `route_not_crawled`, never drift.
 */
export type DriftKind = "css_prefix" | "name_regex" | "inline_regex";
export type DriftStatus = "present" | "missing" | "route_not_crawled";

export type DriftCheck = { key: string; route_template: string; kind: DriftKind; status: DriftStatus; evidence: string };

export type SelectorProposal = {
  registry_key: string;
  route_template: string;
  proposed_name_pattern?: string;
  proposed_css?: string;
  basis: string;
  confidence: "low";
  validation_level: "UNVERIFIED";
};

export type DriftReport = {
  ok: boolean;
  registry_version: number;
  crawl_captured_at: string | null;
  checks: DriftCheck[];
  proposals: SelectorProposal[];
};

export type Expectation =
  | { key: string; route: string; kind: "css_prefix" | "inline_regex"; stems: string[] }
  | { key: string; route: string; kind: "name_regex"; pattern: RegExp; where: "controls" | "modals" | "both" };

const DETAIL = "/jobs/info/{id}";
const FEED = "/jobs/recommend";

/** Stems of a CSS selector the map can answer for: [class*="x"] and .x tokens. */
export function cssStems(selector: string): string[] {
  const stems: string[] = [];
  for (const m of selector.matchAll(/\[class\*=["']([^"']+)["']/g)) stems.push(m[1]!);
  for (const m of selector.matchAll(/(?:^|[\s,])\.([A-Za-z][\w-]*)/g)) stems.push(m[1]!);
  return stems;
}

/** Registry entries the map can answer for. Entries that need a DOM (hrefs, portals, text banners) are left out on purpose. */
export const REGISTRY_EXPECTATIONS: readonly Expectation[] = [
  { key: "feed.jobTitle", route: FEED, kind: "css_prefix", stems: cssStems(jobrightSelectorsV1.feed.jobTitle) },
  { key: "feed.companyName", route: FEED, kind: "css_prefix", stems: cssStems(jobrightSelectorsV1.feed.companyName) },
  { key: "feed.primaryLocation", route: FEED, kind: "css_prefix", stems: cssStems(jobrightSelectorsV1.feed.primaryLocation) },
  { key: "feed.jobCard", route: FEED, kind: "css_prefix", stems: cssStems(jobrightSelectorsV1.feed.jobCard) },
  { key: "feed.jobMoreTrigger", route: FEED, kind: "css_prefix", stems: cssStems(jobrightSelectorsV1.feed.jobMoreTrigger) },
  { key: "feed.applyWithAutofillRole", route: FEED, kind: "name_regex", pattern: jobrightSelectorsV1.feed.applyWithAutofillRole, where: "controls" },
  { key: "feed.alreadyAppliedMenuItem", route: FEED, kind: "name_regex", pattern: jobrightSelectorsV1.feed.alreadyAppliedMenuItem, where: "modals" },
  { key: "jobDetail.contentRegions", route: DETAIL, kind: "css_prefix", stems: jobrightSelectorsV1.jobDetail.contentRegions.flatMap(cssStems) },
  { key: "jobDetail.applyWithAutofill", route: DETAIL, kind: "name_regex", pattern: jobrightSelectorsV1.jobDetail.applyWithAutofill.name, where: "controls" },
  { key: "jobDetail.improveResume", route: DETAIL, kind: "name_regex", pattern: jobrightSelectorsV1.jobDetail.improveResume.name, where: "controls" },
  { key: "jobDetail.copyCoverLetter", route: DETAIL, kind: "name_regex", pattern: jobrightSelectorsV1.jobDetail.copyCoverLetter.name, where: "both" },
  { key: "navigation.autofillApplyCta", route: DETAIL, kind: "name_regex", pattern: jobrightSelectorsV1.navigation.autofillApplyCta, where: "controls" },
  { key: "contacts.findFromYourSchool", route: DETAIL, kind: "name_regex", pattern: jobrightSelectorsV1.contacts.findFromYourSchool, where: "both" },
  { key: "contacts.beyondYourNetwork", route: DETAIL, kind: "name_regex", pattern: jobrightSelectorsV1.contacts.beyondYourNetwork, where: "both" },
  // src/jobright/jobFeed.ts parses the feed HTML with these hashed-class regexes inline (not through the registry).
  { key: "jobFeed.ts:index_job-title__", route: FEED, kind: "inline_regex", stems: ["index_job-title__"] },
  { key: "jobFeed.ts:index_company-name__", route: FEED, kind: "inline_regex", stems: ["index_company-name__"] },
  { key: "jobFeed.ts:index_primary-location__", route: FEED, kind: "inline_regex", stems: ["index_primary-location__"] },
];

function names(route: SitemapExportRouteRecord, where: "controls" | "modals" | "both"): string[] {
  const out: string[] = [];
  if (where !== "modals") out.push(...route.controls.map((c) => c.name));
  if (where !== "controls") out.push(...route.modals.flatMap((m) => [m.name, ...m.items]));
  return out;
}

function words(re: RegExp): string[] {
  return [...new Set(re.source.toLowerCase().match(/[a-z]{4,}/g) ?? [])];
}

const BACKSLASH = String.fromCharCode(92);

/** An exact, case-insensitive name pattern for a proposal (no backslash literals in this source: see the escape-trap memory). */
export function exactNamePattern(name: string): string {
  const escaped = name.replace(/[-[\]{}()*+?.,^$|#]/g, (m) => BACKSLASH + m);
  return `/^${escaped}$/i`;
}

export function compareRegistryToSitemap(sitemap: SitemapExportFile, expectations: readonly Expectation[] = REGISTRY_EXPECTATIONS): DriftReport {
  const routes = new Map(sitemap.routes.map((r) => [r.route_template, r]));
  const checks: DriftCheck[] = [];
  const proposals: SelectorProposal[] = [];
  for (const e of expectations) {
    const route = routes.get(e.route);
    if (!route) {
      checks.push({ key: e.key, route_template: e.route, kind: e.kind, status: "route_not_crawled", evidence: "route absent from the map" });
      continue;
    }
    if (e.kind === "name_regex") {
      const hit = names(route, e.where).find((n) => e.pattern.test(n));
      if (hit) {
        checks.push({ key: e.key, route_template: e.route, kind: e.kind, status: "present", evidence: `matches "${hit}"` });
        continue;
      }
      checks.push({ key: e.key, route_template: e.route, kind: e.kind, status: "missing", evidence: `no ${e.where} name matches /${e.pattern.source}/` });
      const vocab = words(e.pattern);
      const candidates = [...new Set(names(route, e.where).filter((n) => vocab.some((w) => n.toLowerCase().includes(w))))].slice(0, 3);
      for (const c of candidates) {
        const control = route.controls.find((x) => x.name === c);
        proposals.push({
          registry_key: e.key,
          route_template: e.route,
          proposed_name_pattern: exactNamePattern(c),
          ...(control?.stable_selector ? { proposed_css: control.stable_selector } : {}),
          basis: `crawl ${route.captured_at} shows "${c}" where the registry expects /${e.pattern.source}/`,
          confidence: "low",
          validation_level: "UNVERIFIED",
        });
      }
      continue;
    }
    const prefixes = route.stable_prefix_selectors.map((s) => s.toLowerCase());
    const found = e.stems.find((stem) => prefixes.some((p) => p.includes(stem.toLowerCase())));
    if (found) {
      checks.push({ key: e.key, route_template: e.route, kind: e.kind, status: "present", evidence: `prefix containing "${found}"` });
      continue;
    }
    checks.push({ key: e.key, route_template: e.route, kind: e.kind, status: "missing", evidence: `no stable prefix contains ${e.stems.map((s) => `"${s}"`).join(" / ")}` });
    // Nearest neighbours: prefixes sharing the stem's second token ("job-card" -> "card").
    // Drop the CSS-module file stem ("index_") so it cannot match every prefix on the page.
    const tokens = e.stems.flatMap((s) => s.toLowerCase().replace(/^[a-z0-9]+_/, "").split(/[-_]+/).filter((t) => t.length >= 4));
    const near = route.stable_prefix_selectors.filter((p) => tokens.some((t) => p.toLowerCase().includes(t))).slice(0, 3);
    for (const css of near) {
      proposals.push({ registry_key: e.key, route_template: e.route, proposed_css: css, basis: `crawl ${route.captured_at} shows ${css}; registry stems ${e.stems.join(", ")} are gone`, confidence: "low", validation_level: "UNVERIFIED" });
    }
  }
  return {
    ok: checks.every((c) => c.status !== "missing"),
    registry_version: JOBRIGHT_SELECTOR_REGISTRY_VERSION,
    crawl_captured_at: sitemap.captured_at,
    checks,
    proposals,
  };
}
