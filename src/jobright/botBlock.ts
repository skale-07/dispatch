import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { getConfig } from "../config/index.js";
import { jobrightSelectorsV1 } from "./selectors/v1.js";

/**
 * JobRight's bot-activity block (operator 2026-10-19: a 7-day ban). Two
 * halves: a read-only page check, and a COOLDOWN FILE every JobRight
 * entry point honours before opening a page, so one detection (or the
 * operator's own `jobright:cooldown`) stops every cycle from knocking on
 * a closed door for the ban's length. Clearing it is the operator's call.
 */
export function cooldownPath(): string {
  return path.join(getConfig().artifactsDir, "jobright-cooldown.json");
}

export type JobRightCooldown = { until: string; reason: string; set_at: string };

export function readJobRightCooldown(file: string = cooldownPath()): JobRightCooldown | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as JobRightCooldown;
    return typeof raw.until === "string" && typeof raw.reason === "string" ? raw : null;
  } catch {
    return null;
  }
}

/** Non-null while a cooldown is in force: the reason callers put in their notes. */
export function jobRightCooldownActive(now: number = Date.now(), file: string = cooldownPath()): string | null {
  const c = readJobRightCooldown(file);
  if (!c) return null;
  const until = Date.parse(c.until);
  if (Number.isNaN(until) || until <= now) return null;
  return `JobRight cooldown until ${c.until} (${c.reason})`;
}

export function setJobRightCooldown(input: { hours: number; reason: string; now?: number }, file: string = cooldownPath()): JobRightCooldown {
  const now = input.now ?? Date.now();
  const record: JobRightCooldown = { until: new Date(now + input.hours * 3_600_000).toISOString(), reason: input.reason.slice(0, 200), set_at: new Date(now).toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return record;
}

export function clearJobRightCooldown(file: string = cooldownPath()): boolean {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Does this page say JobRight has blocked the account or the session for
 * automated activity? Wording is matched on the visible body text, which
 * on a block page is short; a login wall or a captcha is not this (those
 * have their own detectors).
 */
export async function detectJobRightBotBlock(page: Page): Promise<{ blocked: boolean; evidence: string | null }> {
  const text = await page.innerText("body", { timeout: 5_000 }).then((t) => t.slice(0, 6_000)).catch(() => "");
  const m = jobrightSelectorsV1.navigation.botBlockMarkers.exec(text);
  if (!m) return { blocked: false, evidence: null };
  const at = Math.max(0, m.index - 60);
  return { blocked: true, evidence: text.slice(at, m.index + m[0].length + 60).replace(/\s+/g, " ").trim() };
}
