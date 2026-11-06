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

/**
 * SAP SuccessFactors create-account forms (live Daiichi Sankyo, VM lanes
 * 2026-11-06, probed with the password boxes empty): "Please complete all
 * required fields … Please open the data privacy agreement to accept terms
 * of use." The terms link is a required step — it opens a dialog whose
 * Accept button records the consent — and the Create click answers nothing
 * until it has been taken. This opens such a link when it is an in-page
 * control (href "#", javascript:, or a role=button; a link that would
 * navigate away is never followed) and presses the dialog's agree button.
 */
export type TermsDialogResult = { opened: boolean; accepted: boolean; notes: string[] };

const TERMS_LINK_RE = /terms of use|terms and conditions|terms & conditions|data privacy|privacy (?:agreement|statement|notice|policy)/i;
const AGREE_BUTTON_RE = /^(?:i\s+)?(?:accept|agree|acknowledge|consent)\b|^ok$|^yes,? i (?:agree|accept)/i;

export async function acceptRequiredTermsDialog(page: Page, scope: Page | Locator = page): Promise<TermsDialogResult> {
  const notes: string[] = [];
  const links = scope.locator("a, [role=button], button").filter({ hasText: TERMS_LINK_RE });
  const n = Math.min(await links.count().catch(() => 0), 6);
  for (let i = 0; i < n; i++) {
    const link = links.nth(i);
    if (!(await link.isVisible().catch(() => false))) continue;
    const href = (await link.getAttribute("href").catch(() => null)) ?? "";
    const role = (await link.getAttribute("role").catch(() => null)) ?? "";
    const tag = await link.evaluate((el) => (el as { tagName: string }).tagName).catch(() => "");
    const inPage = tag !== "A" || href === "" || href === "#" || /^javascript:/i.test(href) || role === "button";
    if (!inPage) {
      notes.push(`terms link would navigate (${href.slice(0, 60)}) — not followed`);
      continue;
    }
    const urlBefore = page.url();
    await link.click({ timeout: 3_000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    if (page.url() !== urlBefore) {
      await page.goBack().catch(() => undefined);
      notes.push("terms link navigated away — went back; not accepted");
      return { opened: true, accepted: false, notes };
    }
    const dialog = page.locator("[role=dialog], [aria-modal=true], .modal, .ui-dialog, .sapMDialog, dialog[open]").filter({ visible: true }).last();
    if ((await dialog.count().catch(() => 0)) === 0) {
      notes.push("terms link opened no dialog");
      return { opened: true, accepted: false, notes };
    }
    const buttons = dialog.locator("button, [role=button], input[type=button], input[type=submit], a");
    const m = Math.min(await buttons.count().catch(() => 0), 20);
    for (let j = 0; j < m; j++) {
      const b = buttons.nth(j);
      const text = ((await b.textContent().catch(() => null)) ?? (await b.getAttribute("value").catch(() => null)) ?? "").trim();
      if (!AGREE_BUTTON_RE.test(text)) continue;
      await b.click({ timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(600);
      notes.push(`terms dialog accepted via "${text.slice(0, 30)}"`);
      return { opened: true, accepted: true, notes };
    }
    notes.push("terms dialog has no agree button");
    return { opened: true, accepted: false, notes };
  }
  return { opened: false, accepted: false, notes };
}

/** Visible validation / alert texts on the page (what a silent click actually said). */
export async function readVisibleValidationTexts(page: Page): Promise<string[]> {
  const texts = await page
    .locator("[role=alert], .error, .errorMessage, .fieldError, .alert-danger, .alert-error, .validation-message, .sapMMessageStrip, .has-error, .invalid-feedback")
    .filter({ visible: true })
    .allTextContents()
    .catch(() => [] as string[]);
  return [...new Set(texts.map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => t.length >= 8))].slice(0, 5);
}
