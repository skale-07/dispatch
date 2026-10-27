import type { SitemapSnapshot, SitemapSnapshotRoute } from "./store.js";

/** What changed between two site-map snapshots (pure). */
export type RouteChange = {
  template: string;
  from_digest: string;
  to_digest: string;
  controls_added: string[];
  controls_removed: string[];
  selectors_added: string[];
  selectors_removed: string[];
  overlays_added: string[];
  overlays_removed: string[];
};

export type SitemapDiff = {
  from_crawl: string | null;
  to_crawl: string | null;
  added: string[];
  removed: string[];
  changed: RouteChange[];
  unchanged: string[];
};

function controlLabels(r: SitemapSnapshotRoute): Set<string> {
  return new Set(r.capture.controls.map((c) => `${c.role}:${c.name.trim().toLowerCase()}`));
}

function prefixes(r: SitemapSnapshotRoute): Set<string> {
  return new Set(r.capture.class_prefixes);
}

function overlayIds(r: SitemapSnapshotRoute): Set<string> {
  return new Set(r.capture.overlays.map((o) => o.trigger_id));
}

function minus(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((x) => !b.has(x)).sort();
}

export function diffSitemap(from: SitemapSnapshot, to: SitemapSnapshot): SitemapDiff {
  const fromTemplates = new Set(Object.keys(from.routes));
  const toTemplates = new Set(Object.keys(to.routes));
  const diff: SitemapDiff = {
    from_crawl: from.crawl?.crawl_id ?? null,
    to_crawl: to.crawl?.crawl_id ?? null,
    added: minus(toTemplates, fromTemplates),
    removed: minus(fromTemplates, toTemplates),
    changed: [],
    unchanged: [],
  };
  for (const template of [...toTemplates].filter((t) => fromTemplates.has(t)).sort()) {
    const a = from.routes[template]!;
    const b = to.routes[template]!;
    if (a.structural_digest === b.structural_digest) {
      diff.unchanged.push(template);
      continue;
    }
    diff.changed.push({
      template,
      from_digest: a.structural_digest,
      to_digest: b.structural_digest,
      controls_added: minus(controlLabels(b), controlLabels(a)),
      controls_removed: minus(controlLabels(a), controlLabels(b)),
      selectors_added: minus(prefixes(b), prefixes(a)),
      selectors_removed: minus(prefixes(a), prefixes(b)),
      overlays_added: minus(overlayIds(b), overlayIds(a)),
      overlays_removed: minus(overlayIds(a), overlayIds(b)),
    });
  }
  return diff;
}

export function hasDrift(diff: SitemapDiff): boolean {
  return diff.changed.length > 0 || diff.removed.length > 0;
}
