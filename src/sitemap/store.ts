import { migrate, type Db } from "../storage/db/client.js";
import { codeVersion } from "../storage/codeVersion.js";
import { SITEMAP_SELECTOR_REGISTRY_VERSION } from "./selectors/v1.js";
import { SITEMAP_ROUTE_REGISTRY_VERSION, routeKey } from "./routes.js";
import { structuralDigest } from "./digest.js";
import type { PageStructure } from "./types.js";

/**
 * The site-map store (migration 013): one row per (crawl, route_key).
 * Entries never auto-expire (a stale map beats no map for every consumer)
 * but each carries `stale` past the TTL so a crawl knows what to refresh
 * and an export can say how old it is.
 */
export const DEFAULT_SITEMAP_TTL_HOURS = 72;
const MAX_SAMPLE_URLS = 5;

export type CrawlMode = "zero_click" | "explore";
export type CrawlStopReason =
  | "frontier_empty"
  | "page_cap"
  | "budget"
  | "auth_lost"
  | "checkpoint"
  | "concurrency_error";

export type CrawlRow = {
  crawl_id: string;
  started_at: string;
  finished_at: string | null;
  code_version: string;
  selector_registry_version: number;
  route_registry_version: number;
  session_mode: string;
  mode: CrawlMode;
  pages_visited: number;
  pages_failed: number;
  stop_reason: string | null;
};

export type SitemapRouteEntry = {
  crawl_id: string;
  route_key: string;
  route_template: string;
  structural_digest: string;
  sample_urls: string[];
  captured_at: string;
  code_version: string;
  selector_registry_version: number;
  drifted_from: string | null;
  capture: PageStructure;
  notes: unknown | null;
};

export type SitemapSnapshotRoute = SitemapRouteEntry & { stale: boolean };

export type SitemapSnapshot = {
  crawl: CrawlRow | null;
  routes: Record<string, SitemapSnapshotRoute>;
  stale_any: boolean;
  generated_at: string;
};

let migratedFor: Db | null = null;
function ensureMigrated(db: Db): void {
  if (migratedFor !== db) {
    migrate(db);
    migratedFor = db;
  }
}

type RouteRow = {
  crawl_id: string;
  route_key: string;
  route_template: string;
  structural_digest: string;
  sample_urls_json: string;
  captured_at: string;
  code_version: string;
  selector_registry_version: number;
  drifted_from: string | null;
  capture_json: string;
  notes_json: string | null;
};

function rowToEntry(r: RouteRow): SitemapRouteEntry {
  return {
    crawl_id: r.crawl_id,
    route_key: r.route_key,
    route_template: r.route_template,
    structural_digest: r.structural_digest,
    sample_urls: JSON.parse(r.sample_urls_json) as string[],
    captured_at: r.captured_at,
    code_version: r.code_version,
    selector_registry_version: r.selector_registry_version,
    drifted_from: r.drifted_from,
    capture: JSON.parse(r.capture_json) as PageStructure,
    notes: r.notes_json ? (JSON.parse(r.notes_json) as unknown) : null,
  };
}

export function insertCrawl(
  db: Db,
  meta: { crawl_id: string; session_mode: string; mode: CrawlMode; started_at?: string; code_version?: string },
): void {
  ensureMigrated(db);
  db.prepare(
    `INSERT INTO jobright_sitemap_crawls
       (crawl_id, started_at, code_version, selector_registry_version, route_registry_version, session_mode, mode)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    meta.crawl_id,
    meta.started_at ?? new Date().toISOString(),
    meta.code_version ?? codeVersion(),
    SITEMAP_SELECTOR_REGISTRY_VERSION,
    SITEMAP_ROUTE_REGISTRY_VERSION,
    meta.session_mode,
    meta.mode,
  );
}

export function finishCrawl(
  db: Db,
  crawlId: string,
  result: { pages_visited: number; pages_failed: number; stop_reason: CrawlStopReason; finished_at?: string },
): void {
  ensureMigrated(db);
  db.prepare(
    `UPDATE jobright_sitemap_crawls SET finished_at = ?, pages_visited = ?, pages_failed = ?, stop_reason = ? WHERE crawl_id = ?`,
  ).run(result.finished_at ?? new Date().toISOString(), result.pages_visited, result.pages_failed, result.stop_reason, crawlId);
}

export function latestForTemplate(
  db: Db,
  template: string,
  opts: { excludeCrawlId?: string } = {},
): SitemapRouteEntry | null {
  ensureMigrated(db);
  const row = db
    .prepare(
      `SELECT * FROM jobright_sitemap_routes
        WHERE route_template = ? AND (? IS NULL OR crawl_id != ?)
        ORDER BY captured_at DESC LIMIT 1`,
    )
    .get(template, opts.excludeCrawlId ?? null, opts.excludeCrawlId ?? null) as RouteRow | undefined;
  return row ? rowToEntry(row) : null;
}

/**
 * Store one page's capture. The same (crawl, template, digest) seen again,
 * another job page with the same shape, only adds its URL to the samples.
 * `drifted_from` names the previous crawl's digest when the shape changed.
 */
export function upsertRouteCapture(
  db: Db,
  input: { crawl_id: string; url: string; capture: PageStructure; captured_at?: string; code_version?: string },
): { route_key: string; structural_digest: string; drifted_from: string | null; merged: boolean } {
  ensureMigrated(db);
  const digest = structuralDigest(input.capture);
  const key = routeKey(input.capture.route_template, digest);
  const existing = db
    .prepare(`SELECT sample_urls_json, drifted_from FROM jobright_sitemap_routes WHERE crawl_id = ? AND route_key = ?`)
    .get(input.crawl_id, key) as { sample_urls_json: string; drifted_from: string | null } | undefined;
  if (existing) {
    const urls = JSON.parse(existing.sample_urls_json) as string[];
    if (!urls.includes(input.url) && urls.length < MAX_SAMPLE_URLS) urls.push(input.url);
    db.prepare(`UPDATE jobright_sitemap_routes SET sample_urls_json = ? WHERE crawl_id = ? AND route_key = ?`).run(
      JSON.stringify(urls),
      input.crawl_id,
      key,
    );
    return { route_key: key, structural_digest: digest, drifted_from: existing.drifted_from, merged: true };
  }
  const previous = latestForTemplate(db, input.capture.route_template, { excludeCrawlId: input.crawl_id });
  const driftedFrom = previous && previous.structural_digest !== digest ? previous.structural_digest : null;
  db.prepare(
    `INSERT INTO jobright_sitemap_routes
       (crawl_id, route_key, route_template, structural_digest, sample_urls_json, captured_at, code_version,
        selector_registry_version, drifted_from, capture_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.crawl_id,
    key,
    input.capture.route_template,
    digest,
    JSON.stringify([input.url]),
    input.captured_at ?? new Date().toISOString(),
    input.code_version ?? codeVersion(),
    SITEMAP_SELECTOR_REGISTRY_VERSION,
    driftedFrom,
    JSON.stringify(input.capture),
  );
  return { route_key: key, structural_digest: digest, drifted_from: driftedFrom, merged: false };
}

export function isRouteFresh(db: Db, template: string, ttlHours: number, now: number = Date.now()): boolean {
  const latest = latestForTemplate(db, template);
  if (!latest) return false;
  const age = now - Date.parse(latest.captured_at);
  return !Number.isNaN(age) && age <= ttlHours * 3_600_000;
}

export function listCrawls(db: Db, limit = 10): CrawlRow[] {
  ensureMigrated(db);
  return db.prepare(`SELECT * FROM jobright_sitemap_crawls ORDER BY started_at DESC LIMIT ?`).all(limit) as CrawlRow[];
}

export function getCrawl(db: Db, crawlId: string): CrawlRow | null {
  ensureMigrated(db);
  const row = db.prepare(`SELECT * FROM jobright_sitemap_crawls WHERE crawl_id = ?`).get(crawlId) as CrawlRow | undefined;
  return row ?? null;
}

/**
 * The newest entry per route template across all crawls (or within one
 * crawl with `crawlId`), each flagged stale past the TTL.
 */
export function readLatestSitemap(
  db: Db,
  opts: { ttlHours?: number; now?: number; crawlId?: string } = {},
): SitemapSnapshot {
  ensureMigrated(db);
  const ttlMs = (opts.ttlHours ?? DEFAULT_SITEMAP_TTL_HOURS) * 3_600_000;
  const now = opts.now ?? Date.now();
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT r.*, ROW_NUMBER() OVER (PARTITION BY route_template ORDER BY captured_at DESC) AS rn
           FROM jobright_sitemap_routes r
          WHERE (? IS NULL OR crawl_id = ?)
       ) WHERE rn = 1 ORDER BY route_template`,
    )
    .all(opts.crawlId ?? null, opts.crawlId ?? null) as RouteRow[];
  const routes: Record<string, SitemapSnapshotRoute> = {};
  let staleAny = false;
  for (const row of rows) {
    const age = now - Date.parse(row.captured_at);
    const stale = Number.isNaN(age) || age > ttlMs;
    staleAny = staleAny || stale;
    routes[row.route_template] = { ...rowToEntry(row), stale };
  }
  const crawl = opts.crawlId ? getCrawl(db, opts.crawlId) : (listCrawls(db, 1)[0] ?? null);
  return { crawl, routes, stale_any: staleAny, generated_at: new Date(now).toISOString() };
}
