/**
 * The desktop shell's bridge, typed. It exists only inside the desktop
 * app (desktop/main/preload.cjs puts it on `window`); in a browser tab
 * `desktopBridge()` is null and every caller must handle that.
 *
 * The page never holds the user's session: after sign-in it hands the
 * session to the shell once, and the shell keeps and renews it.
 */

export type CloudStatus = {
  signed_in: boolean;
  email: string | null;
  user_id: string | null;
  expires_at: number | null;
  /** Why sign-in cannot work on this machine, when it cannot. */
  problem: string | null;
};

export type CloudConfig = { supabase_url: string; supabase_anon_key: string };

export type SessionHandover = { access_token: string; refresh_token: string; expires_at: number };

export type UpdateState =
  | { phase: "off"; reason: string }
  | { phase: "idle"; checked_at: string | null }
  | { phase: "checking" }
  | { phase: "downloading"; version: string; percent: number }
  | { phase: "ready"; version: string; waiting_for: string | null }
  | { phase: "failed"; message: string; checked_at: string };

export type MirrorStatus = {
  last_at: string | null;
  last_result: "sent" | "failed" | "refused" | null;
  last_problem: string | null;
  consecutive_failures: number;
  held: boolean;
  available: boolean;
  unavailable_reason: string | null;
};

export type DesktopBridge = {
  consoleToken: string | null;
  version: string;
  platform: string;
  devMode: boolean;
  openExternal: (url: string) => Promise<boolean>;
  update: {
    status: () => Promise<UpdateState>;
    check: () => Promise<UpdateState>;
    install: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  };
  mirror?: { status: () => Promise<MirrorStatus> };
  cloud: {
    config: () => Promise<CloudConfig>;
    status: () => Promise<CloudStatus>;
    setSession: (session: SessionHandover) => Promise<{ ok: boolean; error?: string; status: CloudStatus }>;
    signOut: () => Promise<CloudStatus>;
  };
};

declare global {
  interface Window {
    dispatchDesktop?: DesktopBridge;
  }
}

export function desktopBridge(): DesktopBridge | null {
  return typeof window !== "undefined" && window.dispatchDesktop ? window.dispatchDesktop : null;
}

/** What each capability means to the person turning it on. */
export const FLAG_LABELS: Record<string, { label: string; detail: string }> = {
  AUTOMATION_ENABLED: { label: "Run on its own", detail: "Work through your queue without you starting each application." },
  NAVIGATION_ENABLED: { label: "Open application pages", detail: "Follow a job's Apply link to the employer's form." },
  FORM_FILL_ENABLED: { label: "Fill forms", detail: "Type your details into application forms." },
  SUBMIT_ENABLED: { label: "Submit applications", detail: "Press Submit once a form is complete. Off means every application stops for you to review." },
  MATERIALS_DOWNLOAD_ENABLED: { label: "Download tailored resumes", detail: "Fetch the resume JobRight prepared for a job." },
  JOBRIGHT_MARK_APPLIED_ENABLED: { label: "Mark applied jobs in JobRight", detail: "After a confirmed submission, click the job's own \"Already Applied\" so it leaves your JobRight list." },
  NATIVE_AUTOFILL_ENABLED: { label: "Use the form's own autofill", detail: "Let a form read your resume first, then complete what it missed." },
  SCREENER_LLM_MATCH_ENABLED: { label: "Match answers to a form's options", detail: "Choose from the options a form offers. Never invents an option." },
  SCREENER_PREDICT_LLM_ENABLED: { label: "Answer new questions", detail: "Answer a question it has not seen, from what you told it about yourself." },
  ESSAY_DRAFT_ENABLED: { label: "Draft written answers for review", detail: "Write a suggestion for you to approve." },
  ESSAY_AUTOFILL_ENABLED: { label: "Fill written answers", detail: "Write and fill longer answers from your About me." },
  ESSAY_REQUIRED_GATE_ENABLED: { label: "Stop on required written answers", detail: "Pause instead of submitting when a required written answer is empty." },
  TRIAGE_LLM_ENABLED: { label: "Explain what went wrong", detail: "Read a failed application and say why." },
  NAV_LLM_ASSIST_ENABLED: { label: "Help finding the form", detail: "Ask the model which link leads to the application." },
  EMAIL_GENERATION_ENABLED: { label: "Write outreach emails", detail: "Draft a short note to someone at the company after you apply." },
  GMAIL_DRAFTS_ENABLED: { label: "Save drafts in Gmail", detail: "Put those notes in your Gmail drafts. Nothing is ever sent." },
  GMAIL_VERIFICATION_ENABLED: { label: "Read verification codes", detail: "Read the sign-in code an employer's site emails you." },
  LINKEDIN_ENRICHMENT_ENABLED: { label: "Find people at the company", detail: "Look up who to write to, from JobRight's insider connections." },
  CDP_AUTOLAUNCH_ENABLED: { label: "Reopen the browser window", detail: "Start the Dispatch browser window again if it was closed." },
};
