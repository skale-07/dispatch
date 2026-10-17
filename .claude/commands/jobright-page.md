# /jobright-page <route-or-url> — answer JobRight page-structure questions from the map

Use the committed site map before any browser. Arguments: a route template
(`/jobs/info/{id}`, `/jobs/recommend`, `/jobs/search`, `/jobs/applied`,
`/jobs/liked`, `/profile/{section}`, `/orion`) or a jobright.ai URL, followed
by the question. The word `live` in the question forces one probe.

## Steps

1. Normalise the argument to a route template exactly as
   `src/sitemap/routes.ts normalizeToRouteTemplate` does: host jobright.ai,
   hex job ids become `{id}`, query dropped except on `/jobs/search`.
2. Grep `docs/jobright-sitemap/routes.md` for the heading `## <template>` and
   Read ONLY that section (offset/limit around the match). Answer from it:
   controls with their policy column, stable selectors, overlays and their
   inventoried items, external hrefs, `not explored` lines, and the Notes
   block (purpose, reach, pitfalls, what the engine already does, agent hints).
   Quote the `captured_at` date and say whether the route is marked STALE.
3. Staleness gate. Perform ONE live probe only when: the section says STALE
   or `captured_at` is older than 14 days, or the question says `live`, or
   the record lacks the fact asked for. The probe, with the Chrome tools:
   `tabs_context_mcp`, then `navigate` to the route's example URL in a new
   tab, then `javascript_tool` running the extractor from
   `src/sitemap/captureScript.ts` (`EXTRACT_STRUCTURE_FN`, invoked as
   `(FN)({hashedSrc, openOverlay, triggers: [], caps})` with the values from
   `src/sitemap/selectors/v1.ts`), and compare its `class_prefixes` and the
   names of controls whose policy is `denied` against the section. Never
   click anything; never screenshot when the comparison matches.
4. Match: answer from the map and say "confirmed live (prefixes and denied
   controls match)". Mismatch: say the route is stale, list what differs,
   give the one-liner `npm run sitemap:crawl -- --cdp --refresh --routes
   <template>` followed by `npm run sitemap:export` and `/sitemap-annotate`,
   and only then use `get_page_text` or `read_page` for the specific
   question asked.
5. If `docs/jobright-sitemap/routes.md` does not exist, say the map has not
   been crawled yet and give the crawl command; do not substitute a browser
   exploration.

Hard caps: at most one `navigate`, one `javascript_tool` evaluation and one
`read_page` per invocation. Nothing here mutates the account.
