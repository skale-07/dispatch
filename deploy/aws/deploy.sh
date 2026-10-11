#!/usr/bin/env bash
# Dispatch control plane on AWS - the whole lifecycle in one script.
# Runs from Git Bash on Windows or any POSIX shell; needs aws-cli v2.
# Every command prints what it is about to do, is safe to repeat, and
# deletes nothing unless you pass its opt-in flag. Nothing here reads
# back or prints a secret value (the env file is uploaded, never echoed).
#
#   deploy/aws/deploy.sh bootstrap [--update]      # the dispatch/llm-proxy-env secret, from deploy/aws/.env.proxy
#   deploy/aws/deploy.sh foundation                # hosted zone + certificate + artifacts bucket
#   deploy/aws/deploy.sh cert-status               # nameservers to set at the registrar + certificate validation state
#   deploy/aws/deploy.sh dns-targets               # external DNS: what app., api. and updates. must point at (read-only)
#   deploy/aws/deploy.sh site-stack                # bucket + CloudFront for app.<domain>
#   deploy/aws/deploy.sh site-push <dist-dir> [--prune]          # sync the built SPA + CloudFront invalidation
#   deploy/aws/deploy.sh beta-stack                # a second site at beta.<domain> (the tester build); needs DISPATCH_BETA_CERTIFICATE_ARN
#   deploy/aws/deploy.sh beta-push <dist-dir> [--prune]          # the same sync, into the beta site
#   deploy/aws/deploy.sh apex-stack                # a Route 53 zone for <domain> + https on the bare name, sent to app; needs DISPATCH_APEX_CERTIFICATE_ARN
#   deploy/aws/deploy.sh updates-stack             # versioned bucket + CloudFront for updates.<domain>
#   deploy/aws/deploy.sh updates-push <dir> <channel>            # installers first, manifests last
#   deploy/aws/deploy.sh proxy-push <zip>          # upload the Lambda zip under a content-hash key; prints the key
#   deploy/aws/deploy.sh proxy-stack [s3-key]      # Lambda + Function URL + CloudFront for api.<domain>
#   deploy/aws/deploy.sh observability             # metric filters, alarms, alert topic, budget
#   deploy/aws/deploy.sh status                    # every stack's status and outputs
#   deploy/aws/deploy.sh logs                      # follow the proxy's log
#
# Settings come from the environment (nothing is hardcoded):
#   AWS_PROFILE                  the deployer profile (recommended: dispatch)
#   DISPATCH_STAGE               dev | prod                      (default dev)
#   DISPATCH_DOMAIN              the apex, e.g. example.com      (required by every stack)
#   DISPATCH_HOSTED_ZONE_ID      reuse an existing Route 53 zone (default: the foundation stack's)
#   DISPATCH_CREATE_CERT         true | false, foundation only   (default true)
#   DISPATCH_CERTIFICATE_ARN     EXTERNAL DNS: an ISSUED us-east-1 certificate; no zone, no Route 53 record
#   DISPATCH_ALARM_EMAIL         observability only
#   DISPATCH_MONTHLY_BUDGET_USD  observability only              (default 50)
#   DISPATCH_EXPECT_IDENTITY     refuse unless the caller ARN contains this text
#
# First deploy: bootstrap -> foundation -> cert-status -> site-stack ->
# updates-stack -> proxy-push -> proxy-stack -> observability -> site-push.
# The full runbook, including the one manual step, is deploy/aws/README.md.
set -euo pipefail

# A named profile beats stray AWS_ACCESS_KEY_ID/SECRET in the shell (the
# operator box had stale ones shadowing a working ~/.aws/credentials on
# 2026-09-14): `AWS_PROFILE=dispatch deploy/aws/deploy.sh ...`.
if [ -n "${AWS_PROFILE:-}" ]; then unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; fi

# A CloudFront certificate must live in us-east-1, so the whole plane does.
REGION="us-east-1"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"

STAGE="${DISPATCH_STAGE:-dev}"
DOMAIN="${DISPATCH_DOMAIN:-}"
SECRET_NAME="dispatch/llm-proxy-env"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$ROOT/deploy/aws"
ENV_FILE="$HERE/.env.proxy"
DEPLOY_ENV_FILE="$HERE/.env.deploy"

# One NAME= line of the gitignored deploy settings file; empty when absent.
# Only the two names below are read from it, neither is a secret, and the
# environment wins.
deploy_setting() {
  [ -f "$DEPLOY_ENV_FILE" ] || return 0
  { grep -E "^$1=" "$DEPLOY_ENV_FILE" || true; } | tail -n 1 | cut -d= -f2- | tr -d '\r'
}
[ -n "$DOMAIN" ] || DOMAIN="$(deploy_setting DISPATCH_DOMAIN)"
CERT_ARN="${DISPATCH_CERTIFICATE_ARN:-$(deploy_setting ACM_CERTIFICATE_ARN)}"

STACK_FOUNDATION="dispatch-foundation-$STAGE"
STACK_SITE="dispatch-site-$STAGE"
STACK_BETA="dispatch-beta-$STAGE"
STACK_APEX="dispatch-apex-$STAGE"
STACK_UPDATES="dispatch-updates-$STAGE"
STACK_PROXY="dispatch-proxy-$STAGE"
STACK_OBSERVABILITY="dispatch-observability-$STAGE"
PROXY_LOG_GROUP="/aws/lambda/dispatch-llm-proxy-$STAGE"

say() { printf '%s\n' "$*" >&2; }
die() { say "deploy.sh: $*"; exit 1; }

case "$STAGE" in dev|prod) ;; *) die "DISPATCH_STAGE must be dev or prod (got '$STAGE')" ;; esac

# aws.exe on Windows wants C:/... in file:// arguments; Git Bash hands it /c/...
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

# Arguments that START with a slash but are not files (log group names,
# invalidation paths) must not be rewritten by Git Bash.
aws_raw() { MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' aws "$@"; }

need_domain() { [ -n "$DOMAIN" ] || die "set DISPATCH_DOMAIN to the apex domain (e.g. DISPATCH_DOMAIN=example.com)"; }

# Who am I? Printed before anything changes; a wrong identity stops here.
require_identity() {
  local arn
  arn="$(aws sts get-caller-identity --query Arn --output text)" \
    || die "no usable AWS identity - run 'aws configure --profile dispatch' and call this script with AWS_PROFILE=dispatch"
  say "identity: $arn"
  say "region:   $REGION   stage: $STAGE   domain: ${DOMAIN:-<unset>}"
  if [ -n "${DISPATCH_EXPECT_IDENTITY:-}" ]; then
    case "$arn" in
      *"$DISPATCH_EXPECT_IDENTITY"*) ;;
      *) die "caller is not '$DISPATCH_EXPECT_IDENTITY' - wrong profile?" ;;
    esac
  fi
}

stack_exists() { aws cloudformation describe-stacks --stack-name "$1" >/dev/null 2>&1; }

stack_output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}

required_output() {
  local value
  value="$(stack_output "$1" "$2" 2>/dev/null || true)"
  [ -n "$value" ] && [ "$value" != "None" ] || die "stack $1 has no output $2 - run its stack command first"
  printf '%s' "$value"
}

zone_id() {
  if [ -n "${DISPATCH_HOSTED_ZONE_ID:-}" ]; then printf '%s' "$DISPATCH_HOSTED_ZONE_ID"; else required_output "$STACK_FOUNDATION" HostedZoneId; fi
}

# The value of one NAME= line of the env file. Used only to CHECK shapes
# and to hand ORIGIN_VERIFY_SECRET to the stack; never printed.
env_value() {
  { grep -E "^$1=" "$ENV_FILE" || true; } | tail -n 1 | cut -d= -f2- | tr -d '\r'
}

check_env_file() {
  [ -f "$ENV_FILE" ] || die "missing deploy/aws/.env.proxy - copy deploy/aws/proxy.env.example and fill it (it is gitignored)"
  local upstream; upstream="$(env_value UPSTREAM)"
  case "$upstream" in
    openai) [ -n "$(env_value OPENAI_API_KEY)" ] || die ".env.proxy needs OPENAI_API_KEY when UPSTREAM=openai" ;;
    anthropic) [ -n "$(env_value ANTHROPIC_API_KEY)" ] || die ".env.proxy needs ANTHROPIC_API_KEY when UPSTREAM=anthropic" ;;
    *) die ".env.proxy needs UPSTREAM=openai or UPSTREAM=anthropic (the function accepts exactly these)" ;;
  esac
  case "$(env_value SUPABASE_URL)" in https://*) ;; *) die ".env.proxy needs SUPABASE_URL=https://..." ;; esac
  [ -n "$(env_value SUPABASE_SERVICE_ROLE_KEY)" ] || die ".env.proxy needs SUPABASE_SERVICE_ROLE_KEY"
  env_value ORIGIN_VERIFY_SECRET | grep -Eq '^[A-Za-z0-9_-]{32,}$' \
    || die ".env.proxy needs ORIGIN_VERIFY_SECRET: 32+ characters of letters, digits, _ or - (openssl rand -hex 32)"
}

deploy_stack() {
  # deploy_stack <stack> <template> [extra aws args...] ; parameters the
  # caller does not name keep their previous value on an update.
  local stack="$1" template="$2"; shift 2
  say "deploying stack $stack from deploy/aws/$template (create or update; no resource is deleted unless the template dropped it)"
  aws cloudformation deploy --stack-name "$stack" \
    --template-file "$(native_path "$HERE/$template")" \
    --no-fail-on-empty-changeset "$@"
}

cmd_bootstrap() {
  local update="${1:-}"
  check_env_file
  require_identity
  if aws secretsmanager describe-secret --secret-id "$SECRET_NAME" >/dev/null 2>&1; then
    if [ "$update" != "--update" ]; then
      say "secret $SECRET_NAME already exists - left untouched. To upload a new version from deploy/aws/.env.proxy: bootstrap --update"
      return 0
    fi
    say "uploading deploy/aws/.env.proxy as a NEW VERSION of secret $SECRET_NAME (the previous version stays as AWSPREVIOUS)"
    aws secretsmanager put-secret-value --secret-id "$SECRET_NAME" \
      --secret-string "file://$(native_path "$ENV_FILE")" >/dev/null
    say "updated secret $SECRET_NAME; the function reads it at its next cold start"
  else
    say "creating secret $SECRET_NAME from deploy/aws/.env.proxy"
    aws secretsmanager create-secret --name "$SECRET_NAME" \
      --description "Dispatch LLM proxy env file (deploy/aws)" \
      --secret-string "file://$(native_path "$ENV_FILE")" >/dev/null
    say "created secret $SECRET_NAME"
  fi
}

cmd_foundation() {
  need_domain
  require_identity
  local create_cert="${DISPATCH_CREATE_CERT:-true}"
  case "$create_cert" in true|false) ;; *) die "DISPATCH_CREATE_CERT must be true or false" ;; esac
  if [ -n "$CERT_ARN" ]; then
    say "foundation: EXTERNAL DNS - no hosted zone and no certificate resource; the certificate is the one named in the settings; artifacts bucket"
  else
    say "foundation: hosted zone (${DISPATCH_HOSTED_ZONE_ID:-created here}), certificate for app./api./updates.$DOMAIN (create: $create_cert), artifacts bucket"
  fi
  if [ -z "$CERT_ARN" ] && [ "$create_cert" = "true" ]; then
    say "note: this waits until the certificate is ISSUED, which needs the registrar's nameservers to point at Route 53."
    say "      From a second shell, 'cert-status' shows the nameservers and the validation state."
  fi
  deploy_stack "$STACK_FOUNDATION" foundation.yaml \
    --parameter-overrides "Stage=$STAGE" "DomainName=$DOMAIN" \
      "HostedZoneId=${DISPATCH_HOSTED_ZONE_ID:-}" "CreateCertificate=$create_cert" \
      "ExternalCertificateArn=$CERT_ARN"
  cmd_cert_status
}

cmd_cert_status() {
  require_identity
  local zone cert
  if [ -n "$CERT_ARN" ]; then
    say "external DNS: the zone stays at the registrar; reading the certificate (read-only)"
    aws acm describe-certificate --certificate-arn "$CERT_ARN" \
      --query 'Certificate.{Status: Status, Names: DomainValidationOptions[].{Name: DomainName, Validation: ValidationStatus}}' \
      --output table
    return 0
  fi
  say "reading the hosted zone and certificate of $STACK_FOUNDATION (read-only)"
  zone="${DISPATCH_HOSTED_ZONE_ID:-}"
  if [ -z "$zone" ]; then
    zone="$(aws cloudformation describe-stack-resources --stack-name "$STACK_FOUNDATION" \
      --logical-resource-id DispatchHostedZone --query 'StackResources[0].PhysicalResourceId' --output text 2>/dev/null || true)"
  fi
  if [ -n "$zone" ] && [ "$zone" != "None" ]; then
    say "nameservers of zone $zone - set exactly these at the registrar:"
    aws_raw route53 get-hosted-zone --id "$zone" --query 'DelegationSet.NameServers' --output table
  else
    say "no hosted zone yet - run 'foundation' first"
  fi
  cert="$(aws cloudformation describe-stack-resources --stack-name "$STACK_FOUNDATION" \
    --logical-resource-id DispatchCertificate --query 'StackResources[0].PhysicalResourceId' --output text 2>/dev/null || true)"
  case "$cert" in
    arn:aws:acm:*)
      aws acm describe-certificate --certificate-arn "$cert" \
        --query 'Certificate.{Status: Status, Names: DomainValidationOptions[].{Name: DomainName, Validation: ValidationStatus}}' \
        --output table
      ;;
    *) say "no certificate yet - run 'foundation' with DISPATCH_CREATE_CERT=true once the nameservers are set" ;;
  esac
}

# External DNS: one "<name> <target>" line per deployed distribution, on
# stdout, for the registrar (deploy/aws/dns-godaddy.mjs upsert CNAME ...).
cmd_dns_targets() {
  require_identity
  local pair name stack target
  for pair in "app:$STACK_SITE" "beta:$STACK_BETA" "updates:$STACK_UPDATES" "api:$STACK_PROXY"; do
    name="${pair%%:*}"; stack="${pair#*:}"
    if stack_exists "$stack"; then
      target="$(required_output "$stack" DistributionDomainName)"
      printf '%s %s\n' "$name" "$target"
    else
      say "$name: $stack is not deployed"
    fi
  done
}

cmd_site_stack() {
  need_domain
  require_identity
  deploy_stack "$STACK_SITE" site.yaml \
    --parameter-overrides "Stage=$STAGE" "DomainName=$DOMAIN" "HostedZoneId=$(zone_id)"
}

# The tester build: the full web app, at beta.<domain>, beside the public
# site and never instead of it. Same template, its own bucket,
# distribution and certificate. DNS is at the registrar, so it writes no
# record: add the beta CNAME from dns-targets.
cmd_beta_stack() {
  need_domain
  require_identity
  local cert="${DISPATCH_BETA_CERTIFICATE_ARN:-$(deploy_setting BETA_CERTIFICATE_ARN)}"
  case "$cert" in arn:aws:acm:us-east-1:*:certificate/*) ;; *) die "beta-stack needs DISPATCH_BETA_CERTIFICATE_ARN: an ISSUED us-east-1 certificate for beta.$DOMAIN" ;; esac
  deploy_stack "$STACK_BETA" site.yaml \
    --parameter-overrides "Stage=$STAGE" "DomainName=$DOMAIN" "HostedZoneId=external" \
      "SiteName=beta" "Subdomain=beta" "CertificateArn=$cert"
}

# The bare domain. Creates a hosted zone holding four alias records and
# nothing else; it changes nothing a visitor sees until the registrar is
# pointed at the zone's name servers, which this script never does.
cmd_apex_stack() {
  need_domain
  require_identity
  local cert="${DISPATCH_APEX_CERTIFICATE_ARN:-$(deploy_setting APEX_CERTIFICATE_ARN)}"
  case "$cert" in arn:aws:acm:us-east-1:*:certificate/*) ;; *) die "apex-stack needs DISPATCH_APEX_CERTIFICATE_ARN: an ISSUED us-east-1 certificate for $DOMAIN and www.$DOMAIN" ;; esac
  deploy_stack "$STACK_APEX" apex.yaml \
    --parameter-overrides "Stage=$STAGE" "DomainName=$DOMAIN" "CertificateArn=$cert"
}

cmd_beta_push() {
  STACK_SITE="$STACK_BETA" cmd_site_push "$@"
}

cmd_site_push() {
  local dir="${1:-}" prune="${2:-}"
  [ -n "$dir" ] && [ -d "$dir" ] || die "usage: site-push <dist-dir> [--prune]"
  [ -f "$dir/index.html" ] || die "$dir has no index.html - build the frontend first"
  if find "$dir" -name '.env*' | grep -q .; then die "$dir contains an env file - refusing to publish it"; fi
  require_identity
  local bucket dist
  bucket="$(required_output "$STACK_SITE" SiteBucketName)"
  dist="$(required_output "$STACK_SITE" SiteDistributionId)"
  local delete_flag="--no-progress"
  if [ "$prune" = "--prune" ]; then
    delete_flag="--delete"
    say "site-push: --prune given, objects missing from $dir WILL be removed from the bucket"
  else
    say "site-push: nothing is removed from the bucket (pass --prune to drop files the build no longer has)"
  fi
  say "site-push: hashed assets -> s3://$bucket/assets (immutable)"
  if [ -d "$dir/assets" ]; then
    aws s3 sync "$dir/assets" "s3://$bucket/assets" "$delete_flag" \
      --cache-control "public, max-age=31536000, immutable"
  fi
  say "site-push: everything else -> s3://$bucket (no-cache, so a new release is seen at once)"
  aws s3 sync "$dir" "s3://$bucket" "$delete_flag" \
    --exclude "assets/*" --exclude "staticwebapp.config.json" \
    --cache-control "no-cache"
  say "site-push: invalidating distribution $dist"
  aws_raw cloudfront create-invalidation --distribution-id "$dist" --paths '/*' \
    --query 'Invalidation.[Id, Status]' --output text
}

cmd_updates_stack() {
  need_domain
  require_identity
  deploy_stack "$STACK_UPDATES" updates.yaml \
    --parameter-overrides "Stage=$STAGE" "DomainName=$DOMAIN" "HostedZoneId=$(zone_id)"
}

cmd_updates_push() {
  local dir="${1:-}" channel="${2:-}"
  [ -n "$dir" ] && [ -d "$dir" ] && [ -n "$channel" ] || die "usage: updates-push <dir> <channel>"
  printf '%s' "$channel" | grep -Eq '^[a-z][a-z0-9-]{0,31}$' || die "channel must be lowercase letters, digits or - (e.g. stable, beta)"
  if ! find "$dir" -maxdepth 1 -name '*.yml' | grep -q .; then die "$dir has no update manifest (*.yml)"; fi
  require_identity
  local bucket dist
  bucket="$(required_output "$STACK_UPDATES" UpdatesBucketName)"
  dist="$(required_output "$STACK_UPDATES" UpdatesDistributionId)"
  say "updates-push: installers and blockmaps -> s3://$bucket/$channel (immutable; nothing is removed; the bucket is versioned)"
  aws s3 sync "$dir" "s3://$bucket/$channel" \
    --exclude "*" --include "*.exe" --include "*.dmg" --include "*.zip" --include "*.blockmap" \
    --cache-control "public, max-age=31536000, immutable"
  say "updates-push: manifests last -> s3://$bucket/$channel (60 seconds), so a manifest never names a file that is not there yet"
  aws s3 sync "$dir" "s3://$bucket/$channel" \
    --exclude "*" --include "*.yml" \
    --cache-control "public, max-age=60" --content-type "text/yaml"
  say "updates-push: invalidating /$channel/* on distribution $dist"
  aws_raw cloudfront create-invalidation --distribution-id "$dist" --paths "/$channel/*" \
    --query 'Invalidation.[Id, Status]' --output text
}

content_hash() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "need sha256sum or shasum to name the zip by its content"; fi
}

cmd_proxy_push() {
  local zip="${1:-}"
  [ -n "$zip" ] && [ -f "$zip" ] || die "usage: proxy-push <zip>"
  require_identity
  local bucket key
  bucket="$(required_output "$STACK_FOUNDATION" ArtifactsBucketName)"
  key="proxy/$STAGE/$(content_hash "$zip").zip"
  if aws s3api head-object --bucket "$bucket" --key "$key" >/dev/null 2>&1; then
    say "proxy-push: s3://$bucket/$key already holds these exact bytes - nothing to upload"
  else
    say "proxy-push: uploading $zip -> s3://$bucket/$key"
    aws s3 cp "$zip" "s3://$bucket/$key" >&2
  fi
  say "next: deploy/aws/deploy.sh proxy-stack $key"
  printf '%s\n' "$key"
}

cmd_proxy_stack() {
  local key="${1:-}"
  need_domain
  require_identity
  local params=("Stage=$STAGE" "DomainName=$DOMAIN" "HostedZoneId=$(zone_id)")
  local secret_arn
  secret_arn="$(aws secretsmanager describe-secret --secret-id "$SECRET_NAME" --query ARN --output text 2>/dev/null || true)"
  case "$secret_arn" in arn:aws:secretsmanager:*) ;; *) die "secret $SECRET_NAME not found - run 'bootstrap' first" ;; esac
  params+=("ProxySecretArn=$secret_arn")
  if [ -n "$key" ]; then
    params+=("CodeS3Key=$key")
  elif stack_exists "$STACK_PROXY"; then
    say "proxy-stack: no s3 key given - the function keeps the code it has"
  else
    die "usage: proxy-stack <s3-key> (the key 'proxy-push' printed) - required the first time"
  fi
  if [ -f "$ENV_FILE" ]; then
    check_env_file
    say "proxy-stack: x-origin-verify value taken from deploy/aws/.env.proxy (not shown)"
    params+=("OriginVerifySecret=$(env_value ORIGIN_VERIFY_SECRET)")
  elif stack_exists "$STACK_PROXY"; then
    say "proxy-stack: no deploy/aws/.env.proxy here - the x-origin-verify value stays as deployed"
  else
    die "missing deploy/aws/.env.proxy - the first proxy-stack needs ORIGIN_VERIFY_SECRET from it"
  fi
  deploy_stack "$STACK_PROXY" proxy.yaml --capabilities CAPABILITY_NAMED_IAM \
    --parameter-overrides "${params[@]}"
}

cmd_observability() {
  require_identity
  local params=("Stage=$STAGE" "MonthlyBudgetUsd=${DISPATCH_MONTHLY_BUDGET_USD:-50}")
  if [ -n "${DISPATCH_ALARM_EMAIL:-}" ]; then
    params+=("AlarmEmail=$DISPATCH_ALARM_EMAIL")
  elif ! stack_exists "$STACK_OBSERVABILITY"; then
    die "set DISPATCH_ALARM_EMAIL (the address that receives alarms) the first time"
  fi
  deploy_stack "$STACK_OBSERVABILITY" observability.yaml --parameter-overrides "${params[@]}"
  say "observability: confirm the subscription mail once, or no alarm will reach you"
}

cmd_status() {
  require_identity
  local stack
  for stack in "$STACK_FOUNDATION" "$STACK_SITE" "$STACK_UPDATES" "$STACK_PROXY" "$STACK_OBSERVABILITY"; do
    if stack_exists "$stack"; then
      aws cloudformation describe-stacks --stack-name "$stack" \
        --query 'Stacks[0].{Stack: StackName, Status: StackStatus, Outputs: Outputs[].{Key: OutputKey, Value: OutputValue}}' \
        --output table
    else
      say "$stack: not deployed"
    fi
  done
}

cmd_logs() {
  require_identity
  say "following $PROXY_LOG_GROUP (Ctrl-C to stop; read-only)"
  aws_raw logs tail "$PROXY_LOG_GROUP" --since 1h --follow
}

case "${1:-}" in
  bootstrap) cmd_bootstrap "${2:-}" ;;
  foundation) cmd_foundation ;;
  cert-status) cmd_cert_status ;;
  dns-targets) cmd_dns_targets ;;
  site-stack) cmd_site_stack ;;
  site-push) cmd_site_push "${2:-}" "${3:-}" ;;
  beta-stack) cmd_beta_stack ;;
  apex-stack) cmd_apex_stack ;;
  beta-push) cmd_beta_push "${2:-}" "${3:-}" ;;
  updates-stack) cmd_updates_stack ;;
  updates-push) cmd_updates_push "${2:-}" "${3:-}" ;;
  proxy-push) cmd_proxy_push "${2:-}" ;;
  proxy-stack) cmd_proxy_stack "${2:-}" ;;
  observability) cmd_observability ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  *) sed -n '2,35p' "$0" >&2; exit 2 ;;
esac
