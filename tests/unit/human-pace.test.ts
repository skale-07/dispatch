import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { humanPause, jitterMs, jobRightLoadsInLastHour, takeJobRightLoadSlot, type PaceProfile } from "../../src/browser/humanPace.js";
import { clearJobRightCooldown, detectJobRightBotBlock, jobRightCooldownActive, readJobRightCooldown, setJobRightCooldown } from "../../src/jobright/botBlock.js";
import { jobrightSelectorsV1 } from "../../src/jobright/selectors/v1.js";

const profile: PaceProfile = { enabled: true, minMs: 4_000, maxMs: 11_000, maxPagesPerHour: 3 };

describe("human pacing (UNIT_CONFIRMED)", () => {
  it("jitter stays inside its bounds and never goes negative", () => {
    expect(jitterMs(4_000, 11_000, () => 0)).toBe(4_000);
    expect(jitterMs(4_000, 11_000, () => 0.999999)).toBe(11_000);
    expect(jitterMs(-5, 10, () => 0)).toBe(0);
    expect(jitterMs(10, 5, () => 0.5)).toBe(10);
    const seen = new Set<number>();
    for (let i = 0; i < 50; i += 1) seen.add(jitterMs(4_000, 11_000));
    expect(seen.size).toBeGreaterThan(10);
  });

  it("humanPause sleeps a scaled jitter when enabled and nothing when disabled", async () => {
    const slept: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      slept.push(ms);
    };
    const ms = await humanPause(profile, 0.25, { rand: () => 0.5, sleep });
    expect(ms).toBe(Math.round(1_000 + 0.5 * 1_750));
    expect(slept).toEqual([ms]);
    expect(await humanPause({ ...profile, enabled: false }, 1, { sleep })).toBe(0);
    expect(slept).toHaveLength(1);
  });

  it("the hourly page-load cap is a shared sliding window: refuse, never sleep", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pace-")), "pace.json");
    const t0 = Date.parse("2026-10-19T10:00:00.000Z");
    expect(takeJobRightLoadSlot(profile, t0, file)).toEqual({ ok: true, used: 1, cap: 3 });
    expect(takeJobRightLoadSlot(profile, t0 + 1_000, file).ok).toBe(true);
    expect(takeJobRightLoadSlot(profile, t0 + 2_000, file).ok).toBe(true);
    expect(takeJobRightLoadSlot(profile, t0 + 3_000, file)).toEqual({ ok: false, used: 3, cap: 3 });
    expect(jobRightLoadsInLastHour(t0 + 3_000, file)).toBe(3);
    expect(takeJobRightLoadSlot(profile, t0 + 3_600_001, file).ok).toBe(true);
    expect(jobRightLoadsInLastHour(t0 + 3_600_001, file)).toBe(3);
    expect(takeJobRightLoadSlot({ ...profile, enabled: false }, t0 + 3_600_002, file).ok).toBe(true);
  });
});

describe("JobRight bot block + cooldown (UNIT_CONFIRMED)", () => {
  it("the cooldown file closes every entry point until it lapses, and can be cleared", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-")), "cooldown.json");
    const now = Date.parse("2026-10-19T10:00:00.000Z");
    expect(jobRightCooldownActive(now, file)).toBeNull();
    const rec = setJobRightCooldown({ hours: 168, reason: "7-day bot ban", now }, file);
    expect(rec.until).toBe("2026-10-26T10:00:00.000Z");
    expect(readJobRightCooldown(file)?.reason).toBe("7-day bot ban");
    expect(jobRightCooldownActive(now + 1, file)).toMatch(/cooldown until 2026-10-26T10:00:00.000Z \(7-day bot ban\)/);
    expect(jobRightCooldownActive(Date.parse("2026-10-27T00:00:00.000Z"), file)).toBeNull();
    expect(clearJobRightCooldown(file)).toBe(true);
    expect(jobRightCooldownActive(now + 1, file)).toBeNull();
  });

  it("recognises JobRight's block wording and ignores ordinary pages", async () => {
    const fake = (text: string) => ({ innerText: async () => text }) as unknown as Parameters<typeof detectJobRightBotBlock>[0];
    for (const text of [
      "We detected unusual activity from your account. Access is temporarily restricted for 7 days.",
      "Your account has been temporarily suspended due to automated activity.",
      "Suspicious traffic detected. Please verify that you are human.",
      "Too many requests",
    ]) {
      const r = await detectJobRightBotBlock(fake(text));
      expect(r.blocked, text).toBe(true);
      expect(r.evidence).toBeTruthy();
    }
    for (const text of ["Recommended jobs for you. Software Engineer Intern at Acme. Apply with Autofill.", "Bot framework engineer — build automated trading bots"]) {
      expect((await detectJobRightBotBlock(fake(text))).blocked, text).toBe(false);
    }
    expect(jobrightSelectorsV1.navigation.botBlockMarkers.test("This job has closed")).toBe(false);
  });
});
