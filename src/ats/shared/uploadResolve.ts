import type { Locator, Page } from "playwright";

/**
 * Resume-upload resolution + commit detection shared by the Ashby/Lever
 * adapters, porting the patterns Greenhouse already proved live:
 *
 * - resolve with a short attached-wait (SPA upload zones mount late), an
 *   Escape first (an open combobox/menu can swallow the interaction), a
 *   keyword fallback over all file inputs, a lone-input fallback (bounded,
 *   logged), and ONE retry — "sometimes it doesn't upload" is usually a
 *   one-shot `count() === 0` against a not-yet-mounted input;
 * - verify accepting any of: the input's file list, a filename chip in the
 *   page text, or the input having unmounted after setInputFiles (dropzone
 *   UIs replace the input with a chip on success). Requiring the input to
 *   stay attached forever is how a successful upload reads as a failure.
 *
 * On a miss, every file input on the page is inventoried into the evidence
 * string so the fill/submit report shows what was actually there.
 */

export type FileInputInventoryEntry = {
  frame: string;
  id: string | null;
  name: string | null;
};

export async function inventoryFileInputs(
  page: Page,
): Promise<FileInputInventoryEntry[]> {
  const out: FileInputInventoryEntry[] = [];
  for (const frame of page.frames()) {
    const handles = frame.locator("input[type='file']");
    const n = await handles.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const h = handles.nth(i);
      out.push({
        frame: frame.url(),
        id: await h.getAttribute("id").catch(() => null),
        name: await h.getAttribute("name").catch(() => null),
      });
    }
  }
  return out;
}

export type ResolveFileInputResult =
  | { found: true; input: Locator; via: string; notes: string[] }
  | { found: false; notes: string[]; inventory: FileInputInventoryEntry[] };

async function tryResolveOnce(
  page: Page,
  opts: { css: string; keywordPattern: RegExp },
  notes: string[],
): Promise<{ input: Locator; via: string } | null> {
  // Label tier (live Oracle HCM 2026-11-26): the application form carries
  // TWO file inputs — "Import your profile from resume" (a parser that
  // rewrites the typed fields) first in the DOM, "Upload Resume" (the
  // attachment the application carries) second, and neither id nor name
  // says "resume". The input whose own <label> names the resume, and not
  // an import / parse, is the one to feed.
  const labelled = page.locator("input[type='file']");
  const m = Math.min(await labelled.count().catch(() => 0), 12);
  for (let i = 0; i < m; i++) {
    const candidate = labelled.nth(i);
    const text = await candidate
      .evaluate((el: { id: string; getAttribute: (n: string) => string | null; ownerDocument: { querySelector: (s: string) => { textContent: string | null } | null } }) => {
        const own = el.id ? el.ownerDocument.querySelector(`label[for="${el.id.replace(/"/g, '\\"')}"]`) : null;
        return `${own?.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""}`.replace(/\s+/g, " ").trim();
      })
      .catch(() => "");
    if (!text) continue;
    if (/\b(?:resume|résumé|cv)\b/i.test(text) && !/\b(?:import|parse|autofill|auto-fill|profile from)\b/i.test(text)) {
      notes.push(`resolved by label ("${text.slice(0, 40)}")`);
      return { input: candidate, via: "label" };
    }
  }

  // Primary: the ATS's own selector, with a short attached-wait for SPAs.
  const primary = page.locator(opts.css).first();
  try {
    await primary.waitFor({ state: "attached", timeout: 3_000 });
    return { input: primary, via: "primary" };
  } catch {
    notes.push("primary resume selector not attached within 3s");
  }

  // Keyword fallback: any file input whose name/id looks resume-ish.
  const all = page.locator("input[type='file']");
  const n = await all.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const candidate = all.nth(i);
    const id = (await candidate.getAttribute("id").catch(() => null)) ?? "";
    const name = (await candidate.getAttribute("name").catch(() => null)) ?? "";
    if (opts.keywordPattern.test(id) || opts.keywordPattern.test(name)) {
      notes.push(`resolved by keyword fallback (id="${id}", name="${name}")`);
      return { input: candidate, via: "keyword" };
    }
  }

  // Lone-input fallback: exactly one file input on the page — take it, loudly.
  if (n === 1) {
    const only = all.first();
    const id = (await only.getAttribute("id").catch(() => null)) ?? "";
    const name = (await only.getAttribute("name").catch(() => null)) ?? "";
    notes.push(
      `resolved as the only file input on the page (id="${id}", name="${name}")`,
    );
    return { input: only, via: "lone-input" };
  }
  return null;
}

export async function resolveResumeFileInput(
  page: Page,
  opts: {
    css: string;
    keywordPattern?: RegExp;
    /** Retry delay when the first pass misses (SPA mount race). 0 = no retry. */
    retryAfterMs?: number;
  },
): Promise<ResolveFileInputResult> {
  const notes: string[] = [];
  const keywordPattern = opts.keywordPattern ?? /resume|cv/i;

  // An open menu/combobox can hold focus and portal over the upload zone.
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(100);

  let hit = await tryResolveOnce(page, { css: opts.css, keywordPattern }, notes);
  if (!hit && (opts.retryAfterMs ?? 1_500) > 0) {
    notes.push(`retrying resolve after ${opts.retryAfterMs ?? 1_500}ms`);
    await page.waitForTimeout(opts.retryAfterMs ?? 1_500);
    hit = await tryResolveOnce(page, { css: opts.css, keywordPattern }, notes);
  }
  if (hit) return { found: true, input: hit.input, via: hit.via, notes };

  const inventory = await inventoryFileInputs(page).catch(
    () => [] as FileInputInventoryEntry[],
  );
  notes.push(`no resume file input; ${inventory.length} file inputs on page`);
  return { found: false, notes, inventory };
}

export type FileChooserUploadResult = {
  attempted: boolean;
  verified: boolean;
  evidence: string;
};

/**
 * Last-resort path for forms with NO `<input type="file">` in the DOM at
 * all (custom uploaders that create the input on demand): click an
 * upload-looking control while listening for Playwright's `filechooser`
 * event, and deliver the file through the chooser. Hard-capped at 3
 * candidate controls; a candidate whose click opens no chooser within 3s
 * gets an Escape (to close whatever it did open) and is skipped.
 */
export async function uploadResumeViaFileChooser(
  page: Page,
  filePath: string,
  expected: { filename: string; sizeBytes: number },
): Promise<FileChooserUploadResult> {
  const notes: string[] = [];
  const include = /upload|attach|browse|choose file|select file|resume|\bcv\b/i;
  const exclude =
    /remove|delete|cancel|clear|cover|photo|avatar|profile picture|linkedin|google|dropbox/i;

  const candidates = page.locator("button, [role='button'], label, a");
  const total = Math.min(await candidates.count().catch(() => 0), 40);
  const picked: { control: Locator; label: string }[] = [];
  for (let i = 0; i < total && picked.length < 3; i++) {
    const c = candidates.nth(i);
    if (!(await c.isVisible().catch(() => false))) continue;
    const text = (await c.innerText().catch(() => "")).trim();
    const aria = (await c.getAttribute("aria-label").catch(() => null)) ?? "";
    const label = `${text} ${aria}`.trim();
    if (!label || label.length > 80) continue;
    if (include.test(label) && !exclude.test(label)) {
      picked.push({ control: c, label });
    }
  }
  if (picked.length === 0) {
    return {
      attempted: false,
      verified: false,
      evidence: "filechooser fallback: no upload-like control found",
    };
  }

  for (const { control, label } of picked) {
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 3_000 });
    const clicked = await control
      .click({ timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    let chooser;
    try {
      chooser = await chooserPromise;
    } catch {
      notes.push(
        `"${label}": ${clicked ? "click opened no file chooser" : "click failed"}`,
      );
      await page.keyboard.press("Escape").catch(() => undefined);
      continue;
    }
    await chooser.setFiles(filePath);
    notes.push(`"${label}": file chooser accepted ${expected.filename}`);

    // Commit detection, chooser flavor: the chooser's own input first, then
    // the same filename-chip signal detectUploadCommit trusts.
    let files: Array<{ name: string; size: number }> = [];
    try {
      files = await chooser
        .element()
        .evaluate(
          (el: { files?: ArrayLike<{ name: string; size: number }> | null }) => {
            const list = el.files ? Array.from(el.files) : [];
            return list.map((f) => ({ name: f.name, size: f.size }));
          },
        );
    } catch {
      files = [];
    }
    const inputFilesMatch =
      files.some((f) => f.name === expected.filename) ||
      files.some((f) => f.size === expected.sizeBytes);
    await page.waitForTimeout(350);
    const stem = expected.filename.replace(/\.[^.]+$/, "");
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const chipVisible =
      bodyText.includes(expected.filename) ||
      (stem.length >= 12 && bodyText.includes(stem.slice(0, 24)));
    return {
      attempted: true,
      verified: inputFilesMatch || chipVisible,
      evidence: `${notes.join("; ")}; input files: ${JSON.stringify(files)}; chip=${chipVisible}`,
    };
  }
  return {
    attempted: true,
    verified: false,
    evidence: `filechooser fallback: ${notes.join("; ")}`,
  };
}

export type UploadCommitCheck = {
  verified: boolean;
  evidence: string;
};

/**
 * Second rung for a RESOLVED file input whose programmatic set did not
 * commit (live Oracle HCM 2026-11-26: the input dropped the file and the
 * uploader stayed WAITING). A person reaches the same input by clicking
 * its own label, which opens the native chooser; the file delivered that
 * way enters the page through the browser's chooser path rather than a
 * scripted assignment. Scoped to THIS input's label, never a page-wide
 * scan; the commit read-back is the same one setInputFiles answers to.
 */
export async function uploadViaOwnLabelChooser(
  page: Page,
  input: Locator,
  filePath: string,
  expected: { filename: string; sizeBytes: number },
): Promise<FileChooserUploadResult> {
  const id = (await input.getAttribute("id").catch(() => null)) ?? "";
  const esc = id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const ownLabel = id
    ? page.locator(`label[for="${esc}"]`).first()
    : input.locator("xpath=ancestor::label[1]").first();
  if ((await ownLabel.count().catch(() => 0)) === 0) {
    return { attempted: false, verified: false, evidence: "own-label chooser: input has no label" };
  }
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 3_000 });
  const clicked = await ownLabel
    .click({ timeout: 2_000 })
    .then(() => true)
    .catch(() => false);
  let chooser;
  try {
    chooser = await chooserPromise;
  } catch {
    await page.keyboard.press("Escape").catch(() => undefined);
    return {
      attempted: true,
      verified: false,
      evidence: `own-label chooser: ${clicked ? "label click opened no chooser" : "label click failed"}`,
    };
  }
  await chooser.setFiles(filePath);
  const commit = await detectUploadCommit(page, input, expected);
  return {
    attempted: true,
    verified: commit.verified,
    evidence: `own-label chooser accepted ${expected.filename}; ${commit.evidence}`,
  };
}

/**
 * Did the upload commit? Any ONE of the signals is enough — mirroring the
 * Greenhouse job-boards behavior where success UNMOUNTS the input and
 * renders a filename chip. The input staying attached with an empty file
 * list and no chip is the only combination that reads as failure.
 */
export async function detectUploadCommit(
  page: Page,
  input: Locator,
  expected: { filename: string; sizeBytes: number },
): Promise<UploadCommitCheck> {
  // NOTE: locator.evaluate(fn, ARG, OPTIONS) — the timeout must be the
  // THIRD argument, or a detached input (dropzone unmounted it — the
  // success case!) blocks for the default 30s.
  let files: Array<{ name: string; size: number }> = [];
  try {
    files = await input.evaluate(
      (el: { files?: ArrayLike<{ name: string; size: number }> | null }) => {
        const list = el.files ? Array.from(el.files) : [];
        return list.map((f) => ({ name: f.name, size: f.size }));
      },
      undefined,
      { timeout: 2_000 },
    );
  } catch {
    files = [];
  }
  const inputFilesMatch =
    files.some((f) => f.name === expected.filename) ||
    files.some((f) => f.size === expected.sizeBytes);

  // Give dropzone UIs a beat to swap the input for a chip. count() is the
  // detachment probe — it resolves immediately for a removed element where
  // an evaluate would wait for it to reappear.
  await page.waitForTimeout(350);
  let stillAttached = (await input.count().catch(() => 0)) > 0;

  const stem = expected.filename.replace(/\.[^.]+$/, "");
  const readChip = async (): Promise<boolean> => {
    const bodyText = await page.locator("body").innerText().catch(() => "");
    return (
      bodyText.includes(expected.filename) ||
      (stem.length >= 12 && bodyText.includes(stem.slice(0, 24)))
    );
  };
  let chipVisible = await readChip();

  // An uploader that posts the file as soon as it is chosen shows its
  // filename only when the round trip is done (live Oracle HCM 2026-11-26,
  // read from the vendor bundle: UPLOADING → a 3 s SAVED banner → FILLED
  // with the filename button; the input's own files list is not the
  // commit). When the input did not keep the file and nothing shows yet,
  // poll the chip / detachment for a bounded while before calling it a miss.
  if (!inputFilesMatch && !chipVisible && stillAttached) {
    for (let i = 0; i < 16 && !chipVisible && stillAttached; i++) {
      await page.waitForTimeout(500);
      chipVisible = await readChip();
      stillAttached = (await input.count().catch(() => 0)) > 0;
    }
  }

  const verified =
    inputFilesMatch || chipVisible || (!stillAttached && files.length === 0);
  return {
    verified,
    evidence: `input files: ${JSON.stringify(files)}; stillAttached=${stillAttached}; chip=${chipVisible}`,
  };
}
