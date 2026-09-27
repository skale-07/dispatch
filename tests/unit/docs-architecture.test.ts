import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The architecture documents are text the gate can read. On 2026-09-23 the
 * operator moved the engine from a hosted design onto each user's own
 * machine (a desktop app), with AWS holding only a control plane. These
 * pins keep the four documents that describe the architecture from sliding
 * back to the hosted design:
 *   - the launch checklist names AWS, the desktop app and the quota
 *     enforced at the proxy, and mentions the retired hosts only as history;
 *   - the cloud roadmap says what the credits pay for and carries the
 *     monthly cost estimates;
 *   - the first-deploy runbook states the per-device guarantee;
 *   - the knowledge-graph README explains the two runtime modes.
 * Reads file text only. UNIT_CONFIRMED.
 */

const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Markdown wraps lines and prefixes quoted ones; compare on the flowed text. */
const flow = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*>\s?/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ");

const HISTORY_LINE = /SUPERSEDED|\bwas\b|replaced/;

function linesNaming(text: string, phrase: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.includes(phrase));
}

describe("launch checklist after the 2026-09-23 pivot (UNIT_CONFIRMED)", () => {
  const raw = read("docs/roadmap/launch-checklist-2026-09-14.md");
  const text = flow(raw);

  it("names AWS and the desktop app as the current shape", () => {
    expect(text).toContain("AWS");
    expect(text).toContain("desktop app");
    expect(text).toContain("S3");
    expect(text).toContain("CloudFront");
    expect(text).toMatch(/Engine host — there is none/);
    expect(text).toMatch(/Tester-zero install/);
  });

  it("keeps its numbering: sections 0 through 8, in order", () => {
    const numbers = [...raw.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("says the free quota is enforced at the proxy, never by the client", () => {
    expect(text).toContain("5 free completed applications");
    expect(text).toContain("enforced at the LLM proxy on the server");
    expect(text).toContain("never trusted");
  });

  it("says Gmail and JobRight are signed into in the user's own local Chrome, drafts only", () => {
    expect(text).toMatch(/Gmail — in the user's own local Chrome/);
    expect(text).toMatch(/JobRight — in the user's own local Chrome/);
    expect(text).toContain("nothing is ever sent");
    expect(text).toContain("no session capture");
  });

  it("marks what it replaced, and names the retired hosts only as history", () => {
    expect(raw).toContain("SUPERSEDED 2026-09-23");
    for (const phrase of ["Static Web Apps", "Azure VM"]) {
      const offenders = linesNaming(raw, phrase).filter((line) => !HISTORY_LINE.test(line));
      expect(offenders, `"${phrase}" outside a history line`).toEqual([]);
    }
  });
});

describe("cloud roadmap after the pivot (UNIT_CONFIRMED)", () => {
  const raw = read("docs/roadmap/cloud-deploy.md");
  const text = flow(raw);

  it("says the credits fund the control plane, not per-user engines", () => {
    expect(text).toContain("credits fund the control plane");
    expect(text).toContain("Not per-user engines");
    expect(text).toContain("no per-user containers");
  });

  it("carries the monthly cost estimates and the database tier", () => {
    expect(text).toContain("about $5");
    expect(text).toContain("$12-15");
    expect(text).toContain("$50-70");
    expect(text).toMatch(/Supabase Pro, \$25 per month/);
    expect(text).toContain("Model spend, not infrastructure, is what can exhaust money.");
  });

  it("says the device holds the key", () => {
    expect(text).toContain("the device holds the key");
    expect(text).toContain("DPAPI");
    expect(text).toContain("OS keychain");
  });

  it("still carries the env override section", () => {
    expect(raw).toMatch(/^## The `\.env` override fix/m);
    expect(text).toContain("DOTENV_OVERRIDE");
  });
});

describe("first-deploy runbook after the pivot (UNIT_CONFIRMED)", () => {
  const raw = read("deploy/first-deploy.md");
  const text = flow(raw);

  it("states the per-device guarantee", () => {
    expect(text).toContain(
      "The product guarantee, for every user's own device: `private/`, the env file, resumes, and ATS credentials never leave the machine the engine runs on.",
    );
  });

  it("marks engine hosting and the public console as superseded", () => {
    expect(raw).toContain("SUPERSEDED 2026-09-23");
    expect(text).toContain("the console is never exposed publicly");
    const offenders = linesNaming(raw, "Static Web Apps").filter((line) => !HISTORY_LINE.test(line));
    expect(offenders).toEqual([]);
  });
});

describe("knowledge-graph README (UNIT_CONFIRMED)", () => {
  const raw = read("docs/knowledge-graph/README.md");
  const text = flow(raw);

  it("explains the two runtime modes", () => {
    expect(raw).toMatch(/^## Runtime modes$/m);
    expect(text).toContain("**Checkout mode**");
    expect(text).toContain("**Desktop mode**");
    expect(text).toContain("application-data folder");
    expect(text).toContain("instead of an env file");
  });
});
