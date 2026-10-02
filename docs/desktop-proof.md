# What has been proven — the desktop app and its control plane

As of 2026-09-29, commit `55f8db002`. One row per capability, at exactly
one level from `docs/validation-levels.md`. A lower level never promotes
a capability; where a capability has parts at different levels, each part
has its own row. The detail behind each row is in the file named beside
it — this page is the index, not the evidence.

**Read this first.** Nothing here says the desktop app has applied to a
job. No person has signed in inside the installed app, the app's own loop
has never run a cycle, and the macOS build has never been opened on a
Mac. The engine underneath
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
| **Sign-in inside the app** | `UNVERIFIED` | the session store is tested with a stand-in for the OS store and for the identity service | `tests/unit/desktop-cloud-session.test.ts` |
| **Opening the browser windows from the app** | `UNVERIFIED` | routes tested with seams | `tests/unit/desktop-routes.test.ts` |
| The installer is produced | `LIVE_MUTATION_CONFIRMED` | `Dispatch-Setup-0.1.0.exe`, 96 MB, unsigned | `desktop/README.md` |
| **The installer installs** | `UNVERIFIED` | never run | — |
| The device key is made and reopened | `LIVE_MUTATION_CONFIRMED` | Windows, real OS store, scratch data folder: "made and sealed", then "opened", the file byte-identical | `desktop/README.md` |
| **Sealing real data with the device key** | `UNIT_CONFIRMED` | the engine's own loader opens what the pull sealed, given the key; not in a running app | `tests/unit/cloud-pull-self-identification.test.ts` |
| The update check | `LIVE_READ_ONLY_CONFIRMED` | the packaged app asked the live feed 30 s after start and recorded the answer, once | `desktop/README.md` |
| **Downloading and installing an update** | `UNVERIFIED` | nothing has been published to the feed | — |
| The profile pull | `LIVE_MUTATION_CONFIRMED` for one path | a disposable user, its own token only, into a temp folder; the engine's loaders accepted the result | `desktop/README.md` |
| **The profile pull from inside the app** | `UNVERIFIED` | route and wiring tested with seams | `tests/unit/desktop-profile-routes.test.ts` |
| **Self-identification pulled and sealed** | `UNIT_CONFIRMED` | never pulled from the live service | `tests/unit/cloud-pull-self-identification.test.ts` |
| **The mirror** | `UNIT_CONFIRMED` | never run against the live service; nothing reads what it would write | `tests/unit/cloud-sync-user.test.ts`, `desktop-mirror.test.ts` |
| Browsers get no secrets | `FIXTURE_CONFIRMED` | real Chromium launches under the reduced environment | `tests/unit/browser-process-env.test.ts` |
| The macOS build is produced | `LIVE_MUTATION_CONFIRMED` | GitHub's macOS runner, 2026-10-02, commit `b1eee3715`: the 8 release-gate test files passed there (compiled runner, browser locator, debug-browser manager, device key, session, routes, update policy), and the job produced a disk image and a zip for both Intel and Apple silicon, unsigned | [run 37051088798](https://github.com/skale-07/dispatch/actions/runs/37051088798) |
| **The macOS app opens and runs** | `UNVERIFIED` | nobody has opened the build on a Mac. Unsigned and not notarized, macOS refuses it without a Gatekeeper override | — |

## The control plane (AWS, dev stage)

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| Five stacks exist | `LIVE_MUTATION_CONFIRMED` | foundation, site, updates, proxy, observability | `deploy/aws/README.md` |
| DNS records at the registrar | `LIVE_MUTATION_CONFIRMED` | added by API; the zone before and after differs by exactly those lines; mail still answers | `deploy/aws/README.md` |
| The model proxy admits, refuses and meters | `LIVE_MUTATION_CONFIRMED` | 401, 404, 405, 403, 422, 200 (metered), 402 when the quota is used | `deploy/aws/README.md` |
| **An alarm fires** | `UNVERIFIED` | both exist; neither has fired | `deploy/aws/README.md` |
| **Publishing to the update feed** | `UNVERIFIED` | `updates-push` has never run | — |
| Sign-in email is configured to carry the code | `LIVE_MUTATION_CONFIRMED` | the project's own sender, both templates with the code, the redirect list; one sign-in mail went end to end to the mail service's simulator (2026-09-28) | recorded in the session's notes only — **not written down in this repository** |
| **A sign-in email reaches a real inbox** | `UNVERIFIED` | the mail service was in its sandbox (verified recipients only) when last checked | — |

## The public site

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| The waitlist at `app.dispatch-co.com` | `LIVE_MUTATION_CONFIRMED` | a real browser added a test address to the live table through the published page; a bad address sent nothing; old paths show the waitlist; the old app's files answer 403 | commit `34831361d` |
| **The bare domain shows the waitlist** | `UNVERIFIED` — and known false on 2026-09-29 | `dispatch-co.com` forwards to a separate "Coming Soon" page | — |

## The database

| Capability | Level | What was observed | Detail |
| --- | --- | --- | --- |
| The own-row write rules exist | `LIVE_READ_ONLY_CONFIRMED` | read back from the catalog: three tables with row-level security, twelve new policies, no delete policy, the two proxy functions callable by the service role only | `supabase/README.md` |
| A signed-in user writes their own row | `LIVE_MUTATION_CONFIRMED` | a user writing their own completed row went through and fired the row trigger; uploading into another user's folder was refused | `supabase/README.md`, `desktop/README.md` |
| **A user writing a row under another user's id is refused; a user's delete is denied** | `UNVERIFIED` | the policies say so; no read-back as a user is on record | `supabase/migrations/20260924000100_desktop_user_writes.sql` |
| Finishing sign-up names what is missing | `LIVE_MUTATION_CONFIRMED` | found and fixed a bug that blocked every sign-up | `supabase/README.md` |
| **Sign-up is closed while the site is a waitlist** | `UNVERIFIED` — and known false | the account service accepts sign-ups from anyone holding the public key | `deploy/aws/README.md` |

## What review has changed

Three changes in this period were reviewed by an independent read-only
pass before they were committed, and each review found a fault the
author's own tests had passed over — in two cases a test had pinned the
fault as intended behaviour.

| Change | What the author's tests missed |
| --- | --- |
| Self-identification pull | sealed answers stayed on the device for the next account to use |
| Removing the hosted engine | the check that keeps the two copies of the house rules identical was deleted with the tests it lived in |
| The mirror | an account that never switched it on could have had its applications sent to the next account |

The pattern in the first and third: the device's data has no account in
it. Anything that acts on "whoever is signed in" has to ask whose data
it is first.

## Open, and not a matter of proof

- A device's profile, resume and learned answers stay when a different
  account signs in. One device is assumed to be one person's.
- `CLAUDE.md` and its mirror name five flags that no longer exist.
- The web app's "Connect JobRight" and "Connect Gmail" enqueue work that
  nothing will do. They are not published.
- The build is unsigned on both platforms.
