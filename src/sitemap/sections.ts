import { jobrightSelectorsV1 } from "../jobright/selectors/v1.js";
import { insiderSelectorsV1 } from "../contacts/selectors.js";

/**
 * The page SCHEMA every instance of a route shares (operator 2026-10-19):
 * a job page always lays out title, company, location, metadata, the apply
 * CTA, the requirements text, skills, the resume / cover-letter tools and
 * the Insider Connection panels in the same order; a feed card always has
 * the same fields. The crawl locates each section by a registry selector,
 * a heading pattern or a role+name, and records where it sat and which
 * stable prefix carried it. Consumers then know "the description lives in
 * [class*=...] under the title" without reading the page again.
 */
export const SITEMAP_SECTIONS_VERSION = 1;

export type SectionDef = {
  id: string;
  label: string;
  /** How the crawl finds it: the first match wins, in this order. */
  selector?: string;
  headingPattern?: RegExp;
  role?: "button" | "link" | "heading";
  namePattern?: RegExp;
  /** `required` sections missing on an instance are worth a note; `optional` ones vary by posting. */
  expect: "required" | "optional";
};

const DETAIL: SectionDef[] = [
  { id: "title", label: "Job title", selector: jobrightSelectorsV1.feed.jobTitle, expect: "required" },
  { id: "company", label: "Company", selector: jobrightSelectorsV1.feed.companyName, expect: "required" },
  { id: "location", label: "Primary location", selector: jobrightSelectorsV1.feed.primaryLocation, expect: "optional" },
  { id: "metadata", label: "Job metadata chips (type, seniority, posted)", selector: jobrightSelectorsV1.feed.jobMetadataItem, expect: "optional" },
  { id: "apply_cta", label: "Apply with Autofill CTA (carries the employer link)", role: "button", namePattern: jobrightSelectorsV1.navigation.autofillApplyCta, expect: "required" },
  { id: "description", label: "Requirements / description text", selector: jobrightSelectorsV1.jobDetail.contentRegions.join(", "), expect: "required" },
  { id: "skills", label: "Skill tags", selector: jobrightSelectorsV1.jobDetail.skillTag, expect: "optional" },
  { id: "resume_tools", label: "Improve my resume tool", role: "button", namePattern: jobrightSelectorsV1.jobDetail.improveResume.name, expect: "optional" },
  { id: "cover_letter", label: "Cover letter tool", role: "button", namePattern: jobrightSelectorsV1.jobDetail.copyCoverLetter.name, expect: "optional" },
  { id: "insider_connection", label: "Insider Connection section", headingPattern: insiderSelectorsV1.sectionHeading, expect: "optional" },
  { id: "panel_school", label: "From Your School panel", headingPattern: /from your school/i, expect: "optional" },
  { id: "panel_beyond", label: "Beyond Your Network panel", headingPattern: /beyond your network/i, expect: "optional" },
  { id: "panel_previous_company", label: "From Your Previous Company panel (never opened)", headingPattern: /from your previous company/i, expect: "optional" },
  { id: "similar_jobs", label: "Similar / more jobs", headingPattern: /similar jobs|more jobs like this|recommended for you/i, expect: "optional" },
];

const FEED: SectionDef[] = [
  { id: "card", label: "Job card", selector: jobrightSelectorsV1.feed.jobCard, expect: "required" },
  { id: "card_title", label: "Card title", selector: jobrightSelectorsV1.feed.jobTitle, expect: "required" },
  { id: "card_company", label: "Card company", selector: jobrightSelectorsV1.feed.companyName, expect: "required" },
  { id: "card_location", label: "Card location", selector: jobrightSelectorsV1.feed.primaryLocation, expect: "optional" },
  { id: "card_metadata", label: "Card metadata chips", selector: jobrightSelectorsV1.feed.jobMetadataItem, expect: "optional" },
  { id: "card_apply_cta", label: "Card apply CTA", role: "button", namePattern: jobrightSelectorsV1.feed.applyWithAutofillRole, expect: "optional" },
  { id: "card_more_menu", label: "Card overflow menu trigger", selector: jobrightSelectorsV1.feed.jobMoreTrigger, expect: "required" },
  { id: "ask_orion", label: "Ask Orion", role: "button", namePattern: jobrightSelectorsV1.feed.askOrionRole, expect: "optional" },
  { id: "filters", label: "Feed filters", headingPattern: /^filters?$/i, expect: "optional" },
];

export const sitemapSectionsV1: Readonly<Record<string, readonly SectionDef[]>> = {
  "/jobs/info/{id}": DETAIL,
  "/jobs/recommend": FEED,
  "/jobs/search": FEED,
  "/jobs/applied": FEED,
  "/jobs/liked": FEED,
};

export function sectionDefsFor(template: string): readonly SectionDef[] {
  return sitemapSectionsV1[template] ?? [];
}

/** The browser-side description of a section definition (regex sources, not RegExp). */
export function sectionArgs(template: string): Array<{ id: string; selector?: string; headingSrc?: string; role?: string; nameSrc?: string }> {
  return sectionDefsFor(template).map((d) => ({
    id: d.id,
    ...(d.selector ? { selector: d.selector } : {}),
    ...(d.headingPattern ? { headingSrc: d.headingPattern.source } : {}),
    ...(d.role ? { role: d.role } : {}),
    ...(d.namePattern ? { nameSrc: d.namePattern.source } : {}),
  }));
}
