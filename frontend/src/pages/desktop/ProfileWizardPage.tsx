import { Link } from "react-router-dom";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useDesktopSession } from "../../lib/desktopSession";
import { OnboardingPage } from "../../public/onboarding/OnboardingPage";

/**
 * The profile wizard, inside the desktop app. It is the same wizard the
 * web app has — same steps, same checks, same rows — reached with the
 * session the app already holds, so nobody signs in twice or leaves the
 * app to describe themselves.
 */
export function ProfileWizardPage(): JSX.Element {
  const { status, ready, problem, retry } = useDesktopSession();

  if (status === null && !problem) return <p className="text-sm text-text-faint">Checking who is signed in…</p>;
  if (status !== null && !status.signed_in) {
    return (
      <Alert className="max-w-xl">
        <AlertTitle>Sign in first</AlertTitle>
        <AlertDescription className="flex flex-col gap-3">
          Your profile is kept under your account, so Dispatch needs to know whose it is.
          <span>
            <Button asChild>
              <Link to="/setup">Go to Setup</Link>
            </Button>
          </span>
        </AlertDescription>
      </Alert>
    );
  }
  if (problem) {
    return (
      <Alert variant="destructive" className="max-w-xl">
        <AlertTitle>Your account could not be reached</AlertTitle>
        <AlertDescription className="flex flex-col gap-3">
          {problem}
          <span>
            <Button variant="outline" onClick={retry}>
              Try again
            </Button>
          </span>
        </AlertDescription>
      </Alert>
    );
  }
  if (!ready) return <p className="text-sm text-text-faint">Connecting to your account…</p>;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 pb-16 pt-6" data-tour="wizard">
      <OnboardingPage />
    </div>
  );
}
