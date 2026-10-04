# What has been proven — the desktop app and its control plane

As of 2026-10-02, commit `f3eed606b`. One row per capability, at exactly
one level from `docs/validation-levels.md`. A lower level never promotes
a capability; where a capability has parts at different levels, each part
has its own row. The detail behind each row is in the file named beside
it — this page is the index, not the evidence.

**Read this first.** Nothing here says the desktop app has applied to a
job. No person has signed in inside the installed app, the app's own loop
has never run a cycle, and the macOS build — now signed and notarized —
has never been opened on a Mac. The engine underneath
is the one the operator's checkout runs every night; what is unproven is
the shell around it.

## The desktop app

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| The compiled engine starts in packaged mode with everything off | `FIXTURE_CONFIRMED` | the compiled runner, as its own process, with a first launch's environment: every flag off, state under the data folder, the repo's database untouched | `tests/unit/desktop-packaged-runner.test.ts` |
| The packaged app boots | `LIVE_READ_ONLY_CONFIRMED` | Windows 11, builds `730babee1` to `0fc911991`: console listening in under a second on a port the OS chose; 26 flags, none on; practice mode on | `desktop/README.md` |
| The page cannot reach the machine | `LIVE_READ_ONLY_CONFIRMED` | no `require`, no `process`; the bridge frozen; a foreign `Host` answers 403; a POST without the token answers 401 | `desktop/README.md` |
| The loop refuses to start without its four flags | `LIVE_READ_ONLY_CONFIRMED` | 403 naming what is off | `docs/operator-guide.md` §29 |
| **The loop runs a cycle** | `UNVERIFIED` | tested with seams only | `tests/unit/console-supervisor.test.ts` |
| Sign-in inside the app | `LIVE_MUTATION_CONFIRMED`, the emailed code excepted | Windows 11, 2026-10-03, the built app, the real account service: six disposable accounts each signed in on the app's own sign-in screen with a one-time code; the session was sealed on disk, survived closing and reopening the app, and a forged session was refused. The code was issued by the admin API, not read from an inbox: **the email carrying the code is not part of this proof** | `scripts/desktop-smoke.ts` (20 checks), `scripts/desktop-onboarding-e2e.ts`, `desktop/README.md` |
| Opening the browser windows from the app, and checking a sign-in | `LIVE_MUTATION_CONFIRMED` | Windows 11, 2026-10-03, the built app, the operator's own JobRight and Gmail accounts, signed in by the operator: "Open the window" started a browser on its own profile for each; the app's own check (`login_verify`) found each sign-in; the tour ticked each task only when it was true and moved on by itself; the two permissions were switched on in the app and nothing else came on; Real applications stayed off and nothing was started. 28 of 29 checks; the one failure and a card cut off at the window's edge were faults in where the tour's card was placed, since fixed and re-checked at two window sizes without the accounts | `scripts/desktop-tour-live.ts`, `desktop/README.md` |
| The installer is produced | `LIVE_MUTATION_CONFIRMED` | `Dispatch-Setup-0.1.0.exe`, 96 MB, unsigned | `desktop/README.md` |
| **The installer installs** | `UNVERIFIED` | never run | — |
| The device key is made and reopened | `LIVE_MUTATION_CONFIRMED` | Windows, real OS store, scratch data folder: "made and sealed", then "opened", the file byte-identical | `desktop/README.md` |
| **Sealing real data with the device key** | `UNIT_CONFIRMED` | the engine's own loader opens what the pull sealed, given the key; not in a running app | `tests/unit/cloud-pull-self-identification.test.ts` |
| The update check | `LIVE_READ_ONLY_CONFIRMED` | the packaged app asked the live feed 30 s after start and recorded the answer, once | `desktop/README.md` |
| **Downloading and installing an update** | `UNVERIFIED` | the feed holds 0.1.0 (published 2026-10-02); no installed app has taken an update from it, and none can until a higher version is published | — |
| The profile pull | `LIVE_MUTATION_CONFIRMED` for one path | a disposable user, its own token only, into a temp folder; the engine's loaders accepted the result | `desktop/README.md` |
| The profile pull from inside the app | `LIVE_MUTATION_CONFIRMED` | same run: for each of six people the app copied the finished profile to the device without being asked; the engine's own loaders accepted the profile and the answer bank, the default resume was byte-identical to the upload, extra resume variants, a transcript and an outreach profile arrived when there were any | `scripts/desktop-onboarding-e2e.ts`, `desktop/README.md` |
| Self-identification pulled and sealed | `LIVE_MUTATION_CONFIRMED` for the pull and the seal | same run: one person who answered and one who declined every question each ended with a sealed file on the device in which neither a question's name nor an answer is readable, and with nothing of it in any plain file; a person who gave consent and withdrew it ended with no file. The engine opening that file during a fill is still `UNIT_CONFIRMED` | `scripts/desktop-onboarding-e2e.ts`, `desktop/README.md`, `tests/unit/cloud-pull-self-identification.test.ts` |
| **The mirror** | `UNIT_CONFIRMED` | never run against the live service; nothing reads what it would write | `tests/unit/cloud-sync-user.test.ts`, `desktop-mirror.test.ts` |
| The first-run tour and the profile wizard inside the app | `LIVE_MUTATION_CONFIRMED` for sign-in and profile; `UNIT_CONFIRMED` for the rest | same run, 129 of 129 checks across six invented people (three ordinary; one answering only what is required; one with accents, a UK address and a file name storage used to refuse; one who quits half way, returns, and changes their mind): the tour opens on a first launch, ticks sign-in and moves on by itself, the thirteen wizard steps take every answer through the real controls, finishing returns to Setup, and no error reaches the window's console. The tour's JobRight, Gmail, permissions and start steps were not driven live (they need a person's own accounts); their rules are unit-tested | `scripts/desktop-onboarding-e2e.ts`, `desktop/README.md`, `tests/unit/desktop-tour.test.ts` |
| A real application from the desktop app | `LIVE_MUTATION_CONFIRMED` | Windows 11, 2026-10-03, build 0.1.1, the operator's own profile and JobRight/Gmail accounts, real applications on, Haiku/Sonnet routing and the one-hour cache: Nuro — Software Engineer, AI Platform (Intern), Greenhouse, SUBMITTED_VERIFIED with the confirmation page and screenshot, 11 model calls, $0.19 at list prices for the whole 16-minute run. Stopped by the operator after one submission to fix what the run showed: every outreach draft rejected by the project-name check (fixed), a generic-ATS posting attempted and declined (allowlist added), and cycles skipped while the outreach step held the one run slot | `scripts/desktop-apply-live.ts`, `C:devdispatch-live-run6-10-03T22-06-33` |
| A second real run from the desktop app | `LIVE_MUTATION_CONFIRMED` for the fixes of the day | 2026-10-04, build 0.1.1 with the allowlist, minimised windows and outreach fix: both windows minimised at cycle start (read back over their debug ports) and the fills ran inside them; a Citadel posting was marked unsupported by the allowlist with no page opened; all 5 outreach emails passed validation (0 of 5 the day before) — and 0 drafts, because the draft step opened the Gmail window as a JobRight session (fixed next). 6 cycles, 29 model calls, $0.31: one submission (Nuro again — a fresh test folder had no memory of the first run; the script now carries history over), Ramp and Devon Energy held by read-back verification (Ashby phone/end-date, Workday field-of-study/date/skills comboboxes), Affirm withheld on an unanswered required autocomplete | `scripts/desktop-apply-live.ts`, `C:devdispatch-live-run6-10-04T00-31-05` |
| Browsers get no secrets | `FIXTURE_CONFIRMED` | real Chromium launches under the reduced environment | `tests/unit/browser-process-env.test.ts` |
| The macOS build is produced, signed and notarized | `LIVE_MUTATION_CONFIRMED` | GitHub's macOS runner, 2026-10-02, commit `3614801ee`: signed with the Developer ID certificate, "notarization successful" for Intel and Apple silicon, and Apple's own tools passed on both (`codesign --verify --deep --strict`, Gatekeeper's assessment, the stapled ticket). The 8 release-gate test files passed on the runner. The first signed attempt failed in the build tool's own keychain handling and was replaced with an explicit one | [run 37055178985](https://github.com/skale-07/dispatch/actions/runs/37055178985) |
| **The macOS app opens and runs** | `UNVERIFIED` | nobody has opened it on a Mac. Gatekeeper's assessment passed on the build machine, which is strong evidence it opens without a warning, not a person having done it | — |

## The control plane (AWS, dev stage)

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| Five stacks exist | `LIVE_MUTATION_CONFIRMED` | foundation, site, updates, proxy, observability | `deploy/aws/README.md` |
| DNS records at the registrar | `LIVE_MUTATION_CONFIRMED` | added by API; the zone before and after differs by exactly those lines; mail still answers | `deploy/aws/README.md` |
| The model proxy admits, refuses and meters | `LIVE_MUTATION_CONFIRMED` | 401, 404, 405, 403, 422, 200 (metered), 402 when the quota is used | `deploy/aws/README.md` |
| **An alarm fires** | `UNVERIFIED` | both exist; neither has fired | `deploy/aws/README.md` |
| Publishing to the update feed | `LIVE_MUTATION_CONFIRMED` | 2026-10-02: `updates-push` put 0.1.0 for Windows and macOS on the `stable` channel; read back from outside, both manifests and the installers answer 200 with the published sizes, and listing the folder answers 403. The Windows installer there is unsigned | `deploy/aws/README.md` |
| Sign-in email is configured to carry the code | `LIVE_MUTATION_CONFIRMED` | the project's own sender, both templates with the code, the redirect list; one sign-in mail went end to end to the mail service's simulator (2026-09-28) | recorded in the session's notes only — **not written down in this repository** |
| **A sign-in email reaches a real inbox** | `UNVERIFIED` | the mail service was in its sandbox (verified recipients only) when last checked | — |

## The public site

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| The waitlist at `app.dispatch-co.com` | `LIVE_MUTATION_CONFIRMED` | a real browser added a test address to the live table through the published page; a bad address sent nothing; old paths show the waitlist; the old app's files answer 403 | commit `34831361d` |
| The full web app at `beta.dispatch-co.com` | `LIVE_MUTATION_CONFIRMED` | 2026-10-02, in a real browser: 200, deep links serve the app, a signed-out `/dashboard` lands on sign-in, no console errors | `deploy/aws/README.md` |
| **Signing in from the beta site** | `UNVERIFIED` — and not expected to work | the redirect allow-list does not include it, and sign-in mail is sandboxed | `deploy/aws/README.md` |
| The bare domain reaches the waitlist over http | `LIVE_READ_ONLY_CONFIRMED` | 2026-10-02: `http://dispatch-co.com` and `http://www.` answer 301 to `https://app.dispatch-co.com` |  — |
| `https://dispatch-co.com` | `LIVE_READ_ONLY_CONFIRMED` through a resolver on the new zone | 2026-10-03: DNS moved to Route 53; the bare name and www answer 301 to `app` over https with a certificate that verifies. Resolvers still holding the old name servers time out until their copy expires (up to 48 hours) | `deploy/aws/README.md` |
| **Mail still arrives after the DNS move** | `UNVERIFIED` | every mail record answers the same from the old and new name servers; no message has been sent to check | `deploy/aws/README.md` |

## The database

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| The own-row write rules exist | `LIVE_READ_ONLY_CONFIRMED` | read back from the catalog: three tables with row-level security, twelve new policies, no delete policy, the two proxy functions callable by the service role only | `supabase/README.md` |
| A signed-in user writes their own row | `LIVE_MUTATION_CONFIRMED` | a user writing their own completed row went through and fired the row trigger; uploading into another user's folder was refused | `supabase/README.md`, `desktop/README.md` |
| **A user writing a row under another user's id is refused; a user's delete is denied** | `UNVERIFIED` | the policies say so; no read-back as a user is on record | `supabase/migrations/20260924000100_desktop_user_writes.sql` |
| Finishing sign-up names what is missing | `LIVE_MUTATION_CONFIRMED` | found and fixed a bug that blocked every sign-up | `supabase/README.md` |
| **Sign-up is closed while the site is a waitlist** | `UNVERIFIED` — and known false | the account service accepts sign-ups from anyone holding the public key | `deploy/aws/README.md` |

## What review has changed

Four changes in this period were reviewed by an independent read-only
pass before they were committed, and each review found a fault the
author's own tests had passed over — in two cases a test had pinned the
fault as intended behaviour.

| Change | What the author's tests missed |
| --- | --- |
| Self-identification pull | sealed answers stayed on the device for the next account to use |
| Removing the hosted engine | the check that keeps the two copies of the house rules identical was deleted with the tests it lived in |
| The mirror | an account that never switched it on could have had its applications sent to the next account |
| The first-run tour and in-app wizard | a reply for the previous account could reinstall its data client after a sign-out; the tour ticked "profile" from files that may be another account's; a failed first connection was permanent until restart. The live run itself found what no unit test could: storage refused a resume whose name had an accent, and the tour card sat on the wizard's own buttons |

The pattern in the first and third: the device's data has no account in
it. Anything that acts on "whoever is signed in" has to ask whose data
it is first.

## Open, and not a matter of proof

- **Ended by force within about ten seconds of its first launch, the app
  loses its sealed data.** The OS store's key is written to disk by the
  browser engine about ten seconds after it is first made. An app killed
  or crashed before that reopens with a new key: the stored sign-in
  cannot be opened (signed out, which is recoverable). The device key
  file cannot be opened either; since 2026-10-03 it is set aside and a
  new one made when nothing is sealed under it (`UNIT_CONFIRMED`). Still
  open: the same crash after a profile with self-identification has
  already been copied to the device leaves that sealed copy unreadable
  and the key "left as it is". The copy could be fetched again; letting
  go of it is a decision not yet taken.
- A device's profile, resume and learned answers stay when a different
  account signs in. One device is assumed to be one person's.
- `CLAUDE.md` and its mirror name five flags that no longer exist.
- The web app's "Connect JobRight" and "Connect Gmail" enqueue work that
  nothing will do. They are not published.
- The Windows build is unsigned. The macOS build is signed and notarized.
- Production sending for sign-in mail was denied by the mail service
  (2026-10-02); codes reach verified addresses only.
