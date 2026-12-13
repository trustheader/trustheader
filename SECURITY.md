# Security policy

This document describes how to report a security problem in the email-security
reporting service, the boundaries the service relies on, and the work an
operator must do to run it safely. It is an implementation policy, not a
promise that a deployment can prevent every failure or verify every report.

## Reporting a security problem

Please report suspected vulnerabilities privately. Do not open a public issue,
include a proof of concept in a public discussion, or send real report bodies,
recipient addresses, credentials, tenant identifiers, or production hostnames
in an initial report.

For a public repository with private vulnerability reporting enabled, use
GitHub's **Report a vulnerability** flow from the repository's Security tab.
It creates a private report for the maintainers; do not open a public issue or
start a public discussion instead.

This repository is currently private. GitHub makes private vulnerability
reporting available for public repositories, so enabling that setting is
coupled to a future, separately authorised visibility transition. Until then,
this policy does not publish a general public reporting channel. The recorded
publication boundary and the evidence for it are in
[`docs/security/private-vulnerability-reporting.md`](docs/security/private-vulnerability-reporting.md).

Expect an acknowledgement within three working days. If you have not heard
anything within that window, assume the message did not arrive and send it
again rather than treating silence as a decision.

We will tell you whether the report is accepted, what the assessed impact is,
and when a fix is expected. We will agree disclosure timing with you rather than
imposing it, and we will credit you unless you ask us not to.

This policy deliberately publishes neither an email address nor a PGP
fingerprint. If encrypted reporting is needed, open a private vulnerability
report containing no sensitive detail and request an encrypted channel; the
maintainers will arrange one. Do not send sensitive material until that channel
is agreed.

Operators of a deployment must publish their own monitored private-reporting
channel and, if it uses encrypted email, the corresponding public key and
protocol. Do not use the public report-ingest address for security reports: it
is an anonymous data ingestion interface, not a support or disclosure mailbox.

A useful report includes:

- the affected release, commit, Worker, route, or configuration surface;
- a concise description of the security impact and the attacker capabilities
  required;
- reproducible steps or a minimal proof of concept using synthetic domains,
  reserved IP addresses, and fabricated data;
- any relevant logs or response headers with secrets and personal data removed;
  and
- whether the reporter believes the issue is being actively exploited.

Stop testing once the impact is demonstrated. Do not access data belonging to
another tenant, exfiltrate report contents, send mail, attempt credential
theft, persist in an environment, or deliberately degrade availability. Test
only systems and data that you own or are explicitly authorised to assess.

### Response expectations

These are targets for the maintainers, measured from receipt of a private
report:

| Stage                                                | Target                                                |
| ---------------------------------------------------- | ----------------------------------------------------- |
| Acknowledge receipt and provide a tracking reference | 3 business days                                       |
| Complete initial triage and severity assessment      | 7 calendar days                                       |
| Provide a status update while the issue remains open | Every 7 calendar days                                 |
| Critical remediation or a compensating-control plan  | 7 calendar days                                       |
| High remediation or a compensating-control plan      | 14 calendar days                                      |
| Moderate remediation                                 | 30 calendar days                                      |
| Low-risk remediation                                 | Next suitable release, with status updates until then |

Targets can change when a fix requires coordinated infrastructure or a safe
data migration. A delay does not change the obligation to acknowledge the
report and keep the reporter informed. The maintainer and reporter should agree
on a coordinated disclosure date after impact and affected versions are
understood; 90 days is the default target unless a different date is safer for
users.

There is no standing bounty or guarantee of a reward. We will credit reporters
when they ask for credit and when doing so does not reveal sensitive details.

## Security model

### Assets and security goals

The service must protect:

- raw reports and their metadata in the permanent archive;
- parsed reports, source observations, policy state, assessment findings,
  alerts, and tenant labels in derived stores;
- authentication configuration, report tokens, service credentials, and
  signing material;
- the confidentiality and integrity of one tenant's data from every other
  tenant; and
- the availability and accuracy of ingestion, assessment, alerting, and
  hosted-policy responses.

Failure reports can contain message content and recipient addresses. Treat them
as sensitive even when a reporter claims that they have been redacted.

The service also protects the distinction between a result that was actually
checked and one that could not be checked. A skipped assessment is never a
pass, and fabricated or incomplete aggregate reports are not evidence of a
complete mail census.

### Trust boundaries

The following boundaries are intentional:

| Boundary                                                        | Trust assumption                                                                                                                                                                  | Required control                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Anonymous SMTP sender to the `ingest` Worker                    | The sender, envelope values, message headers, attachment names, and report body are hostile input. There is no report-authentication guarantee on this channel.                   | Archive the original and enqueue only a pointer. Sniff bytes rather than trusting filenames or declared types. Reject XML DTD/entity declarations, enforce decompressed-size and nesting ceilings before parsing, and parse in the retryable queue consumer.                                                             |
| Anonymous HTTPS sender to the `public` Worker at `POST /v1/tls` | Any internet client can send requests and can choose malformed or oversized input.                                                                                                | Rate-limit before reading the body, require an honest positive `Content-Length`, allow only the TLS-report media types, enforce the raw-size ceiling before and during streaming, archive immutable bytes, and enqueue the standard pointer message.                                                                     |
| Mail infrastructure fetching hosted policy                      | Fetchers must be anonymous by protocol. The request must not expose dashboard data or become a way to select an arbitrary tenant.                                                 | Serve only the policy path from the separate public Worker, route by the validated `Host` value, return the intended policy without redirects, and never add a dashboard route to this Worker.                                                                                                                           |
| Browser or API client to the `app` Worker                       | A request is untrusted until the Worker has verified the access token. Hostname-level access controls are not sufficient because the Worker can have several reachable hostnames. | Verify the JWT in code for every request and handler, including issuer, audience, signature, algorithm, and time claims. Keep `workers_dev` disabled, require Worker-level access controls, authenticate before asset or storage work, and return no public route from this Worker.                                      |
| Queue and scheduled work to the `processor` Worker              | Queue delivery is at-least-once and unordered. A message may point at attacker-controlled content already stored in the archive.                                                  | Make processing idempotent, use tenant-scoped database uniqueness for deduplication, retry through the queue and dead-letter path, and preserve unknown or malformed payloads for triage rather than dropping them.                                                                                                      |
| Workers to storage and external services                        | Bindings and configured services are operator-controlled, but their responses can be stale, unavailable, malformed, or more privileged than needed.                               | Use least-privilege bindings, bounded I/O, freshness assertions for feeds, fail open only for non-security enrichment, and fail closed for authentication and authorisation. Never let a request-scoped value live in module scope.                                                                                      |
| Authenticated service to the SMTP prober (`smtp_probe`)         | A prober is a high-impact network primitive and must not become an SSRF or mail-sending service.                                                                                  | Run the prober in a route-less singleton Cloudflare Container Worker reachable only via `processor`'s private `SMTP_PROBE` service binding; require signed, replay-protected requests; enforce tenant and target allowlists; resolve and pin a public address; reject private, loopback, link-local, multicast, and unspecified addresses; allow only port 25 and the defined handshake evidence; and apply per-principal, per-target, concurrency, and time limits. |
| Read-only MCP client to the `mcp` Worker                        | Exposed on a dedicated `workers.dev` hostname; any internet client can attempt to connect.                                                                                        | Verify `Authorization: Bearer <token>` in code with timing-safe comparison before routing; fail closed when `MCP_AUTH_TOKEN` is missing or unreadable; restrict to read-only tenant-scoped queries; keep preview URLs and custom routes disabled. |
| Isolated outbound mail relay (`relay` and `relay_control`)      | Outbound relay sending must not expose D1 data or Secrets Store credentials on a public route, and caller input must never choose the sender address.                             | Keep `relay` on its own custom domain with `EMAIL` and a fixed `RELAY_FROM_ADDRESS` and zero D1 or Secrets Store bindings; keep `relay_control` route-less with D1 access, reachable only through `relay`'s private `RELAY_CONTROL` service binding. |

The nine Workers are separate deployables and are security boundaries:

- `ingest` receives email events and handles admission, archival and metadata-only inbound extraction.
- `processor` has queue and scheduled responsibilities and no public HTTP surface.
- `app` serves the authenticated dashboard, `/api/v1` API, `/source` notice and approval workflows only.
- `report_auth_dns` exposes only tenant-fixed RPC capabilities and is the sole holder of report-authorisation and hosted-SPF DNS credentials.
- `public` serves hosted MTA-STS policies, hosted BIMI assets, anonymous TLS-report ingress and signed chat callbacks only.
- `mcp` serves the read-only, bearer-token-protected Streamable HTTP MCP endpoint on its dedicated `workers.dev` hostname.
- `smtp_probe` is a route-less singleton Cloudflare Container Worker reachable only via `processor`'s private `SMTP_PROBE` service binding.
- `relay_control` is a route-less D1-backed relay control plane reachable only via `relay`'s private `RELAY_CONTROL` service binding.
- `relay` serves isolated outbound email relay traffic with no database or Secrets Store access.

The public and authenticated Workers must not converge for convenience. In
particular, a route on one Worker must not be used to bypass the access model
of the other. `public` may call `app`'s `ChatProductEntrypoint` over the private
`CHAT_PRODUCT` service binding only after signature verification for chat
callbacks; it exposes no dashboard route or session authentication surface.

## Required controls

### Hostile ingestion

Every payload is attacker-controlled, including a payload that looks like a
well-formed report from a known reporter. The ingest path must:

1. reject `<!DOCTYPE` and `<!ENTITY` before an XML parser sees the bytes;
2. enforce `MAX_DECOMPRESSED_BYTES` incrementally while streaming;
3. enforce a maximum container-unwrapping depth;
4. use magic bytes for format detection and recursively unwrap containers within
   the limits;
5. avoid buffering an entire message in the 128 MB Worker isolate;
6. preserve parse warnings and unknown payloads for investigation; and
7. treat parser and storage retries as repeatable operations.

The email handler must not parse or perform a large write. It archives the raw
message and sends a pointer to the queue. The HTTPS report endpoint follows the
same pointer pattern and never puts raw bytes in a queue message.

### Authentication, authorisation, and tenant isolation

The application Worker verifies the access JWT in code regardless of how
access is configured at the edge. Verification is fail-closed and checks the
configured issuer and audience, the accepted signing algorithm and key id, the
signature, and required time claims. A missing or invalid token must prevent
asset reads, API dispatch, and repository access.

Tenant identity comes from trusted deployment or authenticated application
context, never from an unvalidated HTTP field. Every table, repository method,
query, and returned row is tenant-scoped. Composite foreign keys include the
tenant, and the deduplication constraint includes the tenant. A single-tenant
deployment uses the configured `default` tenant identifier; this does not make
tenant predicates optional.

Request-scoped state must not be cached in module scope. Module-level caches
may contain only immutable reference material or public key material with an
explicit refresh and rollback policy.

### Secrets and sensitive data

Keep access configuration, service credentials, signing keys, report tokens,
and account-specific identifiers in the deployment secret/configuration
system. Do not commit them to source, fixtures, tests, task records, examples,
logs, or issue reports. Do not log raw report bodies, access tokens, signed
request material, or unredacted failure-report fields.

Generate report tokens and other unguessable values with the Web Crypto random
generators. Compare signatures and service tokens with a timing-safe operation.
Rotate credentials after suspected disclosure and review all logs and archive
access that may have exposed them.

The permanent raw archive is intentionally immutable. Operators must therefore
decide before onboarding a tenant whether their retention, legal, and privacy
requirements allow raw reports to be retained permanently. Derived detail data
has a rolling retention window; that does not make the raw archive transient.

### Supply chain and reference data

Review dependency, Worker action, migration, and configuration changes before
deployment, and keep the lockfile consistent with the declared dependency
graph. Keep production configuration explicit and validate all nine
Worker bundles with the repository's configured dry-run command (`just deploy-dry-run`).

Reference datasets are input to security-relevant enrichment and must be
treated as supply-chain input. Record the licence and redistribution terms for
each dataset, fetch only from an approved source, validate a complete refresh
before promotion, and retain the previous version for rollback. A stale or
unavailable enrichment must not turn into a security pass.

## Operator responsibilities

The software cannot secure an incorrectly configured deployment. An operator
is responsible for:

- putting the reporting domain under the required DNS and mail-routing control;
- configuring the documented environment keys, binding names, limits, tenant
  defaults, and resolver endpoints without placing live values in the
  repository;
- setting `MAX_RAW_REPORT_BYTES` and `MAX_DECOMPRESSED_BYTES` to values that
  fit the deployment's memory and retention budget, and monitoring rejected,
  dead-lettered, unknown, and skipped work;
- deploying the nine Workers as separate environments (or the five core Workers
  when self-hosting without optional SMTP probe, MCP or relay services), disabling
  unintended development and preview surfaces, and confirming that the app Worker is
  protected by both edge access policy and in-code JWT verification;
- granting every Worker only the bindings it needs; keeping private service bindings
  (`REPORT_AUTH_DNS`, `SMTP_PROBE`, `CHAT_PRODUCT`, `RELAY_CONTROL`) isolated;
  protecting storage and log destinations; and rotating isolated DNS and relay
  credentials without widening their reach;
- controlling tenant onboarding, dashboard membership, report-token issuance,
  custom-hostname or certificate validation, and the DNS records used for
  hosted policy and external report authorisation;
- reviewing raw-report retention and access because failure reports may contain
  message content or recipient data;
- configuring rate limits, alert destinations, and telemetry so that they do
  not leak sensitive payloads, and alerting on absence or staleness rather than
  only transport liveness;
- applying security updates and reviewing dependency, action, dataset, and
  migration changes before promotion; and
- preserving synthetic, reserved, or otherwise sanitised data in repository
  fixtures and public issue reports.

Operators must not treat a green transport health check, a successful deploy,
or a `pass` count as proof that reports are arriving, current, authentic, or
complete. Inspect freshness, parser warnings, skipped checks, queue outcomes,
and storage access separately.

## Known limitations

These limitations are part of the security model and must be shown to users or
operators where they affect a conclusion:

- **Report provenance is not cryptographically established.** The ingest
  address is published and accepts unauthenticated mail. HTTPS TLS reports are
  also an anonymous protocol surface. A sender can fabricate a report, so
  ingested data must be treated as an observation requiring context, not as
  proof of identity or a complete census.
- **Aggregate reporting is best effort.** A receiver may omit reports, delay
  them, reject a message before it reaches the Worker, or send a malformed or
  partial report. A missing report is not proof that no mail was sent or
  delivered.
- **Failure reports are sparse and sensitive.** Large mailbox operators may
  limit or disable them, while a report that does arrive can carry full message
  content and recipient addresses. The feature cannot be used as a reliable
  volume measure and requires stricter data minimisation.
- **Public protocol endpoints cannot require dashboard authentication.** Mail
  infrastructure must reach hosted policy and TLS-report paths anonymously.
  Rate limiting, size limits, strict routing, and separate Workers reduce abuse
  but cannot provide user authentication or sender provenance on those paths.
- **Access policy is not the only application control.** Worker routes,
  preview URLs, custom hostnames, and development subdomains can differ. The
  in-code JWT check remains mandatory, and a configuration that exposes an
  unintended hostname is an operator incident.
- **DNS is DoH-only in the Worker runtime.** The platform does not provide the
  raw UDP or TCP path needed for every DNS diagnostic. DNSSEC checks therefore
  provide targeted diagnostic evidence rather than a complete independent
  validation implementation; a broken-chain differential is more useful than
  treating an unavailable query as a pass.
- **SMTP probing runs outside the JavaScript Worker isolate.** A Worker isolate
  cannot open outbound TCP port 25, so live probing runs in the built-in
  `smtp_probe` Cloudflare Container Worker over a private service binding. When
  `smtp_probe` is omitted in a self-hosted deployment without Docker, dependent
  checks are `skipped`, not passed. Passive TLS-report evidence is useful but is
  not equivalent to an active probe.
- **Blocklist results are not a safe default through public DNS resolvers.**
  Some lists return resolver-use sentinels or misleading answers, and those
  sentinels can share the same address range as real listings. The service must
  not turn that ambiguity into a finding or a score.
- **DNS selector discovery is incomplete by design.** Selectors are not
  enumerable from DNS. Stored report selectors are the strongest input; a
  bounded catalogue or wordlist can miss a valid selector. A miss is not a
  failing key check or a passing posture.
- **Analytics may be sampled and detail storage is bounded.** Rollup queries
  must apply their sampling weights, and the detail window has a finite
  database limit. The permanent archive supports replay, but a replay is an
  operational action and does not make an historical dashboard query
  instantaneous.
- **Hosted policy responses are cache-sensitive.** Fetchers do not follow
  redirects, and senders may continue using a last-known-good policy while a
  service is unavailable. Policy body and identifier updates must be ordered;
  a successful HTTP response alone does not prove that a sender has fetched the
  newest policy.
- **Enrichment is advisory.** IP attribution, ASN data, geolocation, and
  third-party feed freshness can be incomplete, stale, or unavailable. Such
  failures must not block ingestion or inflate a security score. Security
  decisions still fail closed when authentication or authorisation cannot be
  established.

If a deployment needs guarantees beyond these limits, the operator must add a
separate control and document it as part of that deployment's threat model.

## Scope and updates

This policy covers the repository, its nine Workers, the documented ingestion
and application interfaces, and the deployment configuration needed to run
them. It does not authorise testing of the infrastructure of mail operators,
DNS providers, identity providers, or other connected services.

Security changes should update this document when they alter a trust boundary,
data-retention rule, authentication requirement, public endpoint, or stated
limitation. The repository contains no live monitored-domain data, tenant
identifiers, report addresses, or account credentials; keep it that way as the
project moves toward public release.
