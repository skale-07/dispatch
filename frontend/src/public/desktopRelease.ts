/**
 * The desktop build the public page hands out, in one place beside the
 * feed it is served from. The page may not type a version, a file name or
 * a size of its own (tests/unit/public-desktop-release.test.ts): a release
 * changes here, and the installer it names must be on the feed first.
 *
 * The feed is the desktop updater's own channel (deploy/aws/updates.yaml,
 * electron-builder.yml `publish.url`), so the link a tester downloads is
 * the same file an installed app would update itself to.
 */

export const DESKTOP_RELEASE_VERSION = "0.1.1";

const FEED = "https://updates.dispatch-co.com/stable";

export const DESKTOP_RELEASE = {
  version: DESKTOP_RELEASE_VERSION,
  feed: FEED,
  windows: {
    label: "Windows 10 or 11",
    file: `Dispatch-Setup-${DESKTOP_RELEASE_VERSION}.exe`,
    url: `${FEED}/Dispatch-Setup-${DESKTOP_RELEASE_VERSION}.exe`,
    /** Rounded to the megabyte, read from the built installer. */
    sizeMb: 96,
  },
} as const;

/** What a tester's machine must already have. Said once, in words. */
export const DESKTOP_NEEDS = [
  "Windows 10 or 11",
  "Google Chrome or Microsoft Edge",
  "A JobRight profile and a Gmail inbox, which you connect in your own browser windows",
] as const;
