/**
 * claude → jev → refined context → claude, for page navigation.
 *
 * The navigation supervisor shows the language model everything it found
 * on a page: up to six frames of text and up to 160 controls, about 8,000
 * input tokens a step, barely cached because every page is different.
 * Jev reads that whole snapshot cheaply and answers three typed
 * questions — which control most likely leads to the application form,
 * which frame holds the application content, and whether the form is
 * already on screen — and the language model is then shown only the
 * controls Jev ranked highest (plus every apply- or sign-in-shaped
 * control, always) and the chosen frame's text in full, the others cut
 * short. The language model still makes the decision, from the same kind
 * of information as before, just less of it.
 *
 * Two modes, chosen by JEV_NAVIGATION_MODE:
 *   shadow  Jev is asked, nothing shown to the model changes, and each
 *           step records where the model's eventual choice sat in Jev's
 *           ranking. This is how the refinement is measured before it is
 *           trusted.
 *   refine  the model sees the refined observation.
 *
 * Pure functions here (buildable and checkable without any network); the
 * one async entry point takes the client and falls back to the original
 * observation on any failure, saying why.
 */
import { supervisorSelectorsV1 as selectors } from "../navigation/supervisorSelectors.js";
import type { JevAnswer, JevClient, JevQuestion } from "./client.js";

export type RefinableControl = {
  id: string;
  frame: string;
  text: string;
  href: string | null;
  tag: string;
  type: string | null;
  allowed?: boolean;
};

export type RefinableFrame = { id: string; url: string; text: string; page_class: string };

export type RefinableObservation = {
  url: string;
  classification: { page_class: string } & Record<string, unknown>;
  frames: RefinableFrame[];
  controls: RefinableControl[];
};

export type JevRanking = Array<{ id: string; p: number }>;

export type NavigationRefinement = {
  /** What the language model is shown. In shadow mode, the original. */
  observation: RefinableObservation;
  /** What Jev said, for the step record and for measuring. Absent when Jev was not asked or did not answer. */
  jev?: {
    ranking: JevRanking;
    main_frame: string | null;
    form_here_p: number | null;
    kept: string[];
    dropped: number;
    ms: number;
  };
  note: string;
};

export const NAVIGATION_MODES = ["off", "shadow", "refine"] as const;
export type NavigationMode = (typeof NAVIGATION_MODES)[number];

/** Jev's Choice takes at most 255 options; the supervisor caps controls at 160 anyway. */
export const MAX_CHOICE_OPTIONS = 255;
export const DEFAULT_KEEP_CONTROLS = 12;
const STATE_FRAME_TEXT_CHARS = 1500;
const REFINED_MAIN_FRAME_CHARS = 2500;
const REFINED_OTHER_FRAME_CHARS = 300;
const OPTION_CHARS = 120;

const isPrimary = (c: Pick<RefinableControl, "text">): boolean => selectors.apply.test(c.text) || selectors.authSubmit.test(c.text);

function describeControl(c: RefinableControl): string {
  const bits = [c.text || "(no text)", `<${c.tag}${c.type ? ` ${c.type}` : ""}>`];
  if (c.href) bits.push(c.href);
  return bits.join(" · ").slice(0, OPTION_CHARS);
}

/** The state Jev reads and the questions it answers, built from the page as the supervisor saw it. */
export function buildNavigationQuestions(obs: RefinableObservation): { state: Record<string, unknown>; questions: Record<string, JevQuestion> } {
  const controls = obs.controls.slice(0, MAX_CHOICE_OPTIONS);
  const state = {
    url: obs.url,
    page_class: obs.classification.page_class,
    frames: obs.frames.map((f) => ({ id: f.id, url: f.url, page_class: f.page_class, text: f.text.slice(0, STATE_FRAME_TEXT_CHARS) })),
    controls: controls.map((c) => ({ id: c.id, text: c.text, href: c.href, tag: c.tag, type: c.type })),
  };
  const questions: Record<string, JevQuestion> = {};
  if (controls.length > 0) {
    questions["next_control"] = {
      type: "choice",
      instructions:
        "Which control most likely leads to this employer's own application form, or to the next step toward it: Apply, Apply now, Start application, Continue, the job's own apply link? Not site navigation, cookie banners, share buttons, searches, or links to other jobs.",
      criteria: Object.fromEntries(controls.map((c) => [c.id, describeControl(c)])),
    };
  }
  if (obs.frames.length > 1) {
    questions["main_frame"] = {
      type: "choice",
      instructions: "Which frame holds the job posting or application content itself, rather than page furniture?",
      criteria: Object.fromEntries(obs.frames.map((f) => [f.id, `${f.page_class} · ${f.url}`.slice(0, OPTION_CHARS)])),
    };
  }
  questions["form_here"] = {
    type: "noul",
    instructions: "Does this page already show the application form itself: fields asking for the applicant's own name, email, phone or resume?",
    criteria: { true: "the application form is on this page", false: "no application form on this page yet" },
  };
  return { state, questions };
}

/** Jev's probabilities over controls, highest first, only for ids the page actually has. */
export function rankingFrom(answer: JevAnswer | undefined, controls: readonly RefinableControl[]): JevRanking {
  if (!answer || answer.type !== "choice") return [];
  const ids = new Set(controls.map((c) => c.id));
  const probs = Object.entries(answer.probabilities ?? {}).filter(([id, p]) => ids.has(id) && Number.isFinite(p));
  if (probs.length === 0 && answer.choice && ids.has(answer.choice)) return [{ id: answer.choice, p: answer.confidence ?? 1 }];
  return probs.map(([id, p]) => ({ id, p })).sort((a, b) => b.p - a.p || a.id.localeCompare(b.id));
}

/**
 * The observation the model is shown: Jev's top controls plus every
 * apply- or sign-in-shaped one, in the page's own order; the chosen
 * frame's text in full, the others cut short.
 */
export function applyRefinement(
  obs: RefinableObservation,
  answers: Record<string, JevAnswer>,
  options: { keepControls?: number; ms?: number } = {},
): NavigationRefinement {
  const keep = Math.max(1, options.keepControls ?? DEFAULT_KEEP_CONTROLS);
  const ranking = rankingFrom(answers["next_control"], obs.controls);
  const kept = new Set<string>(ranking.slice(0, keep).map((r) => r.id));
  for (const c of obs.controls) if (isPrimary(c)) kept.add(c.id);
  // No ranking at all (Jev did not answer that question): show everything, as before.
  const controls = ranking.length === 0 ? obs.controls : obs.controls.filter((c) => kept.has(c.id));
  const mainAnswer = answers["main_frame"];
  const mainFrame = mainAnswer?.type === "choice" && mainAnswer.choice && obs.frames.some((f) => f.id === mainAnswer.choice) ? mainAnswer.choice : obs.frames[0]?.id ?? null;
  const frames = obs.frames.map((f) => ({ ...f, text: f.text.slice(0, f.id === mainFrame ? REFINED_MAIN_FRAME_CHARS : REFINED_OTHER_FRAME_CHARS) }));
  const formAnswer = answers["form_here"];
  const formHere = formAnswer?.type === "noul" && typeof formAnswer.noul === "number" ? formAnswer.noul : null;
  return {
    observation: { ...obs, frames, controls },
    jev: {
      ranking: ranking.slice(0, 5),
      main_frame: mainFrame,
      form_here_p: formHere,
      kept: controls.map((c) => c.id),
      dropped: obs.controls.length - controls.length,
      ms: options.ms ?? 0,
    },
    note: ranking.length === 0 ? "jev gave no ranking; the model sees the whole page" : `jev kept ${controls.length} of ${obs.controls.length} controls`,
  };
}

/** Where the model's eventual choice sat in Jev's ranking: the measurement shadow mode records. */
export function shadowAgreement(ranking: JevRanking, chosenControlId: string | null, keep = DEFAULT_KEEP_CONTROLS): { rank: number | null; in_kept: boolean } {
  if (!chosenControlId) return { rank: null, in_kept: false };
  const at = ranking.findIndex((r) => r.id === chosenControlId);
  return { rank: at < 0 ? null : at + 1, in_kept: at >= 0 && at < keep };
}

/**
 * Ask Jev about this page. Never throws, never blocks for long, and on any
 * failure hands back the original observation with the reason.
 */
export async function refineNavigationObservation(
  client: JevClient | null,
  obs: RefinableObservation,
  options: { mode: NavigationMode; keepControls?: number },
): Promise<NavigationRefinement> {
  if (options.mode === "off" || client === null) return { observation: obs, note: "jev off" };
  const built = buildNavigationQuestions(obs);
  const result = await client.decide(built);
  if (!result.ok) return { observation: obs, note: `jev not used: ${result.reason}` };
  const refined = applyRefinement(obs, result.response.answers, { ...(options.keepControls !== undefined ? { keepControls: options.keepControls } : {}), ms: result.ms });
  if (options.mode === "shadow") return { observation: obs, ...(refined.jev ? { jev: refined.jev } : {}), note: `jev shadow: ${refined.note}` };
  return refined;
}
