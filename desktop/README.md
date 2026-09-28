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
- **No auto-update yet.** The feed URL is configured; the updater is not
  wired.
- **Candidate profile key** uses Windows DPAPI. macOS needs the safeStorage
  key provider first.
- **Pull your profile** from the web app is not wired; materials are added
  in the app.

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
import, and for the pinned shape of the rest. `UNVERIFIED` until a packaged
run is recorded in `docs/operator-guide.md`.
