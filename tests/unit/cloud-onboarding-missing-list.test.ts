import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `some_text_array || 'a word'` is a database error, not a list with one
 * more word in it (UNIT_CONFIRMED — text only; the behaviour was shown on
 * the live project on 2026-09-28 and is quoted in the proposal's header).
 *
 * Postgres resolves an untyped literal on the right of `||` to the
 * array-with-array operator, reads the word as an array literal and refuses
 * it: 22P02. complete_my_onboarding() did this for every missing item, so
 * it answered only when nothing was missing. There is no Postgres in the
 * gate; this is the net for the next function written the same way.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (file: string): string => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const sqlFiles = (dir: string): string[] =>
  fs
    .readdirSync(path.join(ROOT, "supabase", dir))
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => path.join(ROOT, "supabase", dir, f));

/** `x := x || 'literal'` with no cast on the literal. */
const APPEND_BY_CONCAT = /\b(\w+)\s*:=\s*\1\s*\|\|\s*'[^']*'(?!\s*::)/g;

type Definition = { name: string; file: string; body: string };

/** Every `create or replace function public.<name>` in a file, with its body. */
function definitions(file: string): Definition[] {
  const sql = read(file).replace(/^\s*--.*$/gm, "");
  const out: Definition[] = [];
  for (const m of sql.matchAll(/create or replace function public\.(\w+)\s*\(([\s\S]*?)\$\$;/g)) {
    out.push({ name: m[1]!, file: path.basename(file), body: m[0] });
  }
  return out;
}

/** Text arrays declared in a function body. */
function textArrays(body: string): string[] {
  return [...body.matchAll(/^\s*(\w+)\s+text\[\]/gm)].map((m) => m[1]!);
}

function offences(def: Definition): string[] {
  const arrays = new Set(textArrays(def.body));
  return [...def.body.matchAll(APPEND_BY_CONCAT)].filter((m) => arrays.has(m[1]!)).map((m) => m[0]);
}

describe("appending a word to a text array", () => {
  it("the pattern is recognised, and the two correct forms are not", () => {
    const broken = { name: "f", file: "x.sql", body: "declare\n  missing text[] := '{}';\nbegin\n  missing := missing || 'resume';\nend;" };
    expect(offences(broken)).toEqual(["missing := missing || 'resume'"]);
    for (const fine of [
      "declare\n  missing text[] := '{}';\nbegin\n  missing := array_append(missing, 'resume');\nend;",
      "declare\n  missing text[] := '{}';\nbegin\n  missing := missing || 'resume'::text;\nend;",
      // a text variable, not an array: ordinary string concatenation
      "declare\n  msg text := '';\nbegin\n  msg := msg || 'resume';\nend;",
    ]) {
      expect(offences({ name: "f", file: "x.sql", body: fine }), fine).toEqual([]);
    }
  });

  it("the proposed complete_my_onboarding() has none, and keeps every check it had", () => {
    const proposal = sqlFiles("proposals").find((f) => f.endsWith("complete_my_onboarding_missing_list.sql"));
    const applied = sqlFiles("migrations").find((f) => f.endsWith("complete_my_onboarding_missing_list.sql"));
    const file = applied ?? proposal;
    expect(file, "the fix is in neither folder").toBeDefined();
    const fixed = definitions(file!).find((d) => d.name === "complete_my_onboarding")!;
    expect(offences(fixed)).toEqual([]);

    const original = definitions(sqlFiles("migrations").find((f) => f.endsWith("20260911000300_user_documents.sql"))!).find(
      (d) => d.name === "complete_my_onboarding",
    )!;
    const items = (body: string, re: RegExp): string[] => [...body.matchAll(re)].map((m) => m[1]!);
    const before = items(original.body, /missing := missing \|\| '([a-z_.]+)'/g);
    const after = items(fixed.body, /missing := array_append\(missing, '([a-z_.]+)'\)/g);
    expect(before.length).toBeGreaterThanOrEqual(11);
    // the same items, in the same order
    expect(after).toEqual(before);
    // and the same thresholds and rights
    expect(fixed.body).toContain("length(coalesce(p.about_me, '')) < 80");
    expect(fixed.body).toContain("set onboarding_completed_at = coalesce(onboarding_completed_at, now())");
    expect(fixed.body).not.toMatch(/security definer/i);
  });

  it("no function's NEWEST definition appends that way — known offenders are named, and only until fixed", () => {
    // Applied migrations first, in order; a proposal counts as newest only for a function it redefines.
    const newest = new Map<string, Definition>();
    for (const file of [...sqlFiles("migrations"), ...sqlFiles("proposals")]) {
      for (const def of definitions(file)) newest.set(def.name, def);
    }
    const offenders = [...newest.values()].filter((d) => offences(d).length > 0).map((d) => `${d.name} (${d.file})`);
    expect(offenders).toEqual([]);
  });
});
