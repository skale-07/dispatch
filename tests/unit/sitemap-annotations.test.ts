import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sitemapAnnotationsSchema, sitemapExportSchema, sitemapRouteAnnotationSchema } from "../../src/sitemap/schema.js";
import { symbolIsExported, validateAnnotations } from "../../src/sitemap/validateAnnotations.js";
import { notesByRoute, renderAnnotationNotes } from "../../src/sitemap/annotationNotes.js";
import { findAnnotation, findRoute, loadAnnotations, loadSitemap, resetSitemapCache, routeTemplateFor, sitemapAgeDays } from "../../src/sitemap/read.js";

const FIXTURES = path.join(process.cwd(), "tests", "fixtures", "sitemap");
const COMMITTED = path.join(process.cwd(), "docs", "jobright-sitemap");
const read = (dir: string, name: string): unknown => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

describe("sitemap annotations: schema + hallucination guard (UNIT_CONFIRMED)", () => {
  const sitemap = sitemapExportSchema.parse(read(FIXTURES, "sitemap.sample.json"));
  const good = sitemapAnnotationsSchema.parse(read(FIXTURES, "annotations.sample.json"));
  const bad = sitemapAnnotationsSchema.parse(read(FIXTURES, "annotations.bad.json"));

  it("accepts the sample pair; the route without controls needs no annotation", () => {
    const v = validateAnnotations(sitemap, good, { repoRoot: process.cwd(), strict: true });
    expect(v.issues).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.stale_routes).toEqual([]);
  });

  it("rejects every invented control, route, modal, file, symbol, URL and unsafe claim", () => {
    const v = validateAnnotations(sitemap, bad, { repoRoot: process.cwd() });
    expect(v.ok).toBe(false);
    const messages = v.issues.map((i) => `${i.route} ${i.field}: ${i.message} [${i.severity}]`);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('key_controls: control "Submit Application" is not in the crawl record'),
        expect.stringContaining('"APPLY WITH AUTOFILL" is denied by the click policy and cannot be marked safe'),
        expect.stringContaining('reach: via "Not A Real Link" is not a control on /jobs/recommend'),
        expect.stringContaining('reach: from "/jobs/nowhere" is not a crawled route'),
        expect.stringContaining('pitfalls: modal "Did you apply?" is not in the crawl record'),
        expect.stringContaining("engine_coverage: file src/jobright/doesNotExist.ts does not exist"),
        expect.stringContaining("engine_coverage: src/jobright/navigateToEmployer.ts does not export notAnExport"),
        expect.stringContaining("agent_hints: URL https://evil.example.com/apply is not the route's example"),
        expect.stringContaining("agent_hints: quoted control 'Easy Apply' is not in the crawl record"),
        expect.stringContaining("/jobs/made-up route_template: not a crawled route"),
        expect.stringContaining("/jobs/recommend coverage: crawled route with controls has no annotation"),
      ]),
    );
    expect(v.issues.find((i) => i.field === "crawl_digest")?.severity).toBe("stale");
    expect(v.stale_routes).toEqual(["/jobs/info/{id}"]);
    expect(validateAnnotations(sitemap, bad, { repoRoot: process.cwd(), strict: true }).issues.find((i) => i.field === "crawl_digest")?.severity).toBe("error");
  });

  it("agent hints must be ASCII and bounded (they ride stdin into the Python sidecar)", () => {
    const base = good.annotations[0]!;
    expect(sitemapRouteAnnotationSchema.safeParse({ ...base, agent_hints: "an em dash — breaks the task" }).success).toBe(false);
    expect(sitemapRouteAnnotationSchema.safeParse({ ...base, agent_hints: "x".repeat(2401) }).success).toBe(false);
    expect(sitemapRouteAnnotationSchema.safeParse({ ...base, agent_hints: "plain ascii\nwith newlines" }).success).toBe(true);
  });

  it("symbolIsExported matches direct and block exports only", () => {
    const src = "export async function a() {}\nexport const b = 1;\nfunction c() {}\nexport { c as d, e };\n";
    for (const [name, ok] of [["a", true], ["b", true], ["c", false], ["d", true], ["e", true], ["f", false]] as const) {
      expect(symbolIsExported(src, name), name).toBe(ok);
    }
  });

  it("renders notes deterministically with the hints fenced", () => {
    const notes = notesByRoute(good);
    expect(Object.keys(notes).sort()).toEqual(["/jobs/info/{id}", "/jobs/recommend"]);
    const text = renderAnnotationNotes(good.annotations[0]!);
    expect(text).toContain("**Purpose** (high confidence, by slice-2)");
    expect(text).toContain('button "APPLY WITH AUTOFILL" (NEVER clicked)');
    expect(text).toContain('button "View" (safe to open)');
    expect(text).toContain("```text\nYou are on a JobRight posting page");
    expect(text).toBe(renderAnnotationNotes(good.annotations[0]!));
  });

  it("the reader resolves URLs to routes and annotations, and reports age", () => {
    resetSitemapCache();
    expect(loadSitemap(path.join(FIXTURES, "does-not-exist"))).toBeNull();
    const dir = fs.mkdtempSync(path.join(process.cwd(), "artifacts", "sitemap-read-"));
    try {
      fs.copyFileSync(path.join(FIXTURES, "sitemap.sample.json"), path.join(dir, "sitemap.json"));
      fs.copyFileSync(path.join(FIXTURES, "annotations.sample.json"), path.join(dir, "annotations.json"));
      const loaded = loadSitemap(dir)!;
      expect(loaded.routes).toHaveLength(3);
      expect(loadSitemap(dir)).toBe(loaded);
      expect(routeTemplateFor("https://jobright.ai/jobs/info/ABCDEF0123456789?x=1")).toBe("/jobs/info/{id}");
      expect(routeTemplateFor("https://boards.greenhouse.io/acme")).toBeNull();
      expect(findRoute(loaded, "https://jobright.ai/jobs/info/abcdef0123456789")?.structural_digest).toBe("feedfacefeedface");
      expect(findRoute(loaded, "https://jobright.ai/jobs/applied")).toBeNull();
      expect(findAnnotation(loadAnnotations(dir), "/jobs/info/{id}")?.annotated_by).toBe("slice-2");
      expect(sitemapAgeDays({ captured_at: "2026-10-10T00:00:00.000Z" }, new Date("2026-10-17T00:00:00.000Z"))).toBe(7);
      expect(sitemapAgeDays({ captured_at: "garbage" })).toBe(Number.POSITIVE_INFINITY);
    } finally {
      resetSitemapCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the COMMITTED pair, when present, validates strictly (annotations cannot rot)", () => {
    if (!fs.existsSync(path.join(COMMITTED, "sitemap.json")) || !fs.existsSync(path.join(COMMITTED, "annotations.json"))) return;
    const committed = sitemapExportSchema.parse(read(COMMITTED, "sitemap.json"));
    const notes = sitemapAnnotationsSchema.parse(read(COMMITTED, "annotations.json"));
    expect(validateAnnotations(committed, notes, { repoRoot: process.cwd(), strict: true }).issues).toEqual([]);
  });
});
