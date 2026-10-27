import { jobrightSelectorsV1 } from "../../jobright/selectors/v1.js";
import { insiderSelectorsV1 } from "../../contacts/selectors.js";
import type { ClickVerdict, OverlayKind } from "../types.js";

/**
 * Site-map click policy and probe selectors (registry v1).
 *
 * The crawl is READ-ONLY on the operator's JobRight account. The policy is
 * DATA, checked at the single click seam (src/sitemap/explore.ts safeClick):
 * a denied verdict always beats an allowed one, and "unknown" is never
 * clicked. Menu and dialog ITEMS are inventoried, never clicked — the
 * inventory is what the map is for.
 */
export const SITEMAP_SELECTOR_REGISTRY_VERSION = 1;

export type AllowedTrigger = {
  id: string;
  selector?: string;
  role?: "button" | "tab" | "link";
  namePattern?: RegExp;
  kind: OverlayKind;
  /** Empty = any explorable route. */
  onlyOnTemplates: string[];
  close: "escape" | "close_control" | "none";
  maxPerPage: number;
  /** Used by the explorer's own dismiss/close clicks; never opened as an exploration trigger. */
  internal?: true;
};

export const sitemapClickPolicyV1 = {
  /**
   * Never clicked, anywhere, in any mode — matched against the accessible
   * name, aria-label or title. Every word here either mutates the account
   * (apply, save, mark), spends a credit (connect, generate, download),
   * sends something (start email, send, share, report), or answers a
   * JobRight question on the operator's behalf (confirm, continue, next).
   */
  denyNames:
    /start email|already applied|remove from list|\bapply\b|autofill|improve my resume|fix my resume|customi[sz]e|\bsave\b|submit|report|share|sign ?out|log ?out|delete|\bremove\b|\bsend\b|connect now|connect via email|connect on linkedin|try it now|upgrade|subscribe|unsubscribe|\bbuy\b|\bpay\b|download|generate|regenerate|copy cover letter|\blike\b|dislike|not interested|mark as|add all|accept|agree|confirm|continue|\bnext\b|finish|create|\bpost\b|publish|invite|refer|resume|cover letter|ask orion/i,
  /** Never clicked by shape: form submits, new-tab and outbound links. */
  denySelectors: ['[type="submit"]', 'a[target="_blank"]', 'a[href^="mailto:"]', 'a[href^="tel:"]'] as readonly string[],
  allowTriggers: [
    {
      id: "feed.card_more_menu",
      selector: jobrightSelectorsV1.feed.jobMoreTrigger,
      kind: "menu",
      onlyOnTemplates: ["/jobs/recommend", "/jobs/applied", "/jobs/liked"],
      close: "escape",
      maxPerPage: 1,
    },
    {
      id: "detail.insider_panel_expander",
      role: "button",
      namePattern: insiderSelectorsV1.expandButton,
      kind: "panel",
      onlyOnTemplates: ["/jobs/info/{id}"],
      close: "none",
      maxPerPage: 2,
    },
    {
      id: "any.tab",
      selector: '[role="tab"]:not([aria-selected="true"])',
      kind: "tab",
      onlyOnTemplates: [],
      close: "none",
      maxPerPage: 6,
    },
    {
      id: "header.account_menu",
      selector: 'header [aria-haspopup="menu"], header [class*="avatar" i]',
      kind: "menu",
      onlyOnTemplates: [],
      close: "escape",
      maxPerPage: 1,
    },
    /** The dismiss control of a first-run overlay (registry onboardingOverlays): Exit / Close, never Try it now. */
    { id: "onboarding.dismiss", kind: "dialog", onlyOnTemplates: [], close: "none", maxPerPage: 4, internal: true },
    /** The Close / Cancel control inside an overlay the explorer opened. */
    { id: "overlay.close", kind: "dialog", onlyOnTemplates: [], close: "none", maxPerPage: 6, internal: true },
  ] as readonly AllowedTrigger[],
  /** Read-but-never-click: items of an open menu. */
  menuItems: jobrightSelectorsV1.feed.openMenuItems,
  openOverlay:
    '.ant-dropdown:not(.ant-dropdown-hidden), [role="dialog"]:not([aria-hidden="true"]), [role="menu"]:not([aria-hidden="true"]), .ant-modal-wrap:not([style*="display: none"])',
  closeControl: jobrightSelectorsV1.navigation.modalCloseControl,
  cancelNames: /^(cancel|close|exit|×|x|✕)$/i,
  onboardingOverlays: insiderSelectorsV1.onboardingOverlays,
  /** Hashed CSS-module class: "index_job-card__a1B2c" -> prefix "index_job-card__". */
  hashedClassPattern: /^([A-Za-z][A-Za-z0-9-]*_[A-Za-z0-9-]+__)[A-Za-z0-9_-]{4,10}$/,
  status: "UNVERIFIED_SELECTOR" as const,
} as const;

export type ClickTargetInput = {
  name: string;
  tag: string;
  href?: string | null;
  target?: string | null;
  type?: string | null;
  /** The allowlisted trigger this click is being made on behalf of. */
  triggerId?: string;
};

export type ClickClassification = { verdict: ClickVerdict; rule: string };

function isOutbound(href: string): boolean {
  if (/^(mailto|tel|javascript):/i.test(href)) return true;
  if (!/^https?:\/\//i.test(href)) return false;
  try {
    const host = new URL(href).hostname.toLowerCase().replace(/^www\./, "");
    return host !== "jobright.ai";
  } catch {
    return true;
  }
}

/** Denied beats allowed, always; unknown is never clicked. */
export function classifyClickTarget(input: ClickTargetInput): ClickClassification {
  if ((input.type ?? "").toLowerCase() === "submit") return { verdict: "denied", rule: "type=submit" };
  if ((input.target ?? "").toLowerCase() === "_blank") return { verdict: "denied", rule: "target=_blank" };
  if (input.href && isOutbound(input.href)) return { verdict: "denied", rule: "outbound_href" };
  const name = input.name.replace(/\s+/g, " ").trim();
  const denied = sitemapClickPolicyV1.denyNames.exec(name);
  if (denied) return { verdict: "denied", rule: `deny_name:${denied[0].toLowerCase()}` };
  if (input.triggerId && sitemapClickPolicyV1.allowTriggers.some((t) => t.id === input.triggerId)) {
    return { verdict: "allowed", rule: `allow_trigger:${input.triggerId}` };
  }
  return { verdict: "unknown", rule: "no_rule" };
}

/** Prefix of a hashed CSS-module class, or null when the class is not one. */
export function hashedClassPrefix(className: string): string | null {
  const m = sitemapClickPolicyV1.hashedClassPattern.exec(className);
  return m?.[1] ?? null;
}
