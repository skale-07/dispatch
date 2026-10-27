import { createHash } from "node:crypto";
import type { OverlayItem, PageStructure, SitemapControl } from "./types.js";

/**
 * Structural digest of a page: what stays the same across every instance of
 * a route (three job pages hash equal) and changes when the page's shape
 * changes (a removed button, a renamed CSS module, a new modal).
 *
 * Included: route template, landmark (role, depth) sequence, heading levels,
 * hashed-class prefixes, the multiset of controls as (role, tag, prefix,
 * name) — the name kept ONLY when the click policy recognised it (allowed
 * or denied vocabulary such as "Apply with Autofill"); an unknown name is a
 * job title or a company and would make every instance unique — overlay
 * trigger ids with their item names, the iframe count, and the schema
 * sections found (id + stable prefix, in order).
 *
 * Excluded on purpose: url, title, heading text, hrefs, a11y text, and the
 * COUNT of unknown-named links (the feed shows a different number of cards
 * on every load).
 */
export const STRUCTURAL_DIGEST_VERSION = 1;

type ControlKey = [string, string, string | null, string | null];

function controlKey(c: SitemapControl): ControlKey {
  return [c.role, c.tag, c.class_prefix, c.policy === "unknown" ? null : c.name.trim().toLowerCase()];
}

function uniqueSorted<T>(keys: T[]): T[] {
  const seen = new Map<string, T>();
  for (const k of keys) seen.set(JSON.stringify(k), k);
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

/** The canonical string that is hashed. Exported so a second runner (the live probe) can compare its own input. */
export function digestInput(s: PageStructure): string {
  const canonical = {
    v: STRUCTURAL_DIGEST_VERSION,
    route_template: s.route_template,
    landmarks: s.landmarks.map((l) => [l.role, l.depth]),
    heading_levels: s.heading_levels,
    class_prefixes: [...new Set(s.class_prefixes)].sort(),
    controls: uniqueSorted(s.controls.map(controlKey)),
    overlays: s.overlays
      .map((o) => [o.trigger_id, overlayItemsKey(o.items)])
      .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
    iframes: s.iframes.length,
    // The page schema: which sections exist and in what order (never their text).
    sections: s.sections.filter((x) => x.found).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((x) => [x.id, x.selector]),
  };
  return JSON.stringify(canonical);
}

function overlayItemsKey(items: OverlayItem[]): string[] {
  return [...new Set(items.map((i) => i.name.trim().toLowerCase()))].sort();
}

export function sha256Hex16(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function structuralDigest(s: PageStructure): string {
  return sha256Hex16(digestInput(s));
}

/** Digest of an opened overlay's inventory, stored on the OverlayRecord. */
export function overlayDigest(triggerId: string, items: OverlayItem[]): string {
  return sha256Hex16(JSON.stringify([STRUCTURAL_DIGEST_VERSION, triggerId, overlayItemsKey(items)]));
}
