import { describe, expect, it } from "vitest";
import {
  isMaintenancePage,
  oneclickContinuationConvicted,
  returnUrlContinuationConvicted,
  samePostingPath,
} from "../../src/ats/shared/preMutationGate.js";

// VM lanes 2026-11-14/15 (bah.wd1, philips.wd3): a Workday maintenance
// window landed ten rows on the vendor's maintenance page, refused as
// UNTRUSTED_FINAL_HOST (final) instead of "later".
describe("a maintenance page is a retry, never an untrusted host (UNIT_CONFIRMED)", () => {
  it("recognises the vendor page, an employer's maintenance route and a maintenance title", () => {
    expect(isMaintenancePage("https://static.community.workday.com/maintenance-page.html", "")).toBe(true);
    expect(isMaintenancePage("https://www.careers.philips.com/global/en/maintenance-workday", "Careers")).toBe(true);
    expect(isMaintenancePage("https://acme.wd5.myworkdayjobs.com/en-US/careers", "Scheduled Maintenance")).toBe(true);
  });
  it("a posting or apply page is not one", () => {
    expect(isMaintenancePage("https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Austin/Intern_R1/apply", "Intern")).toBe(false);
    expect(isMaintenancePage("https://boards.greenhouse.io/acme/jobs/1", "Maintenance Engineer Intern")).toBe(false);
    expect(isMaintenancePage("not a url", "Scheduled Maintenance")).toBe(false);
  });
});

/**
 * Night19 #51 (2026-08-30, Philips careers): the site canonicalised the
 * slug's letter case on load and the redirect guard called it a different
 * posting (POSTING_MISMATCH) although the job id and every word matched.
 */
describe("samePostingPath (UNIT_CONFIRMED)", () => {
  it("a vendor canonicalising the id segment under the same long slug is the same posting (SuccessFactors, live Daiichi Sankyo 2026-11-06)", () => {
    expect(
      samePostingPath(
        "/job/Basking-Ridge-Data-Scientist-and-AI-Developer-Intern-NJ-07920/2532-en_US",
        "/job/Basking-Ridge-Data-Scientist-and-AI-Developer-Intern-NJ-07920/61333344",
      ),
    ).toBe(true);
    // A short slug carries no identity: different ids under it are different postings.
    expect(samePostingPath("/job/intern/2532-en_US", "/job/intern/61333344")).toBe(false);
    // A different slug under the same shape is a different posting.
    expect(
      samePostingPath(
        "/job/Basking-Ridge-Data-Scientist-and-AI-Developer-Intern-NJ-07920/2532-en_US",
        "/job/Basking-Ridge-Software-Engineer-Intern-NJ-07920/61333344",
      ),
    ).toBe(false);
    // A non-id tail (a different sub-page) is not canonicalisation.
    expect(
      samePostingPath(
        "/job/Basking-Ridge-Data-Scientist-and-AI-Developer-Intern-NJ-07920/similar-jobs",
        "/job/Basking-Ridge-Data-Scientist-and-AI-Developer-Intern-NJ-07920/61333344",
      ),
    ).toBe(false);
  });
  it("case-only, encoding-only and trailing-slash differences are the same posting", () => {
    expect(
      samePostingPath(
        "/na/en/job/PHILUS590567ENNA/Graduate-Level-Co-op-Data-Scientist-Plymouth-MN-January-2027",
        "/na/en/job/PHILUS590567ENNA/graduate-level-co-op-data-scientist-plymouth-mn-january-2027",
      ),
    ).toBe(true);
    expect(samePostingPath("/jobs/27486/software-engineering-intern%2c-connected-systems/job", "/jobs/27486/software-engineering-intern,-connected-systems/job/")).toBe(true);
  });

  it("the same job id under a different career-site segment is the same posting (Oracle HCM, live 2026-11-06); a different id or two differing segments is not", () => {
    expect(samePostingPath("/hcmUI/CandidateExperience/en/sites/intern/job/2257", "/hcmUI/CandidateExperience/en/sites/pro/job/2257")).toBe(true);
    expect(samePostingPath("/hcmUI/CandidateExperience/en/sites/intern/job/2258", "/hcmUI/CandidateExperience/en/sites/pro/job/2257")).toBe(false);
    expect(samePostingPath("/hcmUI/CandidateExperience/fr/sites/intern/job/2257", "/hcmUI/CandidateExperience/en/sites/pro/job/2257")).toBe(false);
    expect(samePostingPath("/sites/intern/posting/2257", "/sites/pro/job/2257")).toBe(false);
  });

  it("a different job id or a different slug is still a mismatch", () => {
    expect(samePostingPath("/na/en/job/PHILUS590568ENNA/graduate-level-co-op", "/na/en/job/PHILUS590567ENNA/graduate-level-co-op")).toBe(false);
    expect(samePostingPath("/jobs/1/senior-engineer", "/jobs/1/intern")).toBe(false);
    expect(samePostingPath("/careers", "/careers/jobs/1")).toBe(false);
  });
});

describe("#81 workday apply-flow presentation differences", () => {
  it("locale prefix, encoded comma, and /apply suffix are the same posting; different requisition ids still mismatch", async () => {
    const { samePostingPath } = await import("../../src/ats/shared/preMutationGate.js");
    expect(
      samePostingPath(
        "/en-US/strykercareers/job/Portage%2C-Michigan/Summer-2027-Internship---Data-Analytics---Michigan_R572601/apply",
        "/strykercareers/job/Portage-Michigan/Summer-2027-Internship---Data-Analytics---Michigan_R572601",
      ),
    ).toBe(true);
    expect(
      samePostingPath(
        "/en-US/strykercareers/job/Portage-Michigan/Other-Role_R999999/apply",
        "/strykercareers/job/Portage-Michigan/Summer-2027-Internship---Data-Analytics---Michigan_R572601",
      ),
    ).toBe(false);
    expect(
      samePostingPath(
        "/en-US/board/job/City/Role_R1/apply/applyManually",
        "/board/job/City/Role_R1",
      ),
    ).toBe(true);
  });
});

describe("#113 slug punctuation (Mastercard O'Fallon)", () => {
  it("apostrophes/commas in the rendered slug are presentation, not identity", async () => {
    const { samePostingPath } = await import("../../src/ats/shared/preMutationGate.js");
    expect(
      samePostingPath(
        "/en-US/campus/job/O'Fallon%2C-Missouri/Data-Scientist-Intern--Summer-2027---St-Louis--MO--US_R-284879/apply/applyManually",
        "/campus/job/OFallon-Missouri/Data-Scientist-Intern--Summer-2027---St-Louis--MO--US_R-284879",
      ),
    ).toBe(true);
    // A different requisition still mismatches.
    expect(
      samePostingPath(
        "/en-US/campus/job/O'Fallon%2C-Missouri/Data-Scientist-Intern--Summer-2027---St-Louis--MO--US_R-999999/apply/applyManually",
        "/campus/job/OFallon-Missouri/Data-Scientist-Intern--Summer-2027---St-Louis--MO--US_R-284879",
      ),
    ).toBe(false);
  });
});

describe("#90b underscore locales (Avature en_US)", () => {
  it("an en_US prefix is presentation; a different jobId path still mismatches", async () => {
    const { samePostingPath } = await import("../../src/ats/shared/preMutationGate.js");
    expect(samePostingPath("/en_US/careers/JobDetail", "/careers/JobDetail")).toBe(true);
    expect(samePostingPath("/en_US/careers/OtherPage", "/careers/JobDetail")).toBe(false);
  });
});

describe("#129 truncated stored slug (UNIT_CONFIRMED)", () => {
  it("a strict prefix ≥30 chars is the same posting; short prefixes and different ids are not", () => {
    expect(
      samePostingPath(
        "/p/b8d4995f6d23-software-engineering-intern-developer-productivity/apply",
        "/p/b8d4995f6d23-software-engineering-intern-developer-productivit",
      ),
    ).toBe(true);
    expect(
      samePostingPath(
        "/p/OTHERID99999-software-engineering-intern-developer-productivity",
        "/p/b8d4995f6d23-software-engineering-intern-developer-productivit",
      ),
    ).toBe(false);
    expect(samePostingPath("/jobs/123/senior", "/jobs/123/senior-engineer")).toBe(false);
  });
});

describe("#131 numeric job-id segment convicts identity (UNIT_CONFIRMED)", () => {
  it("same own-segment id ≥5 digits matches through locale prefixes and slug drift", () => {
    expect(
      samePostingPath(
        "/en/jobs/10412530/software-development-engineer-intern-aws-data-services-fall-2026-us",
        "/jobs/10412530/software-development-engineer-intern-aws-data-services--fall--us",
      ),
    ).toBe(true);
    expect(
      samePostingPath(
        "/en/jobs/10412531/software-development-engineer-intern",
        "/jobs/10412530/software-development-engineer-intern",
      ),
    ).toBe(false);
    // short numbers (years) never convict
    expect(samePostingPath("/careers/2026/one", "/careers/2026/two")).toBe(false);
  });
});

describe("#120 SmartRecruiters oneclick continuation (UNIT_CONFIRMED)", () => {
  const FINAL =
    "/oneclick-ui/company/BoschGroup/publication/446c4bba-6632-46e1-ab8f-1dfa2b037d1b";
  const EXPECTED =
    "/BoschGroup/744000146546699-calibration-process-data-science-intern-8-months-40-hours-per-week-";

  it("convicts with same company + oneclick shape + requisition id in the page", () => {
    expect(
      oneclickContinuationConvicted(
        FINAL,
        EXPECTED,
        "<h1>Calibration Process Data Science Intern</h1> ref 744000146546699",
      ),
    ).toBe(true);
  });

  it("refuses without the requisition id in the page", () => {
    expect(
      oneclickContinuationConvicted(FINAL, EXPECTED, "<h1>Some other job</h1>"),
    ).toBe(false);
  });

  it("refuses a different company segment", () => {
    expect(
      oneclickContinuationConvicted(
        "/oneclick-ui/company/OtherCo/publication/446c4bba-6632-46e1-ab8f-1dfa2b037d1b",
        EXPECTED,
        "744000146546699",
      ),
    ).toBe(false);
  });

  it("refuses when the expected slug carries no requisition id, and non-oneclick paths", () => {
    expect(
      oneclickContinuationConvicted(
        FINAL,
        "/BoschGroup/some-job-without-req-id",
        "744000146546699",
      ),
    ).toBe(false);
    expect(
      oneclickContinuationConvicted(
        "/BoschGroup/other-posting-path",
        EXPECTED,
        "744000146546699",
      ),
    ).toBe(false);
  });
});

/**
 * #140 (live UKG Pro 2026-09-01, Bennett Thrasher 4e47f9ae): the apply
 * flow's registration step rides the posting along in the QUERY
 * (AuthCode/Register?state=returnUrl%3D%2F…OpportunityApply%3F
 * opportunityId%3D<uuid>) — the path gate refused a page the fill had
 * just LIVE_MUTATION_CONFIRMED.
 */
describe("returnUrlContinuationConvicted (UNIT_CONFIRMED)", () => {
  const EXPECTED_UKG =
    "https://btcpa.rec.pro.ukg.net/BEN1022BTLL/JobBoard/702a70c1-c1f7-4971-8626-bb99571a35a2/OpportunityDetail?opportunityId=4d519358-fb57-46be-8018-838c26e1bf4a";
  const FINAL_UKG =
    "https://gusea1p01.rec.pro.ukg.net/BEN1022BTLL/AuthCode/Register?state=returnUrl%3D%2FBEN1022BTLL%2FJobBoard%2F702a70c1-c1f7-4971-8626-bb99571a35a2%2FOpportunityApply%3FopportunityId%3D4d519358-fb57-46be-8018-838c26e1bf4a%7Cta%3DBEN1022BTLL";

  it("convicts when every expected uuid rides the encoded final query", () => {
    expect(returnUrlContinuationConvicted(FINAL_UKG, EXPECTED_UKG)).toBe(true);
  });

  it("refuses when the final URL carries a DIFFERENT opportunity id", () => {
    const otherOpp = FINAL_UKG.replace(
      "4d519358-fb57-46be-8018-838c26e1bf4a",
      "99999999-aaaa-bbbb-cccc-000000000000",
    );
    expect(returnUrlContinuationConvicted(otherOpp, EXPECTED_UKG)).toBe(false);
  });

  it("refuses when the expected URL has no identifiers to convict with", () => {
    expect(
      returnUrlContinuationConvicted(
        FINAL_UKG,
        "https://example.com/careers/some-job",
      ),
    ).toBe(false);
  });

  it("numeric ids convict too, and partial matches do not", () => {
    expect(
      returnUrlContinuationConvicted(
        "https://x.example/auth?return=%2Fjobs%2F10412530%2Fapply",
        "https://x.example/jobs/10412530/swe-intern",
      ),
    ).toBe(true);
    expect(
      returnUrlContinuationConvicted(
        "https://x.example/auth?return=%2Fjobs%2F999%2Fapply",
        "https://x.example/jobs/10412530/swe-intern",
      ),
    ).toBe(false);
  });
});
