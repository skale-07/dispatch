import fs from "node:fs";

/**
 * What a build is pointed at. Every value is PUBLIC: the identity
 * service's URL and publishable key, the model proxy's URL, the update
 * feed. No secret belongs here — the bundle is readable by anyone who
 * installs it.
 *
 * Source: `desktop/app-config.json` inside the bundle (written at build
 * time). During development, DISPATCH_DESKTOP_* environment variables
 * override it.
 */

export type AppConfig = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  llmProxyUrl: string;
  updatesUrl: string;
};

const EMPTY: AppConfig = { supabaseUrl: "", supabaseAnonKey: "", llmProxyUrl: "", updatesUrl: "" };

const ENV_NAMES: Record<keyof AppConfig, string> = {
  supabaseUrl: "DISPATCH_DESKTOP_SUPABASE_URL",
  supabaseAnonKey: "DISPATCH_DESKTOP_SUPABASE_ANON_KEY",
  llmProxyUrl: "DISPATCH_DESKTOP_LLM_PROXY_URL",
  updatesUrl: "DISPATCH_DESKTOP_UPDATES_URL",
};

/** A service-role key is a JWT whose payload says so; it must never be in a bundle. */
export function looksLikeServiceRoleKey(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { role?: unknown };
    return payload.role === "service_role";
  } catch {
    return false;
  }
}

function httpsOrLoopback(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

export function readAppConfig(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  allowEnvOverride = true,
): { config: AppConfig; problems: string[] } {
  const problems: string[] = [];
  let fromFile: Record<string, unknown> = {};
  try {
    if (fs.existsSync(file)) fromFile = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    problems.push("app-config.json could not be read");
  }
  const config: AppConfig = { ...EMPTY };
  for (const key of Object.keys(EMPTY) as Array<keyof AppConfig>) {
    const override = allowEnvOverride ? (env[ENV_NAMES[key]] ?? "").trim() : "";
    const value = override !== "" ? override : typeof fromFile[key] === "string" ? String(fromFile[key]).trim() : "";
    config[key] = value;
  }
  if (looksLikeServiceRoleKey(config.supabaseAnonKey)) {
    problems.push("supabaseAnonKey is a service-role key — refused; only the publishable key may ship");
    config.supabaseAnonKey = "";
  }
  for (const key of ["supabaseUrl", "llmProxyUrl", "updatesUrl"] as const) {
    if (config[key] !== "" && !httpsOrLoopback(config[key])) {
      problems.push(`${key} must be https — ignored`);
      config[key] = "";
    }
  }
  return { config, problems };
}
