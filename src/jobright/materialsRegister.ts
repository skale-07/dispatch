import fs from "node:fs";
import path from "node:path";
import type { Db } from "../storage/db/client.js";
import { getApplication } from "../queue/stateMachine.js";
import { getConfig } from "../config/index.js";
import { logger } from "../logging/logger.js";
import { saveVerifiedResume } from "./resumeDownload.js";
import {
  educationForApplication,
  resumeForApplication,
} from "../candidate/applicationEducation.js";

export type RegisteredMaterial = {
  material_id: string;
  application_id: string;
  path: string;
  sha256: string;
  size_bytes: number;
  label: string | null;
};

/**
 * Register a pre-written (operator-supplied) domain resume as this
 * application's resume material. Replaces live JobRight generation, which was
 * descoped. No browser, no gate: reading a local file mutates nothing external.
 * Persistence guarantees are identical to the download path because both go
 * through saveVerifiedResume (verify -> atomic write -> re-verify -> upsert).
 */
export function registerResumeMaterial(input: {
  db: Db;
  applicationId: string;
  filePath: string;
  label?: string;
}): RegisteredMaterial {
  const app = getApplication(input.db, input.applicationId);
  if (!app) {
    throw new Error(`Unknown application: ${input.applicationId}`);
  }

  const abs = path.resolve(input.filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Resume file not found: ${abs}`);
  }
  const pdfBytes = fs.readFileSync(abs);

  const saved = saveVerifiedResume({
    db: input.db,
    applicationId: input.applicationId,
    pdfBytes,
    metadata: {
      source: "operator_registered",
      original_path: abs,
      label: input.label ?? null,
    },
  });

  logger.info("resume material registered", {
    service: "jobright",
    action: "materials_register",
    metadata: {
      application_id: input.applicationId,
      sha256: saved.sha256,
      size_bytes: saved.size_bytes,
      label: input.label ?? null,
    },
  });

  return {
    material_id: saved.material_id,
    application_id: input.applicationId,
    path: saved.path,
    sha256: saved.sha256,
    size_bytes: saved.size_bytes,
    label: input.label ?? null,
  };
}

export type EnsureResumeResult = "already" | "attached" | "no_default";

/**
 * Guarantee an application has a resume material when possible, using the
 * configured default resume as a fallback. No-op when one is already
 * registered; attaches the default (label "default") when the file exists;
 * reports "no_default" (loudly, for the caller to surface) when it does
 * not. This is what lets an unattended L3 session process freshly
 * discovered applications without dead-ending at the materials stage.
 */
export function ensureResumeForApplication(
  db: Db,
  applicationId: string,
): EnsureResumeResult {
  const selection = educationForApplication(db, applicationId);
  // #228: with no early-graduation requirement the pipeline used ONE
  // configured default for every posting, so a data-science role was sent
  // the SWE resume. The role picks the family; the 2028 selection above
  // still wins when the posting requires that graduation year.
  const chosen = resumeForApplication(db, applicationId);
  const defaultPath = chosen?.path ?? getConfig().defaultResumePath;
  let registered = getRegisteredResume(db, applicationId);
  if (registered && !fs.existsSync(registered.path)) {
    // Live Northrop Workday 2026-11-06 (VM lanes, app 011da975): the row's
    // verified material pointed at a path from another machine, the
    // materials stage reported "verified resume material found" and every
    // fill refused RESUME_PREFLIGHT_FAILED "File does not exist". A
    // registration whose file is gone is no registration: re-attach from
    // the resume this application should carry.
    logger.warn("registered resume missing on disk — re-attaching", {
      service: "jobright",
      action: "ensure_resume",
      metadata: { application_id: applicationId, missing_path: registered.path },
    });
    registered = null;
  }
  if (registered && !chosen) return "already";
  if (registered && chosen) {
    const meta = db.prepare(`SELECT metadata_json FROM materials WHERE application_id = ? AND kind = 'resume' AND verified = 1`).get(applicationId) as { metadata_json: string } | undefined;
    if (meta && JSON.parse(meta.metadata_json).original_path === path.resolve(defaultPath)) return "already";
  }
  if (!fs.existsSync(defaultPath)) {
    if (selection) throw new Error(`Approved ${selection.graduation_year} resume is missing: ${defaultPath}`);
    logger.warn("no default resume to auto-attach", {
      service: "jobright",
      action: "ensure_resume",
      metadata: { application_id: applicationId, default_resume_path: defaultPath },
    });
    return "no_default";
  }
  registerResumeMaterial({
    db,
    applicationId,
    filePath: defaultPath,
    label: chosen?.label ?? "default",
  });
  return "attached";
}

/** Bounded plain text of a live page, for the posting-text policies. */
export function postingPlainText(html: string): string {
  return html
    .replace(/<(?:script|style|template|noscript|svg)\b[\s\S]*?<\/(?:script|style|template|noscript|svg)>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(?:p|div|li|h[1-6]|br|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim()
    .slice(0, 80_000);
}

/**
 * Operator 2026-11-17: a posting that requires graduating by 2028 takes
 * the 2028 resume. The resume is registered at the materials stage from
 * the job's STORED description — and board rows stored none (Minitab went
 * out with the baseline resume). The live posting page is the text of
 * record: when the stored description is thin, keep the page's text on
 * the job, re-run the early-graduation selection, and re-register the
 * resume when the pick changes. Returns the path the fill must upload.
 */
export function reselectResumeForPosting(
  db: Db,
  applicationId: string,
  postingText: string,
  currentPath: string | undefined,
): { path: string | undefined; changed: boolean; note: string | null } {
  const row = db
    .prepare(`SELECT j.id AS job_id, j.description_text FROM jobs j JOIN applications a ON a.job_id = j.id WHERE a.id = ?`)
    .get(applicationId) as { job_id: string; description_text: string | null } | undefined;
  if (!row) return { path: currentPath, changed: false, note: null };
  const stored = (row.description_text ?? "").trim();
  const live = postingText.trim();
  // A stored body of real length already drove the materials-stage pick;
  // a live read shorter than a sentence is a blank or an error page.
  if (stored.length >= 200 || live.length < 40) return { path: currentPath, changed: false, note: null };
  db.prepare(`UPDATE jobs SET description_text = ?, updated_at = ? WHERE id = ?`).run(
    live.slice(0, 60_000),
    new Date().toISOString(),
    row.job_id,
  );
  const chosen = resumeForApplication(db, applicationId);
  if (!chosen) return { path: currentPath, changed: false, note: "posting text stored on the job; resume selection unchanged" };
  const registered = getRegisteredResume(db, applicationId);
  const meta = db
    .prepare(`SELECT metadata_json FROM materials WHERE application_id = ? AND kind = 'resume' AND verified = 1`)
    .get(applicationId) as { metadata_json: string } | undefined;
  let original: string | null = null;
  try {
    original = meta ? (JSON.parse(meta.metadata_json) as { original_path?: string }).original_path ?? null : null;
  } catch {
    original = null;
  }
  if (registered && original && path.resolve(original) === path.resolve(chosen.path)) {
    return { path: currentPath, changed: false, note: `posting text stored on the job; resume stays ${chosen.label}` };
  }
  if (!fs.existsSync(chosen.path)) {
    return { path: currentPath, changed: false, note: `posting text asks for ${chosen.label} but ${chosen.path} is missing` };
  }
  const saved = registerResumeMaterial({ db, applicationId, filePath: chosen.path, label: chosen.label });
  return {
    path: saved.path,
    changed: true,
    note: `resume re-selected from the live posting text: ${chosen.label} (${path.basename(chosen.path)})`,
  };
}

/** The verified resume path for an application, or null when none registered. */
export function getRegisteredResume(
  db: Db,
  applicationId: string,
): { path: string; sha256: string; size_bytes: number } | null {
  const row = db
    .prepare(
      `SELECT path, sha256, size_bytes FROM materials
       WHERE application_id = ? AND kind = 'resume' AND verified = 1`,
    )
    .get(applicationId) as
    | { path: string; sha256: string; size_bytes: number }
    | undefined;
  return row ?? null;
}
