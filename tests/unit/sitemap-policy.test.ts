import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyClickTarget,
  hashedClassPrefix,
  sitemapClickPolicyV1,
} from "../../src/sitemap/selectors/v1.js";
import { insiderSelectorsV1 } from "../../src/contacts/selectors.js";

const DENIED_NAMES = [
  "Start Email",
  "START EMAIL",
  "Already Applied",
  "Remove From List",
  "Apply",
  "Apply Now",
  "APPLY WITH AUTOFILL ↗",
  "Apply Without Customizing",
  "Improve my resume for this job",
  "Fix My Resume Now",
  "Customize Your Resume",
  "Save",
  "Submit",
  "Report Issue",
  "Share",
  "Sign out",
  "Log Out",
  "Delete",
  "Send",
  "Connect Now",
  "Connect via Email",
  "Connect on LinkedIn",
  "Try it now",
  "Upgrade",
  "Download PDF",
  "Generate",
  "Copy Cover Letter",
  "Like",
  "Not interested",
  "Mark as applied",
  "Add all keywords",
  "Accept",
  "Confirm",
  "Continue",
  "Next",
  "Ask Orion",
];

describe("sitemap click policy", () => {
  it.each(DENIED_NAMES)("denies %j by name regardless of trigger", (name) => {
    const v = classifyClickTarget({ name, tag: "button", triggerId: "any.tab" });
    expect(v.verdict).toBe("denied");
    expect(v.rule).toMatch(/^deny_name:/);
  });

  it("denies by shape regardless of name: submit, new tab, mailto, outbound", () => {
    expect(classifyClickTarget({ name: "View", tag: "button", type: "submit", triggerId: "any.tab" }).rule).toBe("type=submit");
    expect(classifyClickTarget({ name: "View", tag: "a", target: "_blank", triggerId: "any.tab" }).rule).toBe("target=_blank");
    expect(classifyClickTarget({ name: "View", tag: "a", href: "mailto:x@y.com", triggerId: "any.tab" }).rule).toBe("outbound_href");
    expect(classifyClickTarget({ name: "View", tag: "a", href: "https://boards.greenhouse.io/x", triggerId: "any.tab" }).rule).toBe("outbound_href");
    expect(classifyClickTarget({ name: "View", tag: "a", href: "javascript:void(0)", triggerId: "any.tab" }).rule).toBe("outbound_href");
    expect(classifyClickTarget({ name: "View", tag: "a", href: "/jobs/recommend", triggerId: "any.tab" }).verdict).toBe("allowed");
    expect(classifyClickTarget({ name: "View", tag: "a", href: "https://jobright.ai/jobs/liked", triggerId: "any.tab" }).verdict).toBe("allowed");
  });

  it("allows only a known trigger; a control with no rule is unknown and never clicked", () => {
    for (const t of sitemapClickPolicyV1.allowTriggers) {
      expect(classifyClickTarget({ name: "more-options", tag: "div", triggerId: t.id }).verdict).toBe("allowed");
    }
    expect(classifyClickTarget({ name: "more-options", tag: "div", triggerId: "made.up" }).verdict).toBe("unknown");
    expect(classifyClickTarget({ name: "Overview", tag: "div" }).verdict).toBe("unknown");
  });

  it("the insider expander names and the forbidden Start Email control agree with the insider registry", () => {
    for (const name of ["View", "Find more connections"]) {
      expect(insiderSelectorsV1.expandButton.test(name)).toBe(true);
      expect(classifyClickTarget({ name, tag: "button", triggerId: "detail.insider_panel_expander" }).verdict).toBe("allowed");
    }
    expect(insiderSelectorsV1.startEmailButton.test("Start Email")).toBe(true);
    expect(classifyClickTarget({ name: "Start Email", tag: "button", triggerId: "detail.insider_panel_expander" }).verdict).toBe("denied");
  });

  it("hashed CSS-module classes reduce to their stable prefix", () => {
    expect(hashedClassPrefix("index_job-card__a1B2c")).toBe("index_job-card__");
    expect(hashedClassPrefix("index_job-title__Xk9Qz")).toBe("index_job-title__");
    expect(hashedClassPrefix("ant-dropdown-trigger")).toBeNull();
    expect(hashedClassPrefix("job-card-flag-classname")).toBeNull();
  });

  it("src/sitemap has at most one click site, in explore.ts, and never launches a browser", () => {
    const root = path.join(process.cwd(), "src", "sitemap");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".ts")) files.push(full);
      }
    };
    walk(root);
    const clickSites: string[] = [];
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      expect(src, `${f} must not launch a browser`).not.toMatch(/chromium\.|launchPersistentContext/);
      const clicks = src.match(/\.click\(/g) ?? [];
      if (clicks.length > 0) clickSites.push(`${path.basename(f)}:${clicks.length}`);
    }
    expect(clickSites.length, `click sites: ${clickSites.join(", ")}`).toBeLessThanOrEqual(1);
    for (const site of clickSites) expect(site).toBe("explore.ts:1");
  });
});
