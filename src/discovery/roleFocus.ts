import fs from "node:fs";
import path from "node:path";
import { titleHasTerm } from "./atsBoards.js";

/**
 * Role focus (operator 2026-11-07: "really focus on SWE / data science
 * roles vs finance / consulting / robotics / systems engineering etc.").
 *
 * The board registry's top-level `role_terms` / `exclude_terms` already
 * gate the ATS-board discovery path (#209). The JobRight feed path never
 * read them, so the feed kept handing the queue postings the operator does
 * not want. One definition, read from the same operator-owned file, now
 * serves both paths and the backlog sweep: a title fits when it names one
 * role term and no exclude term (word-boundary, exclude wins). An empty or
 * unreadable registry means no focus — the paths behave as before.
 */
export type RoleFocus = { roleTerms: string[]; excludeTerms: string[] };

export const DEFAULT_ROLE_FOCUS_REGISTRY = path.join("private", "discovery", "boards.json");

export function loadRoleFocus(registryPath: string = DEFAULT_ROLE_FOCUS_REGISTRY): RoleFocus {
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8")) as {
      role_terms?: unknown;
      exclude_terms?: unknown;
    };
    const terms = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim().toLowerCase())
        : [];
    return { roleTerms: terms(parsed.role_terms), excludeTerms: terms(parsed.exclude_terms) };
  } catch {
    return { roleTerms: [], excludeTerms: [] };
  }
}

export type RoleFocusVerdict = { fit: boolean; evidence: string };

export function roleFocusVerdict(title: string, focus: RoleFocus): RoleFocusVerdict {
  const t = title.toLowerCase().replace(/\s+/g, " ").trim();
  const excluded = focus.excludeTerms.find((e) => titleHasTerm(t, e));
  if (excluded) return { fit: false, evidence: `title names excluded role term "${excluded}"` };
  if (focus.roleTerms.length === 0) return { fit: true, evidence: "no role focus configured" };
  const hit = focus.roleTerms.find((r) => titleHasTerm(t, r));
  return hit
    ? { fit: true, evidence: `title names role term "${hit}"` }
    : { fit: false, evidence: `title names none of the ${focus.roleTerms.length} role terms` };
}
