import { Suspense, lazy } from "react";
import { CONSOLE_ENABLED, PUBLIC_APP_ENABLED } from "./lib/appConfig";
import { WaitlistApp } from "./public/WaitlistApp";

/**
 * Surface switch. A build that sets nothing is the WAITLIST: the story
 * and one form, with no sign-in and no route to one. The other two
 * surfaces each mount only when the build asks for them by name, and
 * both are loaded lazily, so a visitor to the waitlist never downloads
 * either:
 *
 *   VITE_PUBLIC_APP_ENABLED=true   the full consumer app (sign-in,
 *                                  onboarding, dashboard)
 *   VITE_CONSOLE_ENABLED=true      the internal operator console (an
 *                                  operator's machine, the desktop app)
 */
// Each flag is a constant at build time. Written this way, a build that
// does not set a flag does not even produce that surface's files, so the
// waitlist that is published contains no sign-in code to find.
const ConsoleApp = CONSOLE_ENABLED
  ? lazy(() => import("./ConsoleApp").then((m) => ({ default: m.ConsoleApp })))
  : null;
const PublicApp = PUBLIC_APP_ENABLED
  ? lazy(() => import("./public/PublicApp").then((m) => ({ default: m.PublicApp })))
  : null;

export function App(): JSX.Element {
  if (ConsoleApp) {
    return (
      <Suspense fallback={<p className="faint">Loading console…</p>}>
        <ConsoleApp />
      </Suspense>
    );
  }
  if (PublicApp) {
    return (
      <Suspense fallback={<p className="faint">Loading…</p>}>
        <PublicApp />
      </Suspense>
    );
  }
  return <WaitlistApp />;
}
