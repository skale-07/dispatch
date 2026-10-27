import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../src/config/index.js";
import { sitemapDocsDir } from "../src/config/paths.js";
import { closeDatabase, migrate, openDatabase } from "../src/storage/db/client.js";
import { upsertOpenReviewItem } from "../src/queue/reviewItems.js";
import { sitemapExportSchema } from "../src/sitemap/schema.js";
import { compareRegistryToSitemap } from "../src/sitemap/drift.js";

/**
 * npm run sitemap:drift [--review] [--sitemap <sitemap.json>]
 *
 * Compares the JobRight selector registry (and jobFeed.ts's inline
 * hashed-class regexes) with the committed map. Prints the table; exit 3
 * when something the registry expects is MISSING from a crawled route.
 * --review also writes artifacts/sitemap/drift/<stamp>/drift.json and opens
 * one MANUAL review item per missing key (deduped by title). It never
 * edits src/jobright/selectors/v1.ts: proposals are UNVERIFIED until an
 * operator applies and a live run promotes them.
 */
const args = process.argv.slice(2);
const flag = (k: string): string | undefined => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};
const sitemapFile = flag("sitemap") ?? path.join(sitemapDocsDir(), "sitemap.json");
if (!fs.existsSync(sitemapFile)) {
  console.error(`sitemap:drift: ${sitemapFile} does not exist — run sitemap:crawl and sitemap:export first`);
  process.exit(2);
}
const sitemap = sitemapExportSchema.parse(JSON.parse(fs.readFileSync(sitemapFile, "utf8")));
const report = compareRegistryToSitemap(sitemap);
for (const c of report.checks) console.log(`${c.status.padEnd(18)} ${c.kind.padEnd(12)} ${c.key.padEnd(36)} ${c.route_template.padEnd(18)} ${c.evidence}`);
for (const p of report.proposals) console.log(`PROPOSAL ${p.registry_key} on ${p.route_template}: ${p.proposed_name_pattern ?? ""} ${p.proposed_css ?? ""} (${p.basis})`);
const missing = report.checks.filter((c) => c.status === "missing");
console.log(`sitemap:drift: ${report.ok ? "ok" : "DRIFT"} (registry v${report.registry_version}, crawl ${report.crawl_captured_at ?? "?"}, ${missing.length} missing, ${report.checks.filter((c) => c.status === "route_not_crawled").length} not crawled, ${report.proposals.length} proposal(s))`);

if (args.includes("--review")) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(getConfig().artifactsDir, "sitemap", "drift", stamp);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "drift.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const db = openDatabase();
  migrate(db);
  try {
    let opened = 0;
    for (const c of missing) {
      const proposals = report.proposals.filter((p) => p.registry_key === c.key);
      const { created } = upsertOpenReviewItem(db, {
        kind: "MANUAL",
        title: `JobRight selector drift: ${c.key} missing on ${c.route_template} — review and apply by hand`,
        payload: { check: c, proposals, drift_artifact: path.join(dir, "drift.json"), validation_level: "UNVERIFIED" },
      });
      if (created) opened += 1;
    }
    console.log(`sitemap:drift: wrote ${path.join(dir, "drift.json")}; ${opened} review item(s) opened`);
  } finally {
    closeDatabase(db);
  }
}
process.exit(report.ok ? 0 : 3);
