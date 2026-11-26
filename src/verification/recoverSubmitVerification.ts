import type { Page } from "playwright";
import { logger } from "../logging/logger.js";
import type { DisabledSubmitDiagnosis } from "../ats/shared/submitDiagnostics.js";
import type { FetchVerificationCode } from "./codeProviders.js";

/**
 * Recovery for an in-form email-verification wall: fetch the code from the
 * operator's mailbox (provider already flag-gated), type it into the
 * detected input, and wait for the submit control to enable. Exactly one
 * recovery attempt per submission run; the caller then re-runs the normal
 * single-click submit path. The code itself never lands in logs, SQLite,
 * or artifacts — only its length is recorded.
 */
export async function recoverEmailVerification(
  page: Page,
  diagnosis: DisabledSubmitDiagnosis,
  options: {
    fetchCode: FetchVerificationCode;
    submitSelector: string;
    requestedAt: string;
    enableTimeoutMs?: number;
    /**
     * Hand the whole code to the widget's own paste handler before typing
     * it keystroke by keystroke (live Oracle HCM 2026-11-26: six cells read
     * back as typed, and the page still said "The Verification Code field
     * is required" — the keystrokes never reached the model). A second
     * round after a rejected entry asks for this.
     */
    preferPaste?: boolean;
    /**
     * Codes already entered on this page: the mailbox's freshness floor
     * carries clock skew, so a poll right after a confirm can hand back the
     * mail just used (live Oracle HCM 2026-11-26: the portal asked for a
     * second verification and refused the re-entered first code). A code on
     * this list is waited past, bounded.
     */
    rejectCodes?: readonly string[];
  },
): Promise<{ entered: boolean; submitEnabled: boolean; notes: string[]; code?: string }> {
  const notes: string[] = [];
  const inputSelector = diagnosis.verification.input_selector;
  if (!diagnosis.verification.detected || !inputSelector) {
    return { entered: false, submitEnabled: false, notes: ["no verification input detected"] };
  }

  const reject = new Set(options.rejectCodes ?? []);
  let fetched: Awaited<ReturnType<FetchVerificationCode>> = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    fetched = await options.fetchCode({
      requestedAt: options.requestedAt,
      emailHint: diagnosis.verification.email_hint,
      // Same browser, new tab: the operator's signed-in profile without a
      // second CDP attach (which fails while this flow holds the session).
      browserPage: page,
    });
    if (!fetched || !reject.has(fetched.code)) break;
    notes.push("the mailbox returned the code already used — waiting for a newer one");
    fetched = null;
    await page.waitForTimeout(12_000);
  }
  if (!fetched) {
    notes.push(
      reject.size > 0
        ? "no verification code newer than the one already used arrived within the poll cap"
        : "no verification code found in the mailbox within the poll cap",
    );
    return { entered: false, submitEnabled: false, notes };
  }
  notes.push(`verification code retrieved from ${fetched.source} (${fetched.code.length} digits)`);

  const input = page.locator(inputSelector).first();
  if ((await input.count()) === 0) {
    notes.push("verification input disappeared before the code could be entered");
    return { entered: false, submitEnabled: false, notes };
  }
  const maxLen = await input.getAttribute("maxlength").catch(() => null);
  // Live Oracle HCM (VM lanes 2026-11-26, tenth pass): six `pin-code-N`
  // cells with NO maxlength attribute — the single-input path filled the
  // whole code into cell 1, Tab, and the page said "The Verification Code
  // field is required". A run of same-prefix sibling inputs is a split-box
  // widget whether or not each cell declares its one-character limit.
  const siblingCells = await splitBoxCellsSelectorOf(input, inputSelector);
  const siblingCount = await page.locator(siblingCells).count().catch(() => 0);
  const isSplitBox = maxLen === "1" || (siblingCount >= 4 && siblingCount <= 12);
  if (isSplitBox && maxLen !== "1") {
    notes.push(`split-box widget: ${siblingCount} same-prefix cells without maxlength`);
  }
  if (isSplitBox) {
    // Split-box widget (live 2026-08-29, Greenhouse security code: 8
    // one-char inputs). fill() on one box strands the other 7; focusing
    // the first box and TYPING lets the widget auto-advance per keystroke.
    const typed = await typeIntoSplitBoxes(page, inputSelector, fetched.code, notes, {
      preferPaste: options.preferPaste === true,
    });
    if (!typed) {
      return { entered: false, submitEnabled: false, notes };
    }
    await commitSplitBoxes(page, inputSelector, notes);
  } else {
    await input.fill(fetched.code);
    // Some forms validate on blur/keyup — nudge both.
    await input.press("Tab").catch(() => undefined);
    notes.push("verification code entered");
  }
  logger.info("submit verification code entered", {
    service: "verification",
    action: "code_entered",
    metadata: { source: fetched.source, code_length: fetched.code.length },
  });

  const enableTimeoutMs = options.enableTimeoutMs ?? 30_000;
  const deadline = Date.now() + enableTimeoutMs;
  const control = page.locator(options.submitSelector).first();
  let enabled = false;
  // Live Raft / Greenhouse (VM lanes 2026-11-06): the 8-char code read back
  // as typed, then the widget CLEARED every box and Submit stayed disabled
  // for the whole wait — the portal had rejected the code (a stale one,
  // or keystrokes its widget did not register). An emptied widget is that
  // rejection: fetch a code mailed AFTER this entry and type it once more,
  // then stop. Bounded: one re-fetch.
  const cellsEmptied = async (): Promise<boolean> => {
    if (!isSplitBox) return false;
    const cells = page.locator(splitBoxCellsSelector(await input.getAttribute("id").catch(() => null), await input.getAttribute("name").catch(() => null), inputSelector));
    const values = await cells.evaluateAll((els) => els.map((el) => (el as unknown as { value?: string }).value ?? "")).catch(() => [] as string[]);
    return values.length > 0 && values.every((v) => v === "");
  };
  let refetched = false;
  while (Date.now() < deadline) {
    if ((await control.count()) > 0 && !(await control.isDisabled().catch(() => true))) {
      enabled = true;
      break;
    }
    if (!refetched && (await cellsEmptied())) {
      refetched = true;
      notes.push("verification widget cleared the typed code — rejected; fetching a code mailed after this entry");
      const again = await options.fetchCode({
        requestedAt: new Date(Date.now() - 5_000).toISOString(),
        emailHint: diagnosis.verification.email_hint,
        browserPage: page,
      });
      if (!again) {
        notes.push("no fresher verification code found after the rejection");
        break;
      }
      if (again.code === fetched.code) {
        notes.push("the mailbox holds no code newer than the rejected one");
        break;
      }
      notes.push(`fresher verification code retrieved from ${again.source} (${again.code.length} digits)`);
      const typedAgain = await typeIntoSplitBoxes(page, inputSelector, again.code, notes);
      if (!typedAgain) break;
      continue;
    }
    await page.waitForTimeout(500);
  }
  notes.push(
    enabled
      ? "submit control enabled after code entry"
      : `submit control still disabled ${enableTimeoutMs}ms after code entry`,
  );
  // The code itself rides on the result for the caller's bookkeeping; it
  // never appears in the notes.
  return { entered: true, submitEnabled: enabled, notes, code: fetched.code };
}

/**
 * Night36 (Graviton / Greenhouse 2026-10-19): the code was in hand but
 * `click()` on the first cell timed out (the locator resolved, Playwright's
 * actionability wait did not) and the whole recovery threw — UNCERTAIN,
 * code never typed. Three rungs, each verified by reading the cells back:
 * actionable click + type; JS focus + type; per-cell fill with input
 * events. Nothing here is Greenhouse-specific — every split-box OTP widget
 * is N one-char inputs that share an id/name prefix.
 */
async function typeIntoSplitBoxes(
  page: Page,
  inputSelector: string,
  code: string,
  notes: string[],
  opts: { preferPaste?: boolean } = {},
): Promise<boolean> {
  const first = page.locator(inputSelector).first();
  const cellsSelector = await splitBoxCellsSelectorOf(first, inputSelector);
  const cells = page.locator(cellsSelector);
  const readBack = async (): Promise<string> => {
    const values = await cells.evaluateAll((els) =>
      els.map((el) => (el as unknown as { value?: string }).value ?? ""),
    );
    return values.join("");
  };
  const typedOk = async (): Promise<boolean> => (await readBack()).replace(/\s+/g, "") === code;

  // Rung 0 (on request): the widget's own paste handler. A split-box OTP
  // widget distributes a pasted code across its cells and updates its
  // model the way its author tested — keystrokes may not (live Oracle HCM
  // 2026-11-26). A synthetic paste carrying the code on the focused first
  // cell; anything short of a full read-back falls through to typing.
  if (opts.preferPaste) {
    try {
      await first.evaluate((el, value) => {
        type Focusable = { focus: () => void; dispatchEvent: (e: unknown) => boolean };
        const input = el as unknown as Focusable;
        const g = globalThis as unknown as {
          DataTransfer: new () => { setData: (t: string, v: string) => void };
          ClipboardEvent: new (type: string, init: { bubbles: boolean; cancelable: boolean; clipboardData: unknown }) => unknown;
        };
        input.focus();
        const dt = new g.DataTransfer();
        dt.setData("text/plain", value);
        input.dispatchEvent(new g.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      }, code);
      await page.waitForTimeout(150);
      if (await typedOk()) {
        notes.push("verification code pasted across split boxes (widget paste handler)");
        return true;
      }
      notes.push("paste did not fill the split boxes — typing instead");
    } catch {
      notes.push("paste attempt threw — typing instead");
    }
  }

  // Rung 1: the actionable click, as before.
  try {
    await first.click({ timeout: 5_000 });
    await page.keyboard.type(code, { delay: 60 });
    if (await typedOk()) {
      notes.push("verification code typed across split boxes");
      return true;
    }
  } catch (err) {
    notes.push(
      `split-box click did not take (${err instanceof Error ? (err.message.split("\n")[0] ?? "").slice(0, 80) : String(err)}) — focusing by script`,
    );
  }
  // Rung 2: focus without the actionability wait, then type.
  try {
    await first.evaluate((el) => (el as unknown as { focus: () => void }).focus());
    await page.keyboard.type(code, { delay: 60 });
    if (await typedOk()) {
      notes.push("verification code typed across split boxes (script focus)");
      return true;
    }
  } catch {
    // fall through to the per-cell write
  }
  // Rung 3: one character per cell, with the events a controlled input listens for.
  const count = await cells.count();
  if (count < code.length) {
    notes.push(`split-box has ${count} cell(s) for a ${code.length}-digit code — not entered`);
    return false;
  }
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    await cells.nth(i).evaluate((el, value) => {
      type InputLike = { value: string; focus: () => void; dispatchEvent: (e: unknown) => void };
      const input = el as unknown as InputLike;
      const g = globalThis as unknown as {
        HTMLInputElement?: { prototype: object };
        Event: new (type: string, init: { bubbles: boolean }) => unknown;
      };
      input.focus();
      const proto = g.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
      if (setter) setter.call(input, value);
      else input.value = value;
      input.dispatchEvent(new g.Event("input", { bubbles: true }));
      input.dispatchEvent(new g.Event("change", { bubbles: true }));
    }, ch);
    await page.waitForTimeout(40);
  }
  if (await typedOk()) {
    notes.push("verification code written cell by cell");
    return true;
  }
  notes.push("verification code could not be entered into the split-box widget");
  return false;
}

/**
 * Commit what was typed: a model bound on `change` (Knockout's default)
 * learns a cell's value only when the cell blurs, and a widget that
 * assembles its code on `keyup` wants one per cell. Live Oracle HCM
 * 2026-11-26: six cells read back as typed, VERIFY was pressed, and the
 * page said "The Verification Code field is required". Every cell gets
 * keyup + change + blur; the widget's markup head goes to the notes so a
 * repeat names the binding instead of the symptom.
 */
async function commitSplitBoxes(page: Page, inputSelector: string, notes: string[]): Promise<void> {
  const first = page.locator(inputSelector).first();
  const cellsSelector = await splitBoxCellsSelectorOf(first, inputSelector);
  const cells = page.locator(cellsSelector);
  const n = await cells.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    await cells
      .nth(i)
      .evaluate((el) => {
        type InputLike = { focus: () => void; blur: () => void; dispatchEvent: (e: unknown) => boolean };
        const input = el as unknown as InputLike;
        const g = globalThis as unknown as {
          Event: new (type: string, init: { bubbles: boolean }) => unknown;
          KeyboardEvent: new (type: string, init: { bubbles: boolean }) => unknown;
        };
        input.focus();
        input.dispatchEvent(new g.KeyboardEvent("keyup", { bubbles: true }));
        input.dispatchEvent(new g.Event("input", { bubbles: true }));
        input.dispatchEvent(new g.Event("change", { bubbles: true }));
        input.blur();
      })
      .catch(() => undefined);
  }
  const markup = await first
    .evaluate((el) => {
      const node = el as unknown as { parentElement: { outerHTML: string } | null; outerHTML: string };
      return (node.parentElement?.outerHTML ?? node.outerHTML).replace(/\s+/g, " ").slice(0, 700);
    })
    .catch(() => "");
  if (markup) notes.push(`split-box widget markup: ${markup}`);
}

/**
 * Synchronous twin of the selector builder below, for callers that already
 * hold the id / name. Same-prefix siblings are the widget; the one-char
 * limit is not required of each cell (live Oracle HCM 2026-11-26: six
 * `pin-code-N` cells declare none).
 */
function splitBoxCellsSelector(id: string | null, name: string | null, fallback: string): string {
  const idPrefix = (id ?? "").match(/^(.*?)\d+$/)?.[1];
  if (idPrefix && /[A-Za-z]/.test(idPrefix)) return `input[id^="${idPrefix}"]:not([type='hidden'])`;
  const namePrefix = (name ?? "").match(/^(.*?)\d*$/)?.[1];
  if (namePrefix && /[A-Za-z]/.test(namePrefix)) return `input[name^="${namePrefix}"]:not([type='hidden'])`;
  return fallback === 'input[maxlength="1"]' ? fallback : 'input[maxlength="1"]';
}

/** All cells of the widget the first cell belongs to: same id/name prefix, else every one-char input. */
async function splitBoxCellsSelectorOf(first: Page["locator"] extends (...args: never[]) => infer L ? L : never, fallback: string): Promise<string> {
  const id = (await first.getAttribute("id").catch(() => null)) ?? "";
  const name = (await first.getAttribute("name").catch(() => null)) ?? "";
  return splitBoxCellsSelector(id || null, name || null, fallback);
}
