-- JobRight feed bookkeeping.
--
-- jobright_marked_applied_at: when the agent clicked the card's own
-- "Already Applied" menu item and saw the card leave the feed (the
-- deterministic read-back). NULL = not marked. The attempts counter caps
-- retries of a click that never confirmed (JOBRIGHT_MARK_APPLIED_ENABLED).
ALTER TABLE jobs ADD COLUMN jobright_marked_applied_at TEXT;
ALTER TABLE jobs ADD COLUMN jobright_mark_applied_attempts INTEGER NOT NULL DEFAULT 0;

-- The loop's cached feed: one scrape's cards in feed order, consumed one
-- card at a time by fresh discovery and replaced wholesale on the next
-- scrape. A disposable read cache, never application state — every row
-- shares one fetched_at, and the whole queue expires together.
CREATE TABLE IF NOT EXISTS jobright_feed_queue (
  jobright_job_id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  card_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
