import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { looksLikeServiceRoleKey, readAppConfig } from "../../desktop/main/appConfig.js";
import { createMainLog } from "../../desktop/main/mainLog.js";
import { contentSecurityPolicy, isExternalLinkAllowed, sameOrigin } from "../../desktop/main/policy.js";
import { createSettingsStore } from "../../desktop/main/settingsStore.js";
import { parseDesktopSettings } from "../../src/console/desktopEnv.js";

/**
 * The desktop shell, minus Electron (UNIT_CONFIRMED). The parts that decide
 * something are plain modules and are exercised here; the parts that only
 * apply those decisions (the window, the boot sequence) are pinned as text,
 * because they cannot load without the Electron runtime. Nothing here has
 * run inside a packaged app: UNVERIFIED at every live level.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const jwt = (payload: unknown): string =>
  ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify(payload)).toString("base64url"), "signature"].join(".");

describe("what the window may do", () => {
  it("opens only https links, and only outside the app", () => {
    for (const ok of ["https://example.test/", "https://jobright.ai/jobs/info/abc"]) expect(isExternalLinkAllowed(ok), ok).toBe(true);
    for (const no of ["http://example.test/", "file:///C:/Windows/system32/calc.exe", "javascript:alert(1)", "ms-settings:", "", "not a url"]) {
      expect(isExternalLinkAllowed(no), no).toBe(false);
    }
  });

  it("treats only the console's own origin as the app", () => {
    const consoleUrl = "http://127.0.0.1:51234/";
    expect(sameOrigin("http://127.0.0.1:51234/settings#token=abc", consoleUrl)).toBe(true);
    for (const other of [
      "http://127.0.0.1:51235/",
      "http://localhost:51234/",
      "https://127.0.0.1:51234/",
      "http://127.0.0.1.evil.test:51234/",
      "file:///index.html",
      "about:blank",
      "",
    ]) {
      expect(sameOrigin(other, consoleUrl), other).toBe(false);
    }
  });

  it("the policy frames nothing, runs no inline script, and calls only what the build names", () => {
    const csp = contentSecurityPolicy(["https://project.supabase.co", "https://api.example.test"]);
    expect(csp).toContain("frame-src 'none'");
    // the bundle inlines one face as a data URI; nothing else may come from data:
    expect(csp).toContain("font-src 'self' data:;");
    expect(csp).toContain("img-src 'self' data:;");
    expect([...csp.matchAll(/data:/g)]).toHaveLength(2);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toMatch(/script-src[^;]*unsafe/);
    expect(csp).toContain(
      "connect-src 'self' https://project.supabase.co wss://project.supabase.co https://api.example.test wss://api.example.test",
    );
    expect(contentSecurityPolicy([])).toContain("connect-src 'self';");
    // an origin that is not plain https is dropped, never interpolated
    const hostile = contentSecurityPolicy(["http://plain.test", "https://ok.test; script-src *", "*"]);
    expect(hostile).toContain("connect-src 'self';");
    expect(hostile).not.toContain("script-src *");
  });

  it("differs from the site's policy only where the app differs", () => {
    const site = (JSON.parse(read("deploy/aws/response-headers.json")) as { headers: Record<string, string> }).headers[
      "Content-Security-Policy"
    ]!;
    const split = (v: string): string[] => v.split(";").map((s) => s.trim());
    const differs = (s: string): boolean => /^(connect-src|img-src|form-action) /.test(s);
    expect(split(contentSecurityPolicy([])).filter((s) => !differs(s))).toEqual(split(site).filter((s) => !differs(s)));
  });
});

describe("what a build is pointed at", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-appcfg-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (value: unknown): string => {
    const file = path.join(dir, "app-config.json");
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };

  it("reads the four public values, and development may override them", () => {
    const file = write({ supabaseUrl: "https://p.supabase.co", supabaseAnonKey: "publishable", llmProxyUrl: "https://api.example.test", updatesUrl: "https://updates.example.test/stable" });
    expect(readAppConfig(file, {}).config).toEqual({
      supabaseUrl: "https://p.supabase.co",
      supabaseAnonKey: "publishable",
      llmProxyUrl: "https://api.example.test",
      updatesUrl: "https://updates.example.test/stable",
    });
    const env = { DISPATCH_DESKTOP_LLM_PROXY_URL: "http://127.0.0.1:8787" };
    expect(readAppConfig(file, env, true).config.llmProxyUrl).toBe("http://127.0.0.1:8787");
    // a packaged app ignores the environment: the bundle decides
    expect(readAppConfig(file, env, false).config.llmProxyUrl).toBe("https://api.example.test");
  });

  it("refuses a service-role key, whatever it is called", () => {
    const service = jwt({ role: "service_role", iss: "supabase" });
    expect(looksLikeServiceRoleKey(service)).toBe(true);
    expect(looksLikeServiceRoleKey(jwt({ role: "anon" }))).toBe(false);
    expect(looksLikeServiceRoleKey("sb_publishable_abc")).toBe(false);
    const r = readAppConfig(write({ supabaseUrl: "https://p.supabase.co", supabaseAnonKey: service }), {});
    expect(r.config.supabaseAnonKey).toBe("");
    expect(r.problems.join(" ")).toMatch(/service-role key — refused/);
  });

  it("drops a URL that is not https; a missing or broken file is empty, not a crash", () => {
    const r = readAppConfig(write({ supabaseUrl: "http://p.supabase.co", llmProxyUrl: "ftp://x" }), {});
    expect(r.config.supabaseUrl).toBe("");
    expect(r.config.llmProxyUrl).toBe("");
    expect(r.problems).toHaveLength(2);
    expect(readAppConfig(path.join(dir, "absent.json"), {}).config.supabaseUrl).toBe("");
    fs.writeFileSync(path.join(dir, "broken.json"), "{nope");
    expect(readAppConfig(path.join(dir, "broken.json"), {}).problems.join(" ")).toMatch(/could not be read/);
  });

  it("the example carries names only", () => {
    const example = JSON.parse(read("desktop/app-config.example.json")) as Record<string, string>;
    expect(Object.keys(example).sort()).toEqual(["llmProxyUrl", "supabaseAnonKey", "supabaseUrl", "updatesUrl"]);
    for (const v of Object.values(example)) expect(v).toBe("");
    expect(read(".gitignore").split("\n")).toContain("desktop/app-config.json");
  });
});

describe("the settings file", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-settings-"));
    file = path.join(dir, "nested", "settings.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("absent is the defaults: everything off, practice only", () => {
    const { settings, problems } = createSettingsStore({ file, parse: parseDesktopSettings }).read();
    expect(settings.flags).toEqual({});
    expect(settings.live_mode).toBe(false);
    expect(problems).toEqual([]);
  });

  it("a broken file is the defaults with a reason, and a byte-order mark is tolerated", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{broken");
    const broken = createSettingsStore({ file, parse: parseDesktopSettings }).read();
    expect(broken.settings.live_mode).toBe(false);
    expect(broken.problems.join(" ")).toMatch(/could not be read/);
    fs.writeFileSync(file, `\uFEFF${JSON.stringify({ live_mode: true })}`);
    expect(createSettingsStore({ file, parse: parseDesktopSettings }).read().settings.live_mode).toBe(true);
  });

  it("writes what a read would accept, tells the shell, and leaves no temporary file", () => {
    const seen: boolean[] = [];
    const store = createSettingsStore({ file, parse: parseDesktopSettings, onChange: (s) => seen.push(s.live_mode) });
    const next = { ...store.read().settings, live_mode: true, flags: { NAVIGATION_ENABLED: true, TRIAGE_ACT_ENABLED: true } };
    store.write(next);
    expect(seen).toEqual([true]);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as { flags: Record<string, boolean> };
    // a flag the desktop build cannot grant never reaches the disk
    expect(onDisk.flags).toEqual({ NAVIGATION_ENABLED: true });
    expect(store.read().settings.flags).toEqual({ NAVIGATION_ENABLED: true });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["settings.json"]);
    expect(createSettingsStore({ file, parse: parseDesktopSettings }).read().settings.live_mode).toBe(true);
  });
});

describe("the shell's log", () => {
  it("is one line per event and rotates once at 10 MB", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-log-"));
    try {
      const log = createMainLog(dir, () => new Date("2026-09-27T12:00:00Z"));
      log.write("first\nsecond line of the same event");
      expect(fs.readFileSync(log.file, "utf8")).toBe("2026-09-27T12:00:00.000Z first second line of the same event\n");
      fs.writeFileSync(log.file, Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
      log.write("after");
      expect(fs.readdirSync(dir).sort()).toEqual(["main.1.log", "main.log"]);
      expect(fs.readFileSync(log.file, "utf8")).toBe("2026-09-27T12:00:00.000Z after\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the boot sequence and the window, as written", () => {
  const index = read("desktop/main/index.ts");
  const windowSource = read("desktop/main/window.ts");
  const preload = read("desktop/main/preload.cjs");

  it("no engine module is imported before the environment is composed", () => {
    const staticImports = [...index.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]!);
    expect(staticImports.length).toBeGreaterThan(5);
    for (const spec of staticImports) expect(spec, spec).not.toMatch(/\/src\//);
    const firstEngine = index.indexOf('await import("../../src/');
    const seeded = index.indexOf('process.env["DISPATCH_DATA_ROOT"] = dataRoot;');
    expect(seeded).toBeGreaterThan(-1);
    expect(firstEngine).toBeGreaterThan(seeded);
    // config, the database and the server load only after the first composition
    const composed = index.indexOf("applyEnvironment();\n  process.chdir(dataRoot);");
    expect(composed).toBeGreaterThan(-1);
    for (const mod of ["config/index.js", "storage/db/client.js", "console/server.js", "console/runManager.js"]) {
      expect(index.indexOf(`import("../../src/${mod}")`), mod).toBeGreaterThan(composed);
    }
  });

  it("the shell never starts a browser of its own", () => {
    for (const source of [index, windowSource, preload]) {
      expect(source).not.toMatch(/chromium|launchPersistentContext|playwright|child_process/);
    }
  });

  it("the window is isolated, sandboxed, and refuses every permission", () => {
    expect(windowSource).toMatch(/contextIsolation: true/);
    expect(windowSource).toMatch(/nodeIntegration: false/);
    expect(windowSource).toMatch(/sandbox: true/);
    expect(windowSource).toMatch(/webSecurity: true/);
    expect(windowSource).not.toMatch(/webviewTag: true|allowRunningInsecureContent: true|nodeIntegrationInWorker: true/);
    expect(windowSource).toContain("setPermissionRequestHandler((_contents, _permission, callback) => callback(false))");
    expect(windowSource).toContain('return { action: "deny" };');
    expect(windowSource).toContain('on("will-navigate"');
    expect(windowSource).toContain('on("will-attach-webview"');
  });

  it("every message from the page is checked for where it came from", () => {
    // one chunk per handler: from its registration to the next one (or to the end of the block)
    const handlers = index
      .split("ipcMain.handle(")
      .slice(1)
      .map((chunk) => [chunk, /^"([^"]+)"/.exec(chunk)?.[1] ?? "", chunk.split("\n\n")[0] ?? ""] as const);
    expect(handlers.map((h) => h[1]).sort()).toEqual([
      "dispatch:cloud:config",
      "dispatch:cloud:set-session",
      "dispatch:cloud:sign-out",
      "dispatch:cloud:status",
      "dispatch:mirror:status",
      "dispatch:open-external",
      "dispatch:update:check",
      "dispatch:update:install",
      "dispatch:update:status",
    ]);
    for (const h of handlers) expect(h[2], h[1]).toContain("fromConsole(event)");
  });

  it("the page is given functions and strings — never the refresh token, never Node", () => {
    expect(preload).toContain('contextBridge.exposeInMainWorld(\n  "dispatchDesktop"');
    expect(preload).toContain("Object.freeze(");
    const channels = [...preload.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]).sort();
    expect(channels).toEqual([
      "dispatch:cloud:config",
      "dispatch:cloud:set-session",
      "dispatch:cloud:sign-out",
      "dispatch:cloud:status",
      "dispatch:mirror:status",
      "dispatch:open-external",
      "dispatch:update:check",
      "dispatch:update:install",
      "dispatch:update:status",
    ]);
    expect(preload).not.toMatch(/ipcRenderer\.(on|send|sendSync)\b/);
    expect(preload).not.toMatch(/require\("(fs|node:fs|child_process|node:child_process|path)"\)/);
    // the status and config the page can ask for carry no token
    const status = read("desktop/main/cloudSession.ts");
    const statusBody = status.slice(status.indexOf("  status(): SessionStatus {"), status.indexOf("  private persist(): void {"));
    expect(statusBody).not.toMatch(/access_token|refresh_token/);
    expect(index).toContain("return { supabase_url: appConfig.config.supabaseUrl, supabase_anon_key: appConfig.config.supabaseAnonKey };");
  });

  it("the profile is pulled with the user's own session, into the folder the engine reads", () => {
    const wiring = index.slice(index.indexOf("const candidateDir ="), index.indexOf("const desktopDist ="));
    expect(wiring).toContain('path.join(cfg.privateDir, "candidate")');
    expect(wiring).toContain("getAccessToken: async () => {");
    expect(wiring).toContain("await cloud.current()");
    expect(wiring).toContain("anonKey: appConfig.config.supabaseAnonKey");
    // no server-side key exists here to be used
    expect(index).not.toMatch(/service_role|SERVICE_ROLE|serviceRoleKey/);
    // nobody signed in: no request is made
    expect(wiring).toContain("if (!who.signed_in || !who.user_id || !who.email) return null;");
    // the log line carries counts, never what was written
    expect(wiring).toMatch(/log\.write\(\s*`profile pull: ready=/);
  });

  it("the loop is wired but never started by the shell, and closing the app stops it", () => {
    expect(index).toContain("new EngineSupervisor({");
    expect(index).toContain("...buildSupervisorRoutes({ supervisor }),");
    // its Gmail step has a run manager of its own
    const tail = index.slice(index.indexOf("const tailManager = new RunManager({"), index.indexOf("const supervisor = new EngineSupervisor({"));
    expect(tail).toContain('"tail-runs"');
    expect(index).toContain("tailRuns: tailManager,");
    // nothing in the shell starts, resumes or arms: only a person does, through the routes
    for (const call of ["supervisor.start(", "supervisor.resume(", "armSession("]) expect(index, call).not.toContain(call);
    const shutdown = index.slice(index.indexOf("shutdown = () => {"));
    expect(shutdown.indexOf("void supervisor.stop();")).toBeGreaterThan(-1);
    expect(shutdown.indexOf("void supervisor.stop();")).toBeLessThan(shutdown.indexOf("runManager.shutdown();"));
  });

  it("children are told where to ask for the session, and are never given it", () => {
    expect(index).toContain("DISPATCH_CONSOLE_URL: consoleUrl");
    expect(index).toContain("DISPATCH_CONSOLE_TOKEN: consoleToken");
    const compose = index.slice(index.indexOf("function applyEnvironment()"), index.indexOf("  applyEnvironment();\n  process.chdir"));
    expect(compose).not.toMatch(/refresh|access_token|cloud\./);
  });
});

describe("packaging, as written", () => {
  const builder = read("desktop/electron-builder.yml");
  const pkg = JSON.parse(read("package.json")) as {
    main: string;
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
    dependencies: Record<string, string>;
  };

  it("ships the compiled tree, the desktop renderer and the prompts — no source, no env file, no private data", () => {
    const files = builder.slice(builder.indexOf("\nfiles:\n"), builder.indexOf("\n# First tester build"));
    expect(files).toContain("- desktop/dist/**");
    expect(files).toContain("- frontend/dist-desktop/**");
    expect(files).toContain("- prompts/**");
    expect(files).not.toMatch(/- (src|data|artifacts|tests|deploy|supabase)\b/);
    // exactly one file under private/ ships: an example phrase book, tracked, with no user data
    const privateLines = files.split("\n").filter((l) => /^\s*- private\//.test(l)).map((l) => l.trim());
    expect(privateLines).toEqual(["- private/candidate/answer-aliases.example.json"]);
    expect(fs.existsSync(path.join(ROOT, "private", "candidate", "answer-aliases.example.json"))).toBe(true);
    expect(files).not.toMatch(/\.env/);
  });

  it("the build compiles the whole engine, not only what the shell imports", () => {
    // The runner and the CLI are started as processes, never imported: a
    // build that follows imports alone leaves them out (seen 2026-09-27).
    const tsconfig = JSON.parse(read("desktop/tsconfig.json")) as { include: string[]; compilerOptions: { rootDir: string; outDir: string } };
    expect(tsconfig.include).toEqual(["main/**/*.ts", "../src/**/*.ts"]);
    expect(tsconfig.compilerOptions).toMatchObject({ rootDir: "..", outDir: "dist" });
    const copy = read("desktop/scripts/copy-assets.mjs");
    expect(copy).toContain('path.join(root, "src", "storage", "db", "migrations")');
    expect(copy).toContain('"preload.cjs"');
    // and the shell names that tree as where entries live
    expect(read("desktop/main/index.ts")).toContain('const ENGINE_DIR = path.resolve(HERE, "..", "..", "src");');
  });

  it("carries its own icon, rendered from one source", () => {
    expect(builder).toMatch(/^ {2}icon: desktop\/build\/icon\.ico$/m);
    expect(builder).toMatch(/^ {2}icon: desktop\/build\/icon\.png$/m);
    const ico = fs.readFileSync(path.join(ROOT, "desktop", "build", "icon.ico"));
    // ICONDIR: reserved 0, type 1 (icon), then the image count
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2)]).toEqual([0, 1]);
    const count = ico.readUInt16LE(4);
    expect(count).toBeGreaterThanOrEqual(5);
    const sizes = Array.from({ length: count }, (_, i) => ico.readUInt8(6 + 16 * i) || 256);
    for (const needed of [16, 32, 48, 256]) expect(sizes, String(needed)).toContain(needed);
    // every entry points inside the file, at a PNG
    for (let i = 0; i < count; i++) {
      const length = ico.readUInt32LE(6 + 16 * i + 8);
      const offset = ico.readUInt32LE(6 + 16 * i + 12);
      expect(offset + length).toBeLessThanOrEqual(ico.length);
      expect(ico.subarray(offset, offset + 4).toString("latin1")).toBe("\x89PNG");
    }
    const png = fs.readFileSync(path.join(ROOT, "desktop", "build", "icon.png"));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512]);
    expect(read("desktop/build/icon.svg")).toContain("rendered from this file");
  });

  it("the release workflow builds on a clean machine, from public values, and publishes nothing", () => {
    const workflow = read(".github/workflows/desktop-release.yml");
    expect(workflow).toMatch(/^ {4}runs-on: windows-latest$/m);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow).toContain("npm ci --no-audit --no-fund");
    // the gate runs before packaging rewrites the native module
    expect(workflow.indexOf("desktop-packaged-runner.test.ts")).toBeGreaterThan(-1);
    expect(workflow.indexOf("desktop-packaged-runner.test.ts")).toBeLessThan(workflow.indexOf("npm run desktop:dist"));
    // and the same on every platform it builds for
    const jobs = workflow.slice(workflow.indexOf("\njobs:\n")).split(/\n {2}(?=[a-z]+:\n {4}runs-on: )/).slice(1);
    expect(jobs.map((j) => j.slice(0, j.indexOf(":")))).toEqual(["windows", "macos"]);
    for (const job of jobs) {
      expect(job.indexOf("desktop-packaged-runner.test.ts")).toBeGreaterThan(-1);
      expect(job.indexOf("desktop-packaged-runner.test.ts")).toBeLessThan(job.indexOf("npm run desktop:dist"));
      expect(job).toContain('CSC_IDENTITY_AUTO_DISCOVERY: "false"');
      expect(job).toContain('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"');
      expect(job).toContain("actions/upload-artifact@v4");
    }
    // configuration comes from variables. The only secrets read are Apple's
    // five, by the macOS job's packaging step and nothing else; no cloud
    // credential is used anywhere.
    const [windowsJob, macJob] = jobs;
    expect(windowsJob).not.toMatch(/\$\{\{\s*secrets\./);
    expect([...workflow.matchAll(/\$\{\{\s*secrets\.([A-Z_]+)/g)].map((m) => m[1]).sort()).toEqual([
      "APPLE_API_ISSUER",
      "APPLE_API_KEY",
      "APPLE_API_KEY_ID",
      "CSC_KEY_PASSWORD",
      "CSC_LINK",
    ]);
    const steps = (macJob ?? "").split(/\n {6}- /);
    const withSecrets = steps.filter((s) => /\$\{\{\s*secrets\./.test(s));
    expect(withSecrets).toHaveLength(1);
    const packaging = withSecrets[0] ?? "";
    expect(packaging.startsWith("name: Package\n")).toBe(true);
    // all five or none: a half-configured repository builds unsigned and says so
    expect(packaging).toContain('[ -n "${MAC_CSC_LINK:-}" ] && [ -n "${MAC_CSC_KEY_PASSWORD:-}" ] && [ -n "${MAC_API_KEY:-}" ] && [ -n "${MAC_API_KEY_ID:-}" ] && [ -n "${MAC_API_ISSUER:-}" ]');
    expect(packaging).toContain("::warning::signing credentials are not all set");
    // the key file is private, removed however the step ends, and nothing echoes a credential
    expect(packaging).toContain("umask 077");
    expect(packaging).toContain("trap cleanup EXIT");
    const cleanup = packaging.slice(packaging.indexOf("cleanup() {"), packaging.indexOf("trap cleanup EXIT"));
    expect(cleanup).toContain('rm -f "$key" "$p12"');
    expect(cleanup).toContain('security delete-keychain "$keychain"');
    // the signing file is removed as soon as it is imported; the keychain is this step's own, with a password made here
    expect(packaging.indexOf('security import "$p12"')).toBeLessThan(packaging.lastIndexOf('rm -f "$p12"'));
    expect(packaging).toContain('keychain="$RUNNER_TEMP/signing.keychain-db"');
    expect(packaging).toContain('keychain_password="$(openssl rand -hex 24)"');
    for (const line of packaging.split("\n").filter((l) => /^\s*echo /.test(l))) expect(line).not.toMatch(/\$\{?MAC_|\$key|\$p12|keychain_password|CSC_KEY_PASSWORD|APPLE_API/);
    expect(packaging).not.toMatch(/set -[a-z]*x|cat "\$key"/);
    // a signed build is checked by Apple's own tools before it is kept
    const check = steps.find((s) => s.startsWith("name: Check the signature and the notarization\n")) ?? "";
    expect(check).toContain("if: env.signed == 'true'");
    for (const tool of ["codesign --verify --deep --strict", "spctl --assess --type execute", "xcrun stapler validate"]) expect(check).toContain(tool);
    expect((macJob ?? "").indexOf("name: Check the signature")).toBeLessThan((macJob ?? "").indexOf("name: Keep the disk image"));
    expect([...new Set([...workflow.matchAll(/\$\{\{\s*vars\.([A-Z_]+)/g)].map((m) => m[1]))].sort()).toEqual([
      "DESKTOP_LLM_PROXY_URL",
      "DESKTOP_SUPABASE_ANON_KEY",
      "DESKTOP_SUPABASE_URL",
      "DESKTOP_UPDATES_URL",
    ]);
    // what it RUNS publishes nothing (its comments say who does, and how)
    const commands = workflow.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(commands).not.toMatch(/aws |updates-push|deploy\.sh|s3 (cp|sync)|--publish/);
    expect(workflow).toContain("actions/upload-artifact@v4");
  });

  it("keeps the fuses that matter", () => {
    expect(builder).toMatch(/^ {2}runAsNode: true$/m); // the engine's children are the app binary run as Node
    expect(builder).toMatch(/^ {2}enableNodeOptionsEnvironmentVariable: false$/m);
    expect(builder).toMatch(/^ {2}enableNodeCliInspectArguments: false$/m);
    expect(builder).toMatch(/^ {2}enableCookieEncryption: true$/m);
  });

  it("installs per user, keeps the user's data on uninstall, and updates from the feed", () => {
    expect(builder).toMatch(/^ {2}perMachine: false$/m);
    expect(builder).toMatch(/^ {2}deleteAppDataOnUninstall: false$/m);
    expect(builder).toMatch(/^ {2}provider: generic$/m);
    expect(builder).toMatch(/^ {2}url: https:\/\/updates\./m);
  });

  it("Electron is pinned exactly, is a development dependency, and the entry is the compiled shell", () => {
    expect(pkg.devDependencies["electron"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies["electron-builder"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.dependencies["electron"]).toBeUndefined();
    expect(pkg.main).toBe("desktop/dist/desktop/main/index.js");
    for (const script of ["desktop:typecheck", "desktop:build", "desktop:dev", "desktop:pack", "desktop:dist", "frontend:build:desktop"]) {
      expect(pkg.scripts[script], script).toBeTruthy();
    }
  });
});
