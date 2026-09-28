import type { ServerResponse } from "node:http";
import { readJsonBody } from "./body.js";
import type { Route } from "./routes.js";
import { SupervisorRefusal, type EngineSupervisor } from "./supervisor.js";

/**
 * The supervisor's routes. Mounted only by the desktop shell. Status is a
 * read like the console's other GETs; the four actions are POSTs, so the
 * server has already checked the bearer token before any of them runs.
 */

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body, null, 2));
}

export function buildSupervisorRoutes(deps: { supervisor: EngineSupervisor }): Route[] {
  const { supervisor } = deps;
  const act = async (res: ServerResponse, action: () => unknown): Promise<void> => {
    try {
      json(res, 200, await action());
    } catch (err) {
      if (err instanceof SupervisorRefusal) {
        json(res, err.statusCode, { error: err.message, status: supervisor.status() });
        return;
      }
      throw err;
    }
  };
  return [
    {
      method: "GET",
      pattern: "/api/supervisor/status",
      handler: ({ res }) => json(res, 200, supervisor.status()),
    },
    {
      method: "POST",
      pattern: "/api/supervisor/start",
      handler: async ({ req, res }) => {
        const body = await readJsonBody(req);
        await act(res, () => supervisor.start(body));
      },
    },
    {
      method: "POST",
      pattern: "/api/supervisor/pause",
      handler: ({ res }) => act(res, () => supervisor.pause()),
    },
    {
      method: "POST",
      pattern: "/api/supervisor/resume",
      handler: ({ res }) => act(res, () => supervisor.resume()),
    },
    {
      method: "POST",
      pattern: "/api/supervisor/stop",
      handler: ({ res }) => act(res, () => supervisor.stop()),
    },
  ];
}
