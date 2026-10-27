import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, migrate, openDatabase, type Db } from "../../src/storage/db/client.js";
import { useIsolatedDatabase } from "../helpers/isolatedDatabase.js";
import {
  DEFAULT_SITEMAP_TTL_HOURS,
  finishCrawl,
  insertCrawl,
  isRouteFresh,
  latestForTemplate,
  listCrawls,
  readLatestSitemap,
  upsertRouteCapture,
} from "../../src/sitemap/store.js";
import { diffSitemap, hasDrift } from "../../src/sitemap/diff.js";
import { estimateTokens, SITEMAP_EXPORT_TOKEN_BUDGET, trimSitemapJson, trimToBudget } from "../../src/sitemap/export.js";
import { exportSitemapDocs, renderSitemapMarkdown } from "../../src/sitemap/exportDocs.js";
import type { PageStructure, SitemapControl } from "../../src/sitemap/types.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-10-16T10:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const J = (id: string): string => `https://jobright.ai/jobs/info/${id}`;

function ctrl(name: string, policy: SitemapControl["policy"] = "unknown", extra: Partial<SitemapControl> = {}): SitemapControl {
  return { role: "button", name, tag: "button", href: null, disabled: false, class_prefix: null, in_overlay: false, policy, ...extra };
}

function page(template: string, url: string, over: Partial<PageStructure> = {}): PageStructure {
  return {
    url,
    route_template: template,
    title: `${template} title`,
    landmarks: [{ role: "main", name: null, depth: 1 }],
    heading_levels: [1, 2],
    controls: [ctrl("Apply with Autofill", "denied", { class_prefix: "index_apply__" }), ctrl("Some Job Title")],
    class_prefixes: ["index_apply__", "index_card__"],
    stable_selectors: [{ prefix: "index_card__", selector: '[class*="index_card__"]', count: 4 }],
    external_hrefs: ["https://boards.greenhouse.io/acme/jobs/1"],
    iframes: [],
    a11y_outline: "- main",
    overlays: [],
    sections: [],
    auth_state: "ok",
    known_not_explored: [],
    ...over,
  };
}

function put(db: Db, crawl: string, template: string, url: string, at: number, over: Partial<PageStructure> = {}) {
  return upsertRouteCapture(db, { crawl_id: crawl, url, capture: page(template, url, over), captured_at: iso(at) });
}

describe("sitemap store (migration 013)", () => {
  useIsolatedDatabase("sitemap-store");
  let db: Db;
  beforeEach(() => {
    db = openDatabase();
    migrate(db);
  });
  afterEach(() => closeDatabase(db));

  it("round-trips a capture, merges same-shape instances, and flags drift across crawls", () => {
    insertCrawl(db, { crawl_id: "c1", session_mode: "CDP_ATTACH", mode: "explore", started_at: iso(T0) });
    const a = put(db, "c1", "/jobs/info/{id}", J("aaaaaaaaaaaa"), T0);
    const b = put(db, "c1", "/jobs/info/{id}", J("bbbbbbbbbbbb"), T0, { title: "other" });
    expect(a.merged).toBe(false);
    expect(b.merged).toBe(true);
    expect(b.route_key).toBe(a.route_key);
    expect(a.drifted_from).toBeNull();
    const latest = latestForTemplate(db, "/jobs/info/{id}")!;
    expect(latest.sample_urls).toEqual([J("aaaaaaaaaaaa"), J("bbbbbbbbbbbb")]);
    expect(latest.capture.controls.map((c) => c.name)).toContain("Apply with Autofill");
    expect(latest.notes).toBeNull();
    finishCrawl(db, "c1", { pages_visited: 2, pages_failed: 0, stop_reason: "frontier_empty" });
    expect(listCrawls(db)[0]).toMatchObject({ crawl_id: "c1", pages_visited: 2, stop_reason: "frontier_empty", mode: "explore" });

    insertCrawl(db, { crawl_id: "c2", session_mode: "CDP_ATTACH", mode: "explore", started_at: iso(T0 + 2 * HOUR) });
    const c = put(db, "c2", "/jobs/info/{id}", J("cccccccccccc"), T0 + 2 * HOUR, {
      controls: [ctrl("Apply with Autofill", "denied", { class_prefix: "index_apply__" }), ctrl("Improve my resume", "denied")],
    });
    expect(c.merged).toBe(false);
    expect(c.drifted_from).toBe(a.structural_digest);
    expect(latestForTemplate(db, "/jobs/info/{id}")!.crawl_id).toBe("c2");
  });

  it("readLatestSitemap takes the newest row per template and marks TTL staleness", () => {
    insertCrawl(db, { crawl_id: "c1", session_mode: "STORAGE_STATE", mode: "zero_click", started_at: iso(T0) });
    put(db, "c1", "/jobs/recommend", "https://jobright.ai/jobs/recommend", T0);
    put(db, "c1", "/jobs/applied", "https://jobright.ai/jobs/applied", T0 - 100 * HOUR);
    const snap = readLatestSitemap(db, { now: T0 + HOUR });
    expect(Object.keys(snap.routes)).toEqual(["/jobs/applied", "/jobs/recommend"]);
    expect(snap.routes["/jobs/recommend"]!.stale).toBe(false);
    expect(snap.routes["/jobs/applied"]!.stale).toBe(true);
    expect(snap.stale_any).toBe(true);
    expect(snap.crawl?.crawl_id).toBe("c1");
    expect(isRouteFresh(db, "/jobs/recommend", DEFAULT_SITEMAP_TTL_HOURS, T0 + HOUR)).toBe(true);
    expect(isRouteFresh(db, "/jobs/applied", DEFAULT_SITEMAP_TTL_HOURS, T0 + HOUR)).toBe(false);
    expect(isRouteFresh(db, "/orion", DEFAULT_SITEMAP_TTL_HOURS, T0 + HOUR)).toBe(false);
    expect(readLatestSitemap(db, { crawlId: "nope" }).routes).toEqual({});
  });

  it("diffSitemap reports added, removed, changed (with control/selector deltas) and unchanged routes", () => {
    insertCrawl(db, { crawl_id: "c1", session_mode: "CDP_ATTACH", mode: "explore", started_at: iso(T0) });
    put(db, "c1", "/jobs/recommend", "https://jobright.ai/jobs/recommend", T0);
    put(db, "c1", "/jobs/liked", "https://jobright.ai/jobs/liked", T0);
    put(db, "c1", "/orion", "https://jobright.ai/orion", T0);
    const before = readLatestSitemap(db, { crawlId: "c1", now: T0 });
    insertCrawl(db, { crawl_id: "c2", session_mode: "CDP_ATTACH", mode: "explore", started_at: iso(T0 + HOUR) });
    put(db, "c2", "/jobs/recommend", "https://jobright.ai/jobs/recommend", T0 + HOUR, {
      class_prefixes: ["index_apply__", "index_card-v2__"],
      controls: [ctrl("Apply with Autofill", "denied", { class_prefix: "index_apply__" }), ctrl("Already Applied", "denied")],
    });
    put(db, "c2", "/jobs/liked", "https://jobright.ai/jobs/liked", T0 + HOUR);
    put(db, "c2", "/jobs/applied", "https://jobright.ai/jobs/applied", T0 + HOUR);
    const after = readLatestSitemap(db, { crawlId: "c2", now: T0 + HOUR });
    const diff = diffSitemap(before, after);
    expect(diff).toMatchObject({ from_crawl: "c1", to_crawl: "c2", added: ["/jobs/applied"], removed: ["/orion"], unchanged: ["/jobs/liked"] });
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]).toMatchObject({
      template: "/jobs/recommend",
      controls_added: ["button:already applied"],
      controls_removed: ["button:some job title"],
      selectors_added: ["index_card-v2__"],
      selectors_removed: ["index_card__"],
    });
    expect(hasDrift(diff)).toBe(true);
    expect(hasDrift(diffSitemap(after, after))).toBe(false);
  });

  it("a 12-route export (the live app has 7 templates) stays under the token budget and renders deterministically with a notes slot", () => {
    insertCrawl(db, { crawl_id: "c1", session_mode: "CDP_ATTACH", mode: "explore", started_at: iso(T0) });
    for (let i = 0; i < 12; i += 1) {
      const controls = Array.from({ length: 120 }, (_, k) =>
        ctrl(`Control number ${k} with a fairly long accessible name ${i}`, k % 3 === 0 ? "denied" : "unknown", { class_prefix: `index_thing-${k}__` }),
      );
      put(db, "c1", `/route-${i}`, `https://jobright.ai/route-${i}`, T0, {
        controls,
        class_prefixes: controls.map((c) => c.class_prefix!),
        stable_selectors: controls.map((c) => ({ prefix: c.class_prefix!, selector: `[class*="${c.class_prefix!}"]`, count: 1 })),
        external_hrefs: Array.from({ length: 40 }, (_, k) => `https://employer-${k}.example.com/jobs/${i}`),
      });
    }
    const snap = readLatestSitemap(db, { now: T0 });
    const full = trimSitemapJson(snap);
    expect(full.routes).toHaveLength(12);
    expect(full.routes[0]!.controls).toHaveLength(40);
    expect(full.routes[0]!.controls[0]!.policy).toBe("denied");
    expect(full.routes[0]!.truncated).toEqual({ controls: 80, prefixes: 90, hrefs: 30 });
    const fitted = trimToBudget(snap);
    expect(fitted.tokens).toBeLessThanOrEqual(SITEMAP_EXPORT_TOKEN_BUDGET);
    expect(estimateTokens(fitted.text)).toBe(fitted.tokens);

    const out = fs.mkdtempSync(path.join(os.tmpdir(), "sitemap-export-"));
    try {
      const notes = { "/route-0": "Hand-written note." };
      const first = exportSitemapDocs(snap, out, { notes });
      expect(first.files.map((f) => path.basename(f)).sort()).toEqual(["README.md", "routes.md", "sitemap.json"]);
      expect(first.tokens.routes).toBeLessThanOrEqual(SITEMAP_EXPORT_TOKEN_BUDGET);
      const routesMd = fs.readFileSync(path.join(out, "routes.md"), "utf8");
      expect(routesMd).toContain("## /route-0");
      expect(routesMd).toContain("Hand-written note.");
      expect(routesMd).toContain("_No annotation yet");
      const jsonText = fs.readFileSync(path.join(out, "sitemap.json"), "utf8");
      exportSitemapDocs(snap, out, { notes });
      expect(fs.readFileSync(path.join(out, "sitemap.json"), "utf8")).toBe(jsonText);
      expect(fs.readFileSync(path.join(out, "routes.md"), "utf8")).toBe(routesMd);
      const md = renderSitemapMarkdown(fitted.json);
      expect(md.readme).toContain("# JobRight site map");
      expect(md.readme).toContain("`/route-0`");
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
