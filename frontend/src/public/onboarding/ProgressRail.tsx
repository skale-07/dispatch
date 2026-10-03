import { Link } from "react-router-dom";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { Icon } from "../../components/Icon";
import { Eyebrow } from "../../components/public/Eyebrow";
import { DESKTOP } from "../../lib/appConfig";
import {
  PHASES,
  phaseOf,
  stepState,
  type Readiness,
  type Requirement,
  type StepState,
} from "./readiness";
import { ONBOARDING_STEPS, stepNumber, type StepSlug } from "./steps";

/**
 * ── The wizard's progress surface ─────────────────────────────────────
 *
 * It replaces a bar that measured the wrong thing. Before this, the bar
 * filled on POSITION — arriving at step 12 of 13 read as 92% done while
 * four required answers were still blank, and the first honest count of
 * what was left appeared only after pressing Finish on the last screen.
 *
 * Now the bar measures READINESS (readiness.ts: the eleven answers a
 * headless run cannot ask about later), the thirteen bare numbers are
 * grouped under five phase names, and every step says which of three
 * things it is: done, still needed, or genuinely optional. A user can see
 * the finish line from step one, and the impatient one can jump to it.
 *
 * Nothing here writes. It is a view of the draft the shell already holds.
 */

/** A step chip: a tick when its answers are in, "optional" when it owns none. */
function StepChip({
  slug,
  title,
  state,
  current,
  onGo,
}: {
  slug: StepSlug;
  title: string;
  state: StepState;
  current: boolean;
  onGo: (slug: StepSlug) => Promise<void>;
}): JSX.Element {
  const index = stepNumber(slug);
  const stateWord = state === "done" ? "done" : state === "todo" ? "still needed" : "optional";
  return (
    <Link
      to={`/onboarding/${slug}`}
      onClick={(e) => {
        // A real href for assistive tech and middle-click; a plain click
        // runs the shell's leave guard first so nothing typed is lost.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        void onGo(slug);
      }}
      aria-current={current ? "step" : undefined}
      aria-label={`Step ${index} of ${ONBOARDING_STEPS.length}: ${title} — ${stateWord}`}
      className={cn(
        "flex min-h-11 items-center gap-2 whitespace-nowrap rounded-md px-3 font-mono text-xs no-underline",
        current && "bg-bg-inset font-heavy text-text",
        !current && state === "done" && "text-ok",
        !current && state === "todo" && "text-text-dim",
        !current && state === "optional" && "text-text-faint",
      )}
    >
      {state === "done" ? (
        <Icon name="check" size={12} />
      ) : (
        <span aria-hidden>{index}</span>
      )}
      {/* On a phone only the current step's title shows; the aria-label
          above carries every step's name and state. (Not sr-only: an
          absolutely positioned span keeps its static position inside the
          scrolling list and widened the document past the viewport —
          QA 2026-09-12 M9.) */}
      <span className={cn(!current && "hidden sm:inline")}>{title}</span>
      {current && state === "optional" ? (
        <span className="font-light text-text-dim">· optional</span>
      ) : null}
    </Link>
  );
}

/**
 * The rail: five named phases, each with its own chips. The phase a user
 * is in is the one that reads normally; the others recede.
 */
export function PhaseRail({
  current,
  draft,
  resumeCount,
  onGo,
}: {
  current: StepSlug;
  draft: Parameters<typeof stepState>[1];
  resumeCount: number | null;
  onGo: (slug: StepSlug) => Promise<void>;
}): JSX.Element {
  const here = phaseOf(current);
  return (
    // Wraps rather than scrolls: at 1280px the five phases ran past the
    // right edge with no affordance saying so, hiding the last three
    // steps entirely (browser pass 2026-09-18). Wrapping shows all
    // thirteen at every width, and on a phone the chips are numbers only.
    <ol className="m-0 flex max-w-full list-none flex-wrap items-start gap-x-4 gap-y-2 p-0 pb-1">
      {PHASES.map((phase, i) => (
        <li key={phase.title} className="flex shrink-0 flex-col gap-1">
          <Eyebrow
            className={cn(
              "px-3 text-text-faint",
              here?.index === i && "text-accent-brand",
            )}
          >
            {phase.title}
          </Eyebrow>
          <ol className="m-0 flex list-none gap-1 p-0">
            {phase.slugs.map((slug) => {
              const step = ONBOARDING_STEPS.find((s) => s.slug === slug);
              if (!step) return null;
              return (
                <li key={slug}>
                  <StepChip
                    slug={slug}
                    title={step.title}
                    state={stepState(slug, draft, resumeCount)}
                    current={slug === current}
                    onGo={onGo}
                  />
                </li>
              );
            })}
          </ol>
        </li>
      ))}
    </ol>
  );
}

/**
 * The honest progress bar: how many of the eleven required answers are
 * in, not how far along the step list the user happens to be. The count
 * is the headline because a number left to do is actionable and a
 * percentage is not.
 */
export function ReadinessBar({ ready }: { ready: Readiness }): JSX.Element {
  const left = ready.total - ready.met;
  return (
    <div className="flex flex-col gap-2">
      <Progress
        value={ready.percent}
        aria-label={`${ready.met} of ${ready.total} required answers on file`}
      />
      <p className="m-0 font-mono text-xs text-text-dim">
        {ready.ready ? (
          <span className="text-ok">
            <span className="font-heavy">all {ready.total}</span> answers Dispatch needs are on
            file — you can finish any time
          </span>
        ) : (
          <>
            <span className="font-heavy text-text">{ready.met}</span> of {ready.total} answers
            Dispatch needs ·{" "}
            <span className="text-accent-brand">
              {left} to go{left <= 3 ? ", almost there" : ""}
            </span>
          </>
        )}
      </p>
    </div>
  );
}

/**
 * What THIS step is for, said before the fields rather than discovered by
 * failing validation: the required answers it owns and whether they are
 * in, or a plain "optional" with a way past it.
 */
export function StepNeeds({
  needs,
  met,
  optional,
  skipTo,
  onGo,
}: {
  needs: readonly Requirement[];
  /** Which of this step's requirements are already answered. */
  met: readonly Requirement[];
  optional: boolean;
  /** The next step that still owes something, for the skip link. */
  skipTo: StepSlug | null;
  onGo: (slug: StepSlug) => Promise<void>;
}): JSX.Element | null {
  if (optional) {
    return (
      <p className="m-0 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm text-text-dim">
        <span className="font-mono text-xs uppercase tracking-widest text-text-faint">
          optional
        </span>
        <span>
          Skip it and nothing breaks — you can come back from {DESKTOP ? "the Setup page" : "your dashboard"}.
        </span>
        {skipTo ? (
          <SkipLink to={skipTo} onGo={onGo} />
        ) : null}
      </p>
    );
  }
  if (needs.length === 0) return null;
  const outstanding = needs.filter((n) => !met.includes(n));
  if (outstanding.length === 0) {
    return (
      <p className="m-0 flex items-baseline gap-2 text-sm text-ok">
        <Icon name="check" size={12} />
        Everything this step has to have is answered. The rest is optional.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="m-0 flex flex-wrap items-baseline gap-x-2">
        <span className="font-mono text-xs uppercase tracking-widest text-text-faint">
          needed here
        </span>
        {outstanding.map((n, i) => (
          <span key={n.key} className="text-text">
            {n.label}
            {i < outstanding.length - 1 ? <span className="text-text-faint"> ·</span> : null}
          </span>
        ))}
      </p>
      {/* Its own sentence, not a dash hanging off the list: the list
          wraps, and the tail read as a fragment when it landed on a new
          line (browser pass 2026-09-18). */}
      <p className="m-0 text-text-dim">
        {outstanding.length === 1 ? "This one is needed because " : "These are needed because "}
        {outstanding[0]!.why}. Everything else on this step is optional.
      </p>
    </div>
  );
}

/** "I want to be done": straight to the next step that still owes something. */
export function SkipLink({
  to,
  onGo,
  label = "skip to what's left",
}: {
  to: StepSlug;
  onGo: (slug: StepSlug) => Promise<void>;
  label?: string;
}): JSX.Element {
  return (
    <Link
      to={`/onboarding/${to}`}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        void onGo(to);
      }}
      className="inline-flex min-h-11 items-center gap-1 text-sm text-accent-brand"
    >
      {label}
      <Icon name="arrow-right" size={12} />
    </Link>
  );
}
