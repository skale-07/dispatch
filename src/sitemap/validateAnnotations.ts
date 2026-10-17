import fs from "node:fs";
import path from "node:path";
import type { SitemapAnnotationsFile, SitemapExportFile, SitemapExportRouteRecord } from "./schema.js";

/**
 * The hallucination guard: every control, modal, route, file and symbol an
 * annotation names must exist in the crawl record or the repo. Pure given
 * the two documents and a repo root; the same function runs in the
 * `sitemap:check` script and in the fast test over the committed pair.
 */
export type AnnotationIssue = {
  route: string;
  field: string;
  message: string;
  severity: "error" | "stale";
};

export type AnnotationValidation = { ok: boolean; issues: AnnotationIssue[]; stale_routes: string[] };

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Same shape the knowledge-graph test accepts: a direct export or a name inside an `export { … }` block. (No backslash literals here: this source crosses a shell.) */
const WS = "[" + String.fromCharCode(9, 10, 13, 32) + "]+";
export function symbolIsExported(source: string, symbol: string): boolean {
  const direct = new RegExp("export" + WS + "(?:async" + WS + ")?(?:function|class|const|let|var|type|interface|enum)" + WS + symbol + "(?![A-Za-z0-9_$])");
  if (direct.test(source)) return true;
  for (const block of source.matchAll(/export[ \t\r\n]*\{([^}]*)\}/g)) {
    if (block[1]!.split(",").some((n) => n.trim().split(/[ \t]+as[ \t]+/).pop() === symbol)) return true;
  }
  return false;
}

function controlNames(r: SitemapExportRouteRecord): Set<string> {
  return new Set(r.controls.map((c) => norm(c.name)));
}

export function validateAnnotations(
  sitemap: SitemapExportFile,
  annotations: SitemapAnnotationsFile,
  opts: { repoRoot: string; strict?: boolean },
): AnnotationValidation {
  const issues: AnnotationIssue[] = [];
  const stale: string[] = [];
  const routes = new Map(sitemap.routes.map((r) => [r.route_template, r]));
  const seen = new Set<string>();
  const err = (route: string, field: string, message: string): void => {
    issues.push({ route, field, message, severity: "error" });
  };

  for (const a of annotations.annotations) {
    const route = routes.get(a.route_template);
    if (!route) {
      err(a.route_template, "route_template", "not a crawled route");
      continue;
    }
    if (seen.has(a.route_template)) err(a.route_template, "route_template", "annotated twice");
    seen.add(a.route_template);
    if (a.crawl_digest !== route.structural_digest) {
      stale.push(a.route_template);
      issues.push({ route: a.route_template, field: "crawl_digest", message: `annotated ${a.crawl_digest}, crawl is ${route.structural_digest}`, severity: opts.strict ? "error" : "stale" });
    }
    const names = controlNames(route);
    const modals = new Set(route.modals.map((m) => norm(m.name)).concat(route.modals.map((m) => m.trigger_id)));
    for (const c of a.key_controls) {
      if (!names.has(norm(c.name))) err(a.route_template, "key_controls", `control "${c.name}" is not in the crawl record`);
      const rec = route.controls.find((x) => norm(x.name) === norm(c.name));
      if (rec && c.safe && rec.policy === "denied") err(a.route_template, "key_controls", `"${c.name}" is denied by the click policy and cannot be marked safe`);
    }
    for (const r of a.reach) {
      const from = routes.get(r.from);
      if (!from) err(a.route_template, "reach", `from "${r.from}" is not a crawled route`);
      else if (!controlNames(from).has(norm(r.via))) err(a.route_template, "reach", `via "${r.via}" is not a control on ${r.from}`);
    }
    for (const p of a.pitfalls) {
      if (p.modal && !modals.has(norm(p.modal)) && !modals.has(p.modal)) err(a.route_template, "pitfalls", `modal "${p.modal}" is not in the crawl record`);
    }
    for (const e of a.engine_coverage) {
      const file = path.join(opts.repoRoot, e.file);
      if (!fs.existsSync(file)) {
        err(a.route_template, "engine_coverage", `file ${e.file} does not exist`);
        continue;
      }
      if (!symbolIsExported(fs.readFileSync(file, "utf8"), e.symbol)) err(a.route_template, "engine_coverage", `${e.file} does not export ${e.symbol}`);
    }
    const allowedUrls = new Set([route.url_example, ...route.external_hrefs]);
    for (const url of a.agent_hints.match(/https?:\/\/\S+/g) ?? []) {
      if (!allowedUrls.has(url.replace(/[.,)]+$/, ""))) err(a.route_template, "agent_hints", `URL ${url} is not the route's example or one of its external hrefs`);
    }
    for (const quoted of a.agent_hints.matchAll(/'([^']{2,80})'/g)) {
      if (!names.has(norm(quoted[1]!)) && !modals.has(norm(quoted[1]!))) err(a.route_template, "agent_hints", `quoted control '${quoted[1]}' is not in the crawl record`);
    }
  }
  for (const r of sitemap.routes) {
    if (r.controls.length > 0 && !seen.has(r.route_template)) err(r.route_template, "coverage", "crawled route with controls has no annotation");
  }
  return { ok: issues.every((i) => i.severity !== "error"), issues, stale_routes: stale };
}
