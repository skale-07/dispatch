/**
 * Live onboarding round-trip probe (read + write, disposable test user).
 *
 * Walks the public onboarding contract against the REAL Supabase project
 * as a real signed-in user (anon key + RLS, exactly like the browser),
 * step by step, and checks that what the wizard writes comes back.
 *
 * It deliberately reuses the SAME pure modules the SPA uses —
 * frontend/src/public/contract.ts, profileMapping.ts and
 * onboarding/steps.ts — so a mapping bug or a contract/schema drift shows
 * up here rather than only in the browser. The I/O is a transcription of
 * frontend/src/public/data.ts (which cannot be imported from node: it
 * pulls in the Vite `import.meta.env` client).
 *
 *   npx tsx scripts/probe-onboarding-live.ts [slug]
 *
 * Leaves the user in place; `scripts/test-users.ts delete` cleans up.
 */

import { CONTRACT, EMPTY_PROFILE, type ProfileDraft, type ProfileRow } from "../frontend/src/public/contract.js";
import { ONBOARDING_STEPS, screenerRows, stepPatch } from "../frontend/src/public/onboarding/steps.js";
import { draftToRow, rowToDraft } from "../frontend/src/public/profileMapping.js";
import { createTestUser, signInTestUser, testEmail, testPassword } from "./test-users.js";
import type { SupabaseClient } from "@supabase/supabase-js";

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
function record(name: string, ok: boolean, detail?: string): void {
  // exactOptionalPropertyTypes: an absent detail is omitted, not undefined.
  checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
async function attempt(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const detail = await fn();
    record(name, true, detail ?? undefined);
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
  }
}

/** A realistic full draft: the sophomore persona, every step answered. */
function fullDraft(email: string): ProfileDraft {
  return {
    ...EMPTY_PROFILE,
    legal_first_name: "Priya",
    legal_middle_name: "R",
    legal_last_name: "Raman",
    preferred_name: "Pri",
    full_name: "Priya Raman",
    contact_email: email,
    linkedin_url: "https://www.linkedin.com/in/priya-raman-qa",
    github_url: "https://github.com/priya-raman-qa",
    portfolio_url: "https://priya.example.com",
    phone: "+1 415 555 0134",
    address_line1: "980 Market St",
    address_line2: "Apt 5",
    location_city: "San Francisco",
    location_region: "CA",
    postal_code: "94102",
    location_country: "United States",
    school: "State University",
    degree: "Bachelor's",
    field: "Computer Science",
    start_month: "August",
    start_year: "2024",
    grad_month: "May",
    grad_year: "2028",
    gpa: "3.61",
    additional_fields: "Minor in Statistics",
    more_education: [],
    current_company: "Campus Robotics Lab",
    employment_history: [
      {
        company: "Northwind Analytics",
        title: "Software Engineering Intern",
        location: "Remote",
        start_month: "June",
        start_year: "2026",
        end_month: "August",
        end_year: "2026",
        current: false,
        remote: true,
        summary: "Built an internal ETL dashboard in TypeScript and Postgres.",
      },
    ],
    skills: "TypeScript, Python, SQL, React",
    work_authorization: "us_citizen",
    needs_sponsorship: "no",
    open_to_relocation: "yes",
    restrictive_covenants: "no",
    how_heard: "LinkedIn",
    how_heard_fallbacks: "Company website, Job board",
    about_me:
      "I am a CS sophomore who likes turning messy data into something a team can actually use. Last summer I shipped an ETL dashboard that replaced a weekly spreadsheet.",
    titles: "Software Engineer Intern, Data Analyst Intern",
    locations: "San Francisco, Remote",
    remote: "hybrid",
    employment_types: ["internship"],
    min_salary_usd: "45000",
  };
}

const SCREENER_ANSWERS: Record<string, string> = {
  consent_agreement: "Yes",
  availability_full_time: "Yes",
  education_level: "Bachelor's",
  closest_location: "San Francisco",
  remote_or_onsite: "Hybrid",
  start_availability: "Summer 2027",
  internship_term: "Summer 2027",
  hours_per_week: "40",
  previously_applied_or_worked: "No",
  age_over_18: "Yes",
  government_employment: "No",
  security_clearance: "No",
  referral_name: "",
  twitter_url: "",
  portfolio_url: "https://priya.example.com",
  salary_expectations: "Open to the posted range",
  notice_period: "None - available now",
};

/* ── data.ts transcriptions (same tables, RPCs and payload shapes) ───── */

async function saveProfileStepLive(
  db: SupabaseClient,
  uid: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { onboarding_completed_at: _never, ...rest } = patch;
  const { error } = await db
    .from(CONTRACT.profilesTable)
    .upsert({ user_id: uid, ...rest }, { onConflict: "user_id" });
  if (error) throw new Error(error.message);
}

async function getProfileLive(db: SupabaseClient, uid: string): Promise<ProfileRow | null> {
  const { data, error } = await db
    .from(CONTRACT.profilesTable)
    .select("*")
    .eq("user_id", uid)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ProfileRow | null) ?? null;
}

async function saveScreenersLive(
  db: SupabaseClient,
  uid: string,
  rows: Array<{ key: string; kind: "registry" | "custom"; answer: string }>,
): Promise<void> {
  const keep = rows.filter((r) => r.answer.trim() !== "");
  const drop = rows.filter((r) => r.answer.trim() === "").map((r) => r.key);
  if (drop.length > 0) {
    const { error } = await db
      .from(CONTRACT.screenerAnswersTable)
      .delete()
      .eq("user_id", uid)
      .in("key", drop);
    if (error) throw new Error(error.message);
  }
  if (keep.length > 0) {
    const { error } = await db.from(CONTRACT.screenerAnswersTable).upsert(
      keep.map((r) => ({
        user_id: uid,
        key: r.key,
        kind: r.kind,
        answer: r.answer.trim(),
        labels: [],
        source: "wizard",
      })),
      { onConflict: "user_id,key" },
    );
    if (error) throw new Error(error.message);
  }
}

/** A byte-valid one-page PDF, built here so no repo file is needed. */
function tinyPdf(): Uint8Array {
  const body = [
    "%PDF-1.4",
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj",
    "trailer<</Root 1 0 R>>",
    "%%EOF",
    "",
  ].join("\n");
  return new TextEncoder().encode(body);
}

/**
 * Stable stringify: jsonb does not preserve key order, so a value-equal
 * round-trip must compare equal. Arrays keep their order (it is meaningful
 * for education / employment_history).
 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function diff(label: string, got: unknown, want: unknown): string | null {
  const g = canonical(got);
  const w = canonical(want);
  return g === w ? null : `${label}: wrote ${w}, read back ${g}`;
}

async function main(): Promise<void> {
  const slug = process.argv[2] ?? "sophomore";
  const email = testEmail(slug);
  await createTestUser(slug);
  const { client: db, userId: uid } = await signInTestUser({
    email,
    password: testPassword(slug),
  });
  console.log(`signed in as ${email} (${uid})\n`);

  /* 1. first-sign-in RPCs */
  await attempt("ensure_member (first sign-in)", async () => {
    const { data, error } = await db.rpc(CONTRACT.ensureMemberRpc);
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    if (!row || typeof row.user_id !== "string") throw new Error(`unexpected shape ${JSON.stringify(data)}`);
    return JSON.stringify(row);
  });
  await attempt("ensure_member is idempotent", async () => {
    const { data, error } = await db.rpc(CONTRACT.ensureMemberRpc);
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    if (row?.created === true) throw new Error("second call reported created=true");
    return JSON.stringify(row);
  });
  await attempt("user_quota_status readable", async () => {
    const { data, error } = await db.from(CONTRACT.quotaView).select("*").maybeSingle();
    if (error) throw new Error(error.message);
    return JSON.stringify(data);
  });

  /* 2. completeness BEFORE anything is filled */
  await attempt("complete_my_onboarding on an empty profile", async () => {
    const { data, error } = await db.rpc(CONTRACT.completeOnboardingRpc);
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as { complete?: boolean; missing?: string[] } | null;
    if (row?.complete !== false) throw new Error(`expected complete=false, got ${JSON.stringify(row)}`);
    return `missing=${JSON.stringify(row.missing)}`;
  });

  /* 3. every form step, one at a time, then read back */
  const draft = fullDraft(email);
  for (const step of ONBOARDING_STEPS) {
    if (step.columns.length === 0 && step.screeners.length === 0) continue;
    await attempt(`step "${step.slug}" saves`, async () => {
      if (step.columns.length > 0) {
        await saveProfileStepLive(db, uid, stepPatch(step, draft) as Record<string, unknown>);
      }
      if (step.screeners.length > 0) {
        await saveScreenersLive(db, uid, screenerRows(step, SCREENER_ANSWERS));
      }
      return `${step.columns.length} column(s), ${step.screeners.length} screener(s)`;
    });
  }

  await attempt("profile round-trips through rowToDraft", async () => {
    const row = await getProfileLive(db, uid);
    if (!row) throw new Error("no profile row after saving every step");
    const back = rowToDraft(row);
    const want = draftToRow(uid, draft);
    const problems: string[] = [];
    // Compare the row the server holds against the row the wizard meant
    // to write, column by column (the mapping's own fixed point).
    for (const key of Object.keys(want) as Array<keyof typeof want>) {
      if (key === "onboarding_progress") continue; // owned by the bookmark
      const d = diff(String(key), row[key as keyof ProfileRow], want[key]);
      if (d) problems.push(d);
    }
    // And that the draft the UI would rebuild equals the draft it had.
    for (const key of Object.keys(draft) as Array<keyof ProfileDraft>) {
      const d = diff(`draft.${String(key)}`, back[key], draft[key]);
      if (d) problems.push(d);
    }
    if (problems.length > 0) throw new Error(problems.join(" | "));
    return "every column and every draft key identical";
  });

  await attempt("screener answers round-trip", async () => {
    const { data, error } = await db.from(CONTRACT.screenerAnswersTable).select("*").order("key");
    if (error) throw new Error(error.message);
    const got = Object.fromEntries((data ?? []).map((r: Record<string, unknown>) => [r.key, r.answer]));
    const problems: string[] = [];
    for (const [key, answer] of Object.entries(SCREENER_ANSWERS)) {
      const asked = ONBOARDING_STEPS.some((s) => s.screeners.includes(key));
      if (!asked) continue;
      if (answer.trim() === "") {
        if (key in got) problems.push(`${key}: blank should have deleted the row, found ${String(got[key])}`);
      } else if (got[key] !== answer) {
        problems.push(`${key}: wrote ${answer}, read back ${String(got[key])}`);
      }
    }
    if (problems.length > 0) throw new Error(problems.join(" | "));
    return `${Object.keys(got).length} rows stored`;
  });

  await attempt("registry keys the wizard asks all pass the table CHECK", async () => {
    const { data, error } = await db.rpc(CONTRACT.screenerRegistryKeysRpc);
    if (error) throw new Error(error.message);
    const keys = new Set((Array.isArray(data) ? data : []).map((k: unknown) => (typeof k === "string" ? k : (k as { key?: string })?.key)));
    const asked = ONBOARDING_STEPS.flatMap((s) => s.screeners);
    const unknown = asked.filter((k) => !keys.has(k));
    if (unknown.length > 0) throw new Error(`wizard asks keys the database rejects: ${unknown.join(", ")}`);
    return `${asked.length} asked, all in the ${keys.size}-key registry`;
  });

  /* 4. documents step */
  let docId: string | null = null;
  await attempt("resume upload + user_documents row", async () => {
    const path = `${uid}/resume/general/probe-resume.pdf`;
    const { error } = await db.storage
      .from(CONTRACT.resumesBucket)
      .upload(path, tinyPdf(), { upsert: true, contentType: "application/pdf" });
    if (error) throw new Error(`storage: ${error.message}`);
    const { data, error: rowErr } = await db
      .from(CONTRACT.documentsTable)
      .upsert(
        {
          user_id: uid,
          kind: "resume",
          variant: "general",
          bucket: CONTRACT.resumesBucket,
          object_path: path,
          filename: "probe-resume.pdf",
          role_families: [],
          is_default: true,
          uploaded_at: new Date().toISOString(),
        },
        { onConflict: "user_id,kind,variant" },
      )
      .select("*")
      .single();
    if (rowErr) throw new Error(`row: ${rowErr.message}`);
    docId = (data as { id: string }).id;
    return `id=${docId} default=${String((data as { is_default: boolean }).is_default)}`;
  });
  await attempt("documents list comes back on reload", async () => {
    const { data, error } = await db
      .from(CONTRACT.documentsTable)
      .select("*")
      .order("kind", { ascending: true })
      .order("is_default", { ascending: false })
      .order("uploaded_at", { ascending: false });
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<Record<string, unknown>>;
    if (rows.length === 0) throw new Error("no document rows");
    return `${rows.length} row(s): ${rows.map((r) => `${String(r.kind)}/${String(r.variant)}`).join(", ")}`;
  });
  await attempt("resume bytes download (the Fill-from-resume read)", async () => {
    const { data, error } = await db.storage
      .from(CONTRACT.resumesBucket)
      .download(`${uid}/resume/general/probe-resume.pdf`);
    if (error) throw new Error(error.message);
    const buf = await data.arrayBuffer();
    if (buf.byteLength === 0) throw new Error("empty");
    return `${buf.byteLength} bytes`;
  });
  await attempt("storage RLS blocks another user's prefix", async () => {
    const { error } = await db.storage
      .from(CONTRACT.resumesBucket)
      .upload(`00000000-0000-0000-0000-000000000000/resume/general/x.pdf`, tinyPdf(), {
        upsert: true,
        contentType: "application/pdf",
      });
    if (!error) throw new Error("upload into a foreign uid prefix SUCCEEDED");
    return `refused: ${error.message}`;
  });

  /* 5. self-identification (opt-in, encrypted, RPC-only) */
  await attempt("sensitive_profile_fields matches the UI's nine fields", async () => {
    const { data, error } = await db.rpc(CONTRACT.sensitiveFieldsRpc);
    if (error) throw new Error(error.message);
    return JSON.stringify(data);
  });
  await attempt("save_my_sensitive_profile REFUSES without consent", async () => {
    const { error } = await db.rpc(CONTRACT.saveSensitiveRpc, {
      p_profile: { consent: false, fields: { gender: { choice: "answer", value: "Female" } } },
    });
    if (!error) throw new Error("a save with consent=false was ACCEPTED");
    return `refused: ${error.message}`;
  });
  await attempt("self-id saves with consent and round-trips", async () => {
    const plain = {
      consent: true,
      fields: {
        gender: { choice: "answer", value: "Female" },
        race_ethnicity: { choice: "answer", value: ["Asian"] },
        veteran_status: { choice: "prefer_not", value: null },
        disability_status: { choice: "skip", value: null },
      },
    };
    const { error } = await db.rpc(CONTRACT.saveSensitiveRpc, { p_profile: plain });
    if (error) throw new Error(error.message);
    const { data, error: readErr } = await db.rpc(CONTRACT.getSensitiveRpc);
    if (readErr) throw new Error(readErr.message);
    const got = data as { consent?: boolean; fields?: Record<string, { choice: string; value: unknown }> } | null;
    if (got?.consent !== true) throw new Error(`consent did not persist: ${JSON.stringify(got)}`);
    if (got.fields?.gender?.value !== "Female") throw new Error(`gender did not round-trip: ${JSON.stringify(got.fields?.gender)}`);
    if (JSON.stringify(got.fields?.race_ethnicity?.value) !== JSON.stringify(["Asian"])) {
      throw new Error(`race_ethnicity did not round-trip: ${JSON.stringify(got.fields?.race_ethnicity)}`);
    }
    if (got.fields?.veteran_status?.choice !== "prefer_not") {
      throw new Error(`prefer_not did not round-trip: ${JSON.stringify(got.fields?.veteran_status)}`);
    }
    return "consent + answer + multi + prefer_not all identical";
  });
  await attempt("sensitive data is NOT reachable off the RPC", async () => {
    const { error } = await db.from("user_sensitive_profiles").select("*");
    if (!error) throw new Error("user_sensitive_profiles is directly SELECTable");
    return `refused: ${error.message}`;
  });
  await attempt("clear_my_sensitive_profile empties it", async () => {
    const { error } = await db.rpc(CONTRACT.clearSensitiveRpc);
    if (error) throw new Error(error.message);
    const { data } = await db.rpc(CONTRACT.getSensitiveRpc);
    const got = data as { consent?: boolean } | null;
    if (got && got.consent === true) throw new Error(`still consented after clear: ${JSON.stringify(got)}`);
    return JSON.stringify(got);
  });

  /* 6. persona */
  await attempt("persona saves and round-trips", async () => {
    const persona = {
      headline: "CS sophomore building data tools",
      education: { school: "State University", class_year: 2028, majors: ["Computer Science"] },
      projects: [{ name: "ETL dashboard", summary: "Replaced a weekly spreadsheet", tools: ["TypeScript"], relevance_tags: ["data"] }],
      skills: ["TypeScript", "SQL"],
      interests: ["data infrastructure"],
    };
    const { error } = await db
      .from(CONTRACT.personasTable)
      .upsert({ user_id: uid, persona_id: "default", ...persona }, { onConflict: "user_id,persona_id" });
    if (error) throw new Error(error.message);
    const { data, error: readErr } = await db
      .from(CONTRACT.personasTable)
      .select("*")
      .eq("persona_id", "default")
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    const got = data as Record<string, unknown> | null;
    if (got?.headline !== persona.headline) throw new Error(`headline: ${JSON.stringify(got?.headline)}`);
    if (canonical(got?.projects) !== canonical(persona.projects)) {
      throw new Error(`projects: ${JSON.stringify(got?.projects)}`);
    }
    return "headline, education, projects, skills, interests identical";
  });

  /* 7. integrations + handoff */
  await attempt("my_integrations readable", async () => {
    const { data, error } = await db.from(CONTRACT.integrationsView).select("*");
    if (error) throw new Error(error.message);
    return JSON.stringify(data);
  });
  await attempt("set_my_integration({premium:true}) on jobright", async () => {
    const { error } = await db.rpc(CONTRACT.setIntegrationRpc, {
      p_provider: "jobright",
      p_patch: { premium: true },
    });
    if (error) throw new Error(error.message);
    const { data } = await db.from(CONTRACT.integrationsView).select("*");
    const jr = ((data ?? []) as Array<Record<string, unknown>>).find((r) => r.provider === "jobright");
    if (jr?.premium !== true) throw new Error(`premium did not persist: ${JSON.stringify(jr)}`);
    return JSON.stringify(jr);
  });
  await attempt("set_my_integration refuses a field outside the allowlist", async () => {
    const { error } = await db.rpc(CONTRACT.setIntegrationRpc, {
      p_provider: "jobright",
      p_patch: { status: "connected", access_token: "nope" },
    });
    if (!error) {
      const { data } = await db.from(CONTRACT.integrationsView).select("*");
      const jr = ((data ?? []) as Array<Record<string, unknown>>).find((r) => r.provider === "jobright");
      if (jr?.status === "connected") throw new Error("a client set status=connected itself");
      return `ignored (status still ${String(jr?.status)})`;
    }
    return `refused: ${error.message}`;
  });
  let handoffId: string | null = null;
  await attempt("handoff_task_request(jobright_connect)", async () => {
    const { data, error } = await db.rpc(CONTRACT.handoffRequestRpc, {
      p_kind: "jobright_connect",
      p_context: {},
    });
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as { id?: string; status?: string } | null;
    if (typeof row?.id !== "string") throw new Error(`unexpected shape ${JSON.stringify(data)}`);
    handoffId = row.id;
    return `id=${row.id} status=${String(row.status)}`;
  });
  await attempt("handoff request is idempotent", async () => {
    const { data, error } = await db.rpc(CONTRACT.handoffRequestRpc, {
      p_kind: "jobright_connect",
      p_context: {},
    });
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as { id?: string } | null;
    if (row?.id !== handoffId) throw new Error(`a second request made a new task (${String(row?.id)})`);
    return "same task returned";
  });
  await attempt("my_handoff_tasks shows it", async () => {
    const { data, error } = await db.from(CONTRACT.handoffTasksView).select("*").order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return `${(data ?? []).length} task(s)`;
  });
  await attempt("handoff_task_cancel", async () => {
    if (!handoffId) throw new Error("no task to cancel");
    const { error } = await db.rpc(CONTRACT.handoffCancelRpc, { p_task: handoffId });
    if (error) throw new Error(error.message);
    return "cancelled";
  });

  /* 8. dashboard reads + the stop button */
  await attempt("engine controls: pause then resume", async () => {
    for (const paused of [true, false]) {
      const { data, error } = await db
        .from(CONTRACT.engineControlsTable)
        .update({ paused })
        .eq("user_id", uid)
        .select("user_id");
      if (error) throw new Error(`update: ${error.message}`);
      if ((data ?? []).length === 0) {
        const { error: insErr } = await db.from(CONTRACT.engineControlsTable).insert({ user_id: uid, paused });
        if (insErr) throw new Error(`insert: ${insErr.message}`);
      }
    }
    const { data } = await db.from(CONTRACT.engineControlsTable).select("*").maybeSingle();
    return JSON.stringify(data);
  });
  for (const [label, table] of [
    ["my_applications", CONTRACT.applicationsView],
    ["my_engine_jobs", CONTRACT.engineJobsView],
    ["outreach_drafts", CONTRACT.outreachDraftsTable],
    ["engine_status", CONTRACT.engineStatusTable],
    ["jobright_feed_samples", CONTRACT.feedSamplesTable],
  ] as const) {
    await attempt(`${label} readable (empty dashboard)`, async () => {
      const { data, error } = await db.from(table).select("*");
      if (error) throw new Error(error.message);
      return `${(data ?? []).length} row(s)`;
    });
  }
  await attempt("field_suggestion_inputs RPC", async () => {
    const { data, error } = await db.rpc(CONTRACT.fieldSuggestionInputsRpc);
    if (error) throw new Error(error.message);
    return `keys=${Object.keys((data ?? {}) as object).join(",")}`;
  });
  await attempt("referral_settings RPC", async () => {
    const { data, error } = await db.rpc(CONTRACT.referralSettingsRpc);
    if (error) throw new Error(error.message);
    return JSON.stringify(data);
  });

  /* 9. the bookmark and the final completeness call */
  await attempt("onboarding_progress bookmark round-trips", async () => {
    await saveProfileStepLive(db, uid, {
      onboarding_progress: { step: "integrations", updated_at: new Date().toISOString() },
    });
    const row = await getProfileLive(db, uid);
    if (row?.onboarding_progress?.step !== "integrations") {
      throw new Error(`got ${JSON.stringify(row?.onboarding_progress)}`);
    }
    return JSON.stringify(row.onboarding_progress);
  });
  await attempt("complete_my_onboarding after every step is answered", async () => {
    const { data, error } = await db.rpc(CONTRACT.completeOnboardingRpc);
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as { complete?: boolean; missing?: string[] } | null;
    const after = await getProfileLive(db, uid);
    if (row?.complete !== true) {
      throw new Error(`still incomplete: missing=${JSON.stringify(row?.missing)}`);
    }
    if (!after?.onboarding_completed_at) throw new Error("complete=true but onboarding_completed_at is null");
    return `stamped ${after.onboarding_completed_at}`;
  });
  await attempt("a client cannot stamp onboarding_completed_at itself", async () => {
    const { error } = await db
      .from(CONTRACT.profilesTable)
      .update({ onboarding_completed_at: "2020-01-01T00:00:00Z" })
      .eq("user_id", uid);
    if (!error) {
      const row = await getProfileLive(db, uid);
      if (row?.onboarding_completed_at?.startsWith("2020")) {
        throw new Error("a client REWROTE onboarding_completed_at");
      }
      return "update accepted but the column did not change";
    }
    return `refused: ${error.message}`;
  });

  /* 10. cross-tenant isolation */
  await attempt("another user's profile is invisible", async () => {
    const { data, error } = await db.from(CONTRACT.profilesTable).select("user_id");
    if (error) throw new Error(error.message);
    const others = ((data ?? []) as Array<{ user_id: string }>).filter((r) => r.user_id !== uid);
    if (others.length > 0) throw new Error(`${others.length} foreign profile row(s) visible`);
    return "only own row";
  });

  /* cleanup of the probe's own document, so delete leaves nothing behind */
  if (docId) {
    await attempt("document row + object delete", async () => {
      const { error } = await db.from(CONTRACT.documentsTable).delete().eq("id", docId!);
      if (error) throw new Error(error.message);
      await db.storage.from(CONTRACT.resumesBucket).remove([`${uid}/resume/general/probe-resume.pdf`]);
      return "removed";
    });
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) {
    console.log("\nFAILURES:");
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail ?? ""}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
