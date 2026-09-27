#!/usr/bin/env node
/**
 * Bundle the LLM proxy for AWS Lambda (plan valiant-orbiting-torvalds,
 * Part B-D): src/cloud/llmProxy/lambdaAdapter.ts → dist-proxy/index.mjs,
 * one ESM file for the nodejs22.x runtime (handler: `index.handler`).
 *
 *   node deploy/aws/proxy/build.mjs
 *
 * - esbuild is NOT a direct dependency of this repo; it is resolved from
 *   the repo's node_modules, where it is installed as a transitive
 *   dependency of tsx. No new package is added for the build.
 * - `@aws-sdk/*` stays external: the Lambda runtime provides AWS SDK v3,
 *   and the adapter imports the Secrets Manager client dynamically.
 * - This script only bundles. Zipping and upload are deploy.sh's job
 *   (`proxy-push`).
 *
 * dist-proxy/ MUST be gitignored: it is build output, and check:secrets
 * scans every tracked and untracked file that git does not ignore.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const requireFromRepo = createRequire(path.join(repoRoot, "package.json"));

let esbuild;
try {
  esbuild = requireFromRepo("esbuild");
} catch {
  console.error("esbuild is not installed under node_modules — run `npm ci` first (it ships with tsx).");
  process.exit(1);
}

const entry = path.join(repoRoot, "src", "cloud", "llmProxy", "lambdaAdapter.ts");
const outfile = path.join(repoRoot, "dist-proxy", "index.mjs");

await esbuild.build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: ["@aws-sdk/*"],
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "info",
});

const bytes = fs.statSync(outfile).size;
console.log(`${path.relative(repoRoot, outfile)}  ${(bytes / 1024).toFixed(1)} KiB (${bytes} bytes)`);
