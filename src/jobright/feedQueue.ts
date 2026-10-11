import type { Db } from "../storage/db/client.js";
import { parsedJobCardSchema, type ParsedJobCard } from "./jobFeed.js";

/**
 * The loop's cached JobRight feed (operator 2026-10-10).
 *
 * Fresh discovery used to load and scroll the recommend feed on EVERY
 * cycle to pick one card. The feed changes far more slowly than the loop
 * turns, so one scrape is kept as an ordered queue: each cycle takes cards
 * off the front and reads only the detail page it needs. The queue is
 * replaced wholesale by the next scrape, which happens when it runs dry or
 * when it is older than its TTL, whichever comes first.
 *
 * A read cache, not application state: losing it costs one feed load.
 */

export const DEFAULT_FEED_QUEUE_TTL_HOURS = 8;

/**
 * Cards still waiting, in feed order. An expired queue is cleared and
 * reads as empty, so the caller's "empty ⇒ scrape" path is the only one.
 */
export function readFeedQueue(db: Db, ttlMs: number, now: number = Date.now()): ParsedJobCard[] {
  const rows = db
    .prepare(`SELECT card_json, fetched_at FROM jobright_feed_queue ORDER BY position ASC`)
    .all() as Array<{ card_json: string; fetched_at: string }>;
  if (rows.length === 0) return [];
  const age = now - Date.parse(rows[0]!.fetched_at);
  if (Number.isNaN(age) || age > ttlMs) {
    clearFeedQueue(db);
    return [];
  }
  const cards: ParsedJobCard[] = [];
  for (const row of rows) {
    try {
      const parsed = parsedJobCardSchema.safeParse(JSON.parse(row.card_json));
      if (parsed.success) cards.push(parsed.data);
    } catch {
      // An unreadable row is dropped with the rest at the next scrape.
    }
  }
  return cards;
}

/** One scrape replaces the previous one entirely. */
export function replaceFeedQueue(db: Db, cards: ParsedJobCard[], now: number = Date.now()): void {
  const fetchedAt = new Date(now).toISOString();
  const insert = db.prepare(
    `INSERT OR REPLACE INTO jobright_feed_queue (jobright_job_id, position, card_json, fetched_at)
     VALUES (?, ?, ?, ?)`,
  );
  db.transaction(() => {
    db.prepare(`DELETE FROM jobright_feed_queue`).run();
    cards.forEach((card, i) => insert.run(card.jobright_job_id, i, JSON.stringify(card), fetchedAt));
  })();
}

export function removeFromFeedQueue(db: Db, jobrightJobId: string): void {
  db.prepare(`DELETE FROM jobright_feed_queue WHERE jobright_job_id = ?`).run(jobrightJobId);
}

export function clearFeedQueue(db: Db): void {
  db.prepare(`DELETE FROM jobright_feed_queue`).run();
}

/** What is cached and when it was scraped — for the operator's `jobright:feed-queue`. */
export function feedQueueStatus(db: Db): { size: number; fetched_at: string | null } {
  const row = db
    .prepare(`SELECT COUNT(*) AS n, MIN(fetched_at) AS fetched_at FROM jobright_feed_queue`)
    .get() as { n: number; fetched_at: string | null };
  return { size: row.n, fetched_at: row.fetched_at };
}

export function feedQueueSize(db: Db): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM jobright_feed_queue`).get() as { n: number };
  return row.n;
}
