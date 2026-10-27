import fs from "node:fs";
import path from "node:path";
import { SITEMAP_ROUTE_REGISTRY_VERSION } from "./routes.js";
import { SITEMAP_SELECTOR_REGISTRY_VERSION } from "./selectors/v1.js";
import type { SitemapSnapshot, SitemapSnapshotRoute } from "./store.js";
import type { ClickVerdict } from "./types.js";

/**
 * The committed export under docs/jobright-sitemap/: what every consumer
 * (navigation, the sidecar, a Claude Code session) reads instead of the
 * database. Trimmed so the WHOLE map fits a small read.
 */
export const SITEMAP_EXPORT_TOKEN_BUDGET = 15_000;
export type ExportCaps = { controls: number; prefixes: number; hrefs: number; overlay_items: number };
export const SITEMAP_EXPORT_CAPS: ExportCaps = { controls: 40, prefixes: 30, hrefs: 10, overlay_items: 12 };

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export type SitemapExportControl = {
  role: string;
  name: string;
  href?: string;
  stable_selector?: string;
  allowed_click: boolean;
  policy: ClickVerdict;
};

export type SitemapExportModal = {
  trigger_id: string;
  name: string;
  kind: string;
  closed_by: string;
  items: string[];
};

export type SitemapExportSection = { id: string; found: boolean; selector: string | null; tag: string | null; order: number | null; label_seen: string | null };

export type SitemapExportRoute = {
  route_template: string;
  route_key: string;
  structural_digest: string;
  captured_at: string;
  code_version: string;
  stale: boolean;
  drifted_from: string | null;
  url_example: string;
  title: string;
  landmarks: string[];
  heading_levels: number[];
  controls: SitemapExportControl[];
  stable_prefix_selectors: string[];
  modals: SitemapExportModal[];
  /** The route's page schema in DOM order (found first), src/sitemap/sections.ts. */
  sections: SitemapExportSection[];
  external_hrefs: string[];
  auth_state: string;
  known_not_explored: string[];
  truncated: { controls: number; prefixes: number; hrefs: number };
};

export type SitemapExport = {
  version: 1;
  generated_at: string;
  crawl_id: string | null;
  captured_at: string | null;
  selector_registry_version: number;
  route_registry_version: number;
  routes: SitemapExportRoute[];
};

const POLICY_ORDER: Record<ClickVerdict, number> = { allowed: 0, denied: 1, unknown: 2 };

function trimRoute(r: SitemapSnapshotRoute, caps: ExportCaps): SitemapExportRoute {
  const c = r.capture;
  const controls = [...c.controls]
    .sort((a, b) => POLICY_ORDER[a.policy] - POLICY_ORDER[b.policy])
    .slice(0, caps.controls)
    .map((x) => ({
      role: x.role,
      name: x.name,
      ...(x.href ? { href: x.href } : {}),
      ...(x.class_prefix ? { stable_selector: `[class*="${x.class_prefix}"]` } : {}),
      allowed_click: x.policy === "allowed",
      policy: x.policy,
    }));
  return {
    route_template: r.route_template,
    route_key: r.route_key,
    structural_digest: r.structural_digest,
    captured_at: r.captured_at,
    code_version: r.code_version,
    stale: r.stale,
    drifted_from: r.drifted_from,
    url_example: r.sample_urls[0] ?? c.url,
    title: c.title,
    landmarks: c.landmarks.map((l) => (l.name ? `${l.role}:${l.name}` : l.role)),
    heading_levels: c.heading_levels,
    controls,
    stable_prefix_selectors: c.stable_selectors.slice(0, caps.prefixes).map((s) => s.selector),
    modals: c.overlays.map((o) => ({
      trigger_id: o.trigger_id,
      name: o.trigger_name,
      kind: o.kind,
      closed_by: o.closed_by,
      items: o.items.slice(0, caps.overlay_items).map((i) => i.name),
    })),
    sections: [...c.sections]
      .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
      .map((x) => ({ id: x.id, found: x.found, selector: x.selector, tag: x.tag, order: x.order, label_seen: x.label_seen })),
    external_hrefs: c.external_hrefs.slice(0, caps.hrefs),
    auth_state: c.auth_state,
    known_not_explored: c.known_not_explored,
    truncated: {
      controls: Math.max(0, c.controls.length - caps.controls),
      prefixes: Math.max(0, c.stable_selectors.length - caps.prefixes),
      hrefs: Math.max(0, c.external_hrefs.length - caps.hrefs),
    },
  };
}

export function trimSitemapJson(snapshot: SitemapSnapshot, caps: ExportCaps = SITEMAP_EXPORT_CAPS): SitemapExport {
  const routes = Object.values(snapshot.routes)
    .sort((a, b) => a.route_template.localeCompare(b.route_template))
    .map((r) => trimRoute(r, caps));
  const capturedAt = routes.map((r) => r.captured_at).sort().at(-1) ?? null;
  return {
    version: 1,
    generated_at: snapshot.generated_at,
    crawl_id: snapshot.crawl?.crawl_id ?? null,
    captured_at: capturedAt,
    selector_registry_version: SITEMAP_SELECTOR_REGISTRY_VERSION,
    route_registry_version: SITEMAP_ROUTE_REGISTRY_VERSION,
    routes,
  };
}

/** Halve the control cap until the JSON fits the budget; give up after 4 halvings. */
export function trimToBudget(snapshot: SitemapSnapshot, budget = SITEMAP_EXPORT_TOKEN_BUDGET): { json: SitemapExport; text: string; tokens: number } {
  let caps: ExportCaps = { ...SITEMAP_EXPORT_CAPS };
  for (let i = 0; i < 5; i += 1) {
    const json = trimSitemapJson(snapshot, caps);
    const text = `${JSON.stringify(json, null, 1)}\n`;
    const tokens = estimateTokens(text);
    if (tokens <= budget) return { json, text, tokens };
    caps = {
      controls: Math.max(5, Math.floor(caps.controls / 2)),
      prefixes: Math.max(5, Math.floor(caps.prefixes / 2)),
      hrefs: Math.max(3, Math.floor(caps.hrefs / 2)),
      overlay_items: Math.max(4, Math.floor(caps.overlay_items / 2)),
    };
  }
  throw new Error(`sitemap export exceeds ${budget} tokens even at minimum caps`);
}
