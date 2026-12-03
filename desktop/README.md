# Dispatch desktop app

The engine, its console server and its console UI, inside an Electron
shell. The shell is a host, not a second implementation: it decides where
files live, turns the user's settings into the flag ceiling, serves the
console on loopback and shows it in one window.

## Build in a separate worktree — never the live checkout

Packaging rebuilds `node_modules/better-sqlite3` for Electron's ABI. In
the checkout the operator runs the loop from, that breaks `npm run console`
and every CLI command until `npm rebuild better-sqlite3`.

```
git worktree add ../dispatch-desktop-build HEAD
cd ../dispatch-desktop-build
npm ci
npm --prefix frontend ci
npx electron-builder install-app-deps      # better-sqlite3 for Electron
cp desktop/app-config.example.json desktop/app-config.json   # then fill it
npm run frontend:build:desktop             # -> frontend/dist-desktop
npm run desktop:build                      # -> desktop/dist
npm run desktop:dev                        # run it unpackaged
npm run desktop:pack                       # unpacked app in release/
npm run desktop:dist                       # installer in release/
```

`npm install` of `electron` itself does **not** rebuild anything; typecheck
and the unit tests run in the live checkout as usual
(`npm run desktop:typecheck`).

## `desktop/app-config.json`

Written at build time, gitignored, **public values only**:

| Key | What |
| --- | --- |
| `supabaseUrl` | the identity service |
| `supabaseAnonKey` | its publishable key — a service-role key is refused at load |
| `llmProxyUrl` | the model proxy (`https://api.<domain>`) |
| `updatesUrl` | the update feed |

Unpackaged, `DISPATCH_DESKTOP_SUPABASE_URL`, `…_SUPABASE_ANON_KEY`,
`…_LLM_PROXY_URL` and `…_UPDATES_URL` override the file. A packaged app
ignores the environment.

## Where things live on the user's machine

Everything the user owns is under Electron's `userData` folder
(`%APPDATA%\Dispatch` on Windows):

| Path | What |
| --- | --- |
| `settings.json` | capability switches, ports, browser choice — no secrets |
| `data/app.sqlite` | application state |
| `private/` | candidate profile, sessions, the two browser profiles |
| `private/auth/cloud-session.safestorage` | the signed-in session, sealed by the OS |
| `artifacts/` | run artifacts |
| `logs/main.log` | the shell's log (10 MB, one rotation) |

## What the shell guarantees

- **Boot order.** The engine reads its environment when its modules load,
  so the shell composes the environment first and imports the engine after.
  `tests/unit/desktop-shell.test.ts` pins that.
- **Flags.** `composeDesktopEnv` writes every capability flag explicitly;
  nothing inherited from the user's shell can raise the ceiling.
  Server-side keys are removed from the environment.
- **The session.** Held by the main process only, sealed on disk, renewed
  in one place. Engine children ask the console for an access token; the
  refresh token never enters a child's environment or returns to the page.
  No OS secure storage ⇒ sign-in is refused.
- **The window.** Context-isolated, sandboxed, no Node. Navigation is
  pinned to the console's own origin; links open in the OS browser, https
  only; every permission request is refused; nothing can be framed.
- **Browsers.** The shell never launches one. The user's own Chrome or
  Edge is started by the engine's debug Chrome manager as an ordinary
  process on a dedicated profile.

## Known limits of the first tester build

- **Electron 36** is pinned because `better-sqlite3` 11.10.0 ships prebuilt
  binaries only up to that line. Before a public release, move to a
  supported Electron together with a `better-sqlite3` upgrade (an engine
  dependency change with its own gate).
- **No archive (`asar: false`).** The engine's children run the app binary
  as plain Node on ES modules; that inside an archive is unproven. Turn the
  archive on, with `onlyLoadAppFromAsar`, only after a packaged run proves it.
- **Unsigned.** Windows will warn on install until the build is signed.
  `.github/workflows/desktop-release.yml` builds the Windows installer
  and the macOS disk image, each on a clean machine (tag
  `desktop-v<version>`), and keeps them as workflow artifacts; it does not
  publish to the update feed. The macOS job ran for the first time on
  2026-10-02 and passed: its tests are green on a Mac runner and it
  produced a disk image and a zip for Intel and Apple silicon. Opening
  the app on a Mac is still `UNVERIFIED`. Unsigned and not notarized,
  macOS refuses to open it unless the user overrides Gatekeeper.
- **The mirror is built, off by default, and has no reader yet**
  (`UNIT_CONFIRMED`; never run against the live service). Settings →
  "Show my applications on the web" sends company, role and status per
  application to the person's own account, with their own session
  (`main/mirror.ts`, `src/cloud/syncUser.ts`). The web app that would
  show them is not published. Nothing about drafts or contacts is sent.
  A device mirrors only for the first account that ever signed in on it,
  and for nobody once a second account has. Receipts (screenshots) and
  the web app's pause / run-now controls are not built.
- **Auto-update is wired, not yet proven** (`UNIT_CONFIRMED`; no real
  build has downloaded or installed an update, and nothing has been
  published to the feed). The check itself is `LIVE_READ_ONLY_CONFIRMED`:
  a packaged build asked the live feed 30 seconds after start
  (2026-09-28) and recorded the answer. The feed is empty, and an empty
  feed in a private bucket answers 403, so Settings says "no release
  yet, or refused the request" until the first release is published. `main/updatePolicy.ts` decides, `main/updater.ts`
  connects it to `electron-updater`:
  - packaged builds only, from `updatesUrl`, which must be a plain https
    path; anything else turns updates off and says why in Settings;
  - one check 30 seconds after start and one every 6 hours; the download
    is in the background and the library checks the published sha512;
  - installed when the app is closed. The app never restarts by itself.
    "Restart and install" in Settings is refused while an application, the
    Gmail step or the loop is running;
  - never a downgrade, never a pre-release.
  An unsigned build can update itself, but Windows warns on every new
  installer until the build is signed — sign before publishing to testers.
- **The device key** (`main/candidateKey.ts`). `UNIT_CONFIRMED` for the
  rules; `LIVE_MUTATION_CONFIRMED` on Windows for making and reopening it
  (2026-09-28, packaged build 868c936d, a scratch data folder: first
  launch logged "made and sealed" and left a 95-byte sealed file, second
  launch logged "opened" and the file was byte-identical). macOS and
  sealing real data with it are `UNVERIFIED`. 32 random
  bytes, made on first launch, sealed by the operating system
  (`private/candidate/master.key.safestorage`), opened only by the main
  process and handed to the engine as `DISPATCH_CANDIDATE_KEY` with
  `CANDIDATE_KEY_PROVIDER=desktop`. Works the same on Windows and macOS.
  - A device that already has the older Windows key
    (`master.key.dpapi`) keeps using it, so what it sealed stays readable.
  - A key file that cannot be opened is never overwritten or deleted, and
    a device with no secure storage gets no key. In both cases protected
    data is not read or written (`CANDIDATE_KEY_PROVIDER=none`, which no
    env file can override), and `logs/main.log` says why.
  - One exception, which strands nothing: a key a working store cannot
    open, on a device with nothing sealed under it (no `.enc` file in the
    candidate folder), is moved to `set-aside.master.key.safestorage` and
    a new key is made. This is what an app ended by force in the first
    ten seconds of its first launch leaves behind — the browser engine
    had not yet written the store's own key to disk (found 2026-10-03).
    With something sealed under it, the key is still left exactly as it is.
  - The key is in the environment of the app and its engine children. It
    is not in the environment of any browser the engine starts.
  - Deleting the key file strands everything it sealed. There is no
    recovery; the data has to be entered again.
- **Self-identification comes with the profile, sealed**
  (`UNIT_CONFIRMED`; not yet pulled from the live service). "Bring your
  profile" asks `get_my_sensitive_profile()` with the user's own token —
  a function that answers for its caller and takes no user to name — and
  writes the answers only as `sensitive-profile.enc`, under this device's
  key. They are never logged and never in the pull's report.
  - No usable key on the device ⇒ it is not asked for at all.
  - Nothing on file, or consent not given ⇒ no file; on forms those
    fields are skipped. Nothing is inferred or defaulted.
  - Consent withdrawn on the web app ⇒ the next pull removes the copy
    here, if a pull made it.
  - **One person's answers never stay for the next.** The device key
    belongs to the device, so a sealed copy would open for whoever signs
    in. A copy pulled for one account is removed when that account signs
    out, when a different account signs in, and when a different account
    pulls. (Found by the independent review, 2026-09-28, before release.)
  - A sealed file a pull did not write is never removed and never
    overwritten. "Written by a pull" means the marker beside it
    (`sensitive-profile.state.json`) carries the hash of the bytes that
    are there now.
  - **Still open:** the rest of the profile (`public-profile.json`,
    resume, `screeners.json`) stays on the device when a different account
    signs in, until that account pulls. One device is assumed to be one
    person's; changing accounts on a device is not a supported flow yet.
- **The profile pull is `LIVE_MUTATION_CONFIRMED` for one path**
  (2026-09-28, a disposable test user, removed afterwards with its
  uploaded file). The user signed up the way the web app does, with its
  own token only: profile, resume upload, document row, one screener
  answer, `complete_my_onboarding()`. Then the pull, into a temp folder:

  | Observed | Result |
  | --- | --- |
  | finishing without a resume | 200, `missing: ["resume"]` |
  | finishing with one | 200, `complete: true` |
  | uploading into another user's folder | refused (400) |
  | the pull | ready in 0.8 s; wrote the profile, the answer bank, about-me and both resume files |
  | the engine's own loaders | accepted the profile and the bank; the resume on disk equals the upload, byte for byte |
  | files written outside the candidate folder | none |
  | a second pull | downloaded nothing; kept the answer bank on the device |

  Not yet run live: a pull from inside the running app (the route and the
  shell's wiring are tested with seams), a transcript, a second resume
  variant, an outreach profile, and a replaced document.
## First run: the tour, and the profile built inside the app

A first launch opens on a tour (`frontend/src/lib/tour.ts` holds the eight
steps and their rules, `frontend/src/components/desktop/Tour.tsx` shows
them): welcome, sign in, profile, JobRight, Gmail (optional), what
Dispatch may do, where it runs, wrap-up. One card sits beside the control
it is about, says one thing to do, and ticks it off when the app can
**see** it was done — the same state the pages show (the shell's sign-in
status, the files on the device, the browser windows, the settings). A
step that is needed has no Next button until its ticks are in; a finished
step moves on by itself.

- It never blocks: no dialog, no stolen focus. Away from its control (in
  the profile wizard, say) the card waits, small, at the foot of the
  sidebar — not over the page's own Back and Next.
- "Skip the tour" is always there; "replay the tour" is in the sidebar.
  Whether it has been seen is `tour_done` in the settings file on this
  computer.
- The tour only **observes** capability flags. The person turns them on.

**The profile wizard runs inside the app.** The thirteen steps of the web
onboarding are mounted at `/onboarding` in the desktop build
(`pages/desktop/ProfileWizardPage.tsx`), so a new person never has to
open a browser to become usable. The window gets no session of its own:
`lib/desktopSession.tsx` asks the shell for the short-lived access token
(`GET /api/desktop/session/token`, behind the per-boot bearer), builds a
client around it, and hands it to the same data layer the web app uses
(`setHostSession` in `lib/supabaseClient.ts`). The refresh token stays in
the main process; nothing is written to the page's storage. Finishing the
wizard returns to Setup, which copies the profile to the device without
being asked. The wizard's Integrations step is replaced by a note (the
browser windows are connected on Setup).

Sign-in has an "I already have a code" button: a code asked for a moment
ago is still good, and no second email is sent.

## The browser windows stay out of the way

While the loop works, the JobRight and Gmail windows sit minimised on the
taskbar: before each cycle the supervisor asks each window, over its own
debugging port, to minimise (`Browser.setWindowBounds`; nothing else).
Setup's "Show the window" brings one to the front for a sign-in, a
CAPTCHA or a code; Settings → "Keep the browser windows out of the way"
switches the behaviour off. Not headless, on purpose: the sites see an
ordinary browser, the sign-ins stay where they are, and forms keep
running their scripts. `UNIT_CONFIRMED`; a real window is `UNVERIFIED`
until the next attended run.

## Checking a build live: two scripts

Both start the **built** app (`release/win-unpacked/Dispatch.exe` in the
build worktree) on a throwaway data folder and drive its window over the
debug port. Both need the repo-root `.env` (service-role key) and both
talk to the real account service.

```
npx tsx scripts/desktop-smoke.ts                  # is the app connected to the account service?
npx tsx scripts/desktop-onboarding-e2e.ts         # six invented people, first launch to a profile on the device
npx tsx scripts/desktop-onboarding-e2e.ts zoe sam # only some of them
npx tsx scripts/desktop-tour-live.ts --hold 120   # attended: the tour's JobRight, Gmail, permissions and start steps
```

**Sign-in is not switched off for these.** Each person is a real,
confirmed account at a reserved address that cannot receive mail
(`scripts/test-users.ts`). The one-time code a person would read from
their inbox is issued to the script by the admin API and typed into the
app's own field. No mail is sent, so nothing bounces. Every account, and
every file it uploaded, is deleted at the end, pass or fail. Switching
sign-in off would have tested a different app: every row the wizard
writes is guarded by who is signed in.

The six people (`scripts/desktop-onboarding-profiles.ts`): an ordinary
undergraduate; a transfer student with two schools, two jobs, a
transcript, two resumes and an outreach profile; a master's student on a
visa who answers self-identification; someone who answers only what is
required; someone whose name, address, answers and file name are not
plain ASCII and who declines every self-identification question; and
someone who closes the app half way, comes back, changes an answer,
changes the default resume, and gives self-identification consent then
withdraws it.

For each, the run checks: the tour appears; sign-in through the app's own
screen; the tour ticking and moving on by itself; all thirteen wizard
steps through the real controls; finishing; the copy to the device; and
then the files on disk, judged by the engine's own loaders
(`parsePublicProfile`, `parseScreenerBank`), the resume byte for byte,
self-identification sealed and unreadable (or absent when withdrawn), and
no error in the window's console.

**The attended run** (`scripts/desktop-tour-live.ts`) covers the steps that
need a person's own accounts. It does the app's side; the person signs in
to JobRight and to Gmail in the two browser windows the app opens. The
script never types into those windows and never reads a page in them —
only the addresses of their tabs, to see when sign-in has finished. With
`--tick-permissions` it ticks "Open application pages" and "Fill forms"
itself; without, it waits for the person to. It never presses Start, and
Real applications stays off. At the end both windows are closed and the
throwaway data folder, browser sign-ins included, is deleted.

The scripts close the app the way a person does (the window's own close),
and use force only if that fails.

**Where the card sits** (`cardPlacement` in `lib/tour.ts`): beside the
control when there is room, under it when the control is wide and short
(the Start card), in the window's corner when the control fills the page
(the permissions card). While a new step's page is arriving the card is
not shown at all, rather than shown in the wrong place.

## Publishing a tester build

The public page (`frontend/src/public/WaitlistApp.tsx`) hands out one
Windows installer, named in `frontend/src/public/desktopRelease.ts` and
nowhere else; `tests/unit/public-desktop-release.test.ts` pins that file
to `package.json`'s version, electron-builder's `artifactName` and its
`publish.url`. A release is: build in the dedicated worktree (above), copy
`Dispatch-Setup-<version>.exe`, its `.blockmap` and `latest.yml` into a
clean directory, then

```
AWS_PROFILE=dispatch DISPATCH_DOMAIN=dispatch-co.com deploy/aws/deploy.sh updates-push <that-dir> stable
```

(installers first, manifest last, so the feed never names a file that is
not there yet). Then bump `desktopRelease.ts`, rebuild the waitlist and
`deploy.sh site-push frontend/dist --prune`. An installed app on the
previous version sees the new manifest within a minute and installs it on
its next close. First published: 0.1.0 on 2026-10-02 (Windows and macOS),
0.1.1 on 2026-12-03 (Windows, commit 97898905f).

## Release gate

`tests/unit/desktop-packaged-runner.test.ts` compiles the engine the way
this build does and starts the compiled runner as its own process, in
packaged mode, with the environment a first launch composes. It must pass
before a build is tagged:

```
npm run test:gate -- --heavy always desktop/
```

It proves the compiled tree loads, that every capability is off, that
state lands under the user's data folder and that the repo's own database
is untouched. It runs plain Node, so it proves nothing about Electron.

## Validation level

`UNIT_CONFIRMED` for the modules under `desktop/main` that have no Electron
import, and for the pinned shape of the rest.

**Packaged run, 2026-09-28, Windows 11, commit 730babee1 —
`LIVE_READ_ONLY_CONFIRMED`.** `npm run desktop:pack` produced
`release/win-unpacked` (351 MB); `Dispatch.exe` was started with a
throwaway data folder and driven over its debug port. Observed:

| Observed | Result |
| --- | --- |
| Boot to "console listening" | under one second, on a port the OS assigned |
| Capability flags | 26 in the ceiling, none on; `DRY_RUN` on |
| The page | no `require`, no `process`; the bridge frozen, six keys; developer mode off |
| Errors in the page | none (the font refusal from the first run is gone) |
| Session route without the bearer | 401 |
| A foreign `Host` header | 403 |
| One `pipeline` run, every flag off | child started from inside the bundle, exit 0, empty report |
| Where state landed | `data/`, `artifacts/`, `logs/` under the data folder |
| The live checkout's SQLite | still loads under Node |

`npm run desktop:dist` then produced `Dispatch-Setup-0.1.0.exe` (96 MB),
its blockmap and `latest.yml`. The ES-modules-as-a-child question is
answered for an unarchived bundle; with an archive it is still open.

Still `UNVERIFIED`: running the installer, sign-in (this build had no
identity service configured), opening either browser window from the app,
`login_verify` against a real session, any model call, any form fill, and
everything on macOS.
