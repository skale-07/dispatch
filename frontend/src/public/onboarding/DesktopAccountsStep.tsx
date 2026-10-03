import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StepActions, type StepProps } from "./StepChrome";

/**
 * The "Integrations" step, inside the desktop app. On the web this step
 * asked a server to open a browser for the person; there is no such
 * server now. In the app, JobRight and Gmail are signed in to in the
 * person's own browser window, on the Setup page — so this step has
 * nothing to collect and says where that happens instead.
 */
export function DesktopAccountsStep(props: StepProps): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle className="font-display text-2xl font-light">Nothing to do here</CardTitle>
          <CardDescription>
            JobRight and Gmail are connected on the Setup page, in a browser window on this computer that you sign in
            to yourself. Dispatch never sees those passwords, and nothing about them is stored in your profile.
          </CardDescription>
        </CardHeader>
        <CardContent className="text-sm text-text-dim">Finish your profile first; Setup is the next stop after it.</CardContent>
      </Card>
      <StepActions
        goBack={props.goBack}
        onNext={() => void props.goNext()}
        status={<p className="m-0 font-mono text-xs text-text-dim">connected later, on the Setup page</p>}
      />
    </div>
  );
}
