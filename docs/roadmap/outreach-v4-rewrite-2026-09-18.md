# Outreach v4 + in-place draft rewrite — state at 2026-09-18 14:20 UTC

Paused mid-task at the operator's request. This is where it stands, what
is proven, and the exact next step.

## Why v4 exists

Jeff Burgess, a product manager at OpenGov, replied to a v3 outreach
email:

> "The information in your resume does a good job of highlighting
> outcomes. Your initial email to me did not... it seemed like technical
> buzzword soup. In an era where AI can generate any code in any
> platform, demonstrating that you understand people, their problems, and
> how to solve them with the right model and tech is going to stand out
> more than a list of the technologies you've used."

v3 caused it: the prompt asked for "short technical bullets (the
persona's own systems, tools, layers)" and the persona hands the model a
`tools` array.

## DONE and proven

| What | Where | Level |
| --- | --- | --- |
| v4 prompt: bullets are who-had-the-problem → what-changed, one tool max, <30 words of prose, three length-anchored examples | `prompts/outreach-email.v4.md` | LIVE — a real generation VALIDATED |
| Prompt version bumped; template path follows the constant | `src/contacts/emailGenerate.ts` | UNIT_CONFIRMED |
| Enforcement: bullet word cap (writer's words, project name exempt), sentence cap, tool-density cap counted from the persona's OWN `tools` | `emailGenerate.ts` `readabilityViolations` | UNIT_CONFIRMED (8 tests) |
| Tests | `tests/unit/outreach-readability.test.ts` | 8/8 pass, fast project |
| Old fixture updated (its bullet named 3 tools — the new rule rejects it) | `tests/unit/contacts-email.test.ts` | NOT RUN — heavy project, needs a solo window |
| Prompt caching: system prompt gets its own breakpoint, capped at Anthropic's 4 | `emailGenerate.ts` / `emailLlm.ts` | UNIT_CONFIRMED + live cache writes observed |

The Mercor/Kenneth Wong email regenerated under v4 and VALIDATED. Before
and after, same project:

> **v3** — For Summer Atlantic Capital / SAC Nexus Anomaly Detection
> System, I built the ML core of a security and compliance
> anomaly-detection system, shipped as a versioned FastAPI microservice in
> Python with event ingestion, temporal modeling (RNNs/Transformers), and
> alert ranking.

> **v4** — For Summer Atlantic Capital / SAC Nexus Anomaly Detection
> System, I built the part that flags suspicious activity for the
> compliance team and ranks alerts, so the reviewer starts with what
> matters and can see why it fired.

Two rejections happened on the way and both were the enforcement working:
the first cap counted the mandatory 9-word project name (fixed — the
writer is not charged for it), and the first two generations ran 36–41
words (fixed by tightening the prompt, not by raising the limit).

## IN PROGRESS — rewriting the 69 existing drafts in place

Operator authorised editing the drafts directly: "just replace the text
only in each of them", from the Kenneth Wong Mercor email (Sep 16) up.
69 drafts, all status DRAFTED, none sent, all written under v3.

Built but NOT yet working end to end:

- `rewriteDraftBodyOnGmailPage()` in `src/outreach/gmailDrafts.ts` —
  opens an existing draft and replaces ONLY the body, reusing the same
  `fillComposeBody` the normal draft path uses. Recipient, subject and
  the attached resume are untouched; nothing is sent; nothing is deleted.
  Refuses if >1 row matches, and gates on the open compose's own subject
  before typing a character.
- `src/outreach/rewriteDraftsCli.ts` + `npm run outreach:rewrite --` —
  dry-run by default; `--apply` generates a v4 body where one is missing,
  then rewrites. Filters: `--since`, `--company`, `--email`, `--limit`.
- Dry run works: it lists the drafts and whether v4 text exists.

### The blocker, precisely

Opening the draft is the unsolved part. Three findings, each from looking
at the live page rather than guessing:

1. **Gmail's search results render ~4s after `domcontentloaded`** (0 rows
   at 2s, 2 rows at 4s). The first attempt slept 1.5s and reported
   `draft_not_found` for a draft that was plainly there. FIXED — it now
   waits for the row, bounded.
2. **Clicking the row hits the attachment chip** and opens Gmail's PDF
   preview (`?projector=1`, zero editable elements). Screenshot:
   `artifacts/console/gmail-draft-open.png`. Changed to click the subject
   cell inside the row.
3. **The subject span resolves but is "not visible"** to Playwright, so
   the subject click times out. The span carries
   `data-legacy-standalone-draft-id`, which should allow opening the
   compose directly via
   `https://mail.google.com/mail/u/0/#drafts?compose=<id>` — that is the
   next thing to try and it was never tested, because the Gmail debug
   Chrome died mid-probe and the re-probe attached to a window sitting on
   `#inbox` with 0 matching rows.

### Next step when resuming

1. Start the Gmail debug Chrome (`npm run chrome:debug:gmail`) and
   confirm it is SIGNED IN — `resolveGmailCdpUrl()` falls back to the
   applier browser when it is not, and with 9222 also down that reads as
   "not reachable", which is what stopped the last run.
2. Run `npx tsx scripts/gmail-draft-probe.ts <email> "<subject>"
   --cdp=http://127.0.0.1:9223` and read the `draft ids:` line.
3. If a `standalone` id is there, navigate to
   `#drafts?compose=<id>` and confirm `div[aria-label*="Message Body"]`
   appears; then replace the row-click in
   `rewriteDraftBodyOnGmailPage` with that navigation, keeping the
   subject identity gate.
4. Prove it on the Kenneth Wong draft ALONE
   (`--email kennethwong@mercor.com --apply`), eyeball the draft in
   Gmail, then run the rest in batches (`--company`, or `--limit`).

`scripts/gmail-draft-probe.ts` is a temporary debug aid — delete it once
the path works.

## NOT DONE

- Nothing is committed. The gate needs the heavy project (engine paths),
  which must run solo — no live loop, no browsers.
- `tests/unit/contacts-email.test.ts` has an updated fixture that has not
  been run.
- The other 68 drafts are untouched and still hold their v3 text.
- The apply loop finished its 8 hours at 11:56 UTC (20 submits, 20
  drafts) and is not running.
