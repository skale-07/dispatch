# Dispatch control plane on AWS — runbook

> **The old engine host is gone.** Until 2026-09-23 this folder described
> one Linux box running every tenant's engine. That design is superseded:
> the engine now runs on the user's own machine inside the desktop app
> (operator decision 2026-09-23; datacenter addresses get challenged, and
> the user's sessions already live on their device). Nothing here starts
> a virtual machine, opens an inbound port, or runs a browser.
> `engine-ec2.yaml` is kept only until the cleanup milestone removes it —
> do not deploy it.

What AWS does now: serve the web app, serve desktop updates, and proxy
model calls so the provider key never ships to a user's machine.

| Host | What | Stack |
| --- | --- | --- |
| `app.<domain>` | the public web app (static files) | `dispatch-site-<stage>` |
| `updates.<domain>` | desktop update feed (manifests + installers) | `dispatch-updates-<stage>` |
| `api.<domain>` | the LLM proxy | `dispatch-proxy-<stage>` |

Auth and the user database stay on Supabase. Everything is in
`us-east-1` (a CloudFront certificate must live there); the script pins
the region. `<stage>` is `dev` or `prod`.

## What each stack creates

- **`foundation.yaml`** — the Route 53 hosted zone for the domain
  (created, or an existing one reused by id), one ACM certificate (DNS
  validated) covering `app.`, `api.` and `updates.`, and the private
  versioned artifacts bucket `dispatch-artifacts-<account>-<stage>` for
  Lambda zips. Exports the zone id, certificate ARN and bucket name.
- **`site.yaml`** — private bucket `dispatch-site-<account>-<stage>`,
  a CloudFront distribution that is its only reader (Origin Access
  Control), a CloudFront Function that rewrites extension-less paths to
  `/index.html`, a response headers policy carrying the values in
  `response-headers.json`, and the `app.` alias records.
- **`updates.yaml`** — private **versioned** bucket
  `dispatch-updates-<account>-<stage>`, a CloudFront distribution that
  is its only reader, two cache policies (`*.yml` manifests 60 seconds;
  everything else one year), and the `updates.` alias records. The
  desktop updater's feed is `https://updates.<domain>/<channel>`.
- **`proxy.yaml`** — one Lambda (Node 22, arm64, 512 MB, 70 s), its log
  group (30 days), its role, a Function URL, a CloudFront distribution
  (origin read timeout 60 s, caching off) and the `api.` alias records.
  The role's only secret permission is reading the one secret
  `dispatch/llm-proxy-env`. The function's environment holds the
  secret's *name* and the stage — never a key.
- **`observability.yaml`** — four metric filters on the proxy log
  (`ProxyErrors`, `Upstream529`, `QuotaRefusals`, `EstimatedMicroUsd`), two
  alarms (more than 5 errors in 5 minutes; more than 25 USD estimated
  model spend in a day), an SNS topic with your email subscribed, and a
  monthly AWS Budget counted before credits.

`response-headers.json` is the single source of the site's security
headers. `tests/unit/deploy-aws.test.ts` pins that `site.yaml` carries
the same values, and the rest of the shape described above.

## What you need once

- **aws-cli v2** and a POSIX shell (Git Bash on Windows is fine).
- **A deployer identity.** In the AWS console: IAM → create user
  `dispatch-deployer` → attach `deploy/aws/iam-deployer-policy.json` →
  create an access key → `aws configure --profile dispatch`. Run every
  command as `AWS_PROFILE=dispatch deploy/aws/deploy.sh …`. When a
  profile is named the script drops any access-key variables left in
  the shell (stale ones shadowed a working profile on 2026-09-14), and
  every command prints the caller identity before it changes anything.
  Set `DISPATCH_EXPECT_IDENTITY=dispatch-deployer` to make a wrong
  identity a hard stop. The policy covers `dispatch-*` stacks, buckets,
  functions and roles, the `dispatch/*` secrets (write only — the
  deployer cannot read a secret back), and DNS, certificates, CDN, logs,
  alarms, topics and budgets. No virtual machines, no remote shell.
- **`deploy/aws/.env.proxy`** — copy `proxy.env.example`, fill the
  values. Gitignored. It becomes the proxy's secret; the script checks
  its shape and never prints a value.
- **Settings** in the environment: `DISPATCH_DOMAIN` (the apex, e.g.
  `example.com`), `DISPATCH_STAGE` (`dev` default, or `prod`), and for
  the observability stack `DISPATCH_ALARM_EMAIL`. To reuse a hosted zone
  you already have, `DISPATCH_HOSTED_ZONE_ID`.

## Order of commands — first deploy

```
export AWS_PROFILE=dispatch DISPATCH_STAGE=dev DISPATCH_DOMAIN=<your domain>

deploy/aws/deploy.sh bootstrap                      # 1. the proxy secret, from .env.proxy
DISPATCH_CREATE_CERT=false deploy/aws/deploy.sh foundation   # 2. zone + artifacts bucket, no certificate yet
deploy/aws/deploy.sh cert-status                    # 3. prints the four nameservers
#    ---- the one manual step (below) ----
deploy/aws/deploy.sh foundation                     # 4. now with the certificate; waits until it is issued
deploy/aws/deploy.sh site-stack                     # 5.
deploy/aws/deploy.sh updates-stack                  # 6.
deploy/aws/deploy.sh proxy-push <proxy.zip>         # 7. prints the s3 key
deploy/aws/deploy.sh proxy-stack <that key>         # 8.
DISPATCH_ALARM_EMAIL=<you> deploy/aws/deploy.sh observability   # 9. then confirm the subscription mail
deploy/aws/deploy.sh site-push frontend/dist        # 10.
deploy/aws/deploy.sh status
```

### The one manual step: nameservers

The domain is registered outside AWS, so the registrar must be told
that Route 53 now answers for it. After step 2, `cert-status` prints the
hosted zone's four nameservers. In the registrar's DNS settings, replace
the domain's nameservers with exactly those four. Propagation usually
takes minutes, sometimes hours. Until it completes, the certificate
cannot validate and step 4 waits; `cert-status` from a second shell
shows each name moving from `PENDING_VALIDATION` to `SUCCESS`.

If the zone already exists and is already delegated, set
`DISPATCH_HOSTED_ZONE_ID` and skip steps 2–3.

Moving nameservers moves **all** DNS for the domain. Copy any records
the registrar was serving (mail, verification records) into the Route 53
zone before switching.

## DNS stays at the registrar (external DNS)

Use this when the domain already serves something that must not break —
live mail, above all. Moving nameservers would move every record to a
new zone, and one missed record breaks mail silently. In this mode AWS
creates **no hosted zone and no DNS record**; the control plane adds
three new names at the registrar and touches nothing that exists.

Settings live in the gitignored `deploy/aws/.env.deploy`:

```
DISPATCH_DOMAIN=<your domain>
ACM_CERTIFICATE_ARN=<arn of the ISSUED us-east-1 certificate>
GODADDY_PAT=<registrar API token>     # read only by dns-godaddy.mjs
```

1. **Certificate, once.** Request one in `us-east-1` for `app.`, `api.`
   and `updates.` with DNS validation, then
   `node deploy/aws/dns-godaddy.mjs cert-records <arn>` adds the
   validation CNAMEs. `deploy.sh cert-status` shows it reach `ISSUED`.
2. **Stacks.** With `ACM_CERTIFICATE_ARN` set (or
   `DISPATCH_CERTIFICATE_ARN` in the environment), run `foundation`,
   `site-stack`, `updates-stack`, `proxy-push`, `proxy-stack` as above.
   The foundation exports the zone id as the word `external`, and the
   other stacks then write no Route 53 record. Skip the nameserver step.
3. **Names.** `deploy.sh dns-targets` prints one `<name> <target>` line
   per distribution. For each:
   `node deploy/aws/dns-godaddy.mjs upsert CNAME <name> <target>`.

`dns-godaddy.mjs` refuses by construction to call either bulk-replace
endpoint, and refuses any name other than `app`, `api`, `updates` and
their certificate-validation records. Take a copy of the zone first
(`list`), and compare after.

A stack deployed in one mode is not switched to the other in place:
CloudFormation would delete the alias records or the zone reference.
Decide per stage.

## Everyday commands

| Change | Command |
| --- | --- |
| New web build | `site-push <dist-dir>` — syncs, then invalidates. Removes nothing unless `--prune`. |
| New desktop release | `updates-push <dir> <channel>` — installers and blockmaps first, manifests last. |
| New proxy code | `proxy-push <zip>` then `proxy-stack <key>` |
| New key / kill-switch value | edit `.env.proxy`, `bootstrap --update`; takes effect at the function's next cold start (`proxy-stack` with a new zip forces one) |
| Switch the model provider | set `UPSTREAM=openai` (+ `OPENAI_API_KEY`, optional `OPENAI_MODEL_CHOOSE` / `OPENAI_MODEL_WRITE`) or `UPSTREAM=anthropic` (+ `ANTHROPIC_API_KEY`) in `.env.proxy`, then `bootstrap --update` and a cold start. The desktop never changes: the proxy translates (`src/cloud/llmProxy/openaiUpstream.ts`). |
| New origin-verify value | edit `.env.proxy`, `bootstrap --update`, then `proxy-stack` (both sides must change together) |
| Look | `status`, `logs`, `cert-status` |

`proxy-push` names the zip by the hash of its bytes, so the same build
is never uploaded twice and a key always means the same code.

### What the public build is

`npm run frontend:build` with nothing set builds the **waitlist**: the
story and one form. No sign-in, no account, and no sign-in code in the
files that are published. Every path (`/signup`, an old invite link)
shows it. It needs `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in
`frontend/.env` and nothing else.

The form adds one row to `public.waitlist`. Anyone may add; nothing on
the web may read, change or remove a row. To read the list, use the
Supabase dashboard (Table Editor → `waitlist`) or the SQL editor:

```sql
select email, created_at from public.waitlist order by created_at;
```

The full app (sign-in, onboarding, dashboard) is built only with
`VITE_PUBLIC_APP_ENABLED=true`. Publishing it is a decision, not a
default. Removing the pages from the web does not close the account
service: Supabase sign-up stays open to anyone holding the public key
until it is turned off in the Supabase dashboard (Authentication →
Sign In / Providers → "Allow new users to sign up").

### The tester build at `beta.<domain>`

The public site is the waitlist. The full web app (sign-in, onboarding,
dashboard) is published beside it, never instead of it, for people who are
testing the desktop app:

```
deploy/aws/deploy.sh beta-stack                 # once; needs BETA_CERTIFICATE_ARN in .env.deploy
node deploy/aws/dns-godaddy.mjs upsert CNAME beta <DistributionDomainName>
VITE_PUBLIC_APP_ENABLED=true VITE_PUBLIC_URL=https://beta.<domain> \
  npm --prefix frontend run build -- --outDir <dir>
deploy/aws/deploy.sh beta-push <dir>
```

It is the same template as the public site with three parameters
(`SiteName=beta`, `Subdomain=beta`, its own `CertificateArn`), so it has
its own bucket, distribution and certificate, and deploying it cannot
change the public site: with the defaults, every name the template
produces is the one the public stack already has.

Created 2026-10-02 on the dev stage (`LIVE_MUTATION_CONFIRMED`): the
stack, a certificate for the one name, and the `beta` CNAME; the page
answers 200, deep links serve the app, a signed-out visit to
`/dashboard` lands on sign-in, no console errors. It carries a
`robots.txt` that asks not to be indexed. The address is not secret:
anyone who has it can open it.

**Sign-in from the beta site is not working yet** (`UNVERIFIED`). Two
things outside this folder: the Supabase redirect allow-list has to
include `https://beta.<domain>/**`, or the emailed link lands on the
waitlist; and sign-in mail only reaches verified addresses while the
mail service is in its sandbox.

### The bare domain, and moving DNS to Route 53

`https://<domain>` cannot be served while DNS is at the registrar: its
forwarding does not answer on https, and a bare name can only point at
CloudFront through an alias record. `deploy.sh apex-stack` creates a
Route 53 zone for the domain and a distribution that sends `<domain>` and
`www.<domain>` to `app.<domain>` (`apex.yaml`). The zone is retained if
the stack is deleted.

**Switched 2026-10-03.** The operator pointed the registrar at the zone's
name servers the same day it was staged. From then on **DNS for the
domain is in Route 53**: new records go in the hosted zone, and
`dns-godaddy.mjs` writes to a zone nothing reads. The other stacks still
run with `HostedZoneId=external` and their names are plain CNAME records
in the zone; leave that as it is (switching them would try to create
records that already exist).

- The stack exists: the zone, the distribution, a certificate for the
  bare name and www.
- Every record at the registrar was copied into the zone, mail included
  (MX, SPF, DMARC, both Microsoft DKIM selectors, autodiscover, the two
  SRV records, the SES DKIM keys, every site name and certificate
  record). Not copied, on purpose: the registrar's forwarding addresses
  and `www` (replaced by the aliases), its own NS records, and
  `_domainconnect` (the registrar's DNS-setup protocol).
- Asked directly, the old and the new name servers gave the same answer
  for 26 of 26 copied record sets (`LIVE_READ_ONLY_CONFIRMED`).
- Asked directly, the new distribution answers `https://<domain>/` and
  `https://www.<domain>/…` with a 301 to the same path on `app`.

Read back shortly after the switch (`LIVE_READ_ONLY_CONFIRMED`): two of
four public resolvers already answered with the new name servers; MX,
SPF, DMARC, the Microsoft DKIM selector and autodiscover answered the
same through old and new; through a resolver on the new zone,
`https://<domain>/` and `https://www.<domain>/` answer 301 to `app`
with a certificate that verifies. Not verified: a message actually
arriving in the mailbox after the switch.

To undo it, set the registrar's name servers back to its own; allow up
to 48 hours either way. The registrar's copy of the zone as it was is
saved outside the repository (`private/dns/`).

## Expected monthly cost

From the approved plan (us-east-1, list prices), AWS only:

| Users | AWS per month |
| --- | --- |
| 10 | about $5 |
| 100 | $12–15 |
| 1000 | $50–70 |

Plus Supabase Pro at $25. These are covered by the AWS credits.
**Model spend is not**: it is billed by the model provider unless the
proxy's upstream is Bedrock, and it is the first thing that can exhaust
money. That is why the proxy has a per-user daily cap and a global daily
ceiling (the single row of `public.llm_proxy_limits` in Supabase, seeded
at 25 USD a day), and why the `EstimatedMicroUsd` alarm exists. The budget counts cost before credits, so it fires on real
usage rather than staying silent until the credits run out.

## Rollback, per stack

- **site** — `site-push` the previous build's `dist`. The bucket is not
  versioned; the build is the source of truth.
- **updates** — the bucket is versioned. Restore the previous version of
  the channel's manifest (`latest.yml`, `latest-mac.yml`) in the S3
  console or re-run `updates-push` with the previous release's folder,
  then the 60-second cache expires on its own. Installers already
  downloaded by users are not recalled; ship a higher version to move
  them forward.
- **proxy** — `proxy-stack <previous key>`. Every zip ever pushed is
  still in the artifacts bucket under its hash. A failed stack update
  rolls itself back to the last good state.
- **proxy secret** — Secrets Manager keeps the previous version; promote
  it in the console, or fix `.env.proxy` and `bootstrap --update`.
- **observability** — safe to delete and redeploy; it holds no data.
- **foundation** — do not delete casually. The hosted zone and both
  retained buckets survive a stack delete by design; removing the zone
  takes the domain offline until the registrar is re-pointed.
- **Emergency stop for model spend** — set
  `public.llm_proxy_limits.global_daily_microusd` to `0` in Supabase
  (service role). Every call is refused from the next request; no deploy,
  no cold start. Set it back to a positive number to resume.

## Validation level

This folder is authored text. The templates and script are
`UNVERIFIED` against a live account until the first dev-stage deploy;
the drift test gives `UNIT_CONFIRMED` for the pinned shape only.
Read-only facts observed on 2026-09-27: all templates pass
`cloudformation validate-template`, and `cert-status` in external mode
reads a certificate that is `ISSUED` for the three names.

**Dev stage, external DNS, 2026-09-27 — `LIVE_MUTATION_CONFIRMED` for
three stacks.** `foundation`, `site-stack` and `updates-stack` each
created their stack. The `app` and `updates` CNAMEs were added at the
registrar; the zone listing before and after differs by exactly those two
lines, and the mail exchanger still answers. Read back from outside:
both names resolve to their distribution, serve a certificate that
verifies, and answer 403 (the buckets are empty); `app.` carries the
security headers.

**Dev stage, 2026-09-28 — the rest of the plane,
`LIVE_MUTATION_CONFIRMED`.**

| Piece | What was done | Read back |
| --- | --- | --- |
| Site | a fresh public build pushed with `site-push` | `https://app.dispatch-co.com/` 200, deep links serve the app, no console surface, `font-src 'self' data:` after the policy fix |
| Database | both 20260924 proposals applied as ONE migration | 3 tables with RLS, limits row at 25 USD/day global and 5 USD/day per user, the two proxy RPCs service-role only, 12 new policies, no delete policy |
| Proxy | secret, bundle, stack, `api` CNAME | see the matrix below |
| Observability | stack with two alarms | both alarms exist (`INSUFFICIENT_DATA` until traffic); the subscription mail must be confirmed once |

The proxy, called through its distribution as `api.dispatch-co.com`:

| Request | Answer |
| --- | --- |
| no token | 401 `missing bearer token` |
| a token that is not one | 401 `invalid or expired token` |
| another path | 404 |
| GET | 405 |
| the function URL directly, without the origin header | 403 |
| a signed-in user, a body that is not the engine's | 422 |
| a signed-in user, the engine's own request | **200 in 1.9 s**, routed to the cheaper model for a pick-from-options surface, `x-dispatch-remaining: 5` |
| the same user with the quota used up | **402 `quota_exhausted` in 0.5 s** — no model call |

The admitted call was metered: one row in each ledger, 90 input and 13
output tokens, 465 micro-dollars. The test user was disposable
(`dispatch-test+…@example.com`) and was deleted afterwards; its ledger and
mirror rows went with it.

Two things the first deploy found and fixed: the template's default
handler did not name the bundle's export, and a fresh Windows checkout
turned the deploy scripts' line endings into syntax errors.

Still `UNVERIFIED`: `updates-push`, an alarm actually firing, the Bedrock
upstream, the proxy under concurrent load, and Route 53 mode. The registrar
token used here can manage DNS records only; the apex forward is changed by
hand.
