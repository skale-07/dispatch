import { useId, useState, type FormEvent } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Reveal, RevealItem } from "../components/Animated";
import { DispatchMark } from "../components/DispatchMark";
import { Icon, type IconName } from "../components/Icon";
import { Atmosphere } from "../components/public/Atmosphere";
import { Display, Heavy } from "../components/public/Display";
import { Eyebrow } from "../components/public/Eyebrow";
import { LOOP_STATIONS, RITUAL_ITEMS } from "../components/story/StoryCards";
import { useTheme } from "../hooks/useTheme";
import { SUPABASE_ANON_KEY, SUPABASE_CONFIGURED, SUPABASE_URL } from "../lib/appConfig";
import { usePageTitle } from "./usePageTitle";
import { joinWaitlist, WAITLIST_EMAIL_MAX, WAITLIST_UNAVAILABLE } from "./waitlist";
import { DESKTOP_NEEDS, DESKTOP_RELEASE } from "./desktopRelease";
import { FACTS, SHARE_OF_SEMESTER, SOURCES, WEEKS_OF_WORK, type Fact } from "./waitlistFacts";

/**
 * What the public reaches before the product is open: the problem in
 * numbers, the two things Dispatch does about it, and two things to do —
 * on Windows, download the early build (desktopRelease.ts names the one
 * file, served from the app's own update feed); anywhere else, leave an
 * email address.
 *
 * There is no sign-in here, no account, no route to one, and no session
 * in the browser. Every path shows this page, so an old link to /signup
 * or an invite link lands somewhere that makes sense instead of on a
 * "not found". The full app mounts only in a build that asks for it
 * (VITE_PUBLIC_APP_ENABLED, lib/appConfig.ts).
 *
 * Honesty rules: every figure on the page comes from waitlistFacts.ts,
 * where it sits beside its source, and the published sources are printed
 * at the foot. Nothing here counts Dispatch's own users or promises a
 * date. The page says what Dispatch does and stops there: it drafts
 * outreach, and it cannot send it.
 */
export function WaitlistApp(): JSX.Element {
  usePageTitle("Join the waitlist");
  const { theme, cycle } = useTheme();

  return (
    <div className="public-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="public-topbar">
        <a href="/" className="brand public-brand inline-flex min-h-11 items-center" aria-label="Dispatch home">
          <span className="brand-mark">
            <DispatchMark size={18} />
          </span>
          dispatch
        </a>
        <nav aria-label="Primary" className="public-nav">
          <a href="#what" className="inline-flex min-h-11 items-center">
            What it does
          </a>
          <a href="#how" className="inline-flex min-h-11 items-center">
            How it works
          </a>
          <a href="#download" className="inline-flex min-h-11 items-center">
            Download
          </a>
          <a href="#join" className="inline-flex min-h-11 items-center">
            Join the waitlist
          </a>
        </nav>
      </header>

      <main className="public-main" id="main">
        <div className="flex flex-col gap-12 sm:gap-16">
          <Atmosphere grid className="rounded-lg border border-border">
            <Reveal as="section" className="flex flex-col gap-6 px-5 py-10 sm:px-10 sm:py-16">
              <RevealItem>
                <Eyebrow>for students · early testing on Windows</Eyebrow>
              </RevealItem>
              <RevealItem>
                <Display as="h1">
                  Job applications cost you <Heavy>{FACTS.hours.value} hours.</Heavy> Take them back.
                </Display>
              </RevealItem>
              <RevealItem as="p" className="m-0 max-w-2xl text-base leading-relaxed text-text-dim sm:text-lg">
                That is what the average U.S. college student spends applying to internships and jobs: more than{" "}
                {NUMBER_WORDS[WEEKS_OF_WORK] ?? WEEKS_OF_WORK} full-time work weeks, close to a quarter of a
                semester&apos;s working hours, and none of it is interview prep.{" "}
                <span className="text-text">
                  Dispatch does the applying for you and lines up the referral emails, so your time goes to what
                  actually lands the role.
                </span>
              </RevealItem>
              <RevealItem>
                <DownloadRow id="download" withWaitlistNote />
              </RevealItem>
            </Reveal>
          </Atmosphere>

          <Reveal as="section" className="flex flex-col gap-5">
            <RevealItem>
              <Eyebrow as="h2">the hunt, in numbers</Eyebrow>
            </RevealItem>
            <RevealItem>
              <ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-3">
                <FactTile fact={FACTS.hours} accent note={`about ${SHARE_OF_SEMESTER}% of a 15-week semester at 40 hours a week`} />
                <FactTile fact={FACTS.business} />
                <FactTile fact={FACTS.perPosting} />
              </ul>
            </RevealItem>
            <RevealItem as="p" className="m-0 max-w-2xl text-base leading-relaxed text-text-dim">
              More applicants for every opening means more forms for every offer. The hours are not the part that
              gets you hired. The interview is, and so is the person inside who puts your name forward.
            </RevealItem>
          </Reveal>

          <section id="what" className="flex scroll-mt-20 flex-col gap-5">
            <Eyebrow as="h2">what Dispatch does about it</Eyebrow>
            <div className="grid gap-4 lg:grid-cols-2">
              <Card className="gap-5 border-accent-brand bg-accent-brand py-8 text-primary-foreground">
                <CardContent className="flex flex-col gap-5 px-6 sm:px-8">
                  <p className="m-0 font-mono text-xs font-heavy uppercase tracking-widest text-primary-foreground/80">
                    01 · applies for you
                  </p>
                  <h3 className="m-0 font-display text-3xl font-light leading-none tracking-tight text-balance sm:text-4xl">
                    It applies <span className="font-heavy">while you&apos;re in class.</span>
                  </h3>
                  <p className="m-0 text-base leading-relaxed text-primary-foreground/90">
                    You write your profile once. Dispatch finds the employer&apos;s real application page, fills every
                    field from what you wrote, and submits. On its own, on your computer, for as long as you tell it
                    to.
                  </p>
                  <FeatureList
                    onAccent
                    items={[
                      "Works the forms end to end: no copy and paste, no retyping your last three jobs",
                      "Reads each answer back before it submits",
                      "Keeps a screenshot receipt of every application",
                      "A question your profile does not answer becomes a to-do for you, never a guess",
                    ]}
                  />
                </CardContent>
              </Card>

              <Card className="gap-5 border-accent-brand py-8">
                <CardContent className="flex flex-col gap-5 px-6 sm:px-8">
                  <p className="m-0 font-mono text-xs font-heavy uppercase tracking-widest text-accent-brand">
                    02 · gets you the referral
                  </p>
                  <h3 className="m-0 font-display text-3xl font-light leading-none tracking-tight text-balance text-text sm:text-4xl">
                    Referral emails, <span className="font-heavy">already in your Gmail drafts.</span>
                  </h3>
                  <p className="m-0 text-base leading-relaxed text-text-dim">
                    After it applies, Dispatch finds real people inside the company and writes each one a short,
                    specific email, saved as a draft in your own Gmail. You read it and press send. Dispatch cannot
                    send mail.
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <ReferralFigure fact={FACTS.interview} />
                    <ReferralFigure fact={FACTS.hired} />
                  </div>
                </CardContent>
              </Card>
            </div>
          </section>

          <section className="flex flex-col gap-5">
            <Eyebrow as="h2">where the {FACTS.hours.value} hours go</Eyebrow>
            <ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2">
              {RITUAL_ITEMS.map((item) => (
                <li key={item.text} className="flex gap-3 text-base leading-relaxed text-text">
                  <Icon name={item.icon} size={16} className="mt-1 shrink-0 text-text-faint" />
                  <span>{item.text}</span>
                </li>
              ))}
            </ul>
            <p className="m-0 max-w-2xl text-base leading-relaxed text-text-dim">
              None of that is the work of getting hired. It is typing. Dispatch takes the typing, and you keep the
              parts that are yours: the interview prep, the projects, the conversation with someone who can vouch
              for you.
            </p>
          </section>

          <section id="how" className="flex scroll-mt-20 flex-col gap-5">
            <Eyebrow as="h2">how it works</Eyebrow>
            <ol className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2">
              {LOOP_STATIONS.map((s, i) => (
                <li key={s.title}>
                  <Card className="h-full gap-3 py-5">
                    <CardContent className="flex flex-col gap-3 px-5">
                      <p className="m-0 font-mono text-xs font-heavy text-accent-brand">{String(i + 1).padStart(2, "0")}</p>
                      <p className="m-0 text-base font-heavy leading-snug text-text">{s.title}</p>
                      <p className="m-0 text-sm leading-relaxed text-text-dim">{s.text}</p>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ol>
          </section>

          <section className="flex flex-col gap-5">
            <Eyebrow as="h2">what it will never do</Eyebrow>
            <ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2">
              {NEVER.map((n) => (
                <li key={n.title} className="flex gap-3">
                  <Icon name={n.icon} size={16} className="mt-1 shrink-0 text-accent-brand" />
                  <p className="m-0 text-base leading-relaxed text-text">
                    <span className="font-heavy">{n.title}</span> {n.text}
                  </p>
                </li>
              ))}
            </ul>
          </section>

          <section>
            <Card className="gap-4 py-8">
              <CardContent className="flex flex-col gap-5 px-6 sm:px-8">
                <Eyebrow>early testing</Eyebrow>
                <Display as="h2" size="section">
                  Spend the {FACTS.hours.value} hours <Heavy>on something else.</Heavy>
                </Display>
                <p className="m-0 max-w-2xl text-base leading-relaxed text-text-dim">
                  Dispatch is being tested on real applications with a small group before anyone else is let in. On
                  Windows you can join that group now. You need:
                </p>
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {DESKTOP_NEEDS.map((need) => (
                    <li key={need} className="flex gap-3 text-sm leading-relaxed text-text">
                      <Icon name="check" size={14} className="mt-1 shrink-0 text-accent-brand" />
                      <span>{need}</span>
                    </li>
                  ))}
                </ul>
                <DownloadRow />
                <p className="m-0 max-w-2xl border-t border-border pt-5 text-base leading-relaxed text-text-dim">
                  Not on Windows? Leave your address and you will hear from us when there is a build for you.
                </p>
                <WaitlistForm id="join" />
              </CardContent>
            </Card>
          </section>

          <section className="flex flex-col gap-2">
            <Eyebrow as="h2">where the numbers come from</Eyebrow>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {SOURCES.map((s) => (
                <li key={s} className="text-xs leading-relaxed text-text-dim">
                  {s}
                </li>
              ))}
            </ul>
          </section>
        </div>
      </main>

      <footer className="public-foot">
        <span>receipts for everything · your words, never its guesses</span>
        <span className="faint">
          Dispatch drafts outreach emails for you to send — it can never send mail in your name.
        </span>
        <button
          className="ghost public-theme inline-flex min-h-11 items-center"
          onClick={cycle}
          aria-label={`Theme: ${theme}. Click to change.`}
        >
          theme: {theme}
        </button>
      </footer>
    </div>
  );
}

/** Small whole numbers read better as words in a sentence. */
const NUMBER_WORDS: Record<number, string> = { 2: "two", 3: "three", 4: "four" };

/**
 * The one thing a Windows tester does here: take the build home. The link
 * is the installer on the app's own update feed, named in desktopRelease.ts
 * and nowhere else. It says what it is — an early build Windows will warn
 * about, because it is not yet signed — before anyone clicks.
 */
function DownloadRow({ id, withWaitlistNote = false }: { id?: string; withWaitlistNote?: boolean }): JSX.Element {
  const build = DESKTOP_RELEASE.windows;
  return (
    <div id={id} className="flex max-w-xl scroll-mt-20 flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <Button asChild size="lg" className="bg-accent-brand text-primary-foreground hover:bg-accent-brand/90">
          <a href={build.url}>
            <Icon name="download" size={14} />
            Download for Windows
          </a>
        </Button>
        <span className="font-mono text-xs text-text-dim">
          v{DESKTOP_RELEASE.version} · {build.sizeMb} MB · {build.label}
        </span>
      </div>
      <p className="m-0 text-xs leading-relaxed text-text-dim">
        An early build, not yet signed, so Windows will warn before it installs. Everything it does runs on your own
        computer, in your own browser, and you can watch it work.
        {withWaitlistNote ? (
          <>
            {" "}
            Not on Windows?{" "}
            <a href="#join" className="text-text underline-offset-2 hover:underline">
              Leave your address
            </a>{" "}
            and you will hear from us when there is a build for you.
          </>
        ) : null}
      </p>
    </div>
  );
}

/** One figure, large, with what it is. The accent tile is the page's headline number. */
function FactTile({ fact, accent = false, note }: { fact: Fact; accent?: boolean; note?: string }): JSX.Element {
  return (
    <li>
      <Card className={accent ? "h-full gap-2 border-accent-brand bg-accent-brand py-6 text-primary-foreground" : "h-full gap-2 py-6"}>
        <CardContent className="flex flex-col gap-2 px-5">
          <p className={accent ? "m-0 font-display text-5xl font-heavy leading-none tracking-tight" : "m-0 font-display text-5xl font-heavy leading-none tracking-tight text-text"}>
            {fact.value}
          </p>
          <p className={accent ? "m-0 font-mono text-xs font-heavy uppercase tracking-widest text-primary-foreground/80" : "m-0 font-mono text-xs font-heavy uppercase tracking-widest text-accent-brand"}>
            {fact.label}
          </p>
          <p className={accent ? "m-0 text-sm leading-relaxed text-primary-foreground/90" : "m-0 text-sm leading-relaxed text-text-dim"}>
            {fact.detail}
          </p>
          {note ? <p className="m-0 font-mono text-xs text-primary-foreground/80">{note}</p> : null}
        </CardContent>
      </Card>
    </li>
  );
}

/** A referral figure inside the outreach card: the number, then the sentence it stands for. */
function ReferralFigure({ fact }: { fact: Fact }): JSX.Element {
  return (
    <div className="flex flex-col gap-1 border-t border-border pt-4">
      <p className="m-0 font-display text-4xl font-heavy leading-none tracking-tight text-accent-brand">{fact.value}</p>
      <p className="m-0 text-sm font-heavy leading-snug text-text">{fact.label}</p>
      <p className="m-0 text-sm leading-relaxed text-text-dim">{fact.detail}</p>
    </div>
  );
}

function FeatureList({ items, onAccent = false }: { items: readonly string[]; onAccent?: boolean }): JSX.Element {
  const icon: IconName = "check";
  return (
    <ul className="m-0 flex list-none flex-col gap-3 p-0">
      {items.map((text) => (
        <li key={text} className="flex gap-3 text-sm leading-relaxed">
          <Icon name={icon} size={14} className={onAccent ? "mt-1 shrink-0 text-primary-foreground" : "mt-1 shrink-0 text-accent-brand"} />
          <span>{text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Every line is a built-in, not a setting. */
const NEVER = [
  {
    icon: "mail",
    title: "Never sends mail in your name.",
    text: "Outreach to people inside a company is drafted for you to review and send yourself. Dispatch cannot send mail as you.",
  },
  {
    icon: "file",
    title: "Never guesses an answer.",
    text: "Forms are answered only from the profile you write. Nothing about you is scraped, inferred, or invented — a question your profile doesn’t answer becomes a to-do, not a guess.",
  },
  {
    icon: "check",
    title: "Never applies without a receipt.",
    text: "Every submission is read back and stored with a screenshot and the confirmation text before it counts.",
  },
  {
    icon: "bolt",
    title: "Never runs where you can’t see it.",
    text: "It works on your own computer, in your own browser, signed in as you. Your profile and your answers stay with you.",
  },
] as const;

type Phase = { name: "idle" } | { name: "sending" } | { name: "done" } | { name: "problem"; message: string };

function WaitlistForm({ id }: { id?: string }): JSX.Element {
  const fieldId = useId();
  const noteId = useId();
  const [email, setEmail] = useState("");
  const [trap, setTrap] = useState("");
  const [phase, setPhase] = useState<Phase>({ name: "idle" });

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (phase.name === "sending") return;
    setPhase({ name: "sending" });
    const result = await joinWaitlist(email, trap, { supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY });
    setPhase(result.ok ? { name: "done" } : { name: "problem", message: result.message });
  };

  if (phase.name === "done") {
    return (
      <div id={id} className="flex max-w-xl scroll-mt-20 items-start gap-3" role="status" aria-live="polite">
        <Icon name="check" size={18} className="mt-1 shrink-0 text-accent-brand" />
        <p className="m-0 text-base leading-relaxed text-text">
          <span className="font-heavy">You&apos;re on the list.</span> We&apos;ll write to that address when Dispatch
          opens. There is nothing else to do.
        </p>
      </div>
    );
  }

  return (
    <form id={id} onSubmit={(e) => void submit(e)} noValidate className="flex max-w-xl scroll-mt-20 flex-col gap-3">
      <Label htmlFor={fieldId}>Your email</Label>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Input
          id={fieldId}
          type="email"
          name="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={WAITLIST_EMAIL_MAX}
          placeholder="you@school.edu"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            if (phase.name === "problem") setPhase({ name: "idle" });
          }}
          disabled={!SUPABASE_CONFIGURED || phase.name === "sending"}
          aria-invalid={phase.name === "problem"}
          aria-describedby={noteId}
          className="bg-background sm:flex-1"
        />
        <Button
          type="submit"
          size="lg"
          disabled={!SUPABASE_CONFIGURED || phase.name === "sending"}
          className="bg-accent-brand text-primary-foreground hover:bg-accent-brand/90"
        >
          <Icon name="arrow-right" size={14} />
          {phase.name === "sending" ? "Adding you…" : "Join the waitlist"}
        </Button>
      </div>
      {/* Not for people: hidden from sight, from the keyboard and from screen readers. */}
      <div aria-hidden="true" className="sr-only">
        <label>
          Company
          <input type="text" name="company" tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} />
        </label>
      </div>
      {phase.name === "problem" ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{phase.message}</AlertDescription>
        </Alert>
      ) : null}
      <p id={noteId} className="m-0 text-xs leading-relaxed text-text-dim">
        {SUPABASE_CONFIGURED
          ? "One email when it opens. No newsletter, and your address is never shared."
          : WAITLIST_UNAVAILABLE}
      </p>
    </form>
  );
}
