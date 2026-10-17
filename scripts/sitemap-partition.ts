import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../src/config/index.js";
import { sitemapDocsDir } from "../src/config/paths.js";
import { sitemapExportSchema, type SitemapExportRouteRecord } from "../src/sitemap/schema.js";

/**
 * npm run sitemap:partition [--sitemap <sitemap.json>] [--out <dir>]
 *
 * Splits the committed export into at most six route-family slices for the
 * annotation swarm (.claude/commands/sitemap-annotate.md). Each slice holds
 * ONLY its routes' records plus the names of every other route (for
 * `reach.from`), so a subagent never sees the whole map. Every crawled
 * route lands in exactly one slice (asserted).
 */
const FAMILIES: Array<{ id: string; label: string; match: (t: string) => boolean }> = [
  { id: "slice-1", label: "feed, search and lists", match: (t) => /^\/jobs\/(recommend|search|liked|applied)$/.test(t) },
  { id: "slice-2", label: "job detail and its modals", match: (t) => t.startsWith("/jobs/info/") },
  { id: "slice-3", label: "materials (resume and cover letter)", match: (t) => /resume|cover/.test(t) },
  { id: "slice-4", label: "contacts and insider panels", match: (t) => /contact|insider|network/.test(t) },
  { id: "slice-5", label: "account, profile and onboarding", match: (t) => /^\/(profile|settings|account)/.test(t) },
  { id: "slice-6", label: "Orion and everything else", match: () => true },
];

const args = process.argv.slice(2);
const flag = (k: string): string | undefined => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};
const sitemapFile = flag("sitemap") ?? path.join(sitemapDocsDir(), "sitemap.json");
if (!fs.existsSync(sitemapFile)) {
  console.error(`sitemap:partition: ${sitemapFile} does not exist — run sitemap:crawl and sitemap:export first`);
  process.exit(2);
}
const sitemap = sitemapExportSchema.parse(JSON.parse(fs.readFileSync(sitemapFile, "utf8")));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = flag("out") ?? path.join(getConfig().artifactsDir, "sitemap", "annotate", stamp);
fs.mkdirSync(outDir, { recursive: true });

const assigned = new Map<string, SitemapExportRouteRecord[]>();
for (const route of sitemap.routes) {
  if (route.controls.length === 0) continue; // nothing to annotate; the validator does not require it
  const family = FAMILIES.find((f) => f.match(route.route_template))!;
  assigned.set(family.id, [...(assigned.get(family.id) ?? []), route]);
}
const total = [...assigned.values()].reduce((n, r) => n + r.length, 0);
const expected = sitemap.routes.filter((r) => r.controls.length > 0).length;
if (total !== expected) throw new Error(`partition lost routes: ${total} assigned of ${expected}`);

const written: Array<{ slice: string; label: string; routes: string[]; file: string }> = [];
for (const family of FAMILIES) {
  const routes = assigned.get(family.id);
  if (!routes || routes.length === 0) continue;
  const file = path.join(outDir, `${family.id}.json`);
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        slice: family.id,
        label: family.label,
        crawl_captured_at: sitemap.captured_at,
        crawl_code_version: routes[0]!.code_version,
        routes,
        other_routes: sitemap.routes.map((r) => r.route_template).filter((t) => !routes.some((r) => r.route_template === t)),
      },
      null,
      1,
    )}\n`,
    "utf8",
  );
  written.push({ slice: family.id, label: family.label, routes: routes.map((r) => r.route_template), file });
}
fs.writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify({ sitemap: sitemapFile, slices: written }, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ out: outDir, slices: written }, null, 2));
