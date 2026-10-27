import type { SitemapRouteAnnotation } from "./schema.js";

/** The reviewed annotation as the Notes block routes.md renders under a route (deterministic). */
export function renderAnnotationNotes(a: SitemapRouteAnnotation): string {
  const lines: string[] = [];
  lines.push(`**Purpose** (${a.confidence} confidence, by ${a.annotated_by}): ${a.purpose}`);
  if (a.reach.length > 0) lines.push(`**Reached from:** ${a.reach.map((r) => `${r.from} via "${r.via}"`).join("; ")}`);
  if (a.key_controls.length > 0) {
    lines.push("", "**Key controls:**");
    for (const c of a.key_controls) lines.push(`- ${c.role} "${c.name}" (${c.safe ? "safe to open" : "NEVER clicked"}): ${c.why}`);
  }
  if (a.pitfalls.length > 0) {
    lines.push("", "**Pitfalls:**");
    for (const p of a.pitfalls) lines.push(`- [${p.kind}] ${p.text}${p.modal ? ` (modal: ${p.modal})` : ""}`);
  }
  if (a.engine_coverage.length > 0) {
    lines.push("", "**What the engine already does here:**");
    for (const e of a.engine_coverage) lines.push(`- \`${e.file}\` \`${e.symbol}\`: ${e.what}`);
  }
  lines.push("", "**Agent hints (phase C):**", "", "```text", a.agent_hints.trim(), "```");
  return lines.join("\n");
}

export function notesByRoute(annotations: { annotations: SitemapRouteAnnotation[] } | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of annotations?.annotations ?? []) out[a.route_template] = renderAnnotationNotes(a);
  return out;
}
