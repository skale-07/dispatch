import { z } from "zod";

/**
 * The committed export (docs/jobright-sitemap/sitemap.json) and the
 * reviewed annotations (annotations.json), as zod schemas: what consumers
 * (src/sitemap/read.ts), the validator (validateAnnotations.ts) and the
 * merge script agree on. Mirrors src/sitemap/export.ts shapes.
 */
export const sitemapExportControlSchema = z.object({
  role: z.string(),
  name: z.string(),
  href: z.string().optional(),
  stable_selector: z.string().optional(),
  allowed_click: z.boolean(),
  policy: z.enum(["allowed", "denied", "unknown"]),
});

export const sitemapExportModalSchema = z.object({
  trigger_id: z.string(),
  name: z.string(),
  kind: z.string(),
  closed_by: z.string(),
  items: z.array(z.string()),
});

export const sitemapExportSectionSchema = z.object({
  id: z.string(),
  found: z.boolean(),
  selector: z.string().nullable(),
  tag: z.string().nullable(),
  order: z.number().nullable(),
  label_seen: z.string().nullable(),
});

export const sitemapExportRouteSchema = z.object({
  route_template: z.string().min(1),
  route_key: z.string().min(1),
  structural_digest: z.string().min(1),
  captured_at: z.string().min(10),
  code_version: z.string(),
  stale: z.boolean(),
  drifted_from: z.string().nullable(),
  url_example: z.string(),
  title: z.string(),
  landmarks: z.array(z.string()),
  heading_levels: z.array(z.number()),
  controls: z.array(sitemapExportControlSchema),
  stable_prefix_selectors: z.array(z.string()),
  modals: z.array(sitemapExportModalSchema),
  sections: z.array(sitemapExportSectionSchema).default([]),
  external_hrefs: z.array(z.string()),
  auth_state: z.string(),
  known_not_explored: z.array(z.string()),
  truncated: z.object({ controls: z.number(), prefixes: z.number(), hrefs: z.number() }),
});

export const sitemapExportSchema = z.object({
  version: z.literal(1),
  generated_at: z.string(),
  crawl_id: z.string().nullable(),
  captured_at: z.string().nullable(),
  selector_registry_version: z.number(),
  route_registry_version: z.number(),
  routes: z.array(sitemapExportRouteSchema),
});

export type SitemapExportFile = z.infer<typeof sitemapExportSchema>;
export type SitemapExportRouteRecord = z.infer<typeof sitemapExportRouteSchema>;

/** Phase C reads this verbatim: ASCII only (the task rides stdin into Python), bounded. */
export const AGENT_HINTS_MAX_CHARS = 2400;
export const ASCII_TEXT = /^[\x20-\x7E\n]*$/;

export const pitfallKinds = ["overlay", "interstitial", "closed_banner", "login_wall", "blank_popup", "hashed_class", "other"] as const;

export const sitemapRouteAnnotationSchema = z.object({
  route_template: z.string().min(1),
  /** structural_digest of the record annotated: a mismatch marks the note stale. */
  crawl_digest: z.string().min(1),
  purpose: z.string().min(1).max(240),
  reach: z.array(z.object({ from: z.string().min(1), via: z.string().min(1) })).max(12),
  key_controls: z.array(z.object({ role: z.string(), name: z.string().min(1), safe: z.boolean(), why: z.string().max(200) })).max(40),
  pitfalls: z.array(z.object({ kind: z.enum(pitfallKinds), text: z.string().min(1).max(200), modal: z.string().optional() })).max(20),
  engine_coverage: z.array(z.object({ file: z.string().min(1), symbol: z.string().min(1), what: z.string().max(200) })).max(20),
  agent_hints: z.string().max(AGENT_HINTS_MAX_CHARS).regex(ASCII_TEXT, "ASCII only"),
  confidence: z.enum(["low", "medium", "high"]),
  annotated_by: z.string().min(1),
});

export const sitemapAnnotationsSchema = z.object({
  version: z.literal(1),
  crawl_captured_at: z.string(),
  crawl_code_version: z.string(),
  annotations: z.array(sitemapRouteAnnotationSchema),
});

export type SitemapRouteAnnotation = z.infer<typeof sitemapRouteAnnotationSchema>;
export type SitemapAnnotationsFile = z.infer<typeof sitemapAnnotationsSchema>;
