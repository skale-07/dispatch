import { useId, useState, type FormEvent } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Reveal, RevealItem } from "../components/Animated";
import { DispatchMark } from "../components/DispatchMark";
import { Icon } from "../components/Icon";
import { Atmosphere } from "../components/public/Atmosphere";
import { Display, Heavy } from "../components/public/Display";
import { Eyebrow } from "../components/public/Eyebrow";
import { LOOP_STATIONS, RITUAL_CLOSE, RITUAL_ITEMS } from "../components/story/StoryCards";
import { useTheme } from "../hooks/useTheme";
import { SUPABASE_ANON_KEY, SUPABASE_CONFIGURED, SUPABASE_URL } from "../lib/appConfig";
import { usePageTitle } from "./usePageTitle";
import { joinWaitlist, WAITLIST_EMAIL_MAX, WAITLIST_UNAVAILABLE } from "./waitlist";

/**
 * What the public reaches before the product is open: the story, and one
 * thing to do — leave an email address.
 *
 * There is no sign-in here, no account, no route to one, and no session
 * in the browser. Every path shows this page, so an old link to /signup
 * or an invite link lands somewhere that makes sense instead of on a
 * "not found". The full app mounts only in a build that asks for it
 * (VITE_PUBLIC_APP_ENABLED, lib/appConfig.ts).
 *
 * Honesty rules carried over from the landing page: no invented numbers,
 * no user counts, no dates promised.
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
          <a href="#how" className="inline-flex min-h-11 items-center">
            How it works
          </a>
          <a href="#join" className="inline-flex min-h-11 items-center">
            Join the waitlist
          </a>
        </nav>
      </header>

      <main className="public-main" id="main">
        <div className="flex flex-col gap-10 sm:gap-14">
          <Atmosphere grid className="rounded-lg border border-border">
            <Reveal as="section" className="flex flex-col gap-6 px-5 py-10 sm:px-10 sm:py-16">
              <RevealItem>
                <Eyebrow>an agent for the forms · opening soon</Eyebrow>
              </RevealItem>
              <RevealItem>
                <Display as="h1">
                  Applying to jobs is a <Heavy>part-time job.</Heavy>
                </Display>
              </RevealItem>
              <RevealItem as="p" className="m-0 max-w-2xl text-base leading-relaxed text-text-dim sm:text-lg">
                You didn&apos;t sign up for that one. Dispatch works the worst part of the hunt — the forms — while
                you&apos;re in class, at practice, or asleep. It applies on real employer sites from a profile you
                write once, drafts intro emails to real people inside the companies, and keeps a screenshot receipt
                for everything it does in your name.
              </RevealItem>
              <RevealItem>
                <WaitlistForm id="join" />
              </RevealItem>
            </Reveal>
          </Atmosphere>

          <section className="flex flex-col gap-5">
            <Eyebrow as="h2">you know the ritual</Eyebrow>
            <ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2">
              {RITUAL_ITEMS.map((item) => (
                <li key={item.text} className="flex gap-3 text-base leading-relaxed text-text">
                  <Icon name={item.icon} size={16} className="mt-1 shrink-0 text-text-faint" />
                  <span>{item.text}</span>
                </li>
              ))}
            </ul>
            <p className="m-0 max-w-2xl text-base leading-relaxed text-text-dim">{RITUAL_CLOSE}</p>
          </section>

          <section id="how" className="flex scroll-mt-20 flex-col gap-5">
            <Eyebrow as="h2">what Dispatch does while you live</Eyebrow>
            <ol className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-4">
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
                <Eyebrow>not open yet</Eyebrow>
                <Display as="h2" size="section">
                  Be there <Heavy>when it opens.</Heavy>
                </Display>
                <p className="m-0 max-w-2xl text-base leading-relaxed text-text-dim">
                  Dispatch is being tested on real applications before anyone else is let in. Leave your address and
                  you will hear from us when there is a place for you.
                </p>
                <WaitlistForm />
              </CardContent>
            </Card>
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
