# JobRight site map

Not crawled yet. This directory is written by `npm run sitemap:export` after
`npm run sitemap:crawl` has mapped the logged-in jobright.ai app from the
operator's own session (SITEMAP_CRAWL_ENABLED; see docs/operator-guide.md §2c).

Until then there is no `sitemap.json`, `routes.md` or `annotations.json`
here, every consumer (`src/sitemap/read.ts`) sees no map and behaves as it
did before the map existed, and `/jobright-page` answers that the map has
not been crawled.
