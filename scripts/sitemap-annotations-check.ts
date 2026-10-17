import fs from "node:fs";
import path from "node:path";
import { sitemapDocsDir } from "../src/config/paths.js";
import { sitemapAnnotationsSchema, sitemapExportSchema } from "../src/sitemap/schema.js";
import { validateAnnotations } from "../src/sitemap/validateAnnotations.js";

/**
 * npm run sitemap:check [--strict] [--file <annotations.json>] [--sitemap <sitemap.json>]
 *
 * The annotation swarm's acceptance test: every control, modal, route, file,
 * symbol and URL an annotation names must exist in the crawl or the repo.
 * Exit 0 ok, 1 errors, 4 stale (digest moved) unless --strict makes stale an error.
 */
const args = process.argv.slice(2);
const flag = (k: string): string | undefined => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};
const strict = args.includes("--strict");
const sitemapFile = flag("sitemap") ?? path.join(sitemapDocsDir(), "sitemap.json");
const file = flag("file") ?? path.join(sitemapDocsDir(), "annotations.json");
for (const f of [sitemapFile, file]) {
  if (!fs.existsSync(f)) {
    console.error(`sitemap:check: ${f} does not exist`);
    process.exit(2);
  }
}
const sitemap = sitemapExportSchema.parse(JSON.parse(fs.readFileSync(sitemapFile, "utf8")));
const annotations = sitemapAnnotationsSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
const v = validateAnnotations(sitemap, annotations, { repoRoot: process.cwd(), strict });
for (const i of v.issues) console.log(`${i.severity.toUpperCase().padEnd(5)} ${i.route} ${i.field}: ${i.message}`);
const errors = v.issues.filter((i) => i.severity === "error").length;
console.log(`sitemap:check: ${v.ok ? "ok" : "FAILED"} (${errors} error(s), ${v.stale_routes.length} stale route(s), ${annotations.annotations.length} annotation(s) over ${sitemap.routes.length} route(s))`);
process.exit(v.ok ? (v.stale_routes.length > 0 ? 4 : 0) : 1);
