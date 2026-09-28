import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  describeUpdateError,
  isVersion,
  mayInstallNow,
  UPDATE_CHECK_INTERVAL_MS,
  updateFeed,
} from "../../desktop/main/updatePolicy.js";

/**
 * When the desktop app may update (UNIT_CONFIRMED; the policy is a plain
 * module, the wiring to the updater library is pinned as text because it
 * cannot load without Electron). No update has been downloaded or
 * installed by a real build: UNVERIFIED live.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("where updates may come from", () => {
  it("a packaged build with an https feed, and the trailing slash does not matter", () => {
    expect(updateFeed({ updatesUrl: "https://updates.example.test/stable/", packaged: true })).toEqual({
      url: "https://updates.example.test/stable",
    });
    expect(updateFeed({ updatesUrl: " https://updates.example.test/beta ", packaged: true })).toEqual({
      url: "https://updates.example.test/beta",
    });
  });

  it("never an unpackaged run, whatever it is pointed at", () => {
    expect(updateFeed({ updatesUrl: "https://updates.example.test/stable", packaged: false })).toEqual({
      url: null,
      reason: "not a packaged build",
    });
  });

  it("refuses anything that is not a plain https path, each with its reason", () => {
    const cases: Array<[string, RegExp]> = [
      ["", /no update feed configured/],
      ["   ", /no update feed configured/],
      ["http://updates.example.test/stable", /must be https/],
      ["file:///C:/updates", /must be https/],
      ["//updates.example.test/stable", /not a URL/],
      ["updates.example.test/stable", /not a URL/],
      ["https://user:pass@updates.example.test/stable", /must not carry credentials/],
      ["https://updates.example.test/stable?channel=beta", /plain path/],
      ["https://updates.example.test/stable#x", /plain path/],
    ];
    for (const [updatesUrl, reason] of cases) {
      const feed = updateFeed({ updatesUrl, packaged: true });
      expect(feed.url, updatesUrl).toBeNull();
      expect("reason" in feed ? feed.reason : "", updatesUrl).toMatch(reason);
    }
  });
});

describe("an update never interrupts work", () => {
  const idle = { runActive: false, tailActive: false, supervisor: "idle" };

  it("may install when nothing is in flight — including a loop the user paused or that has finished", () => {
    for (const supervisor of ["idle", "paused", "finished"]) {
      expect(mayInstallNow({ ...idle, supervisor }), supervisor).toEqual({ allowed: true });
    }
  });

  it("may not while an application, the Gmail step or the loop is going, and says which", () => {
    expect(mayInstallNow({ ...idle, runActive: true })).toEqual({ allowed: false, reason: "an application is being worked on" });
    expect(mayInstallNow({ ...idle, tailActive: true })).toEqual({ allowed: false, reason: "outreach drafts are being saved" });
    expect(mayInstallNow({ ...idle, supervisor: "running" })).toEqual({ allowed: false, reason: "Dispatch is applying for you" });
    expect(mayInstallNow({ ...idle, supervisor: "stopping" })).toEqual({ allowed: false, reason: "Dispatch is applying for you" });
    // a run is the more specific reason
    expect(mayInstallNow({ runActive: true, tailActive: true, supervisor: "running" })).toMatchObject({
      reason: "an application is being worked on",
    });
  });
});

describe("what the feed says is checked before it is shown", () => {
  it("a version is three numbers, optionally a short pre-release tag", () => {
    for (const ok of ["0.1.0", "1.20.300", "0.2.0-beta.1"]) expect(isVersion(ok), ok).toBe(true);
    for (const no of ["", "1.0", "v1.0.0", "1.0.0 <img src=x>", "latest", "1.0.0-" + "a".repeat(41), null, 1, { version: "1.0.0" }]) {
      expect(isVersion(no), String(no)).toBe(false);
    }
  });

  it("an error becomes one sentence, with no path, address or stack in it", () => {
    const cases: Array<[unknown, string]> = [
      [new Error("getaddrinfo ENOTFOUND updates.example.test"), "the update feed could not be reached"],
      [new Error("net::ERR_INTERNET_DISCONNECTED"), "the update feed could not be reached"],
      [new Error('Cannot find latest.yml: HttpError: 404 "Not Found"'), "the update feed has no release yet"],
      [new Error("HttpError: 403 Forbidden"), "the update feed has no release yet, or refused the request"],
      [new Error("HttpError: 401 Unauthorized"), "the update feed refused the request"],
      [new Error("sha512 checksum mismatch, expected abc got def"), "the download did not match what the feed published — it was discarded"],
      [new Error("EPERM: operation not permitted, open 'C:\\Users\\someone\\AppData\\Local\\dispatch-updater\\pending'"), "the update could not be checked"],
      ["boom", "the update could not be checked"],
    ];
    for (const [err, sentence] of cases) {
      const said = describeUpdateError(err);
      expect(said, String(err)).toBe(sentence);
      expect(said).not.toMatch(/[\\/\n]|Users|AppData|example\.test|EPERM|HttpError/);
    }
  });

  it("checks every six hours", () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);
  });
});

describe("the updater, as written", () => {
  const updater = read("desktop/main/updater.ts");
  const index = read("desktop/main/index.ts");

  it("downloads in the background, installs on quit, and never goes backwards", () => {
    expect(updater).toContain('autoUpdater.setFeedURL({ provider: "generic", url: feed.url });');
    expect(updater).toContain("autoUpdater.autoDownload = true;");
    expect(updater).toContain("autoUpdater.autoInstallOnAppQuit = true;");
    expect(updater).toContain("autoUpdater.allowDowngrade = false;");
    expect(updater).toContain("autoUpdater.allowPrerelease = false;");
  });

  it("restarts in exactly one place, and only after asking whether work is in flight", () => {
    const restarts = [...updater.matchAll(/quitAndInstall\(/g)];
    expect(restarts).toHaveLength(1);
    const install = updater.slice(updater.indexOf("    install: () => {\n      if (state.phase"), updater.indexOf("    stop: () => {"));
    expect(install).toContain("quitAndInstall(");
    expect(install.indexOf("mayInstallNow(options.busy())")).toBeGreaterThan(-1);
    expect(install.indexOf("mayInstallNow(options.busy())")).toBeLessThan(install.indexOf("quitAndInstall("));
    expect(install).toContain("if (!decision.allowed) return { ok: false, reason: decision.reason };");
    // no event handler restarts: a finished download only records that it is ready
    const downloaded = updater.slice(updater.indexOf('autoUpdater.on("update-downloaded"'), updater.indexOf('autoUpdater.on("error"'));
    expect(downloaded).not.toContain("quitAndInstall");
  });

  it("a failed check is recorded and logged once, though the library reports it twice", () => {
    const check = updater.slice(updater.indexOf("const check = async"), updater.indexOf("timers.push("));
    const caught = check.slice(check.indexOf("} catch (err) {"), check.indexOf("} finally {"));
    expect(caught).toContain('if (phase() !== "failed") {');
    expect(caught.indexOf('if (phase() !== "failed") {')).toBeLessThan(caught.indexOf("options.log("));
  });

  it("does nothing at all when there is no feed", () => {
    const off = updater.slice(updater.indexOf("if (feed.url === null) {"), updater.indexOf("autoUpdater.setFeedURL"));
    expect(off).toContain("check: async () => state,");
    expect(off).not.toMatch(/autoUpdater\.|setTimeout|setInterval/);
  });

  it("the shell tells it what counts as work, from the run managers and the loop", () => {
    const wiring = index.slice(index.indexOf("const updater = startUpdater({"), index.indexOf("// The page may only talk to the shell"));
    expect(wiring).toContain("packaged: app.isPackaged,");
    expect(wiring).toContain("runActive: runManager.activeRun !== null,");
    expect(wiring).toContain("tailActive: tailManager.activeRun !== null,");
    expect(wiring).toContain("supervisor: supervisor.status().state,");
    expect(wiring).toContain("updatesUrl: appConfig.config.updatesUrl,");
  });

  it("the library is a runtime dependency, pinned exactly", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    expect(pkg.dependencies["electron-updater"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies["electron-updater"]).toBeUndefined();
  });
});
