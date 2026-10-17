import { createHash } from "node:crypto";
import { defaultJobRightStartUrl } from "../recorder/workflows.js";

/**
 * JobRight site-map route registry (versioned, like every selector registry).
 *
 * The logged-in app is a Next.js SPA: its public sitemap.xml lists only
 * marketing pages, so the routes below are the app's own, written as
 * templates ("/jobs/info/{id}") and matched by pattern. Every URL the crawl
 * sees is normalised to one of these templates; anything else on the host
 * is unmapped and only crawled when the operator asks (`--routes all`).
 */
export const SITEMAP_ROUTE_REGISTRY_VERSION = 1;

export type RouteKind = "feed" | "detail" | "search" | "list" | "profile" | "orion" | "unknown";

export type SitemapRouteDef = {
  template: string;
  /** Tested against the URL pathname (lower-cased). */
  pattern: RegExp;
  seedUrls: string[];
  /** Distinct URLs of this template one crawl may visit. */
  maxInstances: number;
  /** Whether allowlisted triggers (menus, panels, tabs) may be opened here. */
  explore: boolean;
  kind: RouteKind;
};

export const JOBRIGHT_HOST = "jobright.ai";
const HEX_ID = /[a-f0-9]{8,64}/i;

/** Same shape as src/jobright/companySearch.ts jobRightCompanySearchUrl — pinned by tests/unit/sitemap-routes.test.ts; that module drags the DB graph in, this one stays pure. */
function companySearchSeed(company: string): string {
  return `https://jobright.ai/jobs/search?value=${encodeURIComponent(company)}&searchType=job_title&country=US`;
}

export const sitemapRoutesV1: readonly SitemapRouteDef[] = [
  { template: "/jobs/recommend", pattern: /^\/jobs\/recommend$/, seedUrls: [defaultJobRightStartUrl()], maxInstances: 1, explore: true, kind: "feed" },
  { template: "/jobs/info/{id}", pattern: /^\/jobs\/info\/[a-f0-9]{8,64}$/, seedUrls: [], maxInstances: 3, explore: true, kind: "detail" },
  { template: "/jobs/search", pattern: /^\/jobs\/search$/, seedUrls: [companySearchSeed("Google")], maxInstances: 1, explore: true, kind: "search" },
  { template: "/jobs/applied", pattern: /^\/jobs\/applied$/, seedUrls: ["https://jobright.ai/jobs/applied"], maxInstances: 1, explore: false, kind: "list" },
  { template: "/jobs/liked", pattern: /^\/jobs\/liked$/, seedUrls: ["https://jobright.ai/jobs/liked"], maxInstances: 1, explore: false, kind: "list" },
  { template: "/profile/{section}", pattern: /^\/(profile|settings|account)(\/[\w-]+)?$/, seedUrls: [], maxInstances: 3, explore: true, kind: "profile" },
  { template: "/orion", pattern: /^\/orion(\/[\w-]+)?$/, seedUrls: [], maxInstances: 1, explore: false, kind: "orion" },
];

/**
 * Never enqueued: marketing, auth and checkpoint paths (the auth/checkpoint
 * shapes mirror src/auth/serviceRegistry.ts for jobright — the routes test
 * asserts every path-shaped pattern there is rejected here), the API, and
 * Next.js internals.
 */
export const outOfScopePathPattern =
  /^\/$|^\/(blog|remote-jobs|h1b-jobs|ai-resume-builder|about|pricing|privacy|terms|legal|matching|swan|monitoring|login|signin|sign-in|signup|sign-up|logout|challenge|captcha|verify|api|cdn-cgi|_next|company|salary|tools)(\/|$)/i;

/** Query keys preserved per template; everything else is tracking noise. */
const KEPT_QUERY: Record<string, readonly string[]> = {
  "/jobs/search": ["value", "searchType", "country"],
};

export type RouteMatch = {
  template: string;
  def: SitemapRouteDef | null;
  canonicalUrl: string;
  inScope: boolean;
  reason?: string;
};

export function normalizeToRouteTemplate(
  rawUrl: string,
  opts: { allowUnmapped?: boolean; routes?: readonly SitemapRouteDef[] } = {},
): RouteMatch {
  const routes = opts.routes ?? sitemapRoutesV1;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { template: "", def: null, canonicalUrl: rawUrl, inScope: false, reason: "unparseable" };
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (url.protocol !== "https:" || host !== JOBRIGHT_HOST) {
    return { template: "", def: null, canonicalUrl: url.toString(), inScope: false, reason: "off_host" };
  }
  let pathname = url.pathname.replace(/\/+$/, "") || "/";
  pathname = pathname.replace(/\/jobs\/info\/([a-f0-9]{8,64})$/i, (_m, id: string) => `/jobs/info/${id.toLowerCase()}`);
  const lowerPath = pathname.toLowerCase();
  const def = routes.find((r) => r.pattern.test(lowerPath)) ?? null;
  const template = def?.template ?? lowerPath.replace(HEX_ID, "{id}");
  const kept = KEPT_QUERY[template] ?? [];
  const query = new URLSearchParams();
  for (const key of [...url.searchParams.keys()].sort()) {
    if (kept.includes(key)) query.set(key, url.searchParams.get(key) ?? "");
  }
  const qs = query.toString();
  const canonicalUrl = `https://${JOBRIGHT_HOST}${pathname}${qs ? `?${qs}` : ""}`;
  if (outOfScopePathPattern.test(pathname)) {
    return { template, def: null, canonicalUrl, inScope: false, reason: "out_of_scope" };
  }
  if (!def) {
    return opts.allowUnmapped
      ? { template, def: null, canonicalUrl, inScope: true, reason: "unmapped" }
      : { template, def: null, canonicalUrl, inScope: false, reason: "unmapped" };
  }
  return { template, def, canonicalUrl, inScope: true };
}

/** The cache key: one entry per (template, structural digest). */
export function routeKey(template: string, digest: string): string {
  return createHash("sha256").update(`${template}|${digest}`).digest("hex").slice(0, 16);
}

export function seedList(opts: { routes?: string[]; seedJobIds?: string[] } = {}): string[] {
  const wanted = opts.routes && !opts.routes.includes("all") ? new Set(opts.routes) : null;
  const seeds: string[] = [];
  for (const def of sitemapRoutesV1) {
    if (wanted && !wanted.has(def.template)) continue;
    seeds.push(...def.seedUrls);
  }
  for (const id of opts.seedJobIds ?? []) {
    const trimmed = id.trim().toLowerCase();
    if (/^[a-f0-9]{8,64}$/.test(trimmed)) seeds.push(`https://${JOBRIGHT_HOST}/jobs/info/${trimmed}`);
  }
  return [...new Set(seeds)];
}
