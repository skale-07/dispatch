import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearPickStamp,
  clearReadyNoProgress,
  inRePickCooldown,
  LAST_PICKED_KEY,
  lastPickedAtOf,
  RE_PICK_COOLDOWN_MS,
  READY_NO_PROGRESS_KEY,
  readyNoProgressAtOf,
  readyNoProgressStamp,
  stampReadyNoProgress,
} from "../../src/queue/rePickCooldown.js";

/**
 * Cold READY_TO_SUBMIT livelock guard (UNIT_CONFIRMED). Live 2026-09-23:
 * Booz Allen took 8 cycles across two runs and Stryker 2 in one evening,
 * each a cold READY_TO_SUBMIT whose #62 re-fill cost ~2x the app budget,
 * exempt from the #279 cooldown, so it re-picked itself forever. This file
 * imports only src/queue, so it stays in the fast project.
 */
const now = new Date("2026-09-23T20:00:00Z");
const recent = new Date(now.getTime() - 5 * 60_000).toISOString();
const old = new Date(now.getTime() - RE_PICK_COOLDOWN_MS - 1).toISOString();

describe("inRePickCooldown — the default parameter reproduces today's predicate byte-for-byte", () => {
  it("READY_TO_SUBMIT never waits when no progress flag is passed", () => {
    expect(inRePickCooldown("READY_TO_SUBMIT", recent, now)).toBe(false);
    expect(inRePickCooldown("READY_TO_SUBMIT", recent, now, false)).toBe(false);
  });
  it("every other state obeys the window exactly as before", () => {
    expect(inRePickCooldown("NATIVE_AUTOFILL_RUNNING", recent, now)).toBe(true);
    expect(inRePickCooldown("NATIVE_AUTOFILL_RUNNING", old, now)).toBe(false);
    expect(inRePickCooldown("QUEUED", null, now)).toBe(false);
    expect(inRePickCooldown("QUEUED", "not a date", now)).toBe(false);
  });
});

describe("a stamped READY_TO_SUBMIT row loses the exemption", () => {
  it("obeys the ordinary window once the previous round made no progress", () => {
    expect(inRePickCooldown("READY_TO_SUBMIT", recent, now, true)).toBe(true);
    expect(inRePickCooldown("READY_TO_SUBMIT", old, now, true)).toBe(false);
    // never handed out yet ⇒ nothing to wait on, even when flagged
    expect(inRePickCooldown("READY_TO_SUBMIT", null, now, true)).toBe(false);
  });
  it("reads its own key from versions_json and nothing else", () => {
    const v = JSON.stringify({ [READY_NO_PROGRESS_KEY]: recent, [LAST_PICKED_KEY]: old });
    expect(readyNoProgressAtOf(v)).toBe(recent);
    expect(lastPickedAtOf(v)).toBe(old);
    expect(readyNoProgressAtOf(JSON.stringify({ [LAST_PICKED_KEY]: old }))).toBeNull();
    expect(readyNoProgressAtOf("{not json")).toBeNull();
    expect(readyNoProgressAtOf(null)).toBeNull();
  });
});

describe("stamp / clear round-trip on the applications row", () => {
  let db: Database.Database;
  const id = "app-1";
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`CREATE TABLE applications (id TEXT PRIMARY KEY, versions_json TEXT NOT NULL)`);
    db.prepare(`INSERT INTO applications (id, versions_json) VALUES (?, ?)`).run(
      id,
      JSON.stringify({ adapter: "x", [LAST_PICKED_KEY]: recent }),
    );
  });
  afterEach(() => db.close());
  const versions = (): Record<string, unknown> =>
    JSON.parse(
      (db.prepare(`SELECT versions_json FROM applications WHERE id = ?`).get(id) as { versions_json: string }).versions_json,
    ) as Record<string, unknown>;

  it("stamps without disturbing other keys, reads back, and clears", () => {
    expect(readyNoProgressStamp(db, id)).toBeNull();
    expect(stampReadyNoProgress(db, id, now)).toBe(true);
    expect(readyNoProgressStamp(db, id)).toBe(now.toISOString());
    expect(versions()["adapter"]).toBe("x");
    expect(versions()[LAST_PICKED_KEY]).toBe(recent);
    expect(clearReadyNoProgress(db, id)).toBe(true);
    expect(readyNoProgressStamp(db, id)).toBeNull();
    expect(clearReadyNoProgress(db, id)).toBe(false);
  });
  it("an operator requeue (clearPickStamp) forgives the stamp too", () => {
    stampReadyNoProgress(db, id, now);
    expect(clearPickStamp(db, id)).toBe(true);
    expect(versions()[LAST_PICKED_KEY]).toBeUndefined();
    expect(versions()[READY_NO_PROGRESS_KEY]).toBeUndefined();
    expect(versions()["adapter"]).toBe("x");
  });
  it("a missing row is reported, never thrown", () => {
    expect(stampReadyNoProgress(db, "nope", now)).toBe(false);
    expect(readyNoProgressStamp(db, "nope")).toBeNull();
    expect(clearReadyNoProgress(db, "nope")).toBe(false);
  });
});
