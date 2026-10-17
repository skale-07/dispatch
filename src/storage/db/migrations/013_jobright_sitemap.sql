-- JobRight site map: deterministic structural captures of the logged-in
-- app, keyed by route template + structural digest (src/sitemap). A read
-- cache WITH HISTORY (drift detection compares crawls), never application
-- state: losing it costs one crawl.
CREATE TABLE IF NOT EXISTS jobright_sitemap_crawls (
  crawl_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  code_version TEXT NOT NULL,
  selector_registry_version INTEGER NOT NULL,
  route_registry_version INTEGER NOT NULL,
  session_mode TEXT NOT NULL,
  mode TEXT NOT NULL,                      -- zero_click | explore
  pages_visited INTEGER NOT NULL DEFAULT 0,
  pages_failed INTEGER NOT NULL DEFAULT 0,
  stop_reason TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS jobright_sitemap_routes (
  crawl_id TEXT NOT NULL REFERENCES jobright_sitemap_crawls(crawl_id),
  route_key TEXT NOT NULL,                 -- sha256(template|digest)[0:16]
  route_template TEXT NOT NULL,
  structural_digest TEXT NOT NULL,
  sample_urls_json TEXT NOT NULL,          -- sanitized URLs that produced this digest
  captured_at TEXT NOT NULL,
  code_version TEXT NOT NULL,
  selector_registry_version INTEGER NOT NULL,
  drifted_from TEXT,                       -- the previous latest digest for this template when it changed
  capture_json TEXT NOT NULL,              -- sanitized PageStructure (no HTML, no text, no screenshot)
  notes_json TEXT,                         -- reserved for the annotation pass; never written by the crawler
  schema_version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (crawl_id, route_key)
);

CREATE INDEX IF NOT EXISTS idx_sitemap_routes_template_time
  ON jobright_sitemap_routes(route_template, captured_at DESC);
