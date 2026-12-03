import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DESKTOP_NEEDS, DESKTOP_RELEASE, DESKTOP_RELEASE_VERSION } from "../../frontend/src/public/desktopRelease.js";

/**
 * The public page hands out one desktop build (operator, 2026-12-03:
 * "deploy dispatch like the exe on my dispatch-co website"). Pinned: the
 * build it names is the version this repo is at, under the name
 * electron-builder gives it, on the feed the installed app updates from —
 * so the page can never point at a file the release process did not make,
 * and the page itself types none of it.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("the desktop build the public page hands out", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const builder = read("desktop/electron-builder.yml");

  it("is the version this repo is at", () => {
    expect(DESKTOP_RELEASE_VERSION).toBe(pkg.version);
    expect(DESKTOP_RELEASE.version).toBe(pkg.version);
  });

  it("is named the way electron-builder names the Windows installer", () => {
    expect(builder).toContain("artifactName: Dispatch-Setup-${version}.${ext}");
    expect(DESKTOP_RELEASE.windows.file).toBe(`Dispatch-Setup-${pkg.version}.exe`);
  });

  it("is served from the updater's own channel, over https, and the link is that file on it", () => {
    const published = /publish:\n\s+provider: generic\n\s+url: (\S+)/.exec(builder);
    expect(published?.[1]).toBe(DESKTOP_RELEASE.feed);
    expect(DESKTOP_RELEASE.feed).toMatch(/^https:\/\/updates\.[a-z0-9.-]+\/[a-z][a-z0-9-]*$/);
    expect(DESKTOP_RELEASE.windows.url).toBe(`${DESKTOP_RELEASE.feed}/${DESKTOP_RELEASE.windows.file}`);
  });

  it("says a size that is a whole number of megabytes, and what it needs in words", () => {
    expect(Number.isInteger(DESKTOP_RELEASE.windows.sizeMb)).toBe(true);
    expect(DESKTOP_RELEASE.windows.sizeMb).toBeGreaterThan(0);
    expect(DESKTOP_NEEDS.length).toBeGreaterThanOrEqual(2);
    for (const need of DESKTOP_NEEDS) expect(need).not.toMatch(/sign[- ]in|account|password/i);
  });

  it("is never typed into the page itself", () => {
    const page = read("frontend/src/public/WaitlistApp.tsx").replace(/\{\/\*[\s\S]*?\*\/\}|\/\*\*[\s\S]*?\*\//g, "");
    expect(page).not.toMatch(/Dispatch-Setup|updates\.dispatch-co\.com|\d+ MB|0\.\d+\.\d+/);
    expect(page).toContain("DESKTOP_RELEASE.windows");
    expect(page).toContain("{DESKTOP_NEEDS.map((need) => (");
    // the warning a tester will see is said before the click, in the page's words
    expect(page).toContain("not yet signed, so Windows will warn before it installs");
  });
});
