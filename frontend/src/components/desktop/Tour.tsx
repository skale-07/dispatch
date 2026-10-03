import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { apiGet, apiPost } from "../../api/client";
import { useDesktopSession } from "../../lib/desktopSession";
import {
  NO_FACTS,
  TOUR_STEPS,
  advanceLabel,
  cardPlacement,
  firstUnfinishedStep,
  tourProgress,
  type TourFacts,
  type TourProgress,
} from "../../lib/tour";
import { arrive, m } from "../Animated";
import { Icon } from "../Icon";

/**
 * The first-run tour. One card, beside the control it is talking about,
 * saying one thing to do and ticking it off when the app can see it was
 * done (lib/tour.ts holds the steps and the rules; this file shows them).
 *
 * It never blocks the app: the card takes no focus, closes nothing, and
 * steps aside to a corner when the person is somewhere else. Skipping is
 * always one click, and it can be replayed from the sidebar. Whether it
 * has been seen is a setting on this computer, not something the page
 * remembers — the page's address changes every launch.
 */

type TourApi = {
  /** A page tells the tour something only it can see (a code was asked for, a sign-in was checked). */
  report: (facts: Partial<TourFacts>) => void;
  replay: () => void;
  active: boolean;
};

const Ctx = createContext<TourApi>({ report: () => undefined, replay: () => undefined, active: false });

export function useTour(): TourApi {
  return useContext(Ctx);
}

type SettingsBody = { settings: { tour_done?: boolean }; flags: Array<{ key: string; state: string }> };
type ProfileOnDevice = { profile: boolean; default_resume: boolean };
type WindowStatus = { reachable: boolean };

const POLL_MS = 4000;
/** How long a finished step stays on screen, ticked, before the next one. */
const BEAT_MS = 1100;
const ANCHOR_TRIES = 20;
const ANCHOR_EVERY_MS = 150;
/** A step that has just changed shows no card for this many looks, rather than one in the wrong place. */
const SETTLE_TRIES = 4;

export function TourProvider({ children }: { children: ReactNode }): JSX.Element {
  const session = useDesktopSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [active, setActive] = useState(false);
  const [index, setIndex] = useState(0);
  const [reported, setReported] = useState<Partial<TourFacts>>({});
  const [seen, setSeen] = useState<Partial<TourFacts>>({});
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  /** The step has just changed and its control is still being looked for: show nothing yet. */
  const [settling, setSettling] = useState(false);
  const lastTarget = useRef<string | null>(null);
  const [, setResized] = useState(0);
  const completeOnArrival = useRef(false);

  const signedIn = session.status?.signed_in === true;
  const facts: TourFacts = useMemo(() => ({ ...NO_FACTS, ...seen, ...reported, signedIn }), [seen, reported, signedIn]);
  const progress = tourProgress(index, facts);
  const stepId = progress.step.id;

  // Has this computer seen the tour? Asked once.
  useEffect(() => {
    let alive = true;
    void apiGet<SettingsBody>("/api/desktop/settings")
      .then((body) => {
        if (alive && body.settings.tour_done !== true) setActive(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // What the app can see, read from the same places the pages read it.
  const { profileFinished } = session;
  const pathname = useRef(location.pathname);
  pathname.current = location.pathname;
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let looking = false;
    const look = async (): Promise<void> => {
      // One look at a time, and none for a window nobody is looking at.
      if (looking || document.hidden) return;
      looking = true;
      try {
        await lookOnce();
      } finally {
        looking = false;
      }
    };
    const lookOnce = async (): Promise<void> => {
      const next: Partial<TourFacts> = {};
      try {
        const body = await apiGet<SettingsBody>("/api/desktop/settings");
        const on = (key: string): boolean => body.flags.some((f) => f.key === key && f.state === "on");
        next.mayOpenPages = on("NAVIGATION_ENABLED");
        next.mayFillForms = on("FORM_FILL_ENABLED");
      } catch {
        // unknown stays unticked
      }
      try {
        const device = await apiGet<ProfileOnDevice>("/api/desktop/profile/status");
        next.profileOnDevice = device.profile;
        next.resumeOnDevice = device.default_resume;
      } catch {
        // unknown stays unticked
      }
      // Asked of the account service, so only where the answer matters and can have changed: not while
      // the person is inside the wizard, where finishing brings them back to Setup anyway.
      if ((stepId === "welcome" || stepId === "profile") && !pathname.current.startsWith("/onboarding")) {
        const finished = await profileFinished();
        if (finished !== null) next.profileFinished = finished;
      }
      for (const kind of ["jobright", "gmail"] as const) {
        if (stepId !== kind) continue;
        try {
          const win = await apiGet<WindowStatus>(`/api/desktop/chrome/${kind}/status`);
          if (kind === "jobright") next.jobrightOpen = win.reachable;
          else next.gmailOpen = win.reachable;
        } catch {
          // unknown stays unticked
        }
      }
      if (alive) setSeen((prev) => ({ ...prev, ...next }));
    };
    void look();
    const timer = setInterval(() => void look(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [active, stepId, profileFinished]);

  // Arriving at a step: go where it happens.
  const route = progress.step.route;
  useEffect(() => {
    if (!active) return;
    completeOnArrival.current = tourProgress(index, facts).complete;
    // Never out of the profile wizard: what is typed there is the person's, and the card waits in the sidebar.
    if (route !== null && !pathname.current.startsWith("/onboarding")) navigate(route);
    // Only when the step changes: where the person goes afterwards is theirs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, index]);

  // Find the control the step is about (it may render a moment after the route does).
  const target = progress.step.target;
  useEffect(() => {
    const stepChanged = lastTarget.current !== target;
    lastTarget.current = target;
    if (!active || target === null) {
      setAnchor(null);
      setSettling(false);
      return;
    }
    let tries = 0;
    let found: HTMLElement | null = null;
    const look = (): boolean => {
      found = document.querySelector<HTMLElement>(`[data-tour="${target}"]`);
      if (!found) return false;
      found.setAttribute("data-tour-active", "true");
      found.scrollIntoView({ block: "center", behavior: "smooth" });
      setAnchor(found);
      setSettling(false);
      return true;
    };
    // Already on the page: straight to it, with no card anywhere else in between.
    if (look()) return () => found?.removeAttribute("data-tour-active");
    setAnchor(null);
    // A new step's page may still be arriving. Somewhere the person went by themselves is not waited for.
    setSettling(stepChanged);
    const timer = setInterval(() => {
      tries += 1;
      const done = look();
      if (!done && tries >= SETTLE_TRIES) setSettling(false);
      if (done || tries >= ANCHOR_TRIES) clearInterval(timer);
    }, ANCHOR_EVERY_MS);
    return () => {
      clearInterval(timer);
      found?.removeAttribute("data-tour-active");
    };
  }, [active, target, location.pathname]);

  // Where the card fits depends on the window's size.
  useEffect(() => {
    if (!active) return;
    const onResize = (): void => setResized((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [active]);

  const finish = useCallback(() => {
    setActive(false);
    void apiPost("/api/desktop/settings", { tour_done: true }).catch(() => undefined);
  }, []);

  const advance = useCallback(() => {
    if (progress.last) {
      finish();
      return;
    }
    // From the welcome, land on what is actually left to do.
    setIndex(progress.first ? Math.max(1, firstUnfinishedStep(facts)) : progress.index + 1);
  }, [progress.first, progress.last, progress.index, facts, finish]);

  // A step whose ticks all came in while it was showing moves on by itself, after a beat.
  const complete = progress.complete;
  useEffect(() => {
    if (!active || !complete || completeOnArrival.current) return;
    const timer = setTimeout(() => setIndex((i) => Math.min(i + 1, TOUR_STEPS.length - 1)), BEAT_MS);
    return () => clearTimeout(timer);
  }, [active, complete, index]);

  const report = useCallback((next: Partial<TourFacts>) => setReported((prev) => ({ ...prev, ...next })), []);
  const replay = useCallback(() => {
    void apiPost("/api/desktop/settings", { tour_done: false }).catch(() => undefined);
    setIndex(0);
    setActive(true);
  }, []);

  const api = useMemo(() => ({ report, replay, active }), [report, replay, active]);
  const card = active ? <TourCard progress={progress} onAdvance={advance} onSkip={finish} /> : null;
  const centred = progress.step.target === null;
  const placement =
    anchor === null ? null : cardPlacement(anchor.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight });

  return (
    <Ctx.Provider value={api}>
      {children}
      {card === null || settling ? null : placement === "corner" ? (
        // The control fills the page: beside it there is no room, so the card takes the window's corner.
        <div className="pointer-events-none fixed bottom-6 right-6 z-50 w-80" data-tour-placement="corner">
          <div className="pointer-events-auto">{card}</div>
        </div>
      ) : anchor !== null && placement !== null ? (
        <Popover open>
          <PopoverAnchor virtualRef={{ current: anchor }} />
          <PopoverContent
            side={placement === "below" ? "bottom" : placement}
            align="start"
            data-tour-placement={placement}
            sideOffset={20}
            collisionPadding={16}
            className="w-80 border-0 bg-transparent p-0 shadow-none"
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
            onEscapeKeyDown={(e) => e.preventDefault()}
          >
            {card}
          </PopoverContent>
        </Popover>
      ) : centred ? (
        <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center p-6">
          <div className="pointer-events-auto w-full max-w-sm">{card}</div>
        </div>
      ) : (
        // The person is somewhere else (inside the profile wizard, say): wait, small, at the foot of
        // the sidebar — never over the page they are working on, whose own buttons sit bottom right.
        <div className="pointer-events-none fixed bottom-4 left-3 z-50 w-48">
          <div className="pointer-events-auto">
            <TourCard progress={progress} onAdvance={advance} onSkip={finish} compact />
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}

function TourCard(props: { progress: TourProgress; onAdvance: () => void; onSkip: () => void; compact?: boolean }): JSX.Element {
  const p = props.progress;
  const compact = props.compact === true;
  return (
    <m.section
      key={p.step.id}
      {...arrive}
      aria-label={`Setup tour, step ${p.index + 1} of ${TOUR_STEPS.length}`}
      data-tour-card={p.step.id}
      data-compact={compact}
      className={
        compact
          ? "flex flex-col gap-2 rounded-lg bg-accent-brand p-3 text-primary-foreground shadow-xl"
          : "flex flex-col gap-3 rounded-xl bg-accent-brand p-5 text-primary-foreground shadow-xl"
      }
    >
      {compact ? null : (
      <ol aria-hidden="true" className="m-0 flex list-none items-center gap-1.5 p-0">
        {TOUR_STEPS.map((s, i) => (
          <li
            key={s.id}
            className={
              i === p.index
                ? "h-1.5 w-6 rounded-full bg-primary-foreground"
                : i < p.index
                  ? "size-1.5 rounded-full bg-primary-foreground"
                  : "size-1.5 rounded-full bg-primary-foreground/40"
            }
          />
        ))}
      </ol>
      )}
      <h2 className={compact ? "m-0 font-display text-base font-heavy leading-tight" : "m-0 font-display text-2xl font-heavy leading-tight tracking-tight"}>
        {p.step.title}
      </h2>
      {compact ? null : <p className="m-0 text-sm leading-relaxed text-primary-foreground/90">{p.step.body}</p>}
      {p.tasks.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-live="polite">
          {p.tasks.map((t) => (
            <li key={t.label} data-done={t.done} className={compact ? "flex items-center gap-2 text-xs" : "flex items-center gap-2.5 text-sm"}>
              <span
                className={
                  t.done
                    ? "grid size-5 place-items-center rounded-full bg-primary-foreground text-accent-brand"
                    : "size-5 rounded-full border-2 border-primary-foreground/60"
                }
              >
                {t.done ? <Icon name="check" size={12} /> : null}
              </span>
              <span className={t.done ? "font-heavy" : "text-primary-foreground/90"}>{t.label}</span>
              <span className="sr-only">{t.done ? "done" : "not done yet"}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center justify-between gap-3 pt-1">
        {p.first ? (
          <SkipLink onSkip={props.onSkip} />
        ) : (
          <span className="font-mono text-xs text-primary-foreground/80">
            {p.index + 1} / {TOUR_STEPS.length}
          </span>
        )}
        <div className="flex items-center gap-4">
          {p.first || p.last || compact ? null : <SkipLink onSkip={props.onSkip} />}
          {p.mayAdvance ? (
            <Button
              size="sm"
              onClick={props.onAdvance}
              className="bg-primary-foreground font-heavy text-accent-brand hover:bg-primary-foreground/90"
            >
              {advanceLabel(p)}
            </Button>
          ) : null}
        </div>
      </div>
    </m.section>
  );
}

function SkipLink({ onSkip }: { onSkip: () => void }): JSX.Element {
  return (
    <Button
      variant="link"
      size="sm"
      onClick={onSkip}
      className="h-auto min-h-0 border-0 bg-transparent p-0 text-sm font-regular text-primary-foreground underline underline-offset-4 shadow-none hover:bg-transparent hover:text-primary-foreground/80"
    >
      Skip the tour
    </Button>
  );
}
