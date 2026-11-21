import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "../storage/db/client.js";
import { getConfig, resetConfigCache } from "../config/index.js";
import { promptsDir } from "../config/paths.js";
import { logger } from "../logging/logger.js";
import { getApplication, transitionApplication } from "../queue/stateMachine.js";
import { upsertOpenReviewItem } from "../queue/reviewItems.js";
import { candidateIdentity } from "../candidate/identity.js";
import { loadPersona, type Persona } from "../candidate/personas.js";
import { educationForApplication } from "../candidate/applicationEducation.js";
import { getContact, type ContactRow } from "./repository.js";
import {
  PLACEHOLDER_IDENTITY_TEXT,
  isPlaceholderJobIdentity,
} from "../outreach/recipientCompanyMatch.js";
import { hasLlmKey, LLM_KEY_HINT, type EmailLlmClient } from "./emailLlm.js";

export const OUTREACH_PROMPT_VERSION = "outreach-email.v4";
/**
 * v4 (2026-09-18): same subject, same closer, same signature — the
 * BULLETS changed. A product manager at OpenGov answered a v3 email with
 * "it seemed like technical buzzword soup … demonstrating that you
 * understand people, their problems, and how to solve them … is going to
 * stand out more than a list of the technologies you've used", and v3 had
 * asked for exactly that list ("short technical bullets — the persona's
 * own systems, tools, layers"). v4 asks each bullet for who had the
 * problem and what changed for them, caps it at one technology, and
 * `readabilityViolations` enforces the mechanical half.
 *
 * v3 (operator template 2026-08-25): ONE subject form for every contact —
 * "Hopkins sophomore interested in [Company] [short role]". The two
 * prefix exports remain because callers branch on source_category for
 * the metadata flag, but they carry the same prefix by design.
 */
export const ALUM_SUBJECT_PREFIX = "Hopkins sophomore interested in ";
export const NON_ALUM_SUBJECT_PREFIX = "Hopkins sophomore interested in ";

/** Signature hyperlink in Gmail drafts; must appear verbatim in body_text. */
export const LINKEDIN_PROFILE_URL =
  "https://www.linkedin.com/in/shubham-kale-8ab044288/";

const TEMPLATE_PLACEHOLDER = "PASTE_USER_APPROVED_EMAIL_TEMPLATE_HERE";

export class TemplateNotConfiguredError extends Error {
  constructor(templatePath: string) {
    super(
      `Outreach template at ${templatePath} is a placeholder or empty — fill it in before generating.`,
    );
    this.name = "TemplateNotConfiguredError";
  }
}

/**
 * Outreach generation is a spend surface (external API) — fail closed.
 */
export function assertEmailGenerationAllowed(): void {
  resetConfigCache();
  const cfg = getConfig();
  if (!cfg.emailGenerationEnabled) {
    throw new Error(
      `EMAIL_GENERATION_ENABLED=false — refusing outreach generation. Set it to true (and ${LLM_KEY_HINT}) to enable.`,
    );
  }
  if (!hasLlmKey(cfg)) {
    throw new Error(
      `no LLM key set (${LLM_KEY_HINT}) — outreach generation refused. Add one to .env.`,
    );
  }
}

export function loadOutreachTemplate(
  templatePath = path.join(promptsDir(), `${OUTREACH_PROMPT_VERSION}.md`),
): string {
  if (!fs.existsSync(templatePath)) {
    throw new TemplateNotConfiguredError(templatePath);
  }
  const text = fs.readFileSync(templatePath, "utf8");
  if (text.includes(TEMPLATE_PLACEHOLDER) || text.trim().length < 100) {
    throw new TemplateNotConfiguredError(templatePath);
  }
  return text;
}

export const emailOutputSchema = z.object({
  subject: z.string().min(5),
  body_text: z.string().min(50),
  used_alum_subject: z.boolean(),
  persona_projects_used: z.array(z.string()).min(1),
});

export type GeneratedEmail = z.infer<typeof emailOutputSchema>;

export type EmailContext = {
  contact: {
    /** Null for email-only contacts (insider triage) — greet "Hi there,". */
    name: string | null;
    title: string | null;
    company: string | null;
    source_category: string;
  };
  /** description grounds [team/product/background]; null when unknown. */
  job: { company: string; role: string; description: string | null };
  persona: Persona;
  /**
   * Operator 2026-11-17: an application made under the early-graduation
   * policy (the posting required graduating by 2028, the 2028 resume went
   * out) tells the contact the same story — "a Hopkins sophomore
   * graduating in May 2028" — in the email, and the draft carries that
   * resume. Null for a baseline application.
   */
  education?: { standing: string; graduation: string; statement: string } | null;
};

/** Whether the body names a field of study — in full or in its usual short form. */
export function bodyNamesMajor(body: string, major: string): boolean {
  const b = body.toLowerCase().replace(/\s+/g, " ");
  const m = major.toLowerCase().replace(/\s+/g, " ").trim();
  if (b.includes(m)) return true;
  const shortForms: Record<string, RegExp[]> = {
    "applied mathematics & statistics": [/applied math(?:ematics)?(?: (?:&|and) stat(?:istic)?s)?/, /\bams\b/],
    "applied mathematics and statistics": [/applied math(?:ematics)?(?: (?:&|and) stat(?:istic)?s)?/, /\bams\b/],
    "computer science": [/computer science/, /\bcs\b/],
    economics: [/\becon(?:omics)?\b/],
  };
  return (shortForms[m] ?? []).some((re) => re.test(b));
}

/**
 * The signature's majors line, from the persona's fields of study:
 * "Applied Mathematics & Statistics, Computer Science, & Economics". It was
 * a literal ("Applied Mathematics, Economics, & Public Health") that no
 * longer described the operator (2026-11-21) — the persona is the one
 * place the majors are declared, so the signature follows it.
 */
export function signatureMajorsLine(majors: readonly string[]): string {
  const list = majors.map((m) => m.trim()).filter(Boolean);
  if (list.length <= 1) return list[0] ?? "";
  if (list.length === 2) return `${list[0]} & ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, & ${list[list.length - 1]}`;
}

/** The fields of study as prose: "A, B, and C" (what the first paragraph says). */
export function fieldsOfStudyProse(majors: readonly string[]): string {
  const list = majors.map((m) => m.trim()).filter(Boolean);
  if (list.length <= 1) return list[0] ?? "";
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
}

/** The sentence a 2028-application email must carry (validated verbatim, case-insensitive). */
export function educationClaim(education: NonNullable<EmailContext["education"]>): string {
  return `${education.standing.toLowerCase()} at Johns Hopkins graduating in ${education.graduation}`;
}

/** Pure prompt assembly — testable without any client. */
export function buildEmailPrompt(input: {
  template: string;
  context: EmailContext;
}): { system: string; context: string[]; user: string } {
  const schemaDescription = JSON.stringify({
    subject: "string",
    body_text: "string (plain text, greeting through signature)",
    used_alum_subject: "boolean",
    persona_projects_used: ["exact persona project names used in the bullets"],
  });
  // #216 (day28 ledger: 45 outreach calls, 153k input tokens, 0 cache
  // reads): the operator template and the persona are identical on every
  // call; only contact + job change. They go into cached context blocks
  // (the client marks each with a cache breakpoint), the per-call facts
  // stay in the user turn after the last breakpoint.
  const system =
    "You write one outreach email for a job applicant. Follow the template and rules in the first context block exactly; the applicant's persona is the second block; the contact and job for THIS email are in the user message.";
  const templateBlock = [
    input.template,
    "",
    "## Output schema (JSON object, nothing else)",
    schemaDescription,
  ].join("\n");
  const education = input.context.education ?? null;
  // A 2028 application's persona carries that class year: the model must
  // not see 2029 anywhere it could copy from. Baseline calls keep the
  // byte-identical (cached) persona block.
  const personaForCall = education
    ? {
        ...input.context.persona,
        education: { ...input.context.persona.education, class_year: Number(education.graduation.match(/\b20\d{2}\b/)?.[0] ?? input.context.persona.education.class_year) },
      }
    : input.context.persona;
  const personaBlock = `## Applicant persona\n${JSON.stringify(personaForCall, null, 2)}`;
  const majors = input.context.persona.education.majors;
  const user = JSON.stringify(
    {
      contact: input.context.contact,
      job: input.context.job,
      // Operator 2026-11-18: every email names all fields of study.
      fields_of_study: majors,
      rules: [
        // Live 2026-11-21: "studying Applied Mathematics & Statistics;
        // Computer Science; Economics" — the model copied the separator
        // the rule used. Give it the exact prose and the signature line.
        `The first paragraph must say the applicant is studying ALL of these fields, written exactly as "${fieldsOfStudyProse(majors)}".`,
        `The signature line under the LinkedIn URL must read exactly "${signatureMajorsLine(majors)}".`,
        ...(education
          ? [
              // Per-application fact in the user turn, so the cached template
              // and persona blocks stay byte-identical across baseline calls.
              `This application was made as a ${education.standing} graduating in ${education.graduation}. The first paragraph must introduce the applicant as "a ${educationClaim(education)}" (those words, in that order) and the email must never state any other graduation date or class year.`,
            ]
          : []),
      ],
      ...(education ? { education } : {}),
    },
    null,
    2,
  );
  return { system, context: [templateBlock, personaBlock], user };
}

export type EmailValidationResult = {
  valid: boolean;
  violations: string[];
};

const REFERRAL_CLAIMS =
  /referred by|told (?:me )?to contact|suggested (?:that )?i reach out|was introduced/i;
const ALUM_CLAIMS = /fellow (?:hopkins|blue jay|jhu)|as a fellow/i;
const NON_SCHOOL_ALUM_MENTION = /(?:jhu|hopkins|johns hopkins)\s+alum/i;
const SENDER_IS_ALUM =
  /\bi(?:'m| am) (?:a |an )?(?:jhu|hopkins|johns hopkins)\s+alum/i;

/**
 * Compound persona project names ("Summer Atlantic Capital / SAC Nexus
 * Anomaly Detection System") are written as one segment in natural prose, so
 * a used-project claim counts as present when the body carries the full name,
 * any "/"-separated segment verbatim, or a segment's first two words ("SAC
 * Nexus", "Summer Atlantic") — which is exactly how the template's own example
 * tells the writer to name it ("I built the SAC Nexus system…"). Before this
 * the check wanted the whole segment while the example showed the short form,
 * and every email a model that follows examples wrote was rejected (live
 * 2026-10-03: 5 of 5 on Sonnet, 0 drafts). Segments under 8 chars and single
 * words don't count on their own — one word in passing is not evidence the
 * project was described. The invented-project check is unaffected: claims
 * must still match a persona project name exactly.
 */
/**
 * "CACI" names "CACI International Inc" (#115, live 2026-09-01): the
 * subject check accepts the full stored name, the name with legal
 * suffixes stripped, or its first distinctive token (≥4 chars) — natural
 * prose never carries the legal form.
 */
function subjectNamesCompany(subject: string, company: string): boolean {
  const s = subject.toLowerCase();
  const full = company.toLowerCase().trim();
  if (s.includes(full)) return true;
  const stripped = full
    .replace(/[,.]/g, "")
    .replace(/\b(incorporated|inc|llc|llp|ltd|corp|corporation|company|co|plc|group|holdings)\b\.?\s*$/g, "")
    .trim();
  if (stripped.length >= 3 && s.includes(stripped)) return true;
  const firstToken = full.split(/\s+/)[0] ?? "";
  return firstToken.length >= 4 && s.includes(firstToken);
}

export function projectAppearsInBody(name: string, body: string): boolean {
  if (body.includes(name)) return true;
  const segments = name.split("/").map((segment) => segment.trim());
  if (segments.filter((segment) => segment.length >= 8).some((segment) => body.includes(segment))) return true;
  // The first two words of a segment, as prose names it: "the SAC Nexus system".
  return segments.some((segment) => {
    const words = segment.split(/\s+/).filter((w) => w.length > 0);
    if (words.length < 2) return false;
    const head = `${words[0]} ${words[1]}`;
    return head.length >= 6 && body.includes(head);
  });
}

/**
 * Deterministic post-generation checks. The model's output is never trusted:
 * every rule the prompt states is re-verified here, and a violation means
 * REJECTED — no draft, review item instead.
 */
export function validateGeneratedEmail(input: {
  output: GeneratedEmail;
  context: EmailContext;
}): EmailValidationResult {
  const violations: string[] = [];
  const { output, context } = input;
  const isAlum = context.contact.source_category === "school";

  const expectedPrefix = isAlum ? ALUM_SUBJECT_PREFIX : NON_ALUM_SUBJECT_PREFIX;
  if (!output.subject.startsWith(expectedPrefix)) {
    violations.push(
      `subject must start with "${expectedPrefix}" for source_category=${context.contact.source_category}`,
    );
  }
  if (output.used_alum_subject !== isAlum) {
    violations.push("used_alum_subject does not match contact source_category");
  }
  if (
    context.job.company &&
    !subjectNamesCompany(output.subject, context.job.company)
  ) {
    violations.push("subject must name the company");
  }

  const personaProjectNames = new Set(
    context.persona.projects.map((p) => p.name),
  );
  for (const used of output.persona_projects_used) {
    if (!personaProjectNames.has(used)) {
      violations.push(`project "${used}" is not in the persona — invented`);
    }
    if (
      personaProjectNames.has(used) &&
      !projectAppearsInBody(used, output.body_text)
    ) {
      violations.push(`project "${used}" claimed as used but absent from body`);
    }
  }

  if (REFERRAL_CLAIMS.test(output.body_text)) {
    violations.push("body claims a referral/introduction");
  }
  if (!/\breferral\b/i.test(output.body_text)) {
    violations.push("body missing the referral ask");
  }
  if (SENDER_IS_ALUM.test(output.body_text)) {
    violations.push("body claims the sender is an alum");
  }
  if (
    !isAlum &&
    (ALUM_CLAIMS.test(output.body_text) ||
      NON_SCHOOL_ALUM_MENTION.test(output.body_text))
  ) {
    violations.push("body claims a school tie for a non-school contact");
  }
  // Case-insensitive: contact names arrive as scraped ("paola manganiello")
  // while the model correctly greets "Hi Paola," (#108).
  const firstName = context.contact.name?.split(/\s+/)[0] ?? "";
  if (
    firstName &&
    !output.body_text.toLowerCase().includes(firstName.toLowerCase())
  ) {
    violations.push("body does not greet the contact by first name");
  }
  if (!firstName && !/^hi there,/im.test(output.body_text)) {
    violations.push(
      'nameless contact must be greeted with exactly "Hi there," — a guessed name is an invented fact',
    );
  }
  // The signature is the LOADED candidate's (plan M19 de-operator-ize):
  // the operator's own profile carries the same values as the former
  // literals, a tenant child's carries the tenant's. Blank profile fields
  // fall back to the literals rather than accepting an unsigned email.
  const identity = candidateIdentity();
  const signatureName = identity.fullName || "Shubham Kale";
  const signatureLink = identity.linkedinUrl ?? LINKEDIN_PROFILE_URL.replace(/\/$/, "");
  if (!output.body_text.includes(signatureName)) {
    violations.push("body missing signature");
  }
  if (!output.body_text.includes(signatureLink)) {
    violations.push(`body missing the ${signatureLink} signature link`);
  }
  const majorsLine = signatureMajorsLine(context.persona.education.majors);
  if (majorsLine && !output.body_text.includes(majorsLine)) {
    violations.push(`body missing the signature majors line "${majorsLine}"`);
  }
  // Live 2026-11-21: the job's stored identity was still the enqueue
  // placeholder and seven emails said "I just applied to Unknown company
  // (manual enqueue)'s Unknown role (manual enqueue)". No email about a
  // job we cannot name, and no placeholder text in any email.
  if (isPlaceholderJobIdentity(context.job)) {
    violations.push(
      `job identity unresolved (company "${context.job.company}", role "${context.job.role}") — nothing true to write`,
    );
  }
  if (PLACEHOLDER_IDENTITY_TEXT.test(output.body_text) || PLACEHOLDER_IDENTITY_TEXT.test(output.subject)) {
    violations.push("placeholder job identity text left in the email");
  }
  if (!output.body_text.includes("Johns Hopkins University")) {
    violations.push("body missing Johns Hopkins University in the signature");
  }
  if (!output.body_text.includes("Hodson Trust Scholar")) {
    violations.push("body missing Hodson Trust Scholar in the signature");
  }
  if (!output.body_text.includes("15 minutes")) {
    violations.push("body missing the 15-minute ask");
  }
  if (/\[[^\]]{1,60}\]/.test(output.body_text) || /\[[^\]]{1,60}\]/.test(output.subject)) {
    violations.push("unfilled [bracket] placeholder left in the email");
  }
  // Placeholder tokens without brackets (REPLACE_PROJECT_ONE slid past the
  // bracket check in a live 2026-08-18 draft and was VALIDATED).
  const tokenPlaceholder = /REPLACE_[A-Z0-9_]+|\bPLACEHOLDER\b|\bLOREM IPSUM\b/i;
  if (
    tokenPlaceholder.test(output.body_text) ||
    tokenPlaceholder.test(output.subject)
  ) {
    violations.push("unfilled placeholder token left in the email");
  }
  violations.push(...readabilityViolations(output.body_text, context.persona));
  // Operator 2026-11-18: every field of study the persona names must be in
  // the body (common short forms accepted).
  for (const major of context.persona.education.majors) {
    if (!bodyNamesMajor(output.body_text, major)) {
      violations.push(`the body does not say the applicant studies ${major}`);
    }
  }
  if (context.education) {
    const claim = educationClaim(context.education);
    if (!output.body_text.toLowerCase().includes(claim.toLowerCase())) {
      violations.push(`2028 application: the body must introduce the applicant as "a ${claim}"`);
    }
    // No competing date: a graduation / class-of year other than the
    // selection's is a contradiction the recipient would notice.
    const yearNearGraduation =
      /\b(?:graduat\w*|class of)\b[^.\n]{0,40}?\b(20\d{2})\b|\b(20\d{2})\b[^.\n]{0,40}?\b(?:graduat\w*|class of)\b/gi;
    for (const m of output.body_text.matchAll(yearNearGraduation)) {
      const year = m[1] ?? m[2];
      if (year && !context.education.graduation.includes(year)) {
        violations.push(`2028 application: the body names another graduation year (${year})`);
        break;
      }
    }
  }

  return { valid: violations.length === 0, violations };
}

/**
 * A bullet longer than this stopped being skimmable. Counted on the
 * writer's own words: the persona project name the validator requires
 * verbatim is excluded (see writerWordCount).
 *
 * This is the HARD ceiling, deliberately looser than the prompt's target.
 * The prompt asks for "under 30 words" and shows examples at 22-27; when
 * this ceiling was also 30, the two coincided and any imprecision cost the
 * whole email. Live 2026-09-23: 10 of 15 generations were rejected and
 * every single violation was a bullet at 31 or 32 words, so two thirds of
 * the night's referral emails were discarded for being one word over the
 * prompt's own target. 35 keeps the pressure (v3's bullets — the ones the
 * OpenGov PM called buzzword soup — ran 36-41 words, still refused) while
 * letting a 31-word bullet through.
 */
export const BULLET_MAX_WORDS = 35;
/** More than this many sentences in one bullet is a paragraph wearing a dash. */
export const BULLET_MAX_SENTENCES = 2;
/** Naming more of the persona's own tools than this in one bullet is the soup. */
export const BULLET_MAX_TOOLS = 2;

/** The bullet lines of a generated body, without their leading marker. */
export function bulletsOf(bodyText: string): string[] {
  return bodyText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-•*]\s+/.test(line))
    .map((line) => line.replace(/^[-•*]\s+/, "").trim())
    .filter((line) => line.length > 0);
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * Words the WRITER chose — the mandatory persona project name does not
 * count against the budget. Live 2026-09-18: the first v4 generation was
 * rejected at 36 and 38 words for bullets that were perfectly tight
 * prose, because "Summer Atlantic Capital / SAC Nexus Anomaly Detection
 * System" is eight words the validator separately REQUIRES verbatim.
 * Charging the writer for it would push the model toward dropping the
 * name, which is a worse email and a different violation.
 */
function writerWordCount(text: string, persona: Persona): number {
  let remaining = text;
  for (const project of persona.projects) {
    if (remaining.includes(project.name)) {
      remaining = remaining.replace(project.name, " ");
    }
  }
  return wordCount(remaining);
}

/** Sentence count that does not trip on "Inc.", "e.g." or a decimal. */
function sentenceCount(text: string): number {
  const stops = text.match(/[.!?](?=\s+[A-Z(]|$)/g) ?? [];
  return Math.max(1, stops.length);
}

/**
 * How many of the persona's OWN tool names this bullet mentions. The
 * persona's `tools` arrays are where the soup came from, so they are the
 * honest word list to count — no guessing at what sounds technical, and
 * it grows with the persona instead of rotting in a constant.
 */
export function toolsNamedIn(text: string, persona: Persona): string[] {
  const haystack = text.toLowerCase();
  const named = new Set<string>();
  for (const project of persona.projects) {
    for (const tool of project.tools ?? []) {
      const needle = tool.trim().toLowerCase();
      // Word-boundary match so "CI" does not fire inside "efficient" and
      // "RAG" not inside "storage"; "/" and "." are literal in tool names.
      if (
        needle.length >= 2 &&
        new RegExp(`(^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i").test(
          haystack,
        )
      ) {
        named.add(tool.trim());
      }
    }
  }
  return [...named];
}

/**
 * The readability rules v4 added, enforced rather than hoped for
 * (house rule: every rule the prompt states is re-verified here).
 *
 * A product manager at OpenGov read a v3 email and called it "technical
 * buzzword soup", contrasting it with the resume, which "does a good job
 * of highlighting outcomes" — the live bullet he was reacting to named
 * seven tools in 42 words and never said who the work was for. These
 * checks catch the mechanical half of that: length, sentence count, and
 * tool density per bullet. Whether a bullet actually leads with a person
 * and ends on an outcome is judgment the prompt carries and a human
 * reads; a regex claiming to measure it would only be theatre.
 */
export function readabilityViolations(
  bodyText: string,
  persona: Persona,
): string[] {
  const violations: string[] = [];
  const bullets = bulletsOf(bodyText);
  if (bullets.length === 0) {
    violations.push("body has no bullets — the template's three bullets are missing");
    return violations;
  }
  if (bullets.length > 3) {
    violations.push(`body has ${bullets.length} bullets — the template allows at most 3`);
  }
  bullets.forEach((bullet, i) => {
    const n = i + 1;
    const words = writerWordCount(bullet, persona);
    if (words > BULLET_MAX_WORDS) {
      violations.push(
        `bullet ${n} is ${words} words of prose (the project name is not counted) — keep it under ${BULLET_MAX_WORDS}`,
      );
    }
    const sentences = sentenceCount(bullet);
    if (sentences > BULLET_MAX_SENTENCES) {
      violations.push(`bullet ${n} is ${sentences} sentences — at most ${BULLET_MAX_SENTENCES}`);
    }
    const tools = toolsNamedIn(bullet, persona);
    if (tools.length > BULLET_MAX_TOOLS) {
      violations.push(
        `bullet ${n} names ${tools.length} technologies (${tools.join(", ")}) — at most ${BULLET_MAX_TOOLS}, and only when the choice is the point`,
      );
    }
  });
  return violations;
}

export type EmailGenerationResult = {
  email_generation_id: string | null;
  contact_id: string;
  validation_status: "VALIDATED" | "REJECTED";
  subject: string | null;
  body_text: string | null;
  model: string | null;
  violations: string[];
  review_item_id: string | null;
  application_state: string;
};

/**
 * Generate one outreach email for one contact via the injected client
 * (makeLlmClient() in production, a stub in tests) and persist the result.
 * REJECTED output never reaches a draft.
 */
export async function generateEmailForContact(input: {
  db: Db;
  applicationId: string;
  contactId: string;
  client: EmailLlmClient;
  personaId?: string;
  /** Reserved for future per-contact enrichment context. */
  extraContext?: Record<string, unknown>;
}): Promise<EmailGenerationResult> {
  assertEmailGenerationAllowed();
  const { db, applicationId } = input;

  const app = getApplication(db, applicationId);
  if (!app) throw new Error(`Unknown application: ${applicationId}`);
  // Apply-yourself outreach runs on QUEUED (and any other pre-submit
  // state). Progress lives on contacts / email_generations / gmail_drafts
  // — never promote those apps into CONTACTS_EXTRACTED / EMAIL_*. The
  // post-submit path still advances CONTACTS_EXTRACTED → EMAIL_GENERATING
  // below. COMPLETED stays terminal (pipeline skip when the flag was off).

  const contact = getContact(db, input.contactId);
  if (!contact || contact.application_id !== applicationId) {
    throw new Error(`Contact ${input.contactId} not found on this application`);
  }
  // Email-only contacts (insider triage) have no name — the template's
  // rules greet them "Hi there," rather than guessing from the address.

  const job = db
    .prepare(
      `SELECT j.company, j.role, j.description_text FROM jobs j
       JOIN applications a ON a.job_id = j.id WHERE a.id = ?`,
    )
    .get(applicationId) as {
    company: string;
    role: string;
    description_text: string | null;
  };

  const template = loadOutreachTemplate();
  const persona = loadPersona(input.personaId ?? "default");
  // Operator 2026-11-17: an application made under the early-graduation
  // policy carries the same story into its outreach.
  const selection = educationForApplication(db, applicationId);
  const education = selection
    ? {
        standing: selection.academic_standing,
        graduation: `${selection.graduation_month} ${selection.graduation_year}`,
        statement: selection.statement,
      }
    : null;
  const context: EmailContext = {
    education,
    contact: {
      name: contact.name,
      title: contact.title,
      company: contact.company,
      source_category: contact.source_category ?? "unknown",
    },
    job: {
      company: job.company,
      role: job.role,
      // Grounds [team/product/background]; bounded so one long posting
      // cannot blow up every generation payload.
      description: job.description_text?.slice(0, 2_000) ?? null,
    },
    persona,
  };

  if (app.state === "CONTACTS_EXTRACTED") {
    transitionApplication(db, {
      applicationId,
      nextState: "EMAIL_GENERATING",
      reason: "outreach generation started",
    });
  }

  const prompt = buildEmailPrompt({ template, context });
  const raw = await input.client.generateJson(prompt);

  let output: GeneratedEmail | null = null;
  const violations: string[] = [];
  try {
    output = emailOutputSchema.parse(JSON.parse(raw.text));
  } catch (err) {
    violations.push(
      `output failed schema validation: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
    );
  }
  if (output) {
    const check = validateGeneratedEmail({ output, context });
    violations.push(...check.violations);
  }

  const status: "VALIDATED" | "REJECTED" =
    output && violations.length === 0 ? "VALIDATED" : "REJECTED";

  const generationId = randomUUID();
  db.prepare(
    `INSERT INTO email_generations (
      id, application_id, contact_id, prompt_version, model, subject,
      body_text, body_html, payload_json, validation_status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    ON CONFLICT(application_id, contact_id, prompt_version) DO UPDATE SET
      model = excluded.model,
      subject = excluded.subject,
      body_text = excluded.body_text,
      payload_json = excluded.payload_json,
      validation_status = excluded.validation_status`,
  ).run(
    generationId,
    applicationId,
    input.contactId,
    OUTREACH_PROMPT_VERSION,
    raw.model,
    output?.subject ?? null,
    output?.body_text ?? null,
    JSON.stringify({
      context: {
        contact: context.contact,
        job: context.job,
        persona_id: persona.persona_id,
        education: context.education ?? null,
      },
      raw_output: raw.text.slice(0, 8000),
      violations,
    }),
    status,
    new Date().toISOString(),
  );
  const row = db
    .prepare(
      `SELECT id FROM email_generations
       WHERE application_id = ? AND contact_id = ? AND prompt_version = ?`,
    )
    .get(applicationId, input.contactId, OUTREACH_PROMPT_VERSION) as {
    id: string;
  };

  let reviewItemId: string | null = null;
  if (status === "REJECTED") {
    const { item } = upsertOpenReviewItem(db, {
      applicationId,
      kind: "MANUAL",
      title: `Outreach generation rejected for contact ${contact.name}`,
      payload: { contact_id: input.contactId, violations },
    });
    reviewItemId = item.id;
  } else if (getApplication(db, applicationId)?.state === "EMAIL_GENERATING") {
    transitionApplication(db, {
      applicationId,
      nextState: "EMAIL_GENERATED",
      reason: "validated outreach email available",
    });
  }

  logger.info("outreach generation finished", {
    service: "outreach",
    action: "email_generate",
    metadata: {
      application_id: applicationId,
      contact_id: input.contactId,
      status,
      model: raw.model,
      violation_count: violations.length,
    },
  });

  return {
    email_generation_id: row?.id ?? null,
    contact_id: input.contactId,
    validation_status: status,
    subject: status === "VALIDATED" ? (output?.subject ?? null) : null,
    body_text: status === "VALIDATED" ? (output?.body_text ?? null) : null,
    model: raw.model,
    violations,
    review_item_id: reviewItemId,
    application_state: getApplication(db, applicationId)?.state ?? "?",
  };
}
