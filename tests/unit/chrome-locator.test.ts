import { describe, expect, it } from "vitest";
import {
  browserCandidates,
  chromeCdpLaunchArgs,
  findAnyBrowser,
  findBrowserExecutable,
  type LocatorDeps,
} from "../../src/browser/chromeLocator.js";

/**
 * Finding the user's own browser (UNIT_CONFIRMED). The tables are read for
 * Windows, macOS and Linux from whatever host runs the test: the platform,
 * the environment and the existence check are all injected. macOS and Linux
 * paths are UNVERIFIED against a real machine.
 */
const on = (platform: NodeJS.Platform, present: string[], env: NodeJS.ProcessEnv = {}, homeDir?: string): LocatorDeps => ({
  platform,
  env,
  exists: (candidate) => present.includes(candidate),
  ...(homeDir ? { homeDir } : {}),
});

const WIN_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const WIN_CHROME_X86 = "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe";
const WIN_EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MAC_EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";

describe("Windows", () => {
  it("keeps the order the debug launchers always used: explicit path, Program Files, x86, per-user", () => {
    const env = { CHROME_PATH: "D:\\portable\\chrome.exe", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
    expect(browserCandidates("chrome", on("win32", [], env)).slice(0, 4)).toEqual([
      "D:\\portable\\chrome.exe",
      WIN_CHROME,
      WIN_CHROME_X86,
      "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
    ]);
  });

  it("an explicit path that does not exist is passed over, not trusted", () => {
    const deps = on("win32", [WIN_CHROME_X86], { CHROME_PATH: "D:\\gone\\chrome.exe" });
    expect(findBrowserExecutable("chrome", deps)).toBe(WIN_CHROME_X86);
  });

  it("finds a per-user install and an install on another drive", () => {
    const perUser = "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
    expect(findBrowserExecutable("chrome", on("win32", [perUser], { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }))).toBe(perUser);
    const other = "E:\\Programs\\Google\\Chrome\\Application\\chrome.exe";
    expect(findBrowserExecutable("chrome", on("win32", [other], { ProgramFiles: "E:\\Programs" }))).toBe(other);
  });

  it("lists no candidate twice", () => {
    const list = browserCandidates("chrome", on("win32", [], { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" }));
    expect(new Set(list).size).toBe(list.length);
  });
});

describe("macOS and Linux", () => {
  it("looks in /Applications and in the user's own Applications folder", () => {
    const list = browserCandidates("chrome", on("darwin", [], {}, "/Users/u"));
    expect(list[0]).toBe(MAC_CHROME);
    expect(list).toContain("/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(findBrowserExecutable("msedge", on("darwin", [MAC_EDGE]))).toBe(MAC_EDGE);
  });

  it("never offers a Windows path off Windows, or the reverse", () => {
    for (const channel of ["chrome", "msedge"] as const) {
      for (const p of browserCandidates(channel, on("darwin", [], {}, "/Users/u"))) expect(p.startsWith("/")).toBe(true);
      for (const p of browserCandidates(channel, on("linux", []))) expect(p.startsWith("/")).toBe(true);
      for (const p of browserCandidates(channel, on("win32", []))) expect(p).toMatch(/^[A-Z]:\\/);
    }
  });

  it("finds Chromium on Linux when Chrome itself is absent", () => {
    expect(findBrowserExecutable("chrome", on("linux", ["/usr/bin/chromium"]))).toBe("/usr/bin/chromium");
  });
});

describe("either browser", () => {
  it("prefers what was asked for, falls back to the other, and says which it found", () => {
    expect(findAnyBrowser("chrome", on("win32", [WIN_CHROME, WIN_EDGE]))).toEqual({ channel: "chrome", path: WIN_CHROME });
    expect(findAnyBrowser("msedge", on("win32", [WIN_CHROME, WIN_EDGE]))).toEqual({ channel: "msedge", path: WIN_EDGE });
    expect(findAnyBrowser("chrome", on("win32", [WIN_EDGE]))).toEqual({ channel: "msedge", path: WIN_EDGE });
  });

  it("neither installed is null, never a guess", () => {
    expect(findAnyBrowser("chrome", on("win32", []))).toBeNull();
    expect(findAnyBrowser("chrome", on("darwin", [], {}, "/Users/u"))).toBeNull();
  });
});

describe("launch flags", () => {
  it("binds the debug port to loopback and names the dedicated profile", () => {
    const args = chromeCdpLaunchArgs({ port: "9333", userDataDir: "C:\\data\\jobright-cdp", startUrl: "https://example.test/" });
    expect(args).toEqual([
      "--remote-debugging-port=9333",
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
      "--user-data-dir=C:\\data\\jobright-cdp",
      "--no-first-run",
      "--no-default-browser-check",
      "https://example.test/",
    ]);
    expect(chromeCdpLaunchArgs({ port: "9222", userDataDir: "x" }).at(-1)).toBe("about:blank");
  });
});
