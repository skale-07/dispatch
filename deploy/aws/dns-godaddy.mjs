#!/usr/bin/env node
/**
 * SUPERSEDED 2026-10-03: the domain's name servers now point at Route 53
 * (deploy/aws/README.md, "The bare domain"). This tool still talks to the
 * registrar's zone, which nothing reads any more. Kept for the way back.
 *
 * DNS for the control plane, at the registrar (GoDaddy), by API.
 *
 * Why not Route 53: the domain carries live mail (Microsoft 365: MX, SPF,
 * DMARC, two DKIM selectors, autodiscover, Lync/SIP SRV). Moving the
 * nameservers would move every one of those to a new zone; a single missed
 * record breaks mail silently. The control plane needs three NEW names and
 * a few certificate-validation records, so it adds exactly those and
 * touches nothing that exists.
 *
 * SAFETY RULES (each one is enforced below, not just stated):
 *  1. Never call a bulk replace. `PUT /records` and `PUT /records/{type}`
 *     REPLACE every record (of that type) in the zone. This file only ever
 *     calls PATCH /records (append) and PUT|DELETE /records/{type}/{name}
 *     (one exact type and name).
 *  2. Never write to a name that already exists, unless this tool created
 *     it: every managed name is listed in MANAGED_PREFIXES, and anything
 *     else is refused by name.
 *  3. Never print the token. It is read from deploy/aws/.env.deploy
 *     (gitignored) or the GODADDY_PAT environment variable.
 *
 * Usage:
 *   node deploy/aws/dns-godaddy.mjs list
 *   node deploy/aws/dns-godaddy.mjs check  <TYPE> <name>
 *   node deploy/aws/dns-godaddy.mjs upsert <TYPE> <name> <value> [ttl]
 *   node deploy/aws/dns-godaddy.mjs delete <TYPE> <name>
 *   node deploy/aws/dns-godaddy.mjs cert-records <acm-certificate-arn>   # pushes ACM's validation CNAMEs
 *
 * `name` is relative to the domain: `app`, `api`, `_abc123.app`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = "https://api.godaddy.com/v1";

/** The ONLY names this tool may create, change or remove. */
export const MANAGED_NAMES = ["app", "api", "updates", "beta"];
/** ACM validation records look like `_<hex>.<managed name>`; for the bare domain and www, `_<hex>` and `_<hex>.www`. */
export const VALIDATION_NAME = /^_[0-9a-f]{20,}(\.(app|api|updates|beta|www))?$/;
/** A scratch name for proving write access, removed right after. */
export const PROBE_NAME = "_dispatch-write-probe";

/**
 * Amazon SES signing keys: `<32 lower-case letters and digits>._domainkey`.
 * The mail provider's own selectors (`selector1._domainkey`,
 * `selector2._domainkey`) do not have that shape and stay unmanaged.
 */
export const SES_DKIM_NAME = /^[a-z0-9]{32}\._domainkey$/;

export function isManagedName(name) {
  return (
    MANAGED_NAMES.includes(name) || VALIDATION_NAME.test(name) || SES_DKIM_NAME.test(name) || name === PROBE_NAME
  );
}

function readDeployEnv() {
  const file = path.join(HERE, ".env.deploy");
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const deployEnv = readDeployEnv();
const TOKEN = process.env.GODADDY_PAT || deployEnv.GODADDY_PAT || "";
const DOMAIN = process.env.DISPATCH_DOMAIN || deployEnv.DISPATCH_DOMAIN || "";

function die(message) {
  console.error(`dns-godaddy: ${message}`);
  process.exit(1);
}

async function call(method, route, body) {
  // Rule 1, enforced: the two bulk-replace shapes are refused before any request is made.
  const bulk = method === "PUT" && /^\/domains\/[^/]+\/records(\/[A-Z]+)?$/.test(route);
  if (bulk) die(`refusing ${method} ${route}: that endpoint REPLACES existing records`);
  const response = await fetch(`${API}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) {
    // The body may describe the request; it never contains the token.
    die(`${method} ${route} -> HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  return text.trim() === "" ? null : JSON.parse(text);
}

async function list() {
  return call("GET", `/domains/${DOMAIN}/records`);
}

async function existing(type, name) {
  return call("GET", `/domains/${DOMAIN}/records/${type}/${encodeURIComponent(name)}`);
}

async function guard(type, name) {
  if (!/^[A-Z]{1,10}$/.test(type)) die(`record type must be upper-case letters (got ${type})`);
  // Rule 2, enforced.
  if (!isManagedName(name)) {
    die(`refusing to touch "${name}": only ${MANAGED_NAMES.join(", ")} and their certificate-validation records are managed here`);
  }
  // A managed name must not already hold a record of ANOTHER type (a CNAME cannot coexist with anything).
  const all = await list();
  const clash = all.filter((r) => r.name === name && r.type !== type);
  if (clash.length > 0) die(`"${name}" already holds ${clash.map((r) => r.type).join(", ")} — not adding ${type}`);
}

async function upsert(type, name, value, ttl = 600) {
  await guard(type, name);
  const now = await existing(type, name);
  if (Array.isArray(now) && now.length === 1 && now[0].data === value) {
    console.log(`unchanged  ${type} ${name} -> ${value}`);
    return;
  }
  if (Array.isArray(now) && now.length > 0) {
    await call("PUT", `/domains/${DOMAIN}/records/${type}/${encodeURIComponent(name)}`, [{ data: value, ttl }]);
    console.log(`updated    ${type} ${name} -> ${value}`);
    return;
  }
  await call("PATCH", `/domains/${DOMAIN}/records`, [{ type, name, data: value, ttl }]);
  console.log(`created    ${type} ${name} -> ${value}`);
}

async function remove(type, name) {
  await guard(type, name);
  const now = await existing(type, name);
  if (!Array.isArray(now) || now.length === 0) {
    console.log(`absent     ${type} ${name}`);
    return;
  }
  await call("DELETE", `/domains/${DOMAIN}/records/${type}/${encodeURIComponent(name)}`);
  console.log(`deleted    ${type} ${name}`);
}

function relative(fqdn) {
  const clean = fqdn.replace(/\.$/, "");
  const suffix = `.${DOMAIN}`;
  if (!clean.endsWith(suffix)) die(`${clean} is not inside ${DOMAIN}`);
  return clean.slice(0, -suffix.length);
}

async function certRecords(arn) {
  const env = { ...process.env };
  // A stale key pair in the shell would override the profile; drop it.
  for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) delete env[k];
  env.AWS_PROFILE = process.env.DISPATCH_AWS_PROFILE || deployEnv.AWS_PROFILE || "dispatch";
  const raw = execFileSync(
    "aws",
    ["acm", "describe-certificate", "--region", "us-east-1", "--certificate-arn", arn,
      "--query", "Certificate.DomainValidationOptions[].ResourceRecord", "--output", "json"],
    { env, encoding: "utf8", shell: process.platform === "win32" },
  );
  const records = JSON.parse(raw).filter(Boolean);
  if (records.length === 0) die("the certificate has no validation records yet — ask again in a few seconds");
  const seen = new Set();
  for (const r of records) {
    const name = relative(r.Name);
    if (seen.has(name)) continue;
    seen.add(name);
    await upsert(r.Type, name, r.Value.replace(/\.$/, ""), 600);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!TOKEN) die("no token: set GODADDY_PAT in deploy/aws/.env.deploy (gitignored)");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(DOMAIN)) die("no domain: set DISPATCH_DOMAIN in deploy/aws/.env.deploy");
  switch (command) {
    case "list": {
      for (const r of await list()) {
        const mark = isManagedName(r.name) ? "*" : " ";
        console.log(`${mark} ${r.type.padEnd(6)} ${String(r.name).padEnd(40)} ${String(r.data).slice(0, 80)}`);
      }
      console.log("(* = managed by this tool)");
      return;
    }
    case "check": {
      const [type, name] = args;
      console.log(JSON.stringify(await existing(type, name)));
      return;
    }
    case "upsert": {
      const [type, name, value, ttl] = args;
      if (!type || !name || !value) die("usage: upsert <TYPE> <name> <value> [ttl]");
      await upsert(type, name, value, ttl ? Number(ttl) : 600);
      return;
    }
    case "delete": {
      const [type, name] = args;
      if (!type || !name) die("usage: delete <TYPE> <name>");
      await remove(type, name);
      return;
    }
    case "cert-records": {
      if (!args[0]) die("usage: cert-records <acm-certificate-arn>");
      await certRecords(args[0]);
      return;
    }
    default:
      die("usage: list | check <TYPE> <name> | upsert <TYPE> <name> <value> [ttl] | delete <TYPE> <name> | cert-records <arn>");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => die(err instanceof Error ? err.message : String(err)));
}
