# /sitemap-annotate — one bounded annotation pass over the JobRight site map

Annotate every crawled route ONCE with a small swarm of subagents, then
validate and merge. Runs after `npm run sitemap:crawl` + `npm run sitemap:export`
have produced `docs/jobright-sitemap/sitemap.json`. Re-run only for slices the
validator reports as stale.

## Steps (do them in order; do not skip the validator)

1. Partition: run `npm run sitemap:partition` and read the printed manifest.
   It writes at most six `slice-N.json` files under
   `artifacts/sitemap/annotate/<stamp>/`, one route family each, and every
   crawled route with controls lands in exactly one slice.
2. Fan out: launch ONE general-purpose subagent per slice, all in the same
   message so they run in parallel. Give each the brief below verbatim with
   `<slice_path>` and `<out_path>` filled in (`<out_path>` =
   `artifacts/sitemap/annotate/<stamp>/annotations-<slice>.json`). Never pass
   the whole map, other slices, or `docs/jobright-sitemap/` to a subagent.
3. Merge: `npm run sitemap:merge -- --dir artifacts/sitemap/annotate/<stamp>`.
   It validates STRICTLY (every control, modal, route, file, symbol and URL
   must exist in the crawl or the repo) and writes
   `docs/jobright-sitemap/annotations.json` only when clean. On errors,
   re-run only the offending slice's subagent with the validator's lines
   appended to its brief; do not hand-edit annotations to make them pass.
4. Render: `npm run sitemap:export` re-writes `routes.md` with the notes
   under each route. Commit `docs/jobright-sitemap/*` as one milestone.
5. Report: route count, slices re-run, stale routes, and the three paths.

Budget: each subagent stays under 40k tokens; six slices plus this parent
is about 280k at most. The prose is UNVERIFIED by construction; what the
validator checks is structural truth against the crawl.

## Subagent brief (copy verbatim)

```text
You are annotating ONE family of the JobRight site map. READ-ONLY on the repo
except for the single output file named below.

INPUT (read exactly these, nothing else from the map):
  <slice_path>   crawl records for your routes: route_template, url_example,
                 title, controls[{role,name,href?,stable_selector?,allowed_click,policy}],
                 landmarks, stable_prefix_selectors, modals[{trigger_id,name,kind,items}],
                 external_hrefs, structural_digest, captured_at, known_not_explored.
                 Also `other_routes`: the names of every other route (for reach.from only).
  Engine cross-reference (Grep, then Read at most 3 times, 200 lines each):
    src/jobright/selectors/v1.ts, src/jobright/navigateToEmployer.ts,
    src/jobright/jobFeed.ts, src/jobright/markApplied.ts,
    src/jobright/companySearch.ts, src/jobright/resumeDownload.ts,
    src/contacts/insiderTriage.ts, src/contacts/extractContacts.ts.

OUTPUT: write <out_path> as JSON matching SitemapAnnotationsFile
(src/sitemap/schema.ts): {version:1, crawl_captured_at, crawl_code_version,
annotations:[...]} with one annotation per route in your slice.

RULES (the validator rejects violations; do not argue with it):
  - Every control, modal and route you name MUST appear verbatim in your slice.
    key_controls use the record's exact role and name. reach.from is a route in
    other_routes and reach.via is a control name on that route (if you do not
    know one, leave reach empty). pitfalls.modal is a modal name or trigger_id
    from the record, or omitted.
  - engine_coverage names a real file and an EXPORTED symbol; say what the
    engine already does on this page. Do not invent coverage.
  - agent_hints is ASCII only, at most 2400 characters, imperative, written for
    a browser-use agent that has just landed on this route and must leave
    jobright.ai as fast as possible: the ONE control that leads off-site, what
    happens after it (new blank tab that navigates late? interstitial? which
    button proceeds, which is never clicked?), the stop conditions (closed
    banner, login wall), and what NOT to touch (JobRight's own tools). Quote a
    control name only in single quotes and only if it is in the record. No
    URLs except url_example and external_hrefs.
  - safe=true only for controls whose policy is allowed or unknown AND that do
    not change JobRight state. Never for Already Applied, Remove From List,
    Apply, Autofill, Start Email, Connect, resume or cover-letter actions.
  - copy structural_digest into crawl_digest unchanged.
  - confidence high only when landmarks, controls and engine code all agree.

BUDGET: finish within 40k tokens. Do not open a browser. Do not read other
slices or docs/jobright-sitemap/. Report: route count, anything you could not
place, and the output path.
```
