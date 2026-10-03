import { useState } from "react";
import { Link } from "react-router-dom";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, apiGet, apiPost } from "../../api/client";
import { usePoll } from "../../hooks/usePoll";

/**
 * Start, pause and stop the app's own loop. The person sets two limits —
 * how long, and how many applications may be submitted — and nothing runs
 * until they press Start. What it may do is decided in Settings, not here.
 */

type Cycle = {
  cycle: number;
  at: string;
  result: "ran" | "skipped" | "failed";
  detail: string;
  run_id: string | null;
  submits: number;
  apps: number;
  tail: string | null;
};

type Status = {
  state: "idle" | "running" | "paused" | "stopping" | "finished";
  reason: string | null;
  profile: { hours: number; max_submits: number } | null;
  started_at: string | null;
  ends_at: string | null;
  cycles: number;
  submits_used: number;
  consecutive_failures: number;
  current_run_id: string | null;
  last: Cycle | null;
  recent: Cycle[];
};

const STATE_WORD: Record<Status["state"], string> = {
  idle: "not running",
  running: "applying",
  paused: "paused",
  stopping: "stopping",
  finished: "finished",
};

export function SupervisorCard(): JSX.Element {
  const status = usePoll<Status>(() => apiGet<Status>("/api/supervisor/status"), 3000);
  const [hours, setHours] = useState("2");
  const [submits, setSubmits] = useState("5");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = status.data;
  const live = s?.state === "running" || s?.state === "paused" || s?.state === "stopping";

  const act = async (path: string, body?: unknown): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await apiPost(`/api/supervisor/${path}`, body ?? {});
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      status.refresh();
    }
  };

  const start = (): Promise<void> =>
    act("start", { hours: Number(hours), max_submits: Math.round(Number(submits)) });

  const validHours = Number(hours) >= 0.25 && Number(hours) <= 12;
  const validSubmits = Number.isInteger(Number(submits)) && Number(submits) >= 1 && Number(submits) <= 50;

  return (
    <Card data-tour="start" className="data-[tour-active=true]:ring-2 data-[tour-active=true]:ring-accent-brand">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-baseline gap-3 font-display text-2xl font-light">
          Apply for me
          <Badge variant={s?.state === "running" ? "default" : "outline"}>{s ? STATE_WORD[s.state] : "…"}</Badge>
        </CardTitle>
        <CardDescription>
          Dispatch works through your queue on its own, inside the limits you set here. It stops at whichever comes
          first, and whenever you press Stop.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>
              {error}{" "}
              {/Settings/.test(error) ? (
                <Link className="underline" to="/settings">
                  Open settings
                </Link>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {s?.reason && s.state !== "idle" ? (
          <Alert variant={s.state === "paused" ? "destructive" : "default"}>
            <AlertTitle>{STATE_WORD[s.state]}</AlertTitle>
            <AlertDescription>{s.reason}</AlertDescription>
          </Alert>
        ) : null}

        {live && s ? (
          <>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
              <Figure label="submitted" value={`${s.submits_used} of ${s.profile?.max_submits ?? "?"}`} />
              <Figure label="cycles" value={String(s.cycles)} />
              <Figure label="until" value={s.ends_at ? new Date(s.ends_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—"} />
              <Figure label="failed in a row" value={String(s.consecutive_failures)} />
            </dl>
            <div className="flex flex-wrap gap-3">
              {s.state === "running" ? (
                <Button variant="outline" disabled={busy} onClick={() => void act("pause")}>
                  Pause after this one
                </Button>
              ) : null}
              {s.state === "paused" ? (
                <Button disabled={busy} onClick={() => void act("resume")}>
                  Resume
                </Button>
              ) : null}
              <Button variant="destructive" disabled={busy || s.state === "stopping"} onClick={() => void act("stop")}>
                Stop now
              </Button>
              {s.current_run_id ? (
                <Button asChild variant="ghost">
                  <Link to={`/runs/${s.current_run_id}`}>Watch this application</Link>
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <form
            className="flex flex-wrap items-end gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
          >
            <div className="flex w-28 flex-col gap-1.5">
              <Label htmlFor="supervisor-hours">Hours</Label>
              <Input id="supervisor-hours" inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} aria-invalid={!validHours} />
            </div>
            <div className="flex w-36 flex-col gap-1.5">
              <Label htmlFor="supervisor-submits">Submit at most</Label>
              <Input id="supervisor-submits" inputMode="numeric" value={submits} onChange={(e) => setSubmits(e.target.value)} aria-invalid={!validSubmits} />
            </div>
            <Button type="submit" disabled={busy || !validHours || !validSubmits}>
              {busy ? "Starting…" : "Start"}
            </Button>
            <span className="text-sm text-text-dim">Up to 12 hours and 50 applications.</span>
          </form>
        )}

        {s && s.recent.length > 0 ? (
          <details className="text-sm">
            <summary className="cursor-pointer font-heavy">What it did</summary>
            <ol className="mt-3 flex flex-col gap-1.5">
              {s.recent
                .slice(-8)
                .reverse()
                .map((c) => (
                  <li key={`${c.cycle}-${c.at}`} className="flex flex-wrap items-baseline gap-2">
                    <span className="font-mono text-2xs text-text-faint">
                      {new Date(c.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </span>
                    <Badge variant={c.result === "failed" ? "destructive" : "outline"}>{c.result}</Badge>
                    <span className="text-text-dim">{c.detail}</span>
                    {c.tail ? <span className="text-text-faint">· outreach: {c.tail}</span> : null}
                  </li>
                ))}
            </ol>
          </details>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Figure(props: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex flex-col">
      <dt className="font-mono text-2xs uppercase tracking-widest text-text-faint">{props.label}</dt>
      <dd className="font-display text-3xl font-light leading-tight">{props.value}</dd>
    </div>
  );
}
