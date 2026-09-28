import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The function is told which file and export to call. The bundle is
 * dist-proxy/index.mjs exporting `handler`; the template once defaulted to
 * lambda.handler, which would have failed the first invocation (found at
 * the first deploy, 2026-09-28). UNIT_CONFIRMED (text only).
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("the proxy function's handler is the bundle's export", () => {
  it("template default, bundle file and adapter export agree", () => {
    const template = read("deploy/aws/proxy.yaml");
    const build = read("deploy/aws/proxy/build.mjs");
    const adapter = read("src/cloud/llmProxy/lambdaAdapter.ts");

    const block = template.slice(template.indexOf("\n  Handler:\n"), template.indexOf("\n  ProxySecretArn:\n"));
    const handler = /^ {4}Default: (\S+)$/m.exec(block)?.[1] ?? "";
    expect(handler).toBe("index.handler");

    const [file, exported] = handler.split(".");
    expect(build).toContain(`"dist-proxy", "${file}.mjs"`);
    expect(adapter).toMatch(new RegExp(`^export async function ${exported}\\(`, "m"));
  });
});
