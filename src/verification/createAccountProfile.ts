import type { Locator, Page } from "playwright";
import type { PublicProfile } from "../candidate/publicProfile.js";
import { loadPublicProfile } from "../candidate/publicProfileIO.js";

/**
 * A portal's "Create an account" form asks for more than credentials.
 * Live Daiichi Sankyo / SAP SuccessFactors (VM lanes 2026-11-06): e-mail,
 * retyped e-mail, password, retyped password, first name, last name and a
 * country select, all required — portal auth typed the credentials, the
 * "Create Account" click answered nothing (the form's own validation), and
 * three rows parked AUTH_REQUIRED. The missing answers are plain profile
 * facts, so they are filled here from the public profile, by what each
 * control's own label / name / id says it is: a retyped e-mail gets the
 * same address, names come from legal_name, the country select takes the
 * profile's country (or its synonyms), a required phone gets the phone.
 * Only EMPTY controls are written; nothing is inferred; a consent box that
 * names terms or privacy is checked, a notification / marketing box is
 * never touched.
 */
export type CreateAccountFill = { filled: string[]; notes: string[] };

type Probe = {
  index: number;
  tag: string;
  type: string;
  id: string;
  name: string;
  label: string;
  value: string;
  checked: boolean;
  required: boolean;
  options: string[];
};

const FIRST_RE = /\bfirst[\s_-]*name\b|\bgiven[\s_-]*name\b|\bfname\b|firstname/i;
const LAST_RE = /\blast[\s_-]*name\b|\bsurname\b|\bfamily[\s_-]*name\b|\blname\b|lastname/i;
const EMAIL_RE = /e-?mail/i;
const PHONE_RE = /\bphone\b|\bmobile\b|\btelephone\b/i;
const COUNTRY_RE = /\bcountry\b/i;
const CONSENT_RE = /terms|privacy|agree|acknowledge|consent|data protection/i;
const MARKETING_RE = /notif|alert|news|marketing|subscribe|job posting|updates/i;

export function countryCandidates(country: string): string[] {
  const c = country.trim();
  const us = /^(us|usa|u\.s\.a?\.?|united states( of america)?)$/i.test(c);
  return us ? ["United States", "United States of America", "USA", "US", "U.S.", "U.S.A."] : [c];
}

async function probeControls(scope: Page | Locator): Promise<Probe[]> {
  return scope
    .locator("input, select, textarea")
    .evaluateAll((els) =>
      els.map((raw, index) => {
        const el = raw as unknown as {
          tagName: string;
          type?: string;
          id?: string;
          name?: string;
          value?: string;
          checked?: boolean;
          required?: boolean;
          getAttribute: (n: string) => string | null;
          getBoundingClientRect: () => { width: number; height: number };
          labels?: ArrayLike<{ textContent: string | null }>;
          options?: ArrayLike<{ text: string }>;
          ownerDocument: { getElementById: (id: string) => { textContent: string | null } | null };
        };
        const rect = el.getBoundingClientRect();
        const labelled = el.getAttribute("aria-labelledby");
        const byId = labelled ? el.ownerDocument.getElementById(labelled)?.textContent ?? "" : "";
        const label = (el.labels && el.labels.length > 0 ? el.labels[0]?.textContent ?? "" : "") || byId || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "";
        return {
          index,
          tag: el.tagName,
          type: (el.type ?? "").toLowerCase(),
          id: el.id ?? "",
          name: el.name ?? "",
          label: label.replace(/\s+/g, " ").trim().slice(0, 80),
          value: typeof el.value === "string" ? el.value : "",
          checked: Boolean(el.checked),
          required: Boolean(el.required) || el.getAttribute("aria-required") === "true",
          options: el.options ? Array.from(el.options).map((o) => o.text.trim()) : [],
          visible: rect.width > 0 && rect.height > 0 && (el.type ?? "") !== "hidden",
        };
      }),
    )
    .then((rows) => (rows as Array<Probe & { visible: boolean }>).filter((r) => r.visible));
}

export async function fillCreateAccountProfileFields(
  scope: Page | Locator,
  input: { email: string; profile?: PublicProfile; settleMs?: number },
): Promise<CreateAccountFill> {
  const profile = input.profile ?? loadPublicProfile();
  const filled: string[] = [];
  const notes: string[] = [];
  const controls = await probeControls(scope).catch(() => [] as Probe[]);
  const all = scope.locator("input, select, textarea");
  const delay = input.settleMs === 0 ? 0 : 40;
  const describe = (c: Probe): string => `${c.label} ${c.name} ${c.id}`;
  const typeIf = async (c: Probe, text: string, what: string): Promise<void> => {
    if (!text || c.value.trim() !== "") return;
    const loc = all.nth(c.index);
    await loc.click({ timeout: 2_000 }).catch(() => undefined);
    await loc.fill("").catch(() => undefined);
    await loc.pressSequentially(text, { delay }).catch(async () => {
      await loc.fill(text).catch(() => undefined);
    });
    filled.push(what);
  };
  for (const c of controls) {
    if (c.tag === "SELECT") {
      if (COUNTRY_RE.test(describe(c)) && (c.value === "" || /select/i.test(c.value) || c.options.indexOf(c.value) <= 0)) {
        const want = countryCandidates(profile.address?.country ?? "United States");
        const hit = c.options.find((o) => want.some((w) => w.toLowerCase() === o.trim().toLowerCase()));
        if (hit) {
          await all.nth(c.index).selectOption({ label: hit }).catch(() => undefined);
          filled.push(`country=${hit}`);
        } else {
          notes.push(`create account: country select offers none of ${want.slice(0, 2).join(" / ")}`);
        }
      }
      continue;
    }
    if (c.type === "checkbox") {
      const d = describe(c);
      if (!c.checked && CONSENT_RE.test(d) && !MARKETING_RE.test(d)) {
        await all.nth(c.index).check({ timeout: 2_000 }).catch(() => undefined);
        filled.push("consent");
      }
      continue;
    }
    if (c.type === "password" || c.type === "submit" || c.type === "button" || c.type === "file") continue;
    const d = describe(c);
    if (c.type === "email" || EMAIL_RE.test(d)) {
      await typeIf(c, input.email, "email");
    } else if (FIRST_RE.test(d)) {
      await typeIf(c, profile.legal_name.first, "first_name");
    } else if (LAST_RE.test(d)) {
      await typeIf(c, profile.legal_name.last, "last_name");
    } else if (PHONE_RE.test(d) && c.required) {
      await typeIf(c, profile.phone, "phone");
    }
  }
  if (filled.length > 0) notes.push(`create account: filled ${filled.join(", ")} from the profile`);
  return { filled, notes };
}
