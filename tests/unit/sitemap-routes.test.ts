import { describe, expect, it } from "vitest";
import {
  normalizeToRouteTemplate,
  outOfScopePathPattern,
  routeKey,
  seedList,
  sitemapRoutesV1,
} from "../../src/sitemap/routes.js";
import { MAX_ROUTE_ATTEMPTS, RouteFrontier } from "../../src/sitemap/frontier.js";
import { jobRightCompanySearchUrl } from "../../src/jobright/companySearch.js";
import { getServiceAuthConfig } from "../../src/auth/serviceRegistry.js";

const ID = "6a76b1c2d3e4f5061728394a";

describe("sitemap routes: normalisation", () => {
  it.each([
    ["https://jobright.ai/jobs/recommend", "/jobs/recommend", "https://jobright.ai/jobs/recommend"],
    ["https://jobright.ai/jobs/recommend/?utm=x#top", "/jobs/recommend", "https://jobright.ai/jobs/recommend"],
    ["https://www.jobright.ai/jobs/info/6A76B1C2D3E4F5061728394A?from=feed", "/jobs/info/{id}", `https://jobright.ai/jobs/info/${ID}`],
    ["https://jobright.ai/jobs/search?country=US&value=Google&searchType=job_title&foo=1", "/jobs/search", "https://jobright.ai/jobs/search?country=US&searchType=job_title&value=Google"],
    ["https://jobright.ai/jobs/applied", "/jobs/applied", "https://jobright.ai/jobs/applied"],
    ["https://jobright.ai/jobs/liked/", "/jobs/liked", "https://jobright.ai/jobs/liked"],
    ["https://jobright.ai/profile/resume", "/profile/{section}", "https://jobright.ai/profile/resume"],
    ["https://jobright.ai/settings", "/profile/{section}", "https://jobright.ai/settings"],
    ["https://jobright.ai/orion", "/orion", "https://jobright.ai/orion"],
  ])("%s -> %s", (url, template, canonical) => {
    const m = normalizeToRouteTemplate(url);
    expect(m.inScope).toBe(true);
    expect(m.template).toBe(template);
    expect(m.canonicalUrl).toBe(canonical);
    expect(m.def?.template).toBe(template);
  });

  it.each([
    ["http://jobright.ai/jobs/recommend", "off_host"],
    ["https://evil.jobright.ai.example.com/jobs/recommend", "off_host"],
    ["https://boards.greenhouse.io/acme/jobs/1", "off_host"],
    ["not a url", "unparseable"],
    ["https://jobright.ai/", "out_of_scope"],
    ["https://jobright.ai/blog/how-to", "out_of_scope"],
    ["https://jobright.ai/remote-jobs/x", "out_of_scope"],
    ["https://jobright.ai/api/jobs", "out_of_scope"],
    ["https://jobright.ai/_next/static/x.js", "out_of_scope"],
    ["https://jobright.ai/jobs/liked/abc", "unmapped"],
    ["https://jobright.ai/something/new", "unmapped"],
  ])("rejects %s (%s)", (url, reason) => {
    const m = normalizeToRouteTemplate(url);
    expect(m.inScope).toBe(false);
    expect(m.reason).toBe(reason);
  });

  it("an unmapped in-host path is in scope only when asked for", () => {
    const m = normalizeToRouteTemplate(`https://jobright.ai/something/${ID}`, { allowUnmapped: true });
    expect(m.inScope).toBe(true);
    expect(m.def).toBeNull();
    expect(m.template).toBe("/something/{id}");
  });

  it("auth and checkpoint paths of the jobright service registry never enter the frontier", () => {
    const cfg = getServiceAuthConfig("jobright");
    const probes = ["/login", "/signin", "/sign-in", "/challenge", "/captcha", "/verify", "/signin/rejected"];
    for (const path of probes) {
      const url = `https://jobright.ai${path}`;
      const registryKnows = [...cfg.unauthenticatedUrlPatterns, ...cfg.checkpointUrlPatterns].some((re) => re.test(url));
      expect(registryKnows, `${path} should be an auth/checkpoint shape in the registry`).toBe(true);
      expect(outOfScopePathPattern.test(path), `${path} must be out of scope`).toBe(true);
      expect(normalizeToRouteTemplate(url).inScope).toBe(false);
    }
  });

  it("seed URLs follow the engine's own URL builders", () => {
    const search = sitemapRoutesV1.find((r) => r.template === "/jobs/search")!;
    expect(search.seedUrls[0]).toBe(jobRightCompanySearchUrl("Google"));
    const seeds = seedList({ seedJobIds: [ID.toUpperCase(), "not-hex"] });
    expect(seeds).toContain(`https://jobright.ai/jobs/info/${ID}`);
    expect(seeds.some((s) => s.includes("not-hex"))).toBe(false);
    expect(seedList({ routes: ["/jobs/applied"] })).toEqual(["https://jobright.ai/jobs/applied"]);
    for (const s of seedList()) expect(normalizeToRouteTemplate(s).inScope).toBe(true);
  });

  it("routeKey is deterministic and sensitive to both parts", () => {
    expect(routeKey("/jobs/info/{id}", "abc")).toBe(routeKey("/jobs/info/{id}", "abc"));
    expect(routeKey("/jobs/info/{id}", "abc")).not.toBe(routeKey("/jobs/info/{id}", "abd"));
    expect(routeKey("/jobs/info/{id}", "abc")).not.toBe(routeKey("/jobs/recommend", "abc"));
    expect(routeKey("/jobs/info/{id}", "abc")).toMatch(/^[a-f0-9]{16}$/);
  });
});

describe("sitemap frontier", () => {
  it("dedupes, caps instances per template, caps pages, and caps attempts", () => {
    const f = new RouteFrontier(["https://jobright.ai/jobs/recommend"], { maxPages: 5, maxUnmapped: 0 });
    expect(f.push("https://jobright.ai/jobs/recommend?x=1", null)).toBe("dup");
    expect(f.push("https://jobright.ai/blog/x", null)).toBe("out_of_scope");
    expect(f.push(`https://jobright.ai/jobs/info/${ID}`, null)).toBe("queued");
    expect(f.push(`https://jobright.ai/jobs/info/${ID.replace("6a", "7b")}`, null)).toBe("queued");
    expect(f.push(`https://jobright.ai/jobs/info/${ID.replace("6a", "8c")}`, null)).toBe("queued");
    expect(f.push(`https://jobright.ai/jobs/info/${ID.replace("6a", "9d")}`, null)).toBe("instance_cap");
    expect(f.push("https://jobright.ai/jobs/applied", null)).toBe("queued");
    expect(f.push("https://jobright.ai/jobs/liked", null)).toBe("page_cap");
    expect(f.push("https://jobright.ai/other/path", null)).toBe("out_of_scope");

    expect(f.next()!.template).toBe("/jobs/recommend");
    f.done("https://jobright.ai/jobs/recommend");

    let item = f.next();
    let visited = 0;
    while (item) {
      f.done(item.url);
      visited += 1;
      item = f.next();
    }
    expect(visited).toBe(4);
    expect(f.idle()).toBe(true);
    const stats = f.stats();
    expect(stats.visited).toBe(5);
    expect(stats.rejected.instance_cap).toBe(1);
    expect(stats.rejected.page_cap).toBe(1);
  });

  it("a failing URL is re-queued at the back and dropped after MAX_ROUTE_ATTEMPTS", () => {
    const f = new RouteFrontier(["https://jobright.ai/jobs/recommend"], { maxPages: 5, maxUnmapped: 0 });
    const first = f.next()!;
    expect(first.attempt).toBe(1);
    expect(f.idle()).toBe(false);
    for (let i = 1; i < MAX_ROUTE_ATTEMPTS; i += 1) expect(f.retry(first.url)).toBe(true);
    const again = f.next()!;
    expect(again.url).toBe(first.url);
    expect(again.attempt).toBe(MAX_ROUTE_ATTEMPTS);
    expect(f.retry(first.url)).toBe(false);
    expect(f.next()).toBeNull();
    expect(f.idle()).toBe(true);
    expect(f.stats().rejected.attempt_cap).toBe(1);
    expect(f.stats().visited).toBe(0);
  });

  it("unmapped paths are admitted only up to maxUnmapped when allowed", () => {
    const f = new RouteFrontier([], { maxPages: 10, maxUnmapped: 1, allowUnmapped: true });
    expect(f.push("https://jobright.ai/new/one", null)).toBe("queued");
    expect(f.push("https://jobright.ai/new/two", null)).toBe("instance_cap");
  });
});
