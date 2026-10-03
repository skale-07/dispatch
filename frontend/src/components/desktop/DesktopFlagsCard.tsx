import { useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { ApiError, apiGet, apiPost } from "../../api/client";
import { usePoll } from "../../hooks/usePoll";
import { desktopBridge, FLAG_LABELS, type MirrorStatus } from "../../lib/desktop";

/**
 * What Dispatch may do on this computer. In the desktop app these switches
 * ARE the ceiling an operator's env file provides in a checkout: a run can
 * narrow them and never widen them. Everything is off until switched on,
 * and the ones this build cannot offer say why.
 */

type FlagRow = {
  key: string;
  state: "on" | "off" | "forced_off";
  user_settable: boolean;
  reason: string | null;
};

type SettingsView = {
  settings: { live_mode: boolean; share_status?: boolean; windows_out_of_the_way?: boolean; flags: Record<string, boolean> };
  problems: string[];
  flags: FlagRow[];
};

export function DesktopFlagsCard(): JSX.Element {
  const view = usePoll<SettingsView>(() => apiGet<SettingsView>("/api/desktop/settings"), 0);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = view.data;
  const [mirror, setMirror] = useState<MirrorStatus | null>(null);
  const sharing = data?.settings.share_status === true;
  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge?.mirror) return;
    let alive = true;
    void bridge.mirror.status().then((s) => {
      if (alive) setMirror(s);
    });
    return () => {
      alive = false;
    };
  }, [sharing]);

  const save = async (key: string, body: Record<string, unknown>): Promise<void> => {
    setSaving(key);
    setError(null);
    try {
      await apiPost("/api/desktop/settings", body);
      view.refresh();
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  // In the order a person meets them (open the page, fill, submit, …), not the engine's.
  const order = Object.keys(FLAG_LABELS);
  const rank = (key: string): number => (order.indexOf(key) === -1 ? order.length : order.indexOf(key));
  const settable = (data?.flags.filter((f) => f.user_settable) ?? []).sort((a, b) => rank(a.key) - rank(b.key));
  const unavailable = data?.flags.filter((f) => !f.user_settable) ?? [];

  return (
    <Card data-tour="permissions" className="data-[tour-active=true]:ring-2 data-[tour-active=true]:ring-accent-brand">
      <CardHeader>
        <CardTitle className="font-display text-2xl font-light">What Dispatch may do</CardTitle>
        <CardDescription>
          Everything starts off. A change applies to the next run, not one already going.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {data?.problems.map((p) => (
          <Alert key={p}>
            <AlertDescription>{p}</AlertDescription>
          </Alert>
        ))}
        {data === null ? (
          <p className="text-sm text-text-faint">Reading settings…</p>
        ) : (
          <>
            <Alert variant={data.settings.live_mode ? "destructive" : "default"}>
              <AlertTitle className="flex items-center gap-3">
                <Checkbox
                  id="desktop-live-mode"
                  checked={data.settings.live_mode}
                  disabled={saving !== null}
                  onCheckedChange={(next) => void save("live_mode", { live_mode: next === true })}
                />
                <Label htmlFor="desktop-live-mode" className="font-heavy">
                  Real applications
                </Label>
                <Badge variant="outline">{data.settings.live_mode ? "on" : "practice only"}</Badge>
              </AlertTitle>
              <AlertDescription>
                Off, Dispatch rehearses: it opens forms and shows what it would enter, and submits nothing.
              </AlertDescription>
            </Alert>

            <ul className="flex flex-col divide-y divide-border-token">
              {settable.map((flag) => {
                const text = FLAG_LABELS[flag.key] ?? { label: flag.key, detail: "" };
                const id = `desktop-flag-${flag.key}`;
                return (
                  <li key={flag.key} className="flex items-start gap-3 py-3">
                    <Checkbox
                      id={id}
                      className="mt-1"
                      checked={flag.state === "on"}
                      disabled={saving !== null}
                      onCheckedChange={(next) => void save(flag.key, { flags: { [flag.key]: next === true } })}
                    />
                    <div className="flex flex-col gap-0.5">
                      <Label htmlFor={id} className="font-heavy">
                        {text.label}
                      </Label>
                      <span className="text-sm text-text-dim">{text.detail}</span>
                      <span className="font-mono text-2xs text-text-faint">{flag.key}</span>
                    </div>
                  </li>
                );
              })}
            </ul>

            <div className="flex items-start gap-3 border-t border-border-token pt-4">
              <Checkbox
                id="desktop-windows-away"
                className="mt-1"
                checked={data.settings.windows_out_of_the_way !== false}
                disabled={saving !== null}
                onCheckedChange={(next) => void save("windows_out_of_the_way", { windows_out_of_the_way: next === true })}
              />
              <div className="flex flex-col gap-0.5">
                <Label htmlFor="desktop-windows-away" className="font-heavy">
                  Keep the browser windows out of the way
                </Label>
                <span className="text-sm text-text-dim">
                  While Dispatch applies, the JobRight and Gmail windows sit minimised on the taskbar. Setup has a
                  "Show the window" button for when you need one — signing in, a CAPTCHA, a code. The windows are never
                  hidden from the sites: they see an ordinary browser.
                </span>
              </div>
            </div>

            <div className="flex items-start gap-3 border-t border-border-token pt-4">
              <Checkbox
                id="desktop-share-status"
                className="mt-1"
                checked={data.settings.share_status === true}
                disabled={saving !== null || (mirror !== null && !mirror.available && !sharing)}
                onCheckedChange={(next) => void save("share_status", { share_status: next === true })}
              />
              <div className="flex flex-col gap-0.5">
                <Label htmlFor="desktop-share-status" className="font-heavy">
                  Show my applications on the web
                </Label>
                <span className="text-sm text-text-dim">
                  Sends the company, role and status of each application to your own account. Never your answers,
                  your profile, anything about your emails or contacts, or a screenshot. Nothing is sent while this
                  is off, and it switches off when you sign out.
                </span>
                {mirror !== null && !mirror.available ? (
                  <span className="text-sm text-text-dim">Not available: {mirror.unavailable_reason}.</span>
                ) : null}
                {mirror !== null && mirror.available && sharing && mirror.last_result !== null ? (
                  <span className="text-sm text-text-dim">
                    {mirror.last_result === "sent"
                      ? "Last sent " + new Date(mirror.last_at ?? "").toLocaleString() + "."
                      : "Last attempt did not go through: " + (mirror.last_problem ?? "unknown") + "."}
                    {mirror.held ? " Stopped after repeated failures — switch this off and on to try again." : ""}
                  </span>
                ) : null}
              </div>
            </div>

            {unavailable.length > 0 ? (
              <details className="text-sm text-text-dim">
                <summary className="cursor-pointer font-heavy">Not available in the desktop app</summary>
                <ul className="mt-3 flex flex-col gap-2">
                  {unavailable.map((flag) => (
                    <li key={flag.key}>
                      <span className="font-mono text-2xs text-text-faint">{flag.key}</span> — {flag.reason}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
