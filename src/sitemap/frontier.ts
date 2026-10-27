import { normalizeToRouteTemplate, type SitemapRouteDef, sitemapRoutesV1 } from "./routes.js";

/** Attempts per URL before it is dropped (a goto timeout, a throw). */
export const MAX_ROUTE_ATTEMPTS = 2;

export type FrontierCaps = {
  maxPages: number;
  /** Distinct unmapped in-host paths allowed when `--routes all`. */
  maxUnmapped: number;
  allowUnmapped?: boolean;
};

export type FrontierPushResult = "queued" | "dup" | "out_of_scope" | "instance_cap" | "page_cap";

export type FrontierItem = { url: string; template: string; attempt: number };

export type FrontierStats = {
  queued: number;
  visited: number;
  rejected: Record<string, number>;
};

/**
 * The crawl's work queue: dedupes by canonical URL, caps instances per route
 * template, caps unmapped paths, caps pages overall, and caps attempts per
 * URL. Pure — the crawler drives it, tests pin it.
 */
export class RouteFrontier {
  private readonly queue: FrontierItem[] = [];
  private readonly known = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly instances = new Map<string, number>();
  private readonly rejected: Record<string, number> = {};
  private visitedCount = 0;
  private inFlight = 0;
  private unmappedCount = 0;

  constructor(
    seeds: string[],
    private readonly caps: FrontierCaps,
    private readonly routes: readonly SitemapRouteDef[] = sitemapRoutesV1,
  ) {
    for (const s of seeds) this.push(s, null);
  }

  push(url: string, _from: string | null): FrontierPushResult {
    const match = normalizeToRouteTemplate(url, {
      routes: this.routes,
      ...(this.caps.allowUnmapped ? { allowUnmapped: true } : {}),
    });
    if (!match.inScope) return this.count("out_of_scope");
    if (this.known.has(match.canonicalUrl)) return "dup";
    if (this.known.size >= this.caps.maxPages) return this.count("page_cap");
    const cap = match.def?.maxInstances ?? null;
    const seen = this.instances.get(match.template) ?? 0;
    if (cap !== null && seen >= cap) return this.count("instance_cap");
    if (cap === null) {
      if (this.unmappedCount >= this.caps.maxUnmapped) return this.count("instance_cap");
      this.unmappedCount += 1;
    }
    this.instances.set(match.template, seen + 1);
    this.known.add(match.canonicalUrl);
    this.queue.push({ url: match.canonicalUrl, template: match.template, attempt: 1 });
    return "queued";
  }

  next(): FrontierItem | null {
    const item = this.queue.shift();
    if (!item) return null;
    this.attempts.set(item.url, item.attempt);
    this.inFlight += 1;
    return item;
  }

  /** Re-queue after a failure; false once the attempt cap is reached. */
  retry(url: string): boolean {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const attempt = (this.attempts.get(url) ?? 1) + 1;
    if (attempt > MAX_ROUTE_ATTEMPTS) {
      this.rejected.attempt_cap = (this.rejected.attempt_cap ?? 0) + 1;
      return false;
    }
    const template = normalizeToRouteTemplate(url, { routes: this.routes, allowUnmapped: true }).template;
    this.queue.push({ url, template, attempt });
    return true;
  }

  done(_url: string): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.visitedCount += 1;
  }

  /** Nothing queued and nothing being worked. */
  idle(): boolean {
    return this.queue.length === 0 && this.inFlight === 0;
  }

  pending(): number {
    return this.queue.length;
  }

  stats(): FrontierStats {
    return { queued: this.queue.length, visited: this.visitedCount, rejected: { ...this.rejected } };
  }

  private count(reason: Exclude<FrontierPushResult, "queued" | "dup">): FrontierPushResult {
    this.rejected[reason] = (this.rejected[reason] ?? 0) + 1;
    return reason;
  }
}
