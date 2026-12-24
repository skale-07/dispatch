import type { Db } from "../storage/db/client.js";
import { detectAtsFromUrl } from "../ats/shared/urlValidationDispatch.js";

/**
 * Resolution congruence — the deterministic identity check between a
 * navigation-resolved URL and the job record it is being resolved FOR.
 * Born from a live L3 session where the agent phase returned the same
 * Cohere application URL for three unrelated jobs (a leftover tab in the
 * operator's CDP Chrome): host-only acceptance let a wrong-company URL be
 * persisted, filled, and carried to the submit gate. Per the validation
 * ladder, an agent's self-report carries no level until independently
 * verified — this module is that verification for navigation results.
 *
 * The check is pure string work on data we already hold: no network, no
 * LLM. Evidence is read in order of authority — the org slug a supported
 * ATS embeds in the URL (jobs.ashbyhq.com/<org>/…, jobs.lever.co/<org>/…,
 * boards.greenhouse.io/<org>/…), then the employer's own hostname
 * (careers.ibm.com), then the path segments a multi-employer board uses to
 * name its employers (ycombinator.com/companies/<org>/…). "unknown" is
 * reserved for URLs that genuinely carry no employer name at all; those
 * route to human review, which is the correct authority.
 *
 * Reading past the ATS shapes was added 2026-08-12: four navigations
 * resolved correct employer URLs (jobvite, citadel.com, careers.ibm.com,
 * ycombinator) and all four came back "no org slug decodable" while the
 * company name sat in the hostname or the first path segment.
 *
 * Fail-closed on identity: a false mismatch costs the operator one review
 * click; a false match nearly submits to the wrong company.
 */

const LEGAL_SUFFIXES = new Set([
  "inc",
  "incorporated",
  "llc",
  "llp",
  "ltd",
  "limited",
  "corp",
  "corporation",
  "co",
  "company",
  "gmbh",
  "plc",
  "pbc",
  "sa",
  "sas",
  "bv",
  "ag",
  "pty",
]);

const STOPWORDS = new Set(["the", "of", "and", "for", "a", "an", "at", "in"]);

export type CompanyIdentity = {
  /** Meaningful lowercase tokens, legal suffixes and stopwords removed. */
  tokens: string[];
  /** Initials of ALL name tokens (pre-stopword), e.g. "esg" for "Energy Systems Group". */
  initials: string;
  /** Tokens joined with no separator, e.g. "amalegalsolutions". */
  joined: string;
  /** Extra token sets from parentheticals, e.g. "(ESG)" → ["esg"]. */
  aliases: string[];
  /**
   * Whole-name spellings of a name containing "&": spelled out and dropped,
   * e.g. "RS&H" → ["rsandh", "rsh"]. Compared to a slug by EXACT equality only.
   */
  ampersandSpellings?: string[];
};

export function companyIdentity(rawCompany: string): CompanyIdentity {
  const aliases: string[] = [];
  let name = rawCompany;
  // Parentheticals are usually the short/brand name — keep them as aliases.
  name = name.replace(/\(([^)]{1,40})\)/g, (_m, inner: string) => {
    const cleaned = inner.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (cleaned.length >= 2) aliases.push(cleaned);
    return " ";
  });
  const rawTokens = name
    .toLowerCase()
    .replace(/[®™©]/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  const initials = rawTokens.map((t) => t[0]).join("");
  const tokens = rawTokens.filter(
    (t) => !LEGAL_SUFFIXES.has(t) && !STOPWORDS.has(t) && t.length >= 2,
  );
  const ampersandSpellings: string[] = [];
  if (name.includes("&")) {
    const lowered = name.toLowerCase().replace(/[®™©]/g, " ");
    for (const spelled of [lowered.replace(/&/g, " and "), lowered.replace(/&/g, " ")]) {
      const compact = spelled
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 0 && !LEGAL_SUFFIXES.has(t))
        .join("");
      if (compact.length >= 3 && !ampersandSpellings.includes(compact)) ampersandSpellings.push(compact);
    }
  }
  return {
    tokens,
    initials,
    joined: tokens.join(""),
    aliases,
    ...(ampersandSpellings.length > 0 ? { ampersandSpellings } : {}),
  };
}

/**
 * #197 (live Daylit 2026-09-08): does this PAGE TEXT name the company?
 * URL slugs carry former names (jobs.polymer.co/lendica → "Daylit
 * (Formerly Lendica)"), legal names and parent brands; the page's own
 * title/heading is stronger identity evidence than a path label. Single-
 * token companies match on that word (≥4 chars) or a parenthetical alias;
 * multi-token companies must appear as the phrase (stopwords dropped) or
 * joined ("JumpTrading") — a lone common token ("energy", "systems") never
 * counts. Read-only text comparison; the caller decides what it gates.
 */
export function pageNamesCompany(
  company: string,
  text: string,
): { named: boolean; hit: string | null } {
  if (isPlaceholderCompany(company)) return { named: false, hit: null };
  const id = companyIdentity(company);
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length > 0 && !STOPWORDS.has(w));
  if (words.length === 0) return { named: false, hit: null };
  const wordSet = new Set(words);
  const spaced = ` ${words.join(" ")} `;
  const compact = words.join("");
  for (const alias of id.aliases) {
    if (alias.length >= 3 && wordSet.has(alias)) return { named: true, hit: alias };
  }
  if (id.tokens.length === 1) {
    const t = id.tokens[0]!;
    if (t.length >= 4 && wordSet.has(t)) return { named: true, hit: t };
    return { named: false, hit: null };
  }
  if (id.tokens.length > 1) {
    const phrase = ` ${id.tokens.join(" ")} `;
    if (spaced.includes(phrase)) return { named: true, hit: id.tokens.join(" ") };
    if (id.joined.length >= 6 && compact.includes(id.joined)) return { named: true, hit: id.joined };
  }
  return { named: false, hit: null };
}

/** Org slug from a supported-ATS URL, or null when the host is unknown. */
export function extractOrgSlug(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const first = segments[0]?.toLowerCase() ?? null;
  if (host === "jobs.ashbyhq.com") return first;
  if (host === "apply.workable.com") return first;
  {
    // Legacy Workable company subdomains: <company>.workable.com/j/<code>
    const sub = host.match(/^([a-z0-9][a-z0-9-]*)\.workable\.com$/);
    if (sub && sub[1] !== "apply" && sub[1] !== "www" && sub[1] !== "jobs") {
      return sub[1] ?? null;
    }
  }
  {
    // Workday: <tenant>.wdN.myworkdayjobs.com — the tenant subdomain is the
    // employer slug (e.g. interdigital, medtronic).
    const wd = host.match(/^([a-z0-9][a-z0-9-]*)\.wd\d+\.myworkdayjobs\.com$/);
    if (wd) return wd[1] ?? null;
  }
  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co") return first;
  if (
    host === "boards.greenhouse.io" ||
    host === "job-boards.greenhouse.io" ||
    host === "boards.eu.greenhouse.io" ||
    host === "job-boards.eu.greenhouse.io"
  ) {
    // greenhouse embed URLs use /embed/job_app?for=<org>
    if (first === "embed") return parsed.searchParams.get("for")?.toLowerCase() ?? null;
    return first;
  }
  return null;
}

/**
 * URL words that name a page, not an employer. These are dropped before
 * anything is treated as identity evidence — "careers" matching a company
 * called "Careers Inc" is the kind of coincidence that makes a verdict
 * worthless.
 */
const GENERIC_URL_WORDS = new Set([
  "www", "www2", "careers", "career", "jobs", "job", "apply", "application",
  "applications", "recruiting", "recruitment", "hiring", "hire", "join",
  "ats", "web", "app", "apps", "api", "public", "client", "candidate",
  "work", "talent", "people", "boards", "board", "portal", "external",
  "secure", "my", "en", "us", "uk", "en-us", "en_us", "global", "search",
  "openings", "opening", "listing", "listings", "position", "positions",
  "role", "roles", "detail", "details", "companies", "company", "posting",
  "postings", "vacancy", "vacancies", "index", "home", "main", "site",
  // locale segments, already compacted (en_US -> "enus")
  "enus", "engb", "enca", "enau", "frfr", "frca", "dede", "eses", "ptbr",
  "jajp", "zhcn", "kokr", "itit", "nlnl",
  // #128 (live atlassian 2026-09-01): iCIMS shards tenants onto REGIONAL
  // hosts — careers-americas.icims.com is Atlassian's board, and
  // "americas" accused a correct URL. Regions are never employer names.
  "americas", "america", "northamerica", "latam", "emea", "apac", "amer",
  "asia", "europe", "international", "intl", "worldwide",
  // Live 2026-08-30 (night19): every one of these was read as an EMPLOYER
  // and accused a correct URL — linkedin.com/jobs/view, oraclecloud
  // /hcmUI/CandidateExperience/en/sites/CX, brassring /TGnewUI/Search/home,
  // ultipro /JobBoard/OpportunityDetail, hrmdirect /employment,
  // workday tenant "globalhr" (RTX), "private_posting_no_tmp".
  "workforcenow", "mascsr", "mdf", "recruitment2", "default",
  "view", "viewjob", "hcmui", "candidateexperience", "sites", "cx", "tgnewui",
  "search", "home", "globalhr", "hr", "corporate", "employment", "jobboard",
  "opportunitydetail", "jobdetail", "jobdetails", "private", "tmp", "internal",
  "rec", "pro", "p", "j", "o", "sjobs", "recruiting2",
]);

/**
 * Hosts that carry MANY employers' postings. On these the hostname names
 * the board, never the employer — so the employer must come from the path
 * (ycombinator.com/companies/<org>/jobs/…, jobs.jobvite.com/<org>/…), and
 * the hostname itself must never be read as identity evidence.
 */
const MULTI_EMPLOYER_HOSTS = [
  "jobvite.com", "ycombinator.com", "smartrecruiters.com", "icims.com",
  "taleo.net", "brassring.com", "successfactors.com", "myworkdaysite.com",
  // Live 2026-08-30: globalhr.wd5.myworkdayjobs.com (RTX) — the tenant slug
  // is a generic word, and without this entry "myworkdayjobs" itself was
  // read as the employer and accused the URL.
  "myworkdayjobs.com",
  "oraclecloud.com", "wellfound.com", "builtin.com", "linkedin.com",
  "indeed.com", "glassdoor.com", "dice.com", "ziprecruiter.com",
  "jobs.net", "recruitee.com", "teamtailor.com", "personio.de",
  "bamboohr.com", "paylocity.com", "adp.com", "jazzhr.com", "breezy.hr",
  "pinpointhq.com", "rippling.com", "gem.com", "eightfold.ai",
  // Live 2026-08-12: jobs.gusto.com/postings/gesture-us-inc-…/applicants/new
  // is a GESTURE posting on Gusto's board. Without gusto.com here the
  // hostname would be read as the employer and accuse a correct URL.
  "gusto.com",
  // Live 2026-08-14: TRG Apply captured secure7.saashr.com (UKG). "secure7"
  // was read as an employer name and the URL was thrown away as a mismatch.
  "saashr.com",
  // Live 2026-09-08 (night27 #197, Daylit): jobs.polymer.co/<org>/<id> —
  // Polymer is an ATS; "polymer" was read as the employer and the fill
  // gate refused a correct Apply-click URL. The org is the first path label.
  "polymer.co",
];

/**
 * The list above is one entry per platform the fleet happened to hit, and
 * it only ever grows AFTER a correct URL has already been thrown away
 * (gusto, then saashr, then paycom…). These are all the same kind of thing:
 * an HR/recruiting VENDOR whose domain names the vendor, never the
 * employer. Recognise the shape so a platform's first appearance is not a
 * free false mismatch.
 *
 * Deliberately narrow — matched against the registrable domain only, and
 * only to STOP the hostname being read as identity. It never grants a
 * match: the employer still has to be named by the ATS slug or the path,
 * or the verdict is "unknown" and a human decides.
 *
 * Vendors whose hostname DOES name the employer are deliberately absent:
 * `crowe.wd12.myworkdayjobs.com` and `delta.avature.net` are live matches
 * decided on exactly that evidence, and suppressing it would break them.
 */
const VENDOR_DOMAIN_RE =
  /^(?:paycom(?:online)?|ukg(?:pro|ready)?|kronos|workforcenow|dayforce|ceridian|phenompeople|applicantpro|applytojob|clearcompany|cornerstoneondemand|csod|hrmdirect|isolvedhire|jobappnetwork|newtonsoftware|paycor|prismhr|silkroad|snaphire|trakstar|hiringthing|hirebridge|exacthire|ripplematch|ultipro)\./;

function isVendorDomain(host: string): boolean {
  const labels = host.split(".");
  const lastTwo = labels.slice(-2).join(".");
  const registrable = COUNTRY_SLDS.has(lastTwo)
    ? labels.slice(-3).join(".")
    : lastTwo;
  return VENDOR_DOMAIN_RE.test(`${registrable}.`);
}

/**
 * Country second-level domains, so `careers.acme.co.uk` drops two labels
 * while `careers.ibm.com` drops one. Getting this wrong ate "ibm" during
 * development — a generic "second-to-last label is short" rule discards
 * three-letter COMPANY names, which is exactly the case that matters.
 */
const COUNTRY_SLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au",
  "co.jp", "or.jp", "com.br", "com.mx", "co.in", "com.sg", "com.hk",
  "co.nz", "co.za", "com.cn", "com.tr", "co.kr", "com.ar",
]);

/** Hostname labels that could name an employer (TLD and suffix removed). */
function hostNameLabels(host: string): string[] {
  const labels = host.split(".");
  if (labels.length <= 1) return labels;
  const lastTwo = labels.slice(-2).join(".");
  const drop = COUNTRY_SLDS.has(lastTwo) ? 3 : 2;
  // Keep everything up to and including the registrable label.
  return labels.slice(0, Math.max(1, labels.length - drop + 1));
}

export type OrgCandidate = {
  value: string;
  /**
   * `tenant`: a subdomain label on a multi-employer/vendor host
   * (internal-careers-rivian.icims.com, clevelandresearch.applytojob.com,
   * bear-robotics.breezy.hr). Vendors put the tenant there and nowhere
   * else in the URL — evidence FOR a match.
   */
  source: "ats_slug" | "host" | "path" | "tenant";
  /**
   * May this candidate ACCUSE (turn "nothing matched" into a mismatch)?
   * Only a clean single word can: job-title phrases
   * ("software-engineering-intern%2c-connected-systems---summer-2026"),
   * tenant codes ("her1001acfin", "BEN1022BTLL"), posting ids
   * ("zy7WHaTRsu", "b8d4995f6d23-…") and short labels name nothing. They
   * still count as match evidence (a Gusto posting slug carries the
   * employer's name), they just cannot convict. Live 2026-08-30: 7 of 12
   * wrong-employer parks were accusations by exactly these shapes.
   */
  accuser: boolean;
};

/** A clean single word: letters only (a trailing shard number allowed), no separators. */
function isAccuserShape(raw: string, minLength: number): boolean {
  const word = raw.replace(/\d+$/, "");
  return /^[a-z]+$/.test(word) && word.length >= minLength;
}

/**
 * Every decodable employer name in a URL, best evidence first.
 *
 * Live gap (2026-08-12): four navigations resolved perfectly good employer
 * URLs — jobs.jobvite.com/altamiracorps/…, www.citadel.com/careers/…,
 * careers.ibm.com/…, ycombinator.com/companies/effigov/… — and every one
 * came back "no org slug decodable from URL (unsupported host)", because
 * only the five supported ATS URL shapes were understood. The company name
 * was sitting in the hostname or the first path segment the whole time.
 */
export function extractOrgCandidates(url: string): OrgCandidate[] {
  const out: OrgCandidate[] = [];
  const push = (value: string | null | undefined, source: OrgCandidate["source"]): void => {
    let raw = (value ?? "").toLowerCase();
    try {
      raw = decodeURIComponent(raw); // "%2c" inside a title slug is a comma, not letters
    } catch {
      // malformed escape — keep the raw form
    }
    // App-plumbing segments, before punctuation is stripped: /v4/ats/web.php
    // on paycomonline.net contributed "v4", "ats" and "webphp" as employer
    // names and accused a correct Union Home Mortgage URL (live 2026-08-14).
    if (/^v\d+$/.test(raw)) return; // API/app version marker
    if (/\.(php|aspx?|jsp|html?|do|cgi)$/.test(raw)) return; // a script, not a name
    const clean = raw.replace(/[^a-z0-9]/g, "");
    if (clean.length < 2) return;
    if (/^\d+$/.test(clean)) return; // job/req ids are never employer names
    if (/^\d{3,}/.test(clean)) return; // 6123484careers — tenant/file ids, not names
    if (GENERIC_URL_WORDS.has(clean)) return;
    // secure7 / jobs2 / www3 — a generic word plus a shard number is still
    // the board, not an employer (live: TRG vs "secure7" on saashr.com).
    const withoutShard = clean.replace(/\d+$/, "");
    if (withoutShard !== clean && GENERIC_URL_WORDS.has(withoutShard)) return;
    if (out.some((c) => c.value === clean)) return;
    const accuser =
      source === "ats_slug" ||
      isAccuserShape(raw, source === "tenant" ? 5 : 4);
    out.push({ value: clean, source, accuser });
  };

  const slug = extractOrgSlug(url);
  if (slug) push(slug, "ats_slug");

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return out;
  }
  const host = parsed.hostname.toLowerCase();
  const onMultiEmployerHost =
    MULTI_EMPLOYER_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ||
    isVendorDomain(host);

  // The employer's own domain is strong evidence — careers.ibm.com is IBM.
  // A multi-employer board's hostname is not: it names the board.
  if (!onMultiEmployerHost) {
    for (const label of hostNameLabels(host)) push(label, "host");
  } else {
    // Tenant subdomain on a vendor/board host: everything left of the
    // registrable domain. Hyphenated tenants split into words AND keep the
    // joined form (bear-robotics → bear, robotics, bearrobotics).
    const labels = hostNameLabels(host);
    for (const label of labels.slice(0, -1)) {
      const words = label.split(/[-_]+/).filter(Boolean);
      for (const w of words) push(w, "tenant");
      if (words.length > 1) push(words.join(""), "tenant");
    }
  }

  // Path segments: the only place a board names the employer, and a useful
  // second opinion on a corporate host.
  for (const segment of parsed.pathname.split("/").filter(Boolean).slice(0, 3)) {
    push(segment, "path");
  }
  return out;
}

export type CongruenceVerdict = {
  verdict: "match" | "mismatch" | "unknown";
  slug: string | null;
  detail: string;
};

/**
 * Manual enqueue writes this sentinel when the operator did not supply a
 * company name. Comparing it to an ATS slug always "mismatches" and is
 * meaningless — Datadog Greenhouse vs "Unknown company (manual enqueue)".
 */
const PLACEHOLDER_COMPANY_RE = /^unknown company(?:\s*\(.*\))?$/i;

function isPlaceholderCompany(company: string): boolean {
  return PLACEHOLDER_COMPANY_RE.test(company.trim());
}

/**
 * The ATS board slug the row was discovered from (`versions_json.board_ref`,
 * e.g. "lever:esrtreit" → "esrtreit"), lower-cased, or null when the row did
 * not come from the boards registry.
 */
export function boardRefSlugOf(versionsJson: string | null | undefined): string | null {
  if (!versionsJson) return null;
  try {
    const v = JSON.parse(versionsJson) as { board_ref?: unknown };
    if (typeof v.board_ref !== "string") return null;
    const slug = v.board_ref.split(":").slice(1).join(":").trim().toLowerCase();
    return slug || null;
  } catch {
    return null;
  }
}

/**
 * A board-discovered application's URL legitimately belongs to the board it
 * was read from, even when the registry's display name shares no token with
 * the slug ("Empire State Realty Trust" on lever:esrtreit): the board registry
 * is the identity there, not the name-vs-slug heuristic. Only a verdict whose
 * slug IS that board slug is waved through; any other mismatch still refuses.
 */
export function congruenceAllowedByBoardRef(
  versionsJson: string | null | undefined,
  verdict: CongruenceVerdict,
): boolean {
  if (verdict.verdict !== "mismatch" || !verdict.slug) return false;
  const board = boardRefSlugOf(versionsJson);
  return board !== null && board === verdict.slug.toLowerCase();
}

/**
 * Does this URL plausibly belong to this company? "unknown" means the URL
 * carries no decodable org identity (unsupported host) — the caller must
 * treat that as "human decides", never as a pass.
 */
export function checkUrlCongruence(
  company: string,
  url: string,
): CongruenceVerdict {
  const candidates = extractOrgCandidates(url);
  const atsSlug = candidates.find((c) => c.source === "ats_slug")?.value ?? null;
  if (isPlaceholderCompany(company)) {
    return {
      verdict: "unknown",
      slug: atsSlug ?? candidates[0]?.value ?? null,
      detail: "company name is a placeholder — identity not checkable",
    };
  }
  if (candidates.length === 0) {
    return {
      verdict: "unknown",
      slug: null,
      detail: "no employer name decodable from URL (host and path are generic)",
    };
  }
  const id = companyIdentity(company);
  if (id.tokens.length === 0 && id.aliases.length === 0) {
    return {
      verdict: "unknown",
      slug: atsSlug ?? candidates[0]!.value,
      detail: "company name yields no comparable tokens",
    };
  }

  for (const candidate of candidates) {
    const hit = slugMatchesCompany(candidate.value, id);
    if (hit) {
      return {
        verdict: "match",
        slug: candidate.value,
        detail:
          candidate.source === "ats_slug"
            ? hit
            : `${hit} (from URL ${candidate.source})`,
      };
    }
  }

  // Nothing matched. An ATS slug is authoritative — the vendor puts the
  // employer there and nowhere else — so a miss is a real mismatch. Off a
  // known ATS, only a SPECIFIC candidate (>=4 chars) is confident enough
  // to park on: short hostname labels are too noisy to accuse with.
  const specific = candidates.find((c) => c.accuser && c.value.length >= 4);
  if (atsSlug) {
    return {
      verdict: "mismatch",
      slug: atsSlug,
      detail: `slug "${atsSlug}" shares nothing with company "${company}"`,
    };
  }
  if (specific) {
    return {
      verdict: "mismatch",
      slug: specific.value,
      detail: `URL names "${specific.value}" (${specific.source}), which shares nothing with company "${company}"`,
    };
  }
  return {
    verdict: "unknown",
    slug: candidates[0]!.value,
    detail: `URL carries no employer name specific enough to verify against "${company}"`,
  };
}

/**
 * #280: companies whose ATS TENANT is registered under a different trade name.
 *
 * This is a SAFETY gate — it exists to stop us filling the wrong company's
 * form — so it widens only by exact, individually documented pairs, never by a
 * fuzzy rule, and the tenant slug must match EXACTLY (so "msd" hits while
 * "msdholdings" does not).
 *
 * merck → msd: Merck & Co. trades as MSD outside the United States and its
 * Workday tenant is `msd.wd5.myworkdayjobs.com`. Live 2026-09-12: app
 * 07fa81a1 reached that tenant's wizard and filled 11 fields (the page-identity
 * override rescued it), while app 77b667ce on the SAME host was refused —
 * `fill refused: stored URL is for "msd", not Merck (page does not name the
 * company either)` — because that posting's page never prints the company name.
 * The tenant is right; only our name comparison was wrong.
 */
const TENANT_TRADE_NAMES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["merck", new Set(["msd"])],
]);

/**
 * The same kind of pair, keyed on the company's WHOLE name instead of one
 * word of it. A multi-word company cannot use the map above: keyed on
 * "hudson", the pair would also admit every other company with that word in
 * its name. Here the key is every comparable word of the name, joined, and
 * must equal it exactly; the tenant must equal the slug exactly.
 *
 * hudsonrivertrading → wehrtyou: Hudson River Trading's Greenhouse board is
 * `job-boards.greenhouse.io/wehrtyou` ("we HRT you"). Live 2026-09-28, app
 * 4396ec8d: the form was filled to READY_TO_SUBMIT on that board — the
 * operator's own link for this posting — and the submit was refused,
 * `stored employer URL belongs to "wehrtyou", not Hudson River Trading`.
 * The initials "hrt" sit inside the slug, but no rule matches initials in
 * the middle of a slug, and none should.
 */
const TENANT_NAMES_BY_FULL_NAME: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["hudsonrivertrading", new Set(["wehrtyou"])],
]);

/** Shared token/initials/joined comparison; returns the reason on a hit. */
function slugMatchesCompany(
  slugCompact: string,
  id: CompanyIdentity,
): string | null {
  for (const token of [...id.tokens, ...id.aliases]) {
    if (TENANT_TRADE_NAMES.get(token)?.has(slugCompact)) {
      return `trade name "${token}" is registered as tenant "${slugCompact}" (#280)`;
    }
  }
  if (TENANT_NAMES_BY_FULL_NAME.get(id.joined)?.has(slugCompact)) {
    return `company "${id.joined}" is registered as tenant "${slugCompact}" (#280)`;
  }
  // Live 2026-09-14 (app 2ac2e197): "RS&H" splits into "rs" + "h", so no
  // token, initials or joined rule can see the tenant "rsandh" — a correct URL
  // was refused. The whole name with "&" spelled out (or dropped) equal to the
  // slug is the firm naming itself. Exact equality only: this is a safety gate.
  const spelledHit = id.ampersandSpellings?.find((s) => s === slugCompact);
  if (spelledHit) {
    return `name with "&" spelled out = slug "${slugCompact}"`;
  }
  for (const token of [...id.tokens, ...id.aliases]) {
    if (token.length >= 3 && (slugCompact.includes(token) || token.includes(slugCompact))) {
      return `token "${token}" ~ slug "${slugCompact}"`;
    }
    // Short brand names ("co", "x") only match the slug exactly.
    if (token.length === 2 && token === slugCompact) {
      return `token "${token}" = slug`;
    }
  }
  if (id.initials.length >= 2 && slugCompact === id.initials) {
    return `initials "${id.initials}" = slug "${slugCompact}"`;
  }
  // btcpa.rec.pro.ukg.net for "Barbacane, Thornton & Company" (live
  // 2026-08-30): initials plus a profession suffix. Three-letter initials
  // as a PREFIX of a short slug is still the firm naming itself.
  if (
    id.initials.length >= 3 &&
    slugCompact.length <= id.initials.length + 3 &&
    slugCompact.startsWith(id.initials)
  ) {
    return `initials "${id.initials}" prefix slug "${slugCompact}"`;
  }
  if (
    id.joined.length >= 4 &&
    slugCompact.length >= 4 &&
    (slugCompact.includes(id.joined) || id.joined.includes(slugCompact))
  ) {
    return `joined name ~ slug "${slugCompact}"`;
  }
  // #91 (live 2026-08-31): the job card says "WD", the tenant is
  // "westerndigital" — a 2-3 letter brand ABBREVIATION whose letters
  // open the slug's words. Match evidence only (never an accuser), and
  // only against a long slug so tiny slugs stay exact-match-only.
  for (const token of [...id.tokens, ...id.aliases]) {
    if (
      token.length >= 2 &&
      token.length <= 3 &&
      slugCompact.length >= 8 &&
      slugCompact.startsWith(token[0]!) &&
      ((): boolean => {
        let pos = 1;
        for (const ch of token.slice(1)) {
          const idx = slugCompact.indexOf(ch, pos);
          if (idx < 0) return false;
          pos = idx + 1;
        }
        return true;
      })()
    ) {
      return `abbreviation "${token}" opens slug "${slugCompact}"`;
    }
  }
  return null;
}

/** Company + role for an application, straight off the job row. */
export function getJobIdentity(
  db: Db,
  applicationId: string,
): { company: string; role: string; location: string | null } | null {
  const row = db
    .prepare(
      `SELECT j.company, j.role, j.location FROM jobs j
       JOIN applications a ON a.job_id = j.id WHERE a.id = ?`,
    )
    .get(applicationId) as { company: string; role: string; location: string | null } | undefined;
  return row ?? null;
}

/**
 * Other live applications already holding this employer URL. A posting
 * should never have two applications marching toward submit — a hit here
 * means either the agent returned a stale/wrong tab, or JobRight listed
 * the same posting under multiple job cards. Either way: park, don't fill.
 */
/**
 * States that no longer compete for a posting. A dead sibling holding the
 * same URL is history, not a conflict — live 2026-08-14: an IBM app was
 * parked duplicate_url because its only "holders" were one FAILED_FINAL
 * and one UNSUPPORTED_ATS twin from earlier JobRight re-listings, so the
 * one application that could still proceed was the one that got blocked.
 * SUBMITTED/COMPLETED are deliberately NOT here: a posting that was
 * actually applied to must keep blocking re-submission.
 */
const NON_COMPETING_STATES = new Set([
  "FAILED_FINAL",
  "FILTERED_OUT",
  "UNSUPPORTED_ATS",
]);

/**
 * Params that never carry job identity — tracking and session noise. The
 * rest of the query STAYS: on Brassring/iCIMS/Taleo-class hosts the job id
 * lives in the query (`?jobid=907868`), and stripping the whole query
 * collapsed every posting on the vendor host into one "URL" (night25
 * issue #171: three different MicroVention roles read as duplicates).
 */
const DEDUPE_NOISE_PARAMS =
  /^(utm_.*|gclid|fbclid|msclkid|ref|referer|source|src|trk|trackingid|refid|session|sessionid|sid|token|state|nonce|locale|lang|hl)$/i;

/** Canonical form of an employer URL for duplicate detection: no fragment,
 * no tracking/session params, remaining params sorted, no trailing slash. */
export function normalizeEmployerUrlForDedupe(url: string): string {
  try {
    const u = new URL(url);
    // Greenhouse serves ONE posting as boards.greenhouse.io/<board>/jobs/<id>,
    // job-boards.greenhouse.io/<board>/jobs/<id>, and the embed form
    // /embed/job_app?for=<board>&token=<id>. Live 2026-09-08: a board-API
    // sweep re-enqueued a posting already COMPLETED via JobRight because the
    // two rows held different hosts. One posting, one identity — and the
    // embed's `token` IS the job id, so canonicalize before the noise strip
    // (which drops `token`) can erase it.
    if (/^(job-boards|boards)\.greenhouse\.io$/i.test(u.hostname)) {
      u.hostname = "boards.greenhouse.io";
      if (/^\/embed\/job_app\/?$/i.test(u.pathname)) {
        const board = u.searchParams.get("for");
        const token = u.searchParams.get("token");
        if (board && token && /^\d+$/.test(token)) {
          u.pathname = `/${board}/jobs/${token}`;
          u.search = "";
        }
      }
    }
    const keep: Array<[string, string]> = [];
    for (const [k, v] of u.searchParams) {
      if (!DEDUPE_NOISE_PARAMS.test(k)) keep.push([k, v]);
    }
    keep.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const query =
      keep.length > 0
        ? "?" + keep.map(([k, v]) => `${k}=${v}`).join("&")
        : "";
    return (u.origin + u.pathname).replace(/\/+$/, "") + query;
  } catch {
    return url.replace(/#.*$/, "").replace(/\/+$/, "");
  }
}

export function findApplicationsWithEmployerUrl(
  db: Db,
  url: string,
  excludeApplicationId: string,
): Array<{ application_id: string; state: string; company: string; role: string }> {
  const detected = detectAtsFromUrl(url);
  const normalized = detected.ats !== null ? detected.normalizedUrl : url;
  const stripped = normalizeEmployerUrlForDedupe(normalized);
  const rows = db
    .prepare(
      `SELECT a.id AS application_id, a.state, j.company, j.role,
              json_extract(j.raw_json, '$.employer_application_url') AS employer_url
       FROM applications a JOIN jobs j ON a.job_id = j.id
       WHERE a.id != ? AND json_extract(j.raw_json, '$.employer_application_url') IS NOT NULL`,
    )
    .all(excludeApplicationId) as Array<{
    application_id: string;
    state: string;
    company: string;
    role: string;
    employer_url: string;
  }>;
  return rows
    .filter((r) => {
      if (NON_COMPETING_STATES.has(r.state)) return false;
      const other = normalizeEmployerUrlForDedupe(r.employer_url);
      return other === stripped;
    })
    .map(({ application_id, state, company, role }) => ({
      application_id,
      state,
      company,
      role,
    }));
}
