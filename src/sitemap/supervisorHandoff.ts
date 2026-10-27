import { findAnnotation } from "./read.js";
import type { SitemapAnnotationsFile } from "./schema.js";

/**
 * One byte-stable block for the navigation supervisor's cached context:
 * what the page it was handed came from (a JobRight posting, via its Apply
 * path) and the JobRight-side pitfalls the reviewed map records. Identical
 * across every application and run, so after the first call it is a prompt
 * cache read, never fresh input tokens. Null when there is no annotated map.
 */
export const SUPERVISOR_HANDOFF_MAX_CHARS = 1_500;

export function renderSupervisorHandoffBlock(annotations: SitemapAnnotationsFile | null): string | null {
  const a = findAnnotation(annotations, "/jobs/info/{id}");
  if (!a) return null;
  const lines: string[] = [
    "JobRight handoff (from the reviewed site map):",
    "- posting_url is the JobRight posting this application came from; the page you are on was reached through that posting's own Apply path. Never navigate back to jobright.ai.",
    "- The JobRight page may have opened you in a new tab that navigated late (blank first), or behind a JobRight interstitial still open in the opener tab; the employer form is the page you were handed.",
  ];
  const pitfalls = a.pitfalls.filter((p) => p.kind !== "hashed_class").slice(0, 6);
  for (const p of pitfalls) lines.push(`- [${p.kind}] ${p.text}`);
  let text = lines.join("\n");
  if (text.length > SUPERVISOR_HANDOFF_MAX_CHARS) text = `${text.slice(0, SUPERVISOR_HANDOFF_MAX_CHARS - 1)}…`;
  return text;
}
