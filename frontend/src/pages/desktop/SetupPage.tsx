import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Reveal, RevealItem } from "../../components/Animated";
import { ApiError, apiGet, apiPost } from "../../api/client";
import { usePoll } from "../../hooks/usePoll";
import { useRunEvents } from "../../hooks/useRunEvents";
import { desktopBridge, type CloudStatus } from "../../lib/desktop";
import { useDesktopSession } from "../../lib/desktopSession";
import { useTour } from "../../components/desktop/Tour";
import { createTransientClient } from "../../lib/supabaseClient";

/**
 * First run inside the desktop app: sign in, connect the two browser
 * windows, done. Every step says what it found rather than what it hopes —
 * a window that is not open is "not open", a sign-in that was not checked
 * is "not checked".
 *
 * The page never keeps the session. After the code is accepted it is
 * handed to the shell once and dropped.
 */

type WindowKind = "jobright" | "gmail";

type WindowStatus = {
  kind: WindowKind;
  cdp_url: string;
  reachable: boolean;
  browser: { channel: string; path: string } | null;
  profile_exists: boolean;
  problem?: string;
};

const message = (err: unknown): string =>
  err instanceof ApiError || err instanceof Error ? err.message : String(err);

export function SetupPage(): JSX.Element {
  const bridge = desktopBridge();
  // Shared with the profile wizard and the tour: one answer to "who is signed in".
  const { status: cloud, setStatus: setCloud } = useDesktopSession();

  if (!bridge) {
    return (
      <Alert variant="destructive">
        <AlertTitle>This page belongs to the desktop app</AlertTitle>
        <AlertDescription>Open Dispatch from your applications, not in a browser tab.</AlertDescription>
      </Alert>
    );
  }

  return (
    <Reveal as="section" className="mx-auto flex max-w-3xl flex-col gap-8 pb-16">
      <RevealItem as="div" className="flex flex-col gap-2 pt-6">
        <p className="font-mono text-xs uppercase tracking-[0.3em] text-text-faint">setup · five steps</p>
        <h1 className="font-display text-5xl font-light leading-none tracking-tight text-text">
          Your machine, <span className="font-heavy text-accent-brand">your</span> accounts.
        </h1>
        <p className="max-w-xl text-sm text-text-dim">
          Dispatch works in a browser window on this computer, signed in as you. Nothing you sign into here leaves it.
        </p>
      </RevealItem>

      <RevealItem>
        <SignInStep status={cloud} onStatus={setCloud} />
      </RevealItem>
      <RevealItem>
        <ProfileStep signedIn={cloud?.signed_in === true} />
      </RevealItem>
      <RevealItem>
        <WindowStep
          index={3}
          kind="jobright"
          title="Connect JobRight"
          blurb="Dispatch reads your JobRight feed and applies from it. Open the window, sign in to JobRight, then check."
        />
      </RevealItem>
      <RevealItem>
        <WindowStep
          index={4}
          kind="gmail"
          title="Connect Gmail"
          optional
          blurb="Only for outreach drafts and emailed sign-in codes. Drafts are saved for you to read; Dispatch never sends."
        />
      </RevealItem>
      <RevealItem>
        <Card>
          <CardHeader>
            <StepHeading index={5} title="Choose what Dispatch may do" />
            <CardDescription>
              Everything starts switched off, and nothing is submitted until you turn that on.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline">
              <Link to="/settings">Open settings</Link>
            </Button>
          </CardContent>
        </Card>
      </RevealItem>
      <RevealItem as="p" className="font-mono text-2xs text-text-faint">
        Dispatch {bridge.version} · {bridge.platform}
      </RevealItem>
    </Reveal>
  );
}

/** The tour rings the card it is talking about. */
const TOUR_RING = "data-[tour-active=true]:ring-2 data-[tour-active=true]:ring-accent-brand";

function StepHeading(props: { index: number; title: string; optional?: boolean; done?: boolean }): JSX.Element {
  return (
    <CardTitle className="flex items-baseline gap-3 font-display text-2xl font-light">
      <span className="font-mono text-xs font-heavy text-accent-brand">0{props.index}</span>
      {props.title}
      {props.optional ? <Badge variant="outline">optional</Badge> : null}
      {props.done ? <Badge>done</Badge> : null}
    </CardTitle>
  );
}

function SignInStep(props: { status: CloudStatus | null; onStatus: (s: CloudStatus) => void }): JSX.Element {
  const bridge = desktopBridge();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [stage, setStage] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = props.status;
  const tour = useTour();
  const asked = stage === "code";
  const { report } = tour;
  useEffect(() => {
    report({ codeRequested: asked });
  }, [asked, report]);

  if (!bridge) return <></>;

  const client = async () => {
    const cfg = await bridge.cloud.config();
    if (!cfg.supabase_url || !cfg.supabase_anon_key) throw new Error("This build has no account service configured.");
    return createTransientClient(cfg.supabase_url, cfg.supabase_anon_key);
  };

  const attempt = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const sendCode = (): Promise<void> =>
    attempt(async () => {
      const { error: failed } = await (await client()).auth.signInWithOtp({ email: email.trim() });
      if (failed) throw new Error(failed.message);
      setStage("code");
    });

  const confirmCode = (): Promise<void> =>
    attempt(async () => {
      const { data, error: failed } = await (await client()).auth.verifyOtp({
        email: email.trim(),
        token: code.trim(),
        type: "email",
      });
      if (failed) throw new Error(failed.message);
      const session = data.session;
      if (!session || typeof session.expires_at !== "number") throw new Error("The code was accepted but no session came back.");
      const kept = await bridge.cloud.setSession({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: session.expires_at,
      });
      props.onStatus(kept.status);
      if (!kept.ok) throw new Error(kept.error ?? "Sign-in could not be completed.");
      setCode("");
      setStage("email");
    });

  return (
    <Card data-tour="sign-in" className={TOUR_RING}>
      <CardHeader>
        <StepHeading index={1} title="Sign in" done={status?.signed_in === true} />
        <CardDescription>
          {status?.signed_in
            ? `Signed in as ${status.email ?? "you"}.`
            : "We email you a short code. There is no password to remember."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {status?.problem ? (
          <Alert variant="destructive">
            <AlertTitle>Sign-in is not available on this computer</AlertTitle>
            <AlertDescription>{status.problem}</AlertDescription>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {status?.problem ? null : status?.signed_in ? (
          <div>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void attempt(async () => props.onStatus(await bridge.cloud.signOut()))}
            >
              Sign out
            </Button>
          </div>
        ) : stage === "email" ? (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void sendCode();
            }}
          >
            <div className="flex min-w-64 flex-1 flex-col gap-1.5">
              <Label htmlFor="setup-email">Email</Label>
              <Input
                id="setup-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={busy || email.trim() === ""}>
              {busy ? "Sending…" : "Email me a code"}
            </Button>
            {/* A code asked for a moment ago is still good for an hour: no need to send another. */}
            <Button type="button" variant="ghost" disabled={busy || email.trim() === ""} onClick={() => setStage("code")}>
              I already have a code
            </Button>
          </form>
        ) : (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void confirmCode();
            }}
          >
            <div className="flex min-w-40 flex-col gap-1.5">
              <Label htmlFor="setup-code">Code sent to {email.trim()}</Label>
              <Input
                id="setup-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                className="font-mono tracking-[0.4em]"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={busy || code.trim().length < 6}>
              {busy ? "Checking…" : "Sign in"}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setStage("email")}>
              Use another email
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

type ProfileOnDevice = {
  profile: boolean;
  about_me: boolean;
  persona: boolean;
  default_resume: boolean;
  screener_bank: boolean;
  pulled_at: string | null;
};

type PullResult = {
  ready: boolean;
  reason: string | null;
  written: string[];
  downloaded: string[];
  kept: string[];
  notes: string[];
  persona: "present" | "absent";
  persona_reason: string | null;
};

function ProfileStep(props: { signedIn: boolean }): JSX.Element {
  const status = usePoll<ProfileOnDevice>(() => apiGet<ProfileOnDevice>("/api/desktop/profile/status"), 0);
  const session = useDesktopSession();
  const location = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PullResult | null>(null);
  const [finished, setFinished] = useState<boolean | null>(null);
  const s = status.data;
  const done = s?.profile === true && s.default_resume;

  const { profileFinished, ready } = session;
  useEffect(() => {
    let alive = true;
    void profileFinished().then((answer) => {
      if (alive) setFinished(answer);
    });
    return () => {
      alive = false;
    };
  }, [profileFinished, ready]);

  const pull = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setResult(await apiPost<PullResult>("/api/desktop/profile/pull", {}));
    } catch (err) {
      setResult(null);
      setError(message(err));
    } finally {
      setBusy(false);
      status.refresh();
    }
  };

  // Arriving straight from a finished profile: copy it without being asked. Once.
  const arrivedFinished = (location.state as { profileSaved?: boolean } | null)?.profileSaved === true;
  const copied = useRef(false);
  useEffect(() => {
    if (!arrivedFinished || copied.current || !props.signedIn) return;
    copied.current = true;
    void pull();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrivedFinished, props.signedIn]);

  const have = (ok: boolean | undefined, label: string): JSX.Element => (
    <Badge variant={ok ? "default" : "outline"}>{ok ? label : `no ${label}`}</Badge>
  );

  return (
    <Card data-tour="profile" className={TOUR_RING}>
      <CardHeader>
        <StepHeading index={2} title="Your profile" done={done} />
        <CardDescription>
          Who you are, your resume, and how you answer the questions forms ask. Dispatch fills forms from this and from
          nothing else. You write it once, here; it is then copied to this computer.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {result && !result.ready && result.reason ? (
          <Alert>
            <AlertDescription>{result.reason}</AlertDescription>
          </Alert>
        ) : null}
        {result && result.ready ? (
          <Alert>
            <AlertTitle>
              Copied {result.written.length} {result.written.length === 1 ? "file" : "files"}
              {result.downloaded.length > 0 ? `, downloaded ${result.downloaded.length}` : ""}
              {result.kept.length > 0 ? `, kept ${result.kept.length} already here` : ""}
            </AlertTitle>
            <AlertDescription>
              <ul className="flex list-disc flex-col gap-1 pl-5">
                {result.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
                {result.persona === "absent" && result.persona_reason ? (
                  <li>no outreach profile: {result.persona_reason}</li>
                ) : null}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={finished ? "default" : "outline"}>
            {finished === null ? "profile: not checked" : finished ? "profile finished" : "profile not finished"}
          </Badge>
          {have(s?.profile, "details")}
          {have(s?.default_resume, "resume")}
          {have(s?.about_me, "about me")}
          {have(s?.screener_bank, "answers")}
          {s?.pulled_at ? (
            <span className="font-mono text-2xs text-text-faint">copied {new Date(s.pulled_at).toLocaleString()}</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {props.signedIn ? (
            <Button asChild variant={finished ? "outline" : "default"}>
              <Link to="/onboarding">{finished ? "Edit my profile" : "Build my profile"}</Link>
            </Button>
          ) : (
            // A link cannot be disabled; signed out, this is a button that is.
            <Button disabled>Build my profile</Button>
          )}
          <Button
            variant={finished && !done ? "default" : "outline"}
            disabled={busy || !props.signedIn || finished === false}
            onClick={() => void pull()}
          >
            {busy ? "Copying…" : s?.profile ? "Copy again" : "Copy it to this computer"}
          </Button>
          {!props.signedIn ? <span className="text-sm text-text-dim">Sign in first.</span> : null}
        </div>
      </CardContent>
    </Card>
  );
}

function WindowStep(props: {
  index: number;
  kind: WindowKind;
  title: string;
  blurb: string;
  optional?: boolean;
}): JSX.Element {
  const status = usePoll<WindowStatus>(
    () => apiGet<WindowStatus>(`/api/desktop/chrome/${props.kind}/status`),
    4000,
  );
  const [runId, setRunId] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = useRunEvents(runId);
  const run = check.run;
  const checking = run !== null && ["pending", "running", "awaiting_confirmation"].includes(run.status);
  const verified = run?.status === "succeeded";
  const s = status.data;
  const { report } = useTour();
  const kind = props.kind;
  useEffect(() => {
    report(kind === "jobright" ? { jobrightVerified: verified } : { gmailVerified: verified });
  }, [kind, verified, report]);

  const attempt = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await work();
      status.refresh();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-tour={props.kind} className={TOUR_RING}>
      <CardHeader>
        <StepHeading
          index={props.index}
          title={props.title}
          done={verified}
          {...(props.optional ? { optional: true } : {})}
        />
        <CardDescription>{props.blurb}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {s?.problem ? (
          <Alert variant="destructive">
            <AlertTitle>No browser found</AlertTitle>
            <AlertDescription>{s.problem}</AlertDescription>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {run && run.status !== "succeeded" && !checking ? (
          <Alert variant="destructive">
            <AlertTitle>Not signed in yet</AlertTitle>
            <AlertDescription>
              {run.error ?? "The check did not find a signed-in session."} Finish signing in inside the window, then
              check again.
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant={s?.reachable ? "default" : "outline"}>
            {s === null ? "looking…" : s.reachable ? "window open" : "window not open"}
          </Badge>
          <Badge variant={verified ? "default" : "outline"}>
            {verified ? "signed in" : checking ? "checking…" : "not checked"}
          </Badge>
          {s?.browser ? <span className="font-mono text-2xs text-text-faint">{s.browser.channel}</span> : null}
        </div>
        <div className="flex flex-wrap gap-3">
          <Button
            variant={s?.reachable ? "outline" : "default"}
            disabled={busy || s === null || s.browser === null || s.reachable}
            onClick={() => void attempt(async () => void (await apiPost(`/api/desktop/chrome/${props.kind}/open`, {})))}
          >
            Open the window
          </Button>
          <Button
            disabled={busy || checking || !s?.reachable}
            onClick={() =>
              void attempt(async () => {
                const started = await apiPost<{ run_id: string }>(`/api/desktop/chrome/${props.kind}/verify`, {});
                setRunId(started.run_id);
              })
            }
          >
            {checking ? "Checking…" : "I've signed in — check"}
          </Button>
          {/* While the loop works the window sits minimised; this brings it to the front. */}
          <Button
            variant="ghost"
            disabled={busy || !s?.reachable}
            onClick={() => void attempt(async () => void (await apiPost(`/api/desktop/chrome/${props.kind}/show`, {})))}
          >
            Show the window
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
