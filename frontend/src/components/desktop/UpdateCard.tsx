import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { desktopBridge, type UpdateState } from "../../lib/desktop";

/**
 * Updates. The app downloads a new version in the background and installs
 * it when it is next closed; it never restarts by itself. The button here
 * is for a person who wants it now, and the shell refuses it while an
 * application is being worked on.
 */

function sentence(s: UpdateState): string {
  switch (s.phase) {
    case "off":
      return `Updates are off: ${s.reason}.`;
    case "checking":
      return "Looking for a newer version…";
    case "downloading":
      return `Downloading ${s.version} — ${s.percent}%.`;
    case "ready":
      return s.waiting_for
        ? `${s.version} is ready. It will install when you close Dispatch — not now, because ${s.waiting_for}.`
        : `${s.version} is ready. It installs when you close Dispatch, or now if you like.`;
    case "failed":
      return `Could not check: ${s.message}.`;
    case "idle":
      return s.checked_at ? `You have the newest version (checked ${new Date(s.checked_at).toLocaleString()}).` : "Not checked yet.";
  }
}

export function UpdateCard(): JSX.Element | null {
  const bridge = desktopBridge();
  const [state, setState] = useState<UpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge?.update) return;
    let alive = true;
    const read = (): void => {
      void bridge.update.status().then((s) => {
        if (alive) setState(s);
      });
    };
    read();
    const timer = setInterval(read, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [bridge]);

  if (!bridge?.update) return null;

  const check = async (): Promise<void> => {
    setBusy(true);
    setRefused(null);
    try {
      setState(await bridge.update.check());
    } finally {
      setBusy(false);
    }
  };

  const install = async (): Promise<void> => {
    setBusy(true);
    setRefused(null);
    try {
      const result = await bridge.update.install();
      if (!result.ok) setRefused(result.reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-baseline gap-3 font-display text-2xl font-light">
          Updates
          <Badge variant="outline">version {bridge.version}</Badge>
        </CardTitle>
        <CardDescription>{state ? sentence(state) : "…"}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {refused ? (
          <Alert variant="destructive">
            <AlertDescription>Not now: {refused}.</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-3">
          <Button
            variant="outline"
            disabled={busy || state === null || state.phase === "off" || state.phase === "checking" || state.phase === "downloading"}
            onClick={() => void check()}
          >
            Check now
          </Button>
          {state?.phase === "ready" ? (
            <Button disabled={busy || state.waiting_for !== null} onClick={() => void install()}>
              Restart and install
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
