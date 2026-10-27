/**
 * JobRight site map — shared record shapes.
 *
 * A site-map entry is a STRUCTURAL description of one logged-in jobright.ai
 * route: landmarks, controls, stable selector prefixes, overlays. Never the
 * page's text, never HTML, never a screenshot — the recorder owns captures;
 * the site map owns what a model or an agent needs to know about a page
 * without reading it again.
 */

/** What the click policy says about one control (src/sitemap/selectors/v1.ts). */
export type ClickVerdict = "allowed" | "denied" | "unknown";

export type SitemapControl = {
  role: string;
  name: string;
  tag: string;
  href: string | null;
  disabled: boolean;
  /** First hashed CSS-module prefix on the element, e.g. "index_job-card__". */
  class_prefix: string | null;
  in_overlay: boolean;
  policy: ClickVerdict;
};

export type OverlayItem = { name: string; policy: ClickVerdict };

export type OverlayKind = "menu" | "panel" | "tab" | "dialog";

/** One allowlisted trigger opened during exploration and what it revealed. Items are inventoried, never clicked. */
export type OverlayRecord = {
  trigger_id: string;
  trigger_name: string;
  kind: OverlayKind;
  opened: boolean;
  closed_by: "escape" | "close_control" | "none" | "failed";
  items: OverlayItem[];
  digest: string;
  navigated_away: boolean;
};

export type Landmark = { role: string; name: string | null; depth: number };

export type StableSelector = { prefix: string; selector: string; count: number };

export type SitemapIframe = { name: string | null; src: string | null };

/** One schema section of a route (src/sitemap/sections.ts) as the crawl found it. */
export type PageSection = {
  id: string;
  found: boolean;
  /** Stable hashed-class prefix on the element or its nearest ancestor. */
  selector: string | null;
  tag: string | null;
  /** 1-based DOM order among the sections found on this instance. */
  order: number | null;
  /** A heading's or control's own short label (UI copy, never content). */
  label_seen: string | null;
  count: number;
};

export type AuthState = "ok" | "auth_lost" | "checkpoint";

export type PageStructure = {
  url: string;
  route_template: string;
  title: string;
  landmarks: Landmark[];
  /** Heading levels in document order; the text is instance-specific and excluded. */
  heading_levels: number[];
  /** Visible controls, capped. */
  controls: SitemapControl[];
  /** Sorted unique hashed-module prefixes present on the page, capped. */
  class_prefixes: string[];
  stable_selectors: StableSelector[];
  /** https hrefs off jobright.ai, capped. */
  external_hrefs: string[];
  iframes: SitemapIframe[];
  /** ariaSnapshot text, truncated. */
  a11y_outline: string;
  overlays: OverlayRecord[];
  /** The route's schema sections in the order they appeared. */
  sections: PageSection[];
  auth_state: AuthState;
  /** Things the crawl deliberately did not open, with the reason. */
  known_not_explored: string[];
};

export const PAGE_STRUCTURE_CAPS = {
  controls: 200,
  class_prefixes: 150,
  external_hrefs: 50,
  a11y_outline_chars: 12_000,
} as const;
