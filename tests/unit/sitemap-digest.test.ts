import { describe, expect, it } from "vitest";
import { digestInput, overlayDigest, structuralDigest } from "../../src/sitemap/digest.js";
import type { PageStructure, SitemapControl } from "../../src/sitemap/types.js";

function control(partial: Partial<SitemapControl>): SitemapControl {
  return {
    role: "button",
    name: "x",
    tag: "button",
    href: null,
    disabled: false,
    class_prefix: null,
    in_overlay: false,
    policy: "unknown",
    ...partial,
  };
}

function jobPage(over: Partial<PageStructure> = {}): PageStructure {
  return {
    url: "https://jobright.ai/jobs/info/6a76b1c2d3e4f5061728394a",
    route_template: "/jobs/info/{id}",
    title: "Data Science Intern at Acme | JobRight",
    landmarks: [
      { role: "banner", name: null, depth: 1 },
      { role: "main", name: null, depth: 1 },
    ],
    heading_levels: [1, 2, 2, 3],
    controls: [
      control({ name: "APPLY WITH AUTOFILL", policy: "denied", class_prefix: "index_apply-button__" }),
      control({ name: "Improve my resume for this job", policy: "denied" }),
      control({ role: "link", tag: "a", name: "Acme Corp", href: "/jobs/search?value=Acme", policy: "unknown" }),
      control({ role: "link", tag: "a", name: "Data Science Intern", href: "/jobs/info/abc", policy: "unknown" }),
    ],
    class_prefixes: ["index_apply-button__", "index_job-detail__"],
    stable_selectors: [{ prefix: "index_job-detail__", selector: '[class*="index_job-detail__"]', count: 1 }],
    external_hrefs: ["https://boards.greenhouse.io/acme/jobs/1"],
    iframes: [],
    a11y_outline: "- heading \"Data Science Intern\"",
    overlays: [],
    sections: [],
    auth_state: "ok",
    known_not_explored: [],
    ...over,
  };
}

describe("structural digest", () => {
  it("is identical across instances of the same route", () => {
    const a = jobPage();
    const b = jobPage({
      url: "https://jobright.ai/jobs/info/ffffffffffffffffffffffff",
      title: "Platform Engineer Intern at Zeta | JobRight",
      a11y_outline: "- heading \"Platform Engineer Intern\"",
      external_hrefs: ["https://jobs.lever.co/zeta/1"],
      controls: [
        control({ name: "Apply with Autofill", policy: "denied", class_prefix: "index_apply-button__" }),
        control({ name: "Improve my resume for this job", policy: "denied" }),
        control({ role: "link", tag: "a", name: "Zeta Inc", href: "/jobs/search?value=Zeta", policy: "unknown" }),
        control({ role: "link", tag: "a", name: "Platform Engineer Intern", href: "/jobs/info/def", policy: "unknown" }),
        control({ role: "link", tag: "a", name: "Similar job 2", href: "/jobs/info/ghi", policy: "unknown" }),
      ],
      stable_selectors: [{ prefix: "index_job-detail__", selector: '[class*="index_job-detail__"]', count: 3 }],
    });
    expect(structuralDigest(a)).toBe(structuralDigest(b));
    expect(structuralDigest(a)).toMatch(/^[a-f0-9]{16}$/);
  });

  it("changes when a recognised control, a class prefix, a landmark, or an overlay changes", () => {
    const base = structuralDigest(jobPage());
    const withoutImprove = jobPage({
      controls: jobPage().controls.filter((c) => !/improve/i.test(c.name)),
    });
    expect(structuralDigest(withoutImprove)).not.toBe(base);
    expect(structuralDigest(jobPage({ class_prefixes: ["index_apply-button__", "index_job-detail-v2__"] }))).not.toBe(base);
    expect(structuralDigest(jobPage({ landmarks: [{ role: "main", name: null, depth: 1 }] }))).not.toBe(base);
    expect(structuralDigest(jobPage({ heading_levels: [1, 2] }))).not.toBe(base);
    expect(
      structuralDigest(
        jobPage({
          overlays: [
            {
              trigger_id: "feed.card_more_menu",
              trigger_name: "more-options",
              kind: "menu",
              opened: true,
              closed_by: "escape",
              items: [
                { name: "Already Applied", policy: "denied" },
                { name: "Remove From List", policy: "denied" },
              ],
              digest: overlayDigest("feed.card_more_menu", [{ name: "Already Applied", policy: "denied" }]),
              navigated_away: false,
            },
          ],
        }),
      ),
    ).not.toBe(base);
  });

  it("the canonical input never carries page text, hrefs, or unknown names", () => {
    const input = digestInput(jobPage());
    expect(input).not.toContain("Acme");
    expect(input).not.toContain("greenhouse");
    expect(input).not.toContain("Data Science");
    expect(input).toContain("apply with autofill");
  });

  it("overlay digests are stable under item order and case", () => {
    const a = overlayDigest("t", [{ name: "Share", policy: "denied" }, { name: "Already Applied", policy: "denied" }]);
    const b = overlayDigest("t", [{ name: "already applied", policy: "denied" }, { name: "SHARE", policy: "denied" }]);
    expect(a).toBe(b);
    expect(overlayDigest("other", [])).not.toBe(a);
  });
});
