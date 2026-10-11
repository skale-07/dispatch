import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The AWS control plane (deploy/aws/*) is text the gate can read. The
 * engine runs on the user's own machine, so what AWS hosts is static
 * files, an update feed and the LLM proxy. What is pinned:
 *   - no virtual machine and no inbound rule in any template;
 *   - every bucket is private, the updates bucket is versioned, and only
 *     a CloudFront distribution (Origin Access Control) may read;
 *   - the proxy function can outlast a slow model call, holds no secret
 *     in its environment, and its role may read exactly one secret;
 *   - the public Function URL is paired with the origin-verify header;
 *   - one source of security headers, with nothing framed and no
 *     remote-browser origin left in the CSP;
 *   - the deploy script keeps the stale-key fix, prints no secret, and
 *     the example env file carries names only.
 * UNIT_CONFIRMED (shape only; nothing here has met a live account).
 */

const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const TEMPLATE_NAMES = ["foundation", "site", "updates", "proxy", "observability"] as const;
const templates = Object.fromEntries(TEMPLATE_NAMES.map((n) => [n, read(`deploy/aws/${n}.yaml`)])) as Record<
  (typeof TEMPLATE_NAMES)[number],
  string
>;

type Block = { name: string; type: string; body: string };

/** Top-level entries of the Resources section: a name at two spaces, its Type at four. */
function resourceBlocks(template: string): Block[] {
  const start = template.indexOf("\nResources:\n");
  expect(start).toBeGreaterThan(-1);
  const rest = template.slice(start + "\nResources:\n".length);
  const end = rest.search(/^Outputs:$/m);
  const section = end === -1 ? rest : rest.slice(0, end);
  const blocks: Block[] = [];
  for (const chunk of section.split(/^(?= {2}[A-Za-z0-9]+:$)/m)) {
    const head = /^ {2}([A-Za-z0-9]+):\n(?:.*\n)*? {4}Type: (\S+)$/m.exec(chunk);
    if (head) blocks.push({ name: head[1]!, type: head[2]!, body: chunk });
  }
  return blocks;
}

const allBlocks = TEMPLATE_NAMES.flatMap((n) => resourceBlocks(templates[n]).map((b) => ({ ...b, template: n })));
const blocksOf = (type: string) => allBlocks.filter((b) => b.type === type);

describe("AWS control plane templates (UNIT_CONFIRMED)", () => {
  it("every template takes a Stage of dev or prod and is found by the resource reader", () => {
    for (const n of TEMPLATE_NAMES) {
      expect(templates[n], n).toMatch(/^AWSTemplateFormatVersion: "2010-09-09"$/m);
      expect(templates[n], n).toMatch(/^ {2}Stage:\n {4}Type: String\n {4}AllowedValues: \[dev, prod\]$/m);
      expect(resourceBlocks(templates[n]).length, n).toBeGreaterThan(0);
    }
    for (const n of ["foundation", "site", "updates", "proxy"] as const) {
      expect(templates[n], n).toMatch(/^ {2}DomainName:$/m);
      expect(templates[n], n).toMatch(/^ {2}HostedZoneId:$/m);
    }
  });

  it("has no virtual machine, no network of its own and no inbound rule", () => {
    for (const n of TEMPLATE_NAMES) {
      expect(templates[n], n).not.toContain("AWS::EC2::");
      expect(templates[n], n).not.toContain("SecurityGroupIngress");
      expect(templates[n], n).not.toContain("AWS::SSM::");
      expect(templates[n], n).not.toContain("InstanceProfile");
    }
  });

  it("carries no key-shaped literal and no real account id on any line", () => {
    for (const n of TEMPLATE_NAMES) {
      for (const line of templates[n].split("\n")) {
        expect(line, `${n}: ${line}`).not.toMatch(/sk-ant|eyJ[A-Za-z0-9]/);
        expect(line, `${n}: ${line}`).not.toMatch(/AKIA[0-9A-Z]{16}/);
        expect(line, `${n}: ${line}`).not.toMatch(/(^|[^0-9a-f-])\d{12}([^0-9a-f-]|$)/);
      }
    }
  });

  it("names every named resource with the dispatch- prefix", () => {
    const named = /^\s+(BucketName|FunctionName|RoleName|TopicName|AlarmName|FilterName|BudgetName|PolicyName): (.+)$/gm;
    let count = 0;
    for (const n of TEMPLATE_NAMES) {
      for (const m of templates[n].matchAll(named)) {
        // a reference to a resource (a permission or URL naming its function) is not a name
        if (/^!(GetAtt|Ref) /.test(m[2]!)) continue;
        count += 1;
        expect(m[2]!, `${n}: ${m[0]!.trim()}`).toMatch(/^(!Sub )?"?dispatch-/);
      }
    }
    expect(count).toBeGreaterThan(10);
    expect(templates.proxy).toContain("LogGroupName: !Sub /aws/lambda/dispatch-llm-proxy-${Stage}");
  });

  it("every bucket blocks all four kinds of public access", () => {
    const buckets = blocksOf("AWS::S3::Bucket");
    expect(buckets.map((b) => b.name).sort()).toEqual(["DispatchArtifactsBucket", "DispatchSiteBucket", "DispatchUpdatesBucket"]);
    for (const b of buckets) {
      expect(b.body, b.name).toContain("PublicAccessBlockConfiguration:");
      for (const key of ["BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets"]) {
        expect(b.body, `${b.name}.${key}`).toMatch(new RegExp(`^ {8}${key}: true$`, "m"));
      }
      expect(b.body, b.name).not.toMatch(/AccessControl: Public|WebsiteConfiguration/);
    }
  });

  it("the updates bucket and the artifacts bucket are versioned; the updates bucket is named per account and stage", () => {
    const updates = blocksOf("AWS::S3::Bucket").find((b) => b.name === "DispatchUpdatesBucket")!;
    expect(updates.body).toMatch(/VersioningConfiguration:\n\s+Status: Enabled/);
    expect(updates.body).toContain("BucketName: !Sub dispatch-updates-${AWS::AccountId}-${Stage}");
    const artifacts = blocksOf("AWS::S3::Bucket").find((b) => b.name === "DispatchArtifactsBucket")!;
    expect(artifacts.body).toMatch(/VersioningConfiguration:\n\s+Status: Enabled/);
  });

  it("the site and updates buckets are read only by their own distribution, through Origin Access Control", () => {
    for (const n of ["site", "updates"] as const) {
      const t = templates[n];
      expect(t, n).toContain("Type: AWS::CloudFront::OriginAccessControl");
      expect(t, n).toContain("OriginAccessControlOriginType: s3");
      expect(t, n).toContain("SigningBehavior: always");
      expect(t, n).toMatch(/OriginAccessControlId: !GetAtt \w+\.Id/);
      const policy = resourceBlocks(t).find((b) => b.type === "AWS::S3::BucketPolicy")!;
      const allows = [...policy.body.matchAll(/Effect: Allow/g)];
      expect(allows.length, n).toBe(1);
      expect(policy.body, n).toContain("Service: cloudfront.amazonaws.com");
      expect(policy.body, n).toContain("Action: s3:GetObject");
      expect(policy.body, n).toMatch(/AWS:SourceArn: !Sub arn:aws:cloudfront::\$\{AWS::AccountId\}:distribution\/\$\{\w+\}/);
      expect(policy.body, n).not.toMatch(/s3:(Put|Delete)/);
    }
  });

  it("update manifests are cached for 60 seconds and everything else for a year", () => {
    const t = templates.updates;
    const policies = resourceBlocks(t).filter((b) => b.type === "AWS::CloudFront::CachePolicy");
    const manifest = policies.find((b) => b.name === "DispatchUpdatesManifestCachePolicy")!;
    expect(manifest.body).toMatch(/DefaultTTL: 60$/m);
    expect(manifest.body).toMatch(/MaxTTL: 60$/m);
    const immutable = policies.find((b) => b.name === "DispatchUpdatesImmutableCachePolicy")!;
    expect(immutable.body).toMatch(/DefaultTTL: 31536000$/m);
    expect(t).toMatch(/PathPattern: "\*\.yml"\n(?:.*\n){1,8}?\s+CachePolicyId: !Ref DispatchUpdatesManifestCachePolicy/);
    expect(t).toContain("- !Sub updates.${DomainName}");
  });

  it("the site rewrites extension-less paths to the shell and is served at app.<domain>", () => {
    const t = templates.site;
    expect(t).toContain("Type: AWS::CloudFront::Function");
    expect(t).toContain("request.uri = '/index.html';");
    expect(t).toContain("EventType: viewer-request");
    expect(t).toContain("- !Sub ${Subdomain}.${DomainName}");
    expect(t).toMatch(/^ {2}Subdomain:\n {4}Type: String\n {4}Default: app\n {4}AllowedValues: \[app, beta\]$/m);
    expect(t).toContain("ResponseHeadersPolicyId: !Ref DispatchSiteResponseHeadersPolicy");
  });

  it("a second site (the tester build) comes from the same template without renaming anything in the first", () => {
    const t = templates.site;
    expect(t).toMatch(/^ {2}SiteName:\n {4}Type: String\n {4}Default: site\n {4}AllowedValues: \[site, beta\]$/m);
    expect(t).toMatch(/^ {2}CertificateArn:\n {4}Type: String\n {4}Default: ""$/m);
    // with the defaults, every name is the one the live stack already has
    const named = (name: string): string => name.split("${SiteName}").join("site").split("${Subdomain}").join("app");
    for (const [now, before] of [
      ["dispatch-${SiteName}-${AWS::AccountId}-${Stage}", "dispatch-site-${AWS::AccountId}-${Stage}"],
      ["dispatch-${SiteName}-oac-${Stage}", "dispatch-site-oac-${Stage}"],
      ["dispatch-${SiteName}-rewrite-${Stage}", "dispatch-site-rewrite-${Stage}"],
      ["dispatch-${SiteName}-headers-${Stage}", "dispatch-site-headers-${Stage}"],
      ["dispatch-${Stage}-${SiteName}-bucket", "dispatch-${Stage}-site-bucket"],
      ["dispatch-${Stage}-${SiteName}-distribution-id", "dispatch-${Stage}-site-distribution-id"],
      ["https://${Subdomain}.${DomainName}", "https://app.${DomainName}"],
    ] as const) {
      expect(t, now).toContain(now);
      expect(named(now)).toBe(before);
    }
    // nothing in the template is still named for one site only
    // (the origin's id is a label inside one distribution, not a name in the account)
    expect(t.split("dispatch-site-bucket").join("")).not.toMatch(/dispatch-site-|!Sub app\./);
    // its own certificate when given one, the foundation's otherwise
    expect(t).toMatch(/AcmCertificateArn: !If\n\s+- OwnCertificate\n\s+- !Ref CertificateArn\n\s+- Fn::ImportValue: !Sub dispatch-\$\{Stage\}-certificate-arn/);

    const script = read("deploy/aws/deploy.sh");
    const beta = script.slice(script.indexOf("cmd_beta_stack() {"), script.indexOf("cmd_site_push() {"));
    expect(beta).toContain('"SiteName=beta" "Subdomain=beta" "CertificateArn=$cert"');
    expect(beta).toContain('"HostedZoneId=external"');
    // it refuses without a certificate of its own, so it can never fall back to the public site's
    expect(beta).toContain('*) die "beta-stack needs DISPATCH_BETA_CERTIFICATE_ARN');
    expect(beta).toContain('STACK_SITE="$STACK_BETA" cmd_site_push "$@"');
    expect(script).toContain('STACK_BETA="dispatch-beta-$STAGE"');
  });

  it("the certificate covers app, api and updates, validated over DNS", () => {
    const cert = blocksOf("AWS::CertificateManager::Certificate");
    expect(cert.length).toBe(1);
    expect(cert[0]!.body).toContain("ValidationMethod: DNS");
    for (const host of ["app", "api", "updates"]) expect(cert[0]!.body).toContain(`!Sub ${host}.\${DomainName}`);
    expect(templates.foundation).toMatch(/^ {2}CreateZone: !And \[!Equals \[!Ref HostedZoneId, ""\], !Not \[!Condition ExternalDns\]\]$/m);
    expect(templates.foundation).toContain("Name: !Sub dispatch-${Stage}-certificate-arn");
  });
});

/**
 * DNS may stay at the registrar (the operator's zone carries live mail).
 * Then nothing in AWS may create a zone or write a record, and the
 * certificate is one that already exists.
 */
describe("external DNS mode (UNIT_CONFIRMED)", () => {
  it("a certificate ARN switches the foundation to external: no zone, no certificate resource, the same exports", () => {
    const t = templates.foundation;
    expect(t).toMatch(/^ {2}ExternalCertificateArn:\n {4}Type: String\n {4}Default: ""$/m);
    expect(t).toContain('AllowedPattern: "^$|^arn:aws:acm:us-east-1:[0-9]{12}:certificate/[0-9a-f-]{36}$"');
    expect(t).toMatch(/^ {2}ExternalDns: !Not \[!Equals \[!Ref ExternalCertificateArn, ""\]\]$/m);
    expect(t).toMatch(/^ {2}WithCertificate: !And \[.*!Not \[!Condition ExternalDns\]\]$/m);
    const blocks = resourceBlocks(t);
    expect(blocks.find((b) => b.type === "AWS::Route53::HostedZone")!.body).toMatch(/^ {4}Condition: CreateZone$/m);
    expect(blocks.find((b) => b.type === "AWS::CertificateManager::Certificate")!.body).toMatch(/^ {4}Condition: WithCertificate$/m);
    expect(t).toContain("Value: !If [ExternalDns, !Ref ExternalCertificateArn, !Ref DispatchCertificate]");
    expect(t).toContain("Value: !If [ExternalDns, external, !If [CreateZone, !Ref DispatchHostedZone, !Ref HostedZoneId]]");
  });

  it("every Route 53 record in every stack is conditional, and each distribution says what to point at", () => {
    const records = blocksOf("AWS::Route53::RecordSet");
    expect(records.length).toBe(6);
    for (const r of records) expect(r.body, `${r.template}.${r.name}`).toMatch(/^ {4}Condition: ManageDns$/m);
    for (const n of ["site", "updates", "proxy"] as const) {
      expect(templates[n], n).toMatch(/^ {2}ManageDns: !Not \[!Equals \[!Ref HostedZoneId, external\]\]$/m);
      expect(templates[n], n).toMatch(/^ {2}DistributionDomainName:\n.*\n {4}Value: !GetAtt \w+Distribution\.DomainName$/m);
    }
  });

  it("the script passes the certificate through and prints targets without changing anything", () => {
    const script = read("deploy/aws/deploy.sh");
    expect(script).toContain('"ExternalCertificateArn=$CERT_ARN"');
    expect(script).toContain('CERT_ARN="${DISPATCH_CERTIFICATE_ARN:-$(deploy_setting ACM_CERTIFICATE_ARN)}"');
    expect(script).toMatch(/^ {2}dns-targets\) cmd_dns_targets ;;$/m);
    const targets = script.slice(script.indexOf("cmd_dns_targets()"), script.indexOf("cmd_site_stack()"));
    expect(targets).not.toMatch(/\b(deploy|create|put|update|delete)-/);
    // the settings file also holds the registrar token: it is never read by name, sourced or printed
    expect(script).not.toMatch(/GODADDY/);
    expect(script).not.toMatch(/(source|^\s*\.)\s+"?\$DEPLOY_ENV_FILE/m);
    const settingsRead = [...script.matchAll(/deploy_setting ([A-Z_]+)/g)].map((m) => m[1]).sort();
    expect(settingsRead).toEqual(["ACM_CERTIFICATE_ARN", "APEX_CERTIFICATE_ARN", "BETA_CERTIFICATE_ARN", "DISPATCH_DOMAIN"]);
  });

  it("the registrar tool can only add: bulk replace is refused and only four names are managed", async () => {
    const source = read("deploy/aws/dns-godaddy.mjs");
    expect(source).toContain('export const MANAGED_NAMES = ["app", "api", "updates", "beta"];');
    expect(source).toMatch(/const bulk = method === "PUT" && /);
    expect(source).toMatch(/if \(bulk\) die\(/);
    // every write in the file is one of: append, or one exact type and name
    const writes = [...source.matchAll(/call\("(PUT|PATCH|DELETE|POST)", `([^`]+)`/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(writes.sort()).toEqual([
      "DELETE /domains/${DOMAIN}/records/${type}/${encodeURIComponent(name)}",
      "PATCH /domains/${DOMAIN}/records",
      "PUT /domains/${DOMAIN}/records/${type}/${encodeURIComponent(name)}",
    ]);
    expect(source).not.toMatch(/console\.(log|error)\([^)]*TOKEN/);
    // a plain script with no declarations: loaded by URL, typed here
    const url = pathToFileURL(path.join(ROOT, "deploy/aws/dns-godaddy.mjs")).href;
    const mod = (await import(/* @vite-ignore */ url)) as { isManagedName: (n: string) => boolean };
    for (const ok of ["app", "api", "updates", "_0123456789abcdef0123456789abcdef.api"]) expect(mod.isManagedName(ok), ok).toBe(true);
    // a certificate for the bare domain and www is proved by these two shapes; the names themselves stay unmanaged
    for (const ok of ["_0123456789abcdef0123456789abcdef", "_0123456789abcdef0123456789abcdef.www"]) expect(mod.isManagedName(ok), ok).toBe(true);
    for (const no of ["_0123456789abcdef0123456789abcdef.mail", "_0123456789abcdef0123456789abcdef.", "_dmarc.www"]) expect(mod.isManagedName(no), no).toBe(false);
    // the transactional mail provider's signing keys are its own; the mailbox provider's are not
    expect(mod.isManagedName("23rx2rvzbpusn65ewupjobmdtlbbpu7e._domainkey")).toBe(true);
    for (const no of [
      "@",
      "www",
      "mail",
      "autodiscover",
      "_dmarc",
      "selector1._domainkey",
      "selector2._domainkey",
      "_domainkey",
      "short._domainkey",
      "23rx2rvzbpusn65ewupjobmdtlbbpu7e._domainkey.evil",
      "_x.app",
      "app.evil",
    ]) {
      expect(mod.isManagedName(no), no).toBe(false);
    }
  });
});

describe("the bare domain (UNIT_CONFIRMED)", () => {
  const t = read("deploy/aws/apex.yaml");
  const blocks = resourceBlocks(t);

  it("is a zone, a redirect and four alias records — no bucket, no compute, nothing that holds data", () => {
    expect(blocks.map((b) => b.type).sort()).toEqual([
      "AWS::CloudFront::Distribution",
      "AWS::CloudFront::Function",
      "AWS::Route53::HostedZone",
      "AWS::Route53::RecordSet",
      "AWS::Route53::RecordSet",
      "AWS::Route53::RecordSet",
      "AWS::Route53::RecordSet",
    ]);
    expect(t).toMatch(/^ {2}Stage:\n {4}Type: String\n {4}AllowedValues: \[dev, prod\]$/m);
  });

  it("the zone outlives the stack: it will hold the domain's mail records", () => {
    const zone = blocks.find((b) => b.type === "AWS::Route53::HostedZone")!;
    expect(zone.body).toMatch(/^ {4}DeletionPolicy: Retain$/m);
    expect(zone.body).toMatch(/^ {4}UpdateReplacePolicy: Retain$/m);
  });

  it("the template writes only the bare name and www, as aliases to its own distribution — never a mail record", () => {
    const records = blocks.filter((b) => b.type === "AWS::Route53::RecordSet");
    const shape = (body: string): string => `${/Name: (.*)$/m.exec(body)?.[1]} ${/Type: (A|AAAA)$/m.exec(body)?.[1]}`;
    expect(records.map((r) => shape(r.body)).sort()).toEqual([
      "!Ref DomainName A",
      "!Ref DomainName AAAA",
      "!Sub www.${DomainName} A",
      "!Sub www.${DomainName} AAAA",
    ]);
    for (const r of records) expect(r.body).toContain("DNSName: !GetAtt DispatchApexDistribution.DomainName");
    expect(t).not.toMatch(/Type: (MX|TXT|SRV|CNAME|NS)$/m);
  });

  it("every request is answered with a permanent move to app, same path and query, https only", () => {
    expect(t).toContain("statusCode: 301,");
    expect(t).toContain("headers: { location: { value: 'https://app.${DomainName}' + request.uri + query } }");
    expect(t).toContain("ViewerProtocolPolicy: redirect-to-https");
    expect(t).toContain("MinimumProtocolVersion: TLSv1.2_2021");
    expect(t).toMatch(/Aliases:\n\s+- !Ref DomainName\n\s+- !Sub www\.\$\{DomainName\}/);
  });

  it("the script creates the stack and never touches the registrar's name servers", () => {
    const script = read("deploy/aws/deploy.sh");
    const apex = script.slice(script.indexOf("cmd_apex_stack() {"), script.indexOf("cmd_beta_push() {"));
    expect(apex).toContain('deploy_stack "$STACK_APEX" apex.yaml');
    expect(apex).toContain('*) die "apex-stack needs DISPATCH_APEX_CERTIFICATE_ARN');
    expect(script).not.toMatch(/nameServers|update-domain-nameservers/);
    expect(read("deploy/aws/dns-godaddy.mjs")).not.toMatch(/nameServers/);
  });
});

describe("LLM proxy stack (UNIT_CONFIRMED)", () => {
  const t = templates.proxy;
  const fn = resourceBlocks(t).find((b) => b.type === "AWS::Lambda::Function")!;

  it("runs Node 22 on arm64 with 512 MB and a timeout that outlasts a slow model call", () => {
    expect(fn.body).toMatch(/^ {6}Runtime: nodejs22\.x$/m);
    expect(fn.body).toMatch(/^ {6}Architectures: \[arm64\]$/m);
    expect(fn.body).toMatch(/^ {6}MemorySize: 512$/m);
    const timeout = Number(/^ {6}Timeout: (\d+)$/m.exec(fn.body)![1]);
    expect(timeout).toBeGreaterThanOrEqual(60);
    expect(timeout).toBe(70);
    expect(fn.body).toContain("S3Key: !Ref CodeS3Key");
    expect(fn.body).toContain("Fn::ImportValue: !Sub dispatch-${Stage}-artifacts-bucket");
  });

  it("has no secret in its environment: only the stage and the secret's name", () => {
    const env = fn.body.slice(fn.body.indexOf("      Environment:\n"));
    const vars = [...env.matchAll(/^ {10}([A-Z0-9_]+): (.+)$/gm)].map((m) => ({ key: m[1]!, value: m[2]! }));
    expect(vars).toEqual([
      { key: "DISPATCH_STAGE", value: "!Ref Stage" },
      { key: "PROXY_SECRET_NAME", value: "dispatch/llm-proxy-env" },
    ]);
    expect(env).not.toMatch(/OriginVerifySecret|API_KEY|SERVICE_ROLE|resolve:secretsmanager/);
  });

  it("the role may read exactly one secret, and nothing else in Secrets Manager", () => {
    const actions = [...t.matchAll(/secretsmanager:(?:\*|[A-Z][A-Za-z]*)/g)].map((m) => m[0]);
    expect(actions).toEqual(["secretsmanager:GetSecretValue"]);
    expect(t).toMatch(/Action: secretsmanager:GetSecretValue\n\s+Resource: !Ref ProxySecretArn$/m);
    expect(t).toContain(':secret:dispatch/llm-proxy-env-[A-Za-z0-9]{6}$"');
    const role = resourceBlocks(t).find((b) => b.type === "AWS::IAM::Role")!;
    expect(role.body).not.toContain("ManagedPolicyArns");
    expect(role.body).not.toMatch(/Resource: "?\*"?$/m);
    expect(role.body).toContain("Service: lambda.amazonaws.com");
  });

  it("the public Function URL comes together with the origin-verify header from a NoEcho parameter", () => {
    const url = resourceBlocks(t).find((b) => b.type === "AWS::Lambda::Url")!;
    expect(url.body).toMatch(/^ {6}AuthType: NONE$/m);
    expect(t).toMatch(/Action: lambda:InvokeFunctionUrl\n\s+Principal: "\*"\n\s+FunctionUrlAuthType: NONE/);
    expect(t).toMatch(/- HeaderName: x-origin-verify\n\s+HeaderValue: !Ref OriginVerifySecret$/m);
    expect(t).toMatch(/^ {2}OriginVerifySecret:\n {4}Type: String\n {4}NoEcho: true$/m);
    // The value is never given a default and never surfaces in an output.
    const param = t.slice(t.indexOf("  OriginVerifySecret:\n"), t.indexOf("\nResources:\n"));
    expect(param).not.toMatch(/^ {4}Default:/m);
    expect(t.slice(t.indexOf("\nOutputs:\n"))).not.toContain("OriginVerifySecret");
  });

  it("the api distribution waits 60 s for the origin, caches nothing and allows every method", () => {
    expect(t).toContain("OriginReadTimeout: 60");
    expect(t).toContain("OriginProtocolPolicy: https-only");
    expect(t).toContain("AllowedMethods: [GET, HEAD, OPTIONS, PUT, PATCH, POST, DELETE]");
    // AWS managed cache policy "CachingDisabled".
    expect(t).toContain("CachePolicyId: 4135ea2d-6df8-44a3-9df3-4b5a84be39ad");
    expect(t).toContain("- !Sub api.${DomainName}");
  });

  it("keeps the proxy log for 30 days", () => {
    const group = resourceBlocks(t).find((b) => b.type === "AWS::Logs::LogGroup")!;
    expect(group.body).toMatch(/^ {6}RetentionInDays: 30$/m);
    expect(fn.body).toContain("LogGroup: !Ref DispatchProxyLogGroup");
  });
});

describe("observability stack (UNIT_CONFIRMED)", () => {
  const t = templates.observability;

  it("derives the four metrics from the proxy log, the spend one from a JSON field", () => {
    const filters = resourceBlocks(t).filter((b) => b.type === "AWS::Logs::MetricFilter");
    const names = filters.map((b) => /MetricName: (\w+)/.exec(b.body)![1]).sort();
    expect(names).toEqual(["EstimatedMicroUsd", "ProxyErrors", "QuotaRefusals", "Upstream529"]);
    for (const f of filters) expect(f.body, f.name).toContain("Fn::ImportValue: !Sub dispatch-${Stage}-proxy-log-group");
    const usd = filters.find((b) => b.body.includes("MetricName: EstimatedMicroUsd"))!;
    expect(usd.body).toContain("MetricValue: $.estimated_micro_usd");
  });

  it("alarms on more than 5 errors in 5 minutes and more than 25 USD in a day, to a topic with an email subscriber", () => {
    const alarms = resourceBlocks(t).filter((b) => b.type === "AWS::CloudWatch::Alarm");
    const errors = alarms.find((b) => b.body.includes("MetricName: ProxyErrors"))!;
    expect(errors.body).toMatch(/Period: 300$/m);
    expect(errors.body).toMatch(/Threshold: 5$/m);
    expect(errors.body).toContain("ComparisonOperator: GreaterThanThreshold");
    const usd = alarms.find((b) => b.body.includes("MetricName: EstimatedMicroUsd"))!;
    expect(usd.body).toMatch(/Period: 86400$/m);
    expect(usd.body).toMatch(/Threshold: 25000000$/m);
    expect(usd.body).toMatch(/Statistic: Sum$/m);
    // sign-in mail: told before the mail service's own review thresholds (5% bounces, 0.1% complaints)
    const bounce = alarms.find((b) => b.body.includes("MetricName: Reputation.BounceRate"))!;
    expect(bounce.body).toMatch(/Namespace: AWS\/SES$/m);
    expect(bounce.body).toMatch(/Threshold: 0\.02$/m);
    const complaint = alarms.find((b) => b.body.includes("MetricName: Reputation.ComplaintRate"))!;
    expect(complaint.body).toMatch(/Threshold: 0\.0005$/m);
    expect(alarms).toHaveLength(4);
    for (const a of alarms) expect(a.body, a.name).toContain("- !Ref DispatchAlertsTopic");
    expect(t).toMatch(/Protocol: email\n\s+Endpoint: !Ref AlarmEmail/);
    expect(t).toMatch(/^ {2}AlarmEmail:$/m);
  });

  it("has a monthly budget whose limit is a parameter", () => {
    const budget = resourceBlocks(t).find((b) => b.type === "AWS::Budgets::Budget")!;
    expect(budget.body).toContain("TimeUnit: MONTHLY");
    expect(budget.body).toContain("Amount: !Ref MonthlyBudgetUsd");
    expect(t).toMatch(/^ {2}MonthlyBudgetUsd:\n {4}Type: Number$/m);
  });
});

describe("site security headers (UNIT_CONFIRMED)", () => {
  const source = JSON.parse(read("deploy/aws/response-headers.json")) as { headers: Record<string, string> };
  const headers = source.headers;
  const csp = headers["Content-Security-Policy"]!;
  const directive = (name: string): string =>
    csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${name} `))!;

  it("carries the five headers and refuses to be framed", () => {
    expect(Object.keys(headers).sort()).toEqual([
      "Content-Security-Policy",
      "Permissions-Policy",
      "Referrer-Policy",
      "X-Content-Type-Options",
      "X-Frame-Options",
    ]);
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("the CSP reaches the proxy and Supabase, frames nothing, and names no remote-browser origin", () => {
    expect(csp).toContain("https://api.");
    expect(directive("connect-src")).toBe(
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://accounts.google.com https://api.{{DOMAIN}}",
    );
    expect(directive("frame-src")).toBe("frame-src 'none'");
    expect(csp).not.toContain("browserbase");
    expect(csp).not.toContain("browser-use");
    expect(csp).toContain("object-src 'none'");
    // the bundle inlines one face as a data: URI; a data: font cannot run code or reach the network
    expect(directive("font-src")).toBe("font-src 'self' data:");
    expect(directive("script-src")).toBe("script-src 'self'");
  });

  it("differs from the previous host's CSP only in connect-src and frame-src", () => {
    const vercel = JSON.parse(read("frontend/vercel.json")) as {
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };
    const before = Object.fromEntries(vercel.headers[0]!.headers.map((h) => [h.key, h.value]));
    const split = (value: string): string[] => value.split(";").map((s) => s.trim());
    const changed = (s: string): boolean => s.startsWith("connect-src ") || s.startsWith("frame-src ");
    expect(split(csp).filter((s) => !changed(s))).toEqual(split(before["Content-Security-Policy"]!).filter((s) => !changed(s)));
    for (const key of ["X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Permissions-Policy"]) {
      expect(headers[key], key).toBe(before[key]);
    }
  });

  it("site.yaml serves exactly these values", () => {
    const t = templates.site;
    const inTemplate = /ContentSecurityPolicy: !Sub "([^"]+)"/.exec(t)![1];
    expect(inTemplate).toBe(csp.replace("{{DOMAIN}}", "${DomainName}"));
    expect(t).toMatch(/FrameOptions:\n\s+FrameOption: DENY\n\s+Override: true/);
    expect(t).toMatch(/ContentTypeOptions:\n\s+Override: true/);
    expect(t).toContain(`ReferrerPolicy: ${headers["Referrer-Policy"]}`);
    expect(t).toMatch(
      new RegExp(`- Header: Permissions-Policy\\n\\s+Value: "${headers["Permissions-Policy"]!.replace(/[()]/g, "\\$&")}"`),
    );
  });
});

describe("deploy script, deployer policy and runbook (UNIT_CONFIRMED)", () => {
  const script = read("deploy/aws/deploy.sh");
  const readme = read("deploy/aws/README.md");

  it("fails fast, drops stale keys when a profile is named, and checks the identity first", () => {
    expect(script).toMatch(/^set -euo pipefail$/m);
    expect(script).not.toMatch(/^\s*set -[a-z]*x/m);
    expect(script).toContain(
      'if [ -n "${AWS_PROFILE:-}" ]; then unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; fi',
    );
    expect(script).toContain("aws sts get-caller-identity");
    // The stale-key fix runs before the first call to aws.
    expect(script.indexOf("unset AWS_ACCESS_KEY_ID")).toBeLessThan(script.search(/^\s*(?:[a-z_]+="\$\()?aws /m));
    expect(script).toContain('REGION="us-east-1"');
  });

  it("names every command", () => {
    for (const cmd of [
      "bootstrap",
      "foundation",
      "cert-status",
      "dns-targets",
      "site-stack",
      "site-push",
      "updates-stack",
      "updates-push",
      "proxy-push",
      "proxy-stack",
      "observability",
      "status",
      "logs",
    ]) {
      expect(script, cmd).toMatch(new RegExp(`^  ${cmd}\\) cmd_`, "m"));
    }
  });

  it("uploads the gitignored env file as the one proxy secret and never reads a secret back", () => {
    expect(script).toContain('SECRET_NAME="dispatch/llm-proxy-env"');
    expect(script).toContain('ENV_FILE="$HERE/.env.proxy"');
    expect(script).not.toContain("get-secret-value");
    expect(script).not.toMatch(/(say|echo|printf)[^\n]*\$\(env_value/);
    expect(script).not.toMatch(/(say|echo)[^\n]*\$\{?(ANTHROPIC_API_KEY|SUPABASE_SERVICE_ROLE_KEY|ORIGIN_VERIFY_SECRET)/);
    const gitignore = read(".gitignore").split("\n");
    expect(gitignore.some((l) => l === ".env*" || l === ".env.*" || l === "deploy/aws/.env.proxy")).toBe(true);
  });

  it("is not destructive by default: deleting from a bucket is opt-in, and no stack or bucket is ever removed", () => {
    expect(script).not.toMatch(/delete-stack|s3 rb|s3 rm|delete-secret|delete-object/);
    const deletes = script.split("\n").filter((l) => l.includes("--delete"));
    expect(deletes).toEqual(['    delete_flag="--delete"']);
    expect(script).toMatch(/if \[ "\$prune" = "--prune" \]; then\n\s+delete_flag="--delete"/);
  });

  it("names the zip by its content and publishes update manifests after the installers", () => {
    expect(script).toContain('key="proxy/$STAGE/$(content_hash "$zip").zip"');
    expect(script).toMatch(/sha256sum|shasum -a 256/);
    const push = script.slice(script.indexOf("cmd_updates_push()"), script.indexOf("content_hash()"));
    expect(push.indexOf('--include "*.blockmap"')).toBeGreaterThan(-1);
    expect(push.indexOf('--include "*.blockmap"')).toBeLessThan(push.indexOf('--include "*.yml"'));
    expect(script).toContain("cloudfront create-invalidation");
  });

  it("the example env file carries the nine names and empty values only", () => {
    const lines = read("deploy/aws/proxy.env.example")
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.startsWith("#"));
    for (const l of lines) expect(l).toMatch(/^[A-Z][A-Z0-9_]*=$/);
    expect(lines.map((l) => l.slice(0, -1))).toEqual([
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "OPENAI_MODEL_CHOOSE",
      "OPENAI_MODEL_WRITE",
      "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
      "ORIGIN_VERIFY_SECRET",
      "PROXY_BLOCKED_CLIENT_VERSIONS",
      "UPSTREAM",
    ]);
  });

  it("the deployer policy is scoped to dispatch- resources, with no virtual machines and no remote shell", () => {
    const policy = JSON.parse(read("deploy/aws/iam-deployer-policy.json")) as {
      Statement: Array<{ Sid: string; Effect: string; Action: string[]; Resource: string | string[] }>;
    };
    const actions = policy.Statement.flatMap((s) => s.Action);
    expect(actions.filter((a) => /^(ec2|ssm|ecr):/.test(a))).toEqual([]);
    expect(actions).not.toContain("secretsmanager:GetSecretValue");
    expect(actions).not.toContain("iam:*");
    const resourcesFor = (prefix: string): string[] =>
      policy.Statement.filter((s) => s.Action.some((a) => a.startsWith(prefix))).flatMap((s) => s.Resource);
    for (const r of resourcesFor("iam:")) expect(r).toBe("arn:aws:iam::*:role/dispatch-*");
    for (const r of resourcesFor("s3:")) expect(r).toMatch(/^arn:aws:s3:::dispatch-\*/);
    for (const r of resourcesFor("lambda:")) expect(r).toBe("arn:aws:lambda:*:*:function:dispatch-*");
    for (const r of resourcesFor("secretsmanager:")) expect(r).toBe("arn:aws:secretsmanager:*:*:secret:dispatch/*");
    for (const r of resourcesFor("cloudformation:*")) expect(r).toBe("arn:aws:cloudformation:*:*:stack/dispatch-*/*");
    for (const service of ["cloudfront", "route53", "acm", "logs", "cloudwatch", "sns", "budgets"]) {
      expect(actions.some((a) => a.startsWith(`${service}:`)), service).toBe(true);
    }
    for (const s of policy.Statement) expect(s.Effect, s.Sid).toBe("Allow");
  });

  it("the runbook names the DNS move, the commands, the cost, rollback, and that the old engine host is gone", () => {
    expect(readme).toMatch(/Route 53/);
    expect(readme).toMatch(/nameservers/i);
    expect(readme).toMatch(/registrar/i);
    for (const cmd of ["bootstrap", "foundation", "cert-status", "site-push", "updates-push", "proxy-push", "proxy-stack", "observability"]) {
      expect(readme, cmd).toContain(cmd);
    }
    expect(readme).toMatch(/old engine host is gone/i);
    expect(readme).toMatch(/## Rollback/);
    expect(readme).toMatch(/## Expected monthly cost/);
    expect(readme).not.toMatch(/sk-ant|eyJ[A-Za-z0-9]/);
  });
});
