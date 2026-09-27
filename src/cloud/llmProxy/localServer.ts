import { createServer, type IncomingMessage, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { MAX_BODY_BYTES, createProxyHandler, type ProxyRequest } from "./handler.js";
import { buildProxyDeps, loadProxyConfig } from "./lambdaAdapter.js";

/**
 * Local adapter for the LLM proxy: the SAME handler behind node:http, for
 * testing the desktop client against a proxy on this machine (and the
 * shape App Runner would run, plan B-A "Compute", Plan B).
 *
 * Loopback only — the bind address is a constant, not a setting. Config
 * comes from the process environment (ANTHROPIC_API_KEY, SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY, ORIGIN_VERIFY_SECRET, optional
 * PROXY_BLOCKED_CLIENT_VERSIONS) and is never read from a committed file.
 * The origin check still applies: a local caller sends `x-origin-verify`
 * itself, exactly as CloudFront would.
 */

export const LOCAL_PROXY_HOST = "127.0.0.1";

export type LocalProxy = {
  server: Server;
  url: string;
  close: () => Promise<void>;
};

/**
 * Reads at most one byte past the limit: enough for the handler to see
 * the body is too large and refuse it, never enough to buffer an
 * unbounded upload.
 */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    const room = MAX_BODY_BYTES + 1 - size;
    if (room <= 0) continue;
    const kept = buf.length > room ? buf.subarray(0, room) : buf;
    chunks.push(kept);
    size += kept.length;
  }
  return Buffer.concat(chunks).toString("utf8");
}

function toProxyRequest(req: IncomingMessage, body: string): ProxyRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers[name.toLowerCase()] = value;
    else if (Array.isArray(value)) headers[name.toLowerCase()] = value.join(", ");
  }
  const rawUrl = req.url ?? "";
  const query = rawUrl.indexOf("?");
  return {
    method: req.method ?? "",
    path: query === -1 ? rawUrl : rawUrl.slice(0, query),
    headers,
    body,
  };
}

export async function startLocalProxy(port: number): Promise<LocalProxy> {
  const config = loadProxyConfig(process.env);
  const handle = createProxyHandler(buildProxyDeps(config));

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const response = await handle(toProxyRequest(req, await readBody(req)));
        res.writeHead(response.status, response.headers);
        res.end(response.body);
      } catch {
        // The handler classifies everything; this is a broken socket.
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOCAL_PROXY_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  return {
    server,
    url: `http://${LOCAL_PROXY_HOST}:${boundPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Run directly (`tsx src/cloud/llmProxy/localServer.ts [port]`) to serve;
 * importing the module starts nothing.
 */
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const port = Number(process.argv[2] ?? process.env["LLM_PROXY_LOCAL_PORT"] ?? 8787);
  startLocalProxy(Number.isInteger(port) && port > 0 ? port : 8787).then(
    (proxy) => console.log(`llm proxy (local) listening on ${proxy.url}`),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
