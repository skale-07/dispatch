# Cold READY_TO_SUBMIT livelock — found live 2026-09-23

Found while restarting the apply loop. Mitigated live by skipping the
affected app; the picker-side fix landed the same evening (see "Landed"
below) and awaits its live read-back.

## What happens

`src/queue/rePickCooldown.ts:29` exempts READY_TO_SUBMIT from the
45-minute re-pick cooldown:

```ts
if (state === "READY_TO_SUBMIT") return false;
```

The comment justifies it — "READY_TO_SUBMIT (one click from done) is the
only exemption" — and for a WARM row that is true: the context is open,
the submit is one click, finishing costs seconds.

For a COLD row it is false. `runPipeline` sees no live context and takes
the #62 path, logged verbatim as:

> `workday: cold READY_TO_SUBMIT — re-filling to reach the wizard for submit (#62)`

That transitions to NATIVE_AUTOFILL_RUNNING and re-fills the entire form
— screeners, then five essay generations. Measured cost on app
`6471fd88`: 631s and 643s against a 300s `--app-deadline`. The deadline
cuts it at the step boundary, the state reverts to READY_TO_SUBMIT, and
because READY_TO_SUBMIT is cooldown-exempt AND outranks every other
state, the next cycle picks the same row. Forever.

#279 was built to kill exactly this shape (Guardian Life ×12, First
Internet Bank ×9, Federal Reserve Board ×7 — 125 cycles, one submit).
The READY_TO_SUBMIT carve-out is the one door it left open, and it is
the worst one: every other state at least rotates on the 45-minute
stamp.

## Evidence

It happened TWICE in one evening, to two unrelated applications.

| App | Cycles | Cold re-fill cost vs 300s budget | Submits |
| --- | --- | --- | --- |
| `6471fd88` Booz Allen `bah.wd1` | Sept 18: 566-570; Sept 23: 571-573 | 631s, 643s | 0 |
| `771d3e29` Stryker (Workday) | Sept 23: 595, 596 | 333s, 625s | 0 |

**Staleness is NOT part of this.** The first write-up of this bug leaned on
Booz Allen being five days old, which was a red herring. Stryker's row was
created at 19:33 and livelocked by 20:02 — under thirty minutes old. The
only ingredients are: a Workday row that reaches READY_TO_SUBMIT cold, a
#62 re-fill that costs roughly twice the per-app budget, and the
READY_TO_SUBMIT exemption from the #279 cooldown. Any Workday application
cut at the deadline once will do it, which is why it recurs every few
hours rather than being a one-off.

Cost per occurrence: two or more cycles (~20 min of browser time) plus the
essay LLM calls burned on each discarded re-fill, and it starves every
other row while it runs.

Booz Allen `bah.wd1.myworkdayjobs.com`, University 2027 Summer Games
Software Developer Intern, app row created 2026-09-18 — itself five days
past the 24h posting-age policy, which only abandons QUEUED rows and so
never touched this one.

Eight cycles, ~85 minutes of browser time, ~40 essay generations, zero
submissions, and eight fresh QUEUED rows starving behind it.

## Mitigation applied (live, reversible)

`requestSkip(db, "6471fd88-…", reason)` — cooperative: `runPipeline`
checks it at the top of each step iteration, so it lands at a step
boundary and never leaves a form half-filled. Keeps the state for
inspection, sets `automation_excluded` so it is not re-picked, and
reverses with `unskip`.

## Proposed fix (needs a solo heavy gate)

Make the exemption conditional on PROGRESS rather than on state. A cold
row's first attempt is worth the exemption — it may genuinely be one
click away. Its second consecutive attempt that ended in
READY_TO_SUBMIT without submitting is proof it is not.

Sketch, keeping `inRePickCooldown` a pure predicate:

```ts
export function inRePickCooldown(
  state: string,
  lastPickedAt: string | null | undefined,
  now: Date = new Date(),
  madeNoProgressLastPick = false,   // new, defaults to today's behaviour
): boolean {
  if (state === "READY_TO_SUBMIT" && !madeNoProgressLastPick) return false;
  ...
}
```

The caller supplies the flag from a `versions_json` stamp the pipeline
already has the information to write (it knows it exited
READY_TO_SUBMIT without a submit). Tests belong in the existing
`tests/unit/ats-priority.test.ts` neighbourhood (heavy project).

Cheaper alternative, if the above is too invasive: have the #62 cold
re-fill path itself refuse when the remaining app budget is below its
measured cost (~650s), and park the row for review instead of starting a
fill it cannot finish. That fixes the wasted work as well as the
livelock, and it is a single guard in the pipeline rather than a change
to the picker's contract.

## Landed (M2, 2026-09-23 evening)

The picker-side fix, plus a skip on the second miss:

- `src/queue/rePickCooldown.ts`: `inRePickCooldown(state, lastPickedAt, now,
  noProgressLastPick = false)` — READY_TO_SUBMIT keeps its exemption
  ONLY while the flag is false. New `versions_json` key
  `ready_to_submit_no_progress_at` with `readyNoProgressAtOf`,
  `readyNoProgressStamp`, `stampReadyNoProgress`, `clearReadyNoProgress`;
  `clearPickStamp` (operator requeue) clears it too.
- `src/automation/worker.ts`: the picker passes
  `readyNoProgressAtOf(row.versions_json) !== null`; at the per-app
  boundary a round that started AND ended in READY_TO_SUBMIT without a
  submit stamps the row (first time) or `requestSkip`s it (second
  consecutive time — cooperative, review-visible, `unskip` reverses);
  progress clears the stamp.

Levels: predicate + helpers UNIT_CONFIRMED (`tests/unit/re-pick-cooldown.test.ts`,
7 tests, fast; `day32-walls` pin at :108 unchanged). The worker wiring is
UNVERIFIED until the live read-back below — `pickNextApplication` is
module-private, so there is no picker-level unit test.

**Live read-back to claim LIVE_MUTATION_CONFIRMED:** after the next loop
night, no application id appears in consecutive
`artifacts/console/auto-cycle/cycle-*.json` with
`end_state: READY_TO_SUBMIT, submitted: false`; a stamped row waits the
45-min window; a second miss shows `livelock guard … skipped` in the
cycle notes and `automation_excluded` on the row.

## Not done

- The cheaper pipeline-side guard (refuse a #62 re-fill the remaining
  budget cannot cover) is not written; the picker-side fix above makes it
  optional rather than necessary.
- The live read-back has not happened yet: the worker wiring stays
  UNVERIFIED until a loop night shows no repeated READY_TO_SUBMIT rounds.
- The app stays skipped until someone `unskip`s it. Given the posting is
  now five days old, letting it lapse is the reasonable outcome.
