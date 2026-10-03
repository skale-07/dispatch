/**
 * Every number the waitlist page shows, in one place, each beside where
 * it comes from. The page may not show a figure that is not here
 * (tests/unit/public-waitlist.test.ts), and nothing here is about
 * Dispatch's own users: no counts of people on the list, no dates.
 *
 * Two kinds of source:
 *   - a published one, named in `source` and printed at the foot of the page;
 *   - OPERATOR_SUPPLIED: a figure the operator gave (2026-10-03) for which
 *     no published source was found when the page was written. It is shown,
 *     and it is not attributed to anyone it did not come from. Replace the
 *     marker with the citation when there is one.
 */

export const OPERATOR_SUPPLIED = "operator-supplied" as const;

export type Fact = {
  /** The figure as shown, large. */
  value: string;
  /** What the figure is, as a short phrase that follows it. */
  label: string;
  /** One sentence of context. */
  detail: string;
  source: string | typeof OPERATOR_SUPPLIED;
};

/** Hours the average search takes, and what that is in working time. */
export const HOURS_APPLYING = 135;
export const HOURS_APPLYING_BUSINESS = 175;
const FULL_TIME_WEEK = 40;
const SEMESTER_WEEKS = 15;

/** 135 hours in 40-hour weeks, rounded down to a whole week: "more than three". */
export const WEEKS_OF_WORK = Math.floor(HOURS_APPLYING / FULL_TIME_WEEK);
/** 135 of the 600 working hours in a 15-week semester, as a whole percentage. */
export const SHARE_OF_SEMESTER = Math.round((HOURS_APPLYING / (FULL_TIME_WEEK * SEMESTER_WEEKS)) * 100);

export const FACTS = {
  hours: {
    value: String(HOURS_APPLYING),
    label: "hours applying",
    detail: "What the average U.S. college student puts into internship and job applications. Interview prep not included.",
    source: OPERATOR_SUPPLIED,
  },
  business: {
    value: `${HOURS_APPLYING_BUSINESS}+`,
    label: "hours in some majors",
    detail: "Business students, among others, pass this mark.",
    source: OPERATOR_SUPPLIED,
  },
  perPosting: {
    value: "109",
    label: "applications per internship",
    detail: "What the average internship posting on Handshake now draws. Two years earlier it was 43.",
    source: "Handshake, Internships Index 2025",
  },
  interview: {
    value: "2×",
    label: "the odds of an interview",
    detail: "A referred candidate is twice as likely to be interviewed as one who applied cold.",
    source:
      "Brown, Setren and Topa, “Do Informal Referrals Lead to Better Matches?”, Journal of Labor Economics, 2016 (first issued by the Federal Reserve Bank of New York)",
  },
  hired: {
    value: "1 in 16",
    label: "referred candidates hired",
    detail: "Against 1 in 152 of those who applied through the posting.",
    source: "Lever, hiring data from about 1,000 employers, reported by SHRM, 2016",
  },
} as const satisfies Record<string, Fact>;

/** The published sources, once each, for the foot of the page. */
export const SOURCES: readonly string[] = [
  ...new Set(
    Object.values(FACTS)
      .map((f) => f.source as string)
      .filter((s) => s !== OPERATOR_SUPPLIED),
  ),
];
