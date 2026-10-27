/**
 * Browser-side structure extractor, shipped as a function-expression
 * string and invoked as `(${FN})(argsJson)` (repo convention: tsconfig has
 * no DOM lib, and a named function inside page.evaluate dies under tsx).
 *
 * Reads only: landmarks, heading levels, visible controls with their
 * accessible name, hashed CSS-module class prefixes, external hrefs. No
 * text blocks, no HTML.
 */
export type CaptureScriptArgs = {
  hashedSrc: string;
  openOverlay: string;
  triggers: Array<{ id: string; selector?: string; role?: string; nameSrc?: string }>;
  caps: { controls: number; prefixes: number; hrefs: number };
};

export type RawControl = {
  role: string;
  name: string;
  tag: string;
  href: string | null;
  target: string | null;
  type: string | null;
  disabled: boolean;
  class_prefix: string | null;
  in_overlay: boolean;
  trigger_id: string | null;
};

export type RawStructure = {
  title: string;
  landmarks: Array<{ role: string; name: string | null; depth: number }>;
  heading_levels: number[];
  controls: RawControl[];
  class_prefixes: Array<{ prefix: string; count: number }>;
  external_hrefs: string[];
};

export const EXTRACT_STRUCTURE_FN = `(args) => {
  const hashed = new RegExp(args.hashedSrc);
  const visible = (el) => {
    if (!el.getClientRects || el.getClientRects().length === 0) return false;
    const st = window.getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden";
  };
  const LANDMARK_TAGS = { header: "banner", nav: "navigation", main: "main", aside: "complementary", footer: "contentinfo", form: "form" };
  const LANDMARK_ROLES = ["banner", "navigation", "main", "complementary", "contentinfo", "search", "form", "region", "dialog"];
  const landmarkRole = (el) => {
    const r = el.getAttribute("role");
    if (r && LANDMARK_ROLES.includes(r)) return r;
    return LANDMARK_TAGS[el.tagName.toLowerCase()] || null;
  };
  const landmarks = [];
  for (const el of Array.from(document.querySelectorAll("header, nav, main, aside, footer, form, [role]"))) {
    const role = landmarkRole(el);
    if (!role || !visible(el)) continue;
    let depth = 1;
    for (let p = el.parentElement; p; p = p.parentElement) if (landmarkRole(p)) depth += 1;
    landmarks.push({ role, name: el.getAttribute("aria-label") || null, depth });
    if (landmarks.length >= 40) break;
  }
  const heading_levels = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6"))
    .filter(visible).slice(0, 60).map((h) => Number(h.tagName.slice(1)));
  const prefixOf = (el) => {
    const cls = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
    for (const token of cls.split(/\\s+/)) { const m = hashed.exec(token); if (m) return m[1]; }
    return null;
  };
  const nameOf = (el) => {
    const label = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    const text = (el.innerText || el.value || "").trim();
    const img = el.querySelector("img[alt], svg[aria-label]");
    const alt = img ? (img.getAttribute("alt") || img.getAttribute("aria-label") || "") : "";
    return (label || text || alt).replace(/\\s+/g, " ").trim().slice(0, 120);
  };
  const roleOf = (el) => {
    const r = el.getAttribute("role");
    if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === "a") return "link";
    if (t === "button" || t === "input") return "button";
    return t;
  };
  const triggerFor = (el, role, name) => {
    for (const t of args.triggers) {
      if (t.selector) { try { if (el.matches(t.selector)) return t.id; } catch (e) {} }
      if (t.role && t.nameSrc && role === t.role && new RegExp(t.nameSrc, "i").test(name)) return t.id;
    }
    return null;
  };
  const controls = [];
  const seen = new Set();
  const triggerSelectors = args.triggers.map((t) => t.selector).filter((s) => typeof s === "string" && s.length > 0);
  const controlQuery = ['a, button, [role="button"], [role="tab"], [role="menuitem"], [role="link"], input[type="submit"], input[type="button"], [aria-haspopup]'].concat(triggerSelectors).join(", ");
  for (const el of Array.from(document.querySelectorAll(controlQuery))) {
    if (!visible(el)) continue;
    const role = roleOf(el);
    const name = nameOf(el);
    const href = el.tagName.toLowerCase() === "a" ? (el.href || el.getAttribute("href") || null) : null;
    const key = role + "|" + name + "|" + (href || "");
    if (!name && !href) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    let inOverlay = false;
    try { inOverlay = !!el.closest(args.openOverlay); } catch (e) {}
    controls.push({
      role, name, tag: el.tagName.toLowerCase(), href,
      target: el.getAttribute("target"), type: el.getAttribute("type"),
      disabled: !!(el.disabled || el.getAttribute("aria-disabled") === "true"),
      class_prefix: prefixOf(el), in_overlay: inOverlay, trigger_id: triggerFor(el, role, name),
    });
    if (controls.length >= args.caps.controls) break;
  }
  const counts = new Map();
  for (const el of Array.from(document.querySelectorAll("[class]"))) {
    const cls = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
    for (const token of cls.split(/\\s+/)) { const m = hashed.exec(token); if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1); }
  }
  const class_prefixes = Array.from(counts.entries()).map(([prefix, count]) => ({ prefix, count }))
    .sort((a, b) => b.count - a.count || (a.prefix < b.prefix ? -1 : 1)).slice(0, args.caps.prefixes)
    .sort((a, b) => (a.prefix < b.prefix ? -1 : 1));
  const external = new Set();
  for (const a of Array.from(document.querySelectorAll('a[href^="https://"]'))) {
    try { const h = new URL(a.href).hostname.toLowerCase().replace(/^www\\./, ""); if (h !== "jobright.ai") external.add(a.href); } catch (e) {}
    if (external.size >= args.caps.hrefs) break;
  }
  return { title: document.title || "", landmarks, heading_levels, controls, class_prefixes, external_hrefs: Array.from(external) };
}`;

/** Same-host anchors for the frontier (absolute URLs, job links first). */
export const HARVEST_LINKS_FN = `() => {
  const out = [];
  for (const a of Array.from(document.querySelectorAll("a[href]"))) {
    const href = a.href;
    if (typeof href !== "string" || !href.startsWith("https://")) continue;
    try { const h = new URL(href).hostname.toLowerCase().replace(/^www\\./, ""); if (h === "jobright.ai") out.push(href); } catch (e) {}
    if (out.length >= 300) break;
  }
  out.sort((x, y) => (y.includes("/jobs/info/") ? 1 : 0) - (x.includes("/jobs/info/") ? 1 : 0));
  return Array.from(new Set(out));
}`;

/**
 * Locate the route's schema sections (src/sitemap/sections.ts) and report
 * where each sat: found, the stable hashed prefix on the element or its
 * nearest ancestor, the tag, and the DOM order among the sections found.
 * Only a heading's own short label is kept (it is UI copy, not content).
 */
export type RawSection = { id: string; found: boolean; prefix: string | null; tag: string | null; order: number | null; label_seen: string | null; count: number };

export const EXTRACT_SECTIONS_FN = `(args) => {
  const hashed = new RegExp(args.hashedSrc);
  const visible = (el) => el.getClientRects && el.getClientRects().length > 0;
  const prefixOf = (el) => {
    for (let node = el, hops = 0; node && hops < 6; node = node.parentElement, hops += 1) {
      const cls = typeof node.className === "string" ? node.className : (node.getAttribute("class") || "");
      for (const token of cls.split(/[ \\t\\n]+/)) { const m = hashed.exec(token); if (m) return m[1]; }
    }
    return null;
  };
  const textOf = (el) => ((el.getAttribute("aria-label") || el.innerText || el.textContent || "") + "").replace(/[ \\t\\n\\r]+/g, " ").trim();
  const roleMatches = (el, role) => {
    const r = el.getAttribute("role");
    const t = el.tagName.toLowerCase();
    if (role === "button") return r === "button" || t === "button" || (t === "input" && /submit|button/.test(el.getAttribute("type") || ""));
    if (role === "link") return r === "link" || t === "a";
    if (role === "heading") return r === "heading" || /^h[1-6]$/.test(t);
    return false;
  };
  const hits = [];
  for (const def of args.sections) {
    let el = null;
    let count = 0;
    let label = null;
    if (def.selector) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(def.selector)).filter(visible); } catch (e) {}
      count = nodes.length;
      el = nodes[0] || null;
    }
    if (!el && def.headingSrc) {
      const re = new RegExp(def.headingSrc, "i");
      const carriers = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6, [role=heading], span, div, p")).filter((n) => {
        if (!visible(n)) return false;
        const t = textOf(n);
        return t.length > 0 && t.length <= 80 && re.test(t) && n.children.length <= 3;
      });
      el = carriers[0] || null;
      count = carriers.length;
      if (el) label = textOf(el).slice(0, 80);
    }
    if (!el && def.role && def.nameSrc) {
      const re = new RegExp(def.nameSrc, "i");
      const nodes = Array.from(document.querySelectorAll('button, a, input, [role="button"], [role="link"], [role="heading"], h1, h2, h3')).filter((n) => visible(n) && roleMatches(n, def.role) && re.test(textOf(n)));
      el = nodes[0] || null;
      count = nodes.length;
      if (el) label = textOf(el).slice(0, 80);
    }
    hits.push({ id: def.id, found: !!el, prefix: el ? prefixOf(el) : null, tag: el ? el.tagName.toLowerCase() : null, el, label_seen: label, count });
  }
  const present = hits.filter((h) => h.el);
  present.sort((a, b) => (a.el === b.el ? 0 : (a.el.compareDocumentPosition(b.el) & 4) ? -1 : 1));
  present.forEach((h, i) => { h.order = i + 1; });
  return hits.map((h) => ({ id: h.id, found: h.found, prefix: h.prefix, tag: h.tag, order: h.order == null ? null : h.order, label_seen: h.label_seen, count: h.count }));
}`;
