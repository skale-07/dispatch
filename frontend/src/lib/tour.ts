/**
 * The first-run tour, as data and plain functions (no React).
 *
 * The tour does not teach by describing: each step points at the real
 * control, says one thing to do, and ticks it off when the app can SEE it
 * was done — a window that is not open stays unticked whatever was
 * clicked. A step with nothing to detect has no ticks and a Next button.
 *
 * What a step's ticks are read from is the same state the pages
 * themselves show (the shell's sign-in status, the files on this device,
 * the browser windows, the settings). The tour never keeps its own idea of
 * progress beyond which step it is on.
 */

export type TourStepId =
  | "welcome"
  | "sign-in"
  | "profile"
  | "jobright"
  | "gmail"
  | "permissions"
  | "start"
  | "wrap-up";

/** What the app can see, gathered from the pages' own sources. Unknown ⇒ false. */
export type TourFacts = {
  codeRequested: boolean;
  signedIn: boolean;
  profileFinished: boolean;
  profileOnDevice: boolean;
  resumeOnDevice: boolean;
  jobrightOpen: boolean;
  jobrightVerified: boolean;
  gmailOpen: boolean;
  gmailVerified: boolean;
  mayOpenPages: boolean;
  mayFillForms: boolean;
};

export const NO_FACTS: TourFacts = {
  codeRequested: false,
  signedIn: false,
  profileFinished: false,
  profileOnDevice: false,
  resumeOnDevice: false,
  jobrightOpen: false,
  jobrightVerified: false,
  gmailOpen: false,
  gmailVerified: false,
  mayOpenPages: false,
  mayFillForms: false,
};

export type TourTask = { label: string; done: (f: TourFacts) => boolean };

export type TourStep = {
  id: TourStepId;
  title: string;
  /** One or two sentences. What to do, never what the screen is. */
  body: string;
  /** Where the step happens; null = wherever the person is. */
  route: string | null;
  /** `data-tour` value of the control the card sits beside; null = centred. */
  target: string | null;
  tasks: TourTask[];
  /** The person may move on without the ticks (the step is not needed to apply). */
  optional: boolean;
};

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "welcome",
    title: "Welcome to Dispatch.",
    body: "It applies to jobs for you — on this computer, in your own browser, signed in as you. Setting it up takes about five minutes. Let's do it together.",
    route: null,
    target: null,
    tasks: [],
    optional: false,
  },
  {
    id: "sign-in",
    title: "Sign in",
    body: "Type your email and we send a short code. There is no password to remember.",
    route: "/setup",
    target: "sign-in",
    tasks: [
      { label: "Ask for a code", done: (f) => f.codeRequested || f.signedIn },
      { label: "Enter it", done: (f) => f.signedIn },
    ],
    optional: false,
  },
  {
    id: "profile",
    title: "Tell it who you are",
    body: "Dispatch answers forms only from what you write here. It never guesses, and a question you have not answered becomes a to-do.",
    route: "/setup",
    target: "profile",
    tasks: [
      // Their own finished profile, as the account service has it. Files already on this computer do
      // not count: they may be someone else's, from an earlier sign-in.
      { label: "Finish your profile", done: (f) => f.profileFinished },
      { label: "Add a resume", done: (f) => f.resumeOnDevice },
      { label: "Copy it to this computer", done: (f) => f.profileOnDevice },
    ],
    optional: false,
  },
  {
    id: "jobright",
    title: "Connect JobRight",
    body: "Dispatch finds jobs in your JobRight feed. Open the window, sign in there as you normally would, then come back and check.",
    route: "/setup",
    target: "jobright",
    tasks: [
      { label: "Open the window", done: (f) => f.jobrightOpen || f.jobrightVerified },
      { label: "Sign in, then check", done: (f) => f.jobrightVerified },
    ],
    optional: false,
  },
  {
    id: "gmail",
    title: "Connect Gmail",
    body: "Only if you want intro emails drafted for you and sign-in codes read. Drafts are saved for you to read. Dispatch cannot send mail.",
    route: "/setup",
    target: "gmail",
    tasks: [
      { label: "Open the window", done: (f) => f.gmailOpen || f.gmailVerified },
      { label: "Sign in, then check", done: (f) => f.gmailVerified },
    ],
    optional: true,
  },
  {
    id: "permissions",
    title: "Say what it may do",
    body: "Everything starts switched off. Turn on these two. Leave Real applications off for now: Dispatch will rehearse, and submit nothing.",
    route: "/settings",
    target: "permissions",
    tasks: [
      { label: "Open application pages", done: (f) => f.mayOpenPages },
      { label: "Fill forms", done: (f) => f.mayFillForms },
    ],
    optional: false,
  },
  {
    id: "start",
    title: "This is where it runs",
    body: "When you are ready for real applications, you start Dispatch here and say for how long. It stops when you close the app.",
    route: "/",
    target: "start",
    tasks: [],
    optional: false,
  },
  {
    id: "wrap-up",
    title: "That's the setup.",
    body: "Every application leaves a receipt under Applications, and anything Dispatch could not answer waits for you under Needs you.",
    route: null,
    target: null,
    tasks: [],
    optional: false,
  },
];

export type TourProgress = {
  index: number;
  step: TourStep;
  tasks: Array<{ label: string; done: boolean }>;
  /** Every tick is ticked (false for a step with none). */
  complete: boolean;
  /** The person may move on: the ticks are in, there are none, or the step is optional. */
  mayAdvance: boolean;
  first: boolean;
  last: boolean;
};

export function tourProgress(index: number, facts: TourFacts): TourProgress {
  const bounded = Math.max(0, Math.min(Math.trunc(Number.isFinite(index) ? index : 0), TOUR_STEPS.length - 1));
  const step = TOUR_STEPS[bounded] as TourStep;
  const tasks = step.tasks.map((t) => ({ label: t.label, done: t.done(facts) }));
  const complete = tasks.length > 0 && tasks.every((t) => t.done);
  return {
    index: bounded,
    step,
    tasks,
    complete,
    mayAdvance: tasks.length === 0 || complete || step.optional,
    first: bounded === 0,
    last: bounded === TOUR_STEPS.length - 1,
  };
}

/**
 * Where a replay or a return should land: the first step whose ticks are
 * not all in. Steps with no ticks do not hold anyone back, and an optional
 * step that was left undone is not returned to.
 */
export function firstUnfinishedStep(facts: TourFacts): number {
  for (let i = 0; i < TOUR_STEPS.length; i += 1) {
    const p = tourProgress(i, facts);
    if (p.step.tasks.length > 0 && !p.complete && !p.step.optional) return i;
  }
  return TOUR_STEPS.length - 1;
}

/** The label the last button of a step carries. */
export function advanceLabel(p: TourProgress): string {
  if (p.first) return "Start setup";
  if (p.last) return "Wrap up";
  if (p.step.optional && !p.complete) return "Skip this one";
  return "Next";
}

/** The card's size, for deciding where it fits. Its real height varies with the step; this is the tallest. */
export const TOUR_CARD = { width: 320, height: 340, gap: 20, margin: 16 } as const;

export type Box = { left: number; right: number; top: number; bottom: number };
export type CardPlacement = "right" | "left" | "below" | "corner";

/**
 * Where the card goes relative to the control it is about: beside it when
 * there is room, under it when the control is wide and short, and
 * otherwise in the window's corner. Never somewhere it would be cut off —
 * a card pushed against a full-width control lost its left half off the
 * window's edge (live run, 2026-10-03).
 */
export function cardPlacement(target: Box, viewport: { width: number; height: number }): CardPlacement {
  const need = TOUR_CARD.width + TOUR_CARD.gap + TOUR_CARD.margin;
  if (viewport.width - target.right >= need) return "right";
  if (target.left >= need) return "left";
  // Under it only when the control and the card fit in the window together (it is scrolled to the middle).
  const height = target.bottom - target.top;
  if (height + TOUR_CARD.gap + TOUR_CARD.height + 2 * TOUR_CARD.margin <= viewport.height) return "below";
  return "corner";
}
