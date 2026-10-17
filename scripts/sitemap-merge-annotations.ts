import fs from "node:fs";
import path from "node:path";
import { sitemapDocsDir } from "../src/config/paths.js";
import { sitemapAnnotationsSchema, sitemapExportSchema, type SitemapAnnotationsFile, type SitemapRouteAnnotation } from "../src/sitemap/schema.js";
import { validateAnnotations } from "../src/sitemap/validateAnnotations.js";

/**
 * npm run sitemap:merge -- --dir <artifacts/sitemap/annotate/<stamp>> [--out <docs dir>] [--allow-stale]
 *
 * Merges the swarm's per-slice `annotations-<slice>.json` files into ONE
 * docs/jobright-sitemap/annotations.json (sorted, stable key order) after a
 * STRICT validation against the committed sitemap.json. Then run
 * `npm run sitemap:export` to render the notes into routes.md. Never edits
 * graph.json or any source file.
 */
const args = process.argv.slice(2);
const flag = (k: string): string | undefined => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};
const dir = flag("dir");
if (!dir || !fs.existsSync(dir)) {
  console.error("sitemap:merge: --dir <annotate output dir> is required");
  process.exit(2);
}
const outDir = flag("out") ?? sitemapDocsDir();
const sitemapFile = path.join(outDir, "sitemap.json");
if (!fs.existsSync(sitemapFile)) {
  console.error(`sitemap:merge: ${sitemapFile} does not exist — run sitemap:export first`);
  process.exit(2);
}
const sitemap = sitemapExportSchema.parse(JSON.parse(fs.readFileSync(sitemapFile, "utf8")));
const files = fs.readdirSync(dir).filter((f) => /^annotations-.*\.json$/.test(f)).sort();
if (files.length === 0) {
  console.error(`sitemap:merge: no annotations-*.json in ${dir}`);
  process.exit(2);
}
const merged = new Map<string, SitemapRouteAnnotation>();
for (const f of files) {
  const parsed = sitemapAnnotationsSchema.safeParse(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  if (!parsed.success) {
    console.error(`sitemap:merge: ${f} does not match the schema:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
    process.exit(1);
  }
  for (const a of parsed.data.annotations) {
    if (merged.has(a.route_template)) {
      console.error(`sitemap:merge: ${a.route_template} annotated in two slices (${merged.get(a.route_template)!.annotated_by}, ${a.annotated_by})`);
      process.exit(1);
    }
    merged.set(a.route_template, a);
  }
}
const ordered = [...merged.values()].sort((a, b) => a.route_template.localeCompare(b.route_template));
const file: SitemapAnnotationsFile = {
  version: 1,
  crawl_captured_at: sitemap.captured_at ?? "",
  crawl_code_version: sitemap.routes[0]?.code_version ?? "",
  annotations: ordered.map((a) => ({
    route_template: a.route_template,
    crawl_digest: a.crawl_digest,
    purpose: a.purpose,
    reach: a.reach,
    key_controls: a.key_controls,
    pitfalls: a.pitfalls,
    engine_coverage: a.engine_coverage,
    agent_hints: a.agent_hints,
    confidence: a.confidence,
    annotated_by: a.annotated_by,
  })),
};
const v = validateAnnotations(sitemap, file, { repoRoot: process.cwd(), strict: !args.includes("--allow-stale") });
for (const i of v.issues) console.log(`${i.severity.toUpperCase().padEnd(5)} ${i.route} ${i.field}: ${i.message}`);
if (!v.ok) {
  console.error(`sitemap:merge: validation FAILED (${v.issues.filter((i) => i.severity === "error").length} error(s)); nothing written`);
  process.exit(1);
}
const target = path.join(outDir, "annotations.json");
fs.writeFileSync(target, `${JSON.stringify(file, null, 1)}\n`, "utf8");
console.log(JSON.stringify({ written: target, annotations: ordered.length, stale_routes: v.stale_routes, next: "npm run sitemap:export" }, null, 2));
