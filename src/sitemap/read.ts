import fs from "node:fs";
import path from "node:path";
import { sitemapDocsDir } from "../config/paths.js";
import { normalizeToRouteTemplate } from "./routes.js";
import { sitemapAnnotationsSchema, sitemapExportSchema, type SitemapAnnotationsFile, type SitemapExportFile, type SitemapExportRouteRecord } from "./schema.js";

/**
 * The runtime "hashmap": the committed export under docs/jobright-sitemap,
 * zod-validated and memoised per process. `null` everywhere means "no map"
 * and every consumer then behaves exactly as it did before the map existed.
 */
type Cached<T> = { dir: string; value: T | null };
let sitemapCache: Cached<SitemapExportFile> | null = null;
let annotationsCache: Cached<SitemapAnnotationsFile> | null = null;

function readJson<T>(file: string, parse: (raw: unknown) => T): T | null {
  try {
    if (!fs.existsSync(file)) return null;
    return parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function loadSitemap(dir: string = sitemapDocsDir()): SitemapExportFile | null {
  if (sitemapCache && sitemapCache.dir === dir) return sitemapCache.value;
  const value = readJson(path.join(dir, "sitemap.json"), (raw) => sitemapExportSchema.parse(raw));
  sitemapCache = { dir, value };
  return value;
}

export function loadAnnotations(dir: string = sitemapDocsDir()): SitemapAnnotationsFile | null {
  if (annotationsCache && annotationsCache.dir === dir) return annotationsCache.value;
  const value = readJson(path.join(dir, "annotations.json"), (raw) => sitemapAnnotationsSchema.parse(raw));
  annotationsCache = { dir, value };
  return value;
}

export function resetSitemapCache(): void {
  sitemapCache = null;
  annotationsCache = null;
}

/** "/jobs/info/{id}" for a jobright.ai URL, null off-host or unmapped. */
export function routeTemplateFor(url: string): string | null {
  const m = normalizeToRouteTemplate(url);
  return m.inScope && m.def ? m.template : null;
}

export function findRoute(sitemap: SitemapExportFile | null, url: string): SitemapExportRouteRecord | null {
  if (!sitemap) return null;
  const template = routeTemplateFor(url);
  if (!template) return null;
  return sitemap.routes.find((r) => r.route_template === template) ?? null;
}

export function findAnnotation(annotations: SitemapAnnotationsFile | null, template: string) {
  return annotations?.annotations.find((a) => a.route_template === template) ?? null;
}

export function sitemapAgeDays(route: { captured_at: string }, now: Date = new Date()): number {
  const age = now.getTime() - Date.parse(route.captured_at);
  return Number.isNaN(age) ? Number.POSITIVE_INFINITY : age / 86_400_000;
}
