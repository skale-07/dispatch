import fs from "node:fs";
import path from "node:path";
import type { SitemapSnapshot } from "./store.js";
import { estimateTokens, SITEMAP_EXPORT_TOKEN_BUDGET, trimToBudget, type SitemapExport, type SitemapExportRoute } from "./export.js";

/**
 * Markdown rendering of the export: routes.md is one section per route
 * (what a dev session greps), README.md says how to read it. Both are
 * deterministic given the snapshot, so a re-export of the same crawl is a
 * no-op diff.
 */
export type RouteNotes = Record<string, string>;

function renderRoute(r: SitemapExportRoute, notes: RouteNotes): string {
  const lines: string[] = [];
  lines.push(`## ${r.route_template}`);
  lines.push("");
  lines.push(`- digest: \`${r.structural_digest}\` (key \`${r.route_key}\`)${r.drifted_from ? ` drifted from \`${r.drifted_from}\`` : ""}`);
  lines.push(`- captured: ${r.captured_at}${r.stale ? " (STALE)" : ""} at code ${r.code_version}; auth: ${r.auth_state}`);
  lines.push(`- example: ${r.url_example}`);
  lines.push(`- title: ${r.title || "(none)"}`);
  lines.push(`- landmarks: ${r.landmarks.join(" > ") || "(none)"}; headings: ${r.heading_levels.join(",") || "(none)"}`);
  if (r.controls.length > 0) {
    lines.push("");
    lines.push("| role | name | policy | selector / href |");
    lines.push("|---|---|---|---|");
    for (const c of r.controls) {
      const where = c.stable_selector ?? c.href ?? "";
      lines.push(`| ${c.role} | ${c.name.replace(/\|/g, "/")} | ${c.policy} | ${where.replace(/\|/g, "/")} |`);
    }
    if (r.truncated.controls > 0) lines.push(`| … | +${r.truncated.controls} more | | |`);
  }
  const found = r.sections.filter((x) => x.found);
  if (r.sections.length > 0) {
    lines.push("");
    lines.push(`**Page structure** (${found.length} of ${r.sections.length} schema sections found, in page order):`);
    for (const x of found) lines.push(`${x.order ?? "?"}. \`${x.id}\`${x.label_seen ? ` "${x.label_seen}"` : ""} → ${x.selector ?? `<${x.tag ?? "?"}>`}`);
    const missing = r.sections.filter((x) => !x.found).map((x) => x.id);
    if (missing.length > 0) lines.push(`- not on this instance: ${missing.join(", ")}`);
  }
  if (r.stable_prefix_selectors.length > 0) {
    lines.push("");
    lines.push(`- stable selectors: ${r.stable_prefix_selectors.map((s) => `\`${s}\``).join(", ")}${r.truncated.prefixes > 0 ? ` (+${r.truncated.prefixes})` : ""}`);
  }
  for (const m of r.modals) {
    lines.push(`- overlay \`${m.trigger_id}\` ("${m.name}", ${m.kind}, closed by ${m.closed_by}): ${m.items.join(" / ") || "(no items)"}`);
  }
  if (r.external_hrefs.length > 0) lines.push(`- external: ${r.external_hrefs.join(", ")}${r.truncated.hrefs > 0 ? ` (+${r.truncated.hrefs})` : ""}`);
  for (const k of r.known_not_explored) lines.push(`- not explored: ${k}`);
  const note = notes[r.route_template];
  lines.push("");
  lines.push("### Notes");
  lines.push("");
  lines.push(note ? note.trim() : "_No annotation yet (run /sitemap-annotate)._");
  lines.push("");
  return lines.join("\n");
}

export function renderSitemapMarkdown(json: SitemapExport, notes: RouteNotes = {}): { readme: string; routes: string } {
  const routes = [
    "# JobRight site map: routes",
    "",
    `Generated ${json.generated_at} from crawl ${json.crawl_id ?? "(none)"}; newest capture ${json.captured_at ?? "(none)"}; ` +
      `${json.routes.length} route(s); registries selector v${json.selector_registry_version} / route v${json.route_registry_version}.`,
    "",
    ...json.routes.map((r) => renderRoute(r, notes)),
  ].join("\n");
  const readme = [
    "# JobRight site map",
    "",
    "A deterministic, read-only map of the logged-in jobright.ai app, produced by",
    "`npm run sitemap:crawl` (src/sitemap) and exported by `npm run sitemap:export`.",
    "Consult it BEFORE opening a browser on a JobRight page: `routes.md` holds one",
    "section per route (controls with their click policy, stable selectors,",
    "overlays and what was deliberately not explored); `sitemap.json` is the same",
    "data for code (src/sitemap/read.ts); `annotations.json` carries the reviewed",
    "notes that `routes.md` renders under each route.",
    "",
    "## Reading it",
    "",
    "- A route is a template (`/jobs/info/{id}`); its `structural_digest` is the",
    "  same for every instance and changes when the page's shape changes. A digest",
    "  mismatch on a live probe means this map is stale for that route.",
    "- `policy`: `denied` controls are never clicked by any automation here (apply,",
    "  save, send, connect, mark…); `allowed` are the open-and-close triggers the",
    "  crawl used; `unknown` were inventoried only.",
    "- `captured_at` older than the TTL marks the route STALE; the entry is still",
    "  served (a stale map beats no map) but should be re-crawled.",
    "- Nothing here is page text, HTML or a screenshot; URLs and names are",
    "  sanitised by the recorder's scrubber.",
    "",
    "## Routes",
    "",
    ...json.routes.map((r) => `- \`${r.route_template}\` (${r.controls.length} controls, ${r.modals.length} overlays${r.stale ? ", stale" : ""})`),
    "",
  ].join("\n");
  return { readme, routes };
}

export function exportSitemapDocs(
  snapshot: SitemapSnapshot,
  outDir: string,
  opts: { notes?: RouteNotes; budget?: number } = {},
): { files: string[]; tokens: { json: number; routes: number } } {
  const budget = opts.budget ?? SITEMAP_EXPORT_TOKEN_BUDGET;
  const trimmed = trimToBudget(snapshot, budget);
  const md = renderSitemapMarkdown(trimmed.json, opts.notes ?? {});
  const routesTokens = estimateTokens(md.routes);
  if (routesTokens > budget) throw new Error(`routes.md is ${routesTokens} tokens, over the ${budget} budget`);
  fs.mkdirSync(outDir, { recursive: true });
  const files = [
    ["sitemap.json", trimmed.text],
    ["routes.md", `${md.routes}\n`],
    ["README.md", md.readme],
  ].map(([name, text]) => {
    const file = path.join(outDir, name!);
    fs.writeFileSync(file, text!, "utf8");
    return file;
  });
  return { files, tokens: { json: trimmed.tokens, routes: routesTokens } };
}
