---
kind: reference
reader: user
---

# Check catalogue

This is the reference for every check TrustHeader's assessment engine runs. For how the engine
registers, orders, and scores these checks, see [How assessment works](how-it-works.md).

The registry currently holds **21 registered checks**, verified against the module map in
`src/assessment/index.ts`. Any table shorter than 21 rows below is wrong.

## SPF

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `spf-record` | warn | Exactly one syntactically valid `v=spf1` TXT record. | The assessment domain or resolver context is unavailable (`src/assessment/checks/spf/record.ts`). |
| `spf-lookup-count` | warn | The RFC 7208 ten-term DNS lookup budget across the full include/redirect tree. | The SPF record is not present and valid — this check is not assessable until `spf-record` establishes a valid record (`src/assessment/checks/spf/lookup-count.ts`). |
| `spf-address-space` | warn | Whether the resolved authorization tree contains unjustifiably broad prefixes, dynamic authorization, or likely-stale flattened ranges. | The SPF record is not present and valid (`src/assessment/checks/spf/address-space.ts`). |
| `spf-policy-strength` | critical | Per-mechanism address-query and void-query limits, and whether the `all` qualifier is an intentional policy choice. | The SPF record is not present and valid, or no policy strength could be derived (`src/assessment/checks/spf/secondary-limits.ts`). |

**`spf-record`** publishes exactly one `v=spf1` TXT record with no grammar errors and no legacy
`type=99` record alongside it; every other SPF check depends on this one passing. A missing or
invalid record means every downstream authorization claim in a `Received-SPF` header is
unenforceable — remediate by publishing one record and removing any legacy duplicate.

**`spf-lookup-count`** counts every `include`, `a`, `mx`, `ptr`, `exists`, and reachable `redirect`
term across the whole evaluation tree, not just the top-level record, because RFC 7208 applies one
shared ten-lookup budget to the entire tree. A record that exceeds the budget, or that contains a
recursive include/redirect loop, is a permanent SPF evaluation error at receivers regardless of how
correct the top-level record looks — remediate by reducing lookup-consuming terms across every
included record.

In the domain's SPF activity view, you can copy the reduced-record preview when a valid SPF record
is available. The preview does not publish DNS. No observed mail is not proof that a sender is safe
to remove; review each omitted term with its owner before changing the record.

**`spf-address-space`** resolves the full policy tree to see what address space it actually
authorizes: an unexpectedly broad literal prefix, dynamic authorization via bare `a`/`mx`, or a range
that was flattened once and never refreshed. Address-query and void-query limits and the `all`
qualifier are graded separately by `spf-policy-strength`; this check is about scope creep and staleness in what SPF authorizes. Remediate by narrowing literal prefixes, keeping legitimate dynamic
authorization, and automating refreshes for anything deliberately flattened.

**`spf-policy-strength`** grades the mechanisms that most directly bound DNS-abuse exposure — no
`mx` mechanism may exceed ten address queries, `ptr` is deprecated and avoided, void lookups stay
within two — and records whether the terminal `all` qualifier represents an intentional policy for
unauthorised senders. Remediate by tightening `mx` scope, dropping `ptr`, and publishing an
intentional `all` qualifier rather than an implicit or accidental one.

## DKIM

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `dkim-observed-selector-records` | critical | Every DKIM selector observed in stored aggregate-report evidence has a valid, non-revoked key. | No stored selector observations were loaded for the assessment, or none exist for this domain yet (`src/assessment/checks/dkim/observed.ts`). |
| `dkim-selector-catalogue` | info | A bounded sweep of a static selector-name catalogue, as a fallback discovery path. | **Always skipped whenever report-observed selectors already exist** — see below (`src/assessment/checks/dkim/selector-sweep.ts`). |

**`dkim-observed-selector-records`** is the authoritative DKIM check: selectors seen signing real
mail in aggregate reports are direct evidence of the keys active sending sources rely on, so this
check verifies each one still publishes a valid key. It reports `skipped`, not a clean result, when
there is no observed-selector evidence at all — an empty result here is explicitly documented as "not
a passing key check." Remediate a stale or missing key by publishing and verifying a replacement
selector before signing with it, keeping the previous key live for an overlap window, and only then
retiring the old selector.

**`dkim-selector-catalogue` is skipped whenever report-observed evidence already exists**, because it
exists purely as a fallback: it can discover leads before any aggregate-report observation is
available, but it never outranks the report-observed check
(`src/assessment/checks/dkim/selector-sweep.ts:353`, detail: *"Stored report observations are
authoritative, so the catalogue fallback was not run."*). It only runs, and can only ever return
`info`, when the selector-history input reports zero observed selectors. Treat any hit here as a lead
to verify, never as inventory — the report-observed check is the source of truth.

## DMARC

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `dmarc-policy` | critical | Exactly one valid current or legacy DMARC TXT record. | The assessment domain or resolver context is unavailable (`src/assessment/checks/dmarc/record.ts`). |
| `dmarc-organisational-domain` | warn | Organisational-domain discovery via the current bounded DNS tree walk, cross-checked against the legacy public-suffix method. | The domain/resolver context is unavailable, or a legacy public-suffix index was not supplied for cross-checking (`src/assessment/checks/dmarc/discovery.ts`). |
| `dmarc-external-destination` | warn | Every external `rua`/`ruf` report destination authorizes the policy domain. | The domain/resolver context is unavailable; no applicable DMARC policy exists to check; or the policy has neither `rua` nor `ruf` (`src/assessment/checks/dmarc/external-destinations.ts`). |

**`dmarc-policy`** is the anchor check for the whole category: exactly one valid record whose first
tag is `v=DMARC1` establishes policy and reporting behaviour, and every other DMARC, BIMI, and
bulk-sender check in the registry depends on it. Remediate by publishing exactly one valid record.

**`dmarc-organisational-domain`** performs the current bounded DNS tree-walk discovery method — the
successor to the legacy public-suffix-list lookup — and, where a legacy public-suffix index is
available, reports whether the two methods agree. Divergence is surfaced as `warn` rather than
silently preferring one method. It also reports the domain's `psd` boundary status. Remediate by
publishing `psd=n` at the intended organisational boundary, or correcting an unintended `psd=y`.

**`dmarc-external-destination`** confirms every domain named in `rua` or `ruf` — other than the
domain's own reporting infrastructure — authorizes receiving reports for the policy domain, which
receivers require before they will deliver aggregate or failure reports there at all. Remediate by
publishing the required authorization record at each external destination, or removing a destination
that cannot authorize.

## MX

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `mx-hygiene` | critical | MX targets are directly addressable hostnames, not aliases or address literals; wildcard DNS hygiene. | Never skips on its own context — it has no context-unavailable branch in source. |
| `mx-null` | critical | Correct null-MX and companion DMARC/SPF hardening for a domain that intentionally sends and receives no mail. | Report-volume evidence was not supplied — parked-domain posture cannot be assessed without it (`src/assessment/checks/mx/null.ts`). |

**`mx-hygiene`** is the prerequisite for `mx-null`, `tls-mta-sts`, and `tls-dane`: MX targets must
resolve as directly addressable hostnames per interoperable mail routing, never a CNAME alias or a
bare address literal, and the MX hostname namespace must not sit under a wildcard. Remediate by using
directly addressable MX hosts, providing redundant targets, and removing wildcard DNS from the MX
namespace.

**`mx-null`** only applies to a domain that has declared itself intentionally non-sending: it checks
for exactly a null MX record, a DMARC `p=reject` policy, and an SPF `-all` policy — the minimum
posture that resists spoofing on a domain that legitimately sends and receives nothing. Remediate a
non-sending domain by publishing only a null MX, `p=reject`, and `-all`.

## DNSSEC

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `dnssec-records` | warn | A matching DS/DNSKEY/RRSIG chain exists and, given a supplied clock and expiry window, is currently valid. | No DS, DNSKEY, or RRSIG records exist at all — DNSSEC is not deployed, so the check is omitted from scoring rather than scored as a failure. Also skips if `now` or the expiry-warning window was not supplied (`src/assessment/checks/dnssec/records.ts`). |
| `dnssec-algorithm` | warn | DNSSEC algorithm and NSEC3 hygiene: deprecated algorithms (5, 7), undersized RSA keys, non-zero NSEC3 iteration counts. | No DNSKEY records are available to grade (`src/assessment/checks/dnssec/algorithm.ts`). |
| `dnssec-chain-broken` | critical | A differential between validated (`CD=0`) and unvalidated (`CD=1`) resolution that indicates a broken chain preventing all validating resolution for the domain, not only mail lookups. | The queried name doesn't exist (NXDOMAIN on both), either DNS response status prevents a clean differential, the independent (secondary) resolver's status prevents an AD-bit comparison, or neither resolver reports authenticated data at all — none of these establish that DNSSEC is even deployed (`src/assessment/checks/dnssec/chain-broken.ts`). |

**`dnssec-records`** is the prerequisite for `dnssec-algorithm`, `dnssec-chain-broken`, and
`tls-dane`. An undeployed domain is not penalised for lacking DNSSEC — that state is `skipped`, "not
deployed; omitted from scoring" in the check's own words — but a domain with an incomplete chain (only
some of DS/DNSKEY/RRSIG present) is `warn`, and a complete but expired chain is graded once a clock
and expiry window are supplied. Remediate by publishing matching DS and DNSKEY records and monitoring
signature validity ahead of expiration.

**`dnssec-algorithm`** grades the deployed chain's algorithm hygiene: algorithms 5 and 7 are
deprecated, undersized RSA keys are unsafe, and NSEC3 iteration counts should be 0 as current
guidance requires. Remediate by moving off algorithms 5/7, using adequately sized RSA keys, and
setting NSEC3 iterations to 0.

**`dnssec-chain-broken`** is the most severe DNSSEC check because a broken chain doesn't just affect
mail — it makes every validating resolver fail resolution for the domain outright. It detects this by
comparing a validated and an unvalidated query for the same name and, separately, cross-checking the
AD bit against an independent secondary resolver. Remediate by repairing the DS/DNSKEY/signature
chain and verifying the fix against independent validating resolvers.

## TLS

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `tls-mta-sts` | critical | The MTA-STS TXT discovery record, the fetched HTTPS policy, and the domain's published MX hosts are mutually consistent. | Depends on `mx-hygiene`; force-skipped if that check is skipped or errors. |
| `tls-dane` | critical | DNSSEC-validated TLSA records for every MX host, with sound certificate-association parameters. | Depends on `mx-hygiene` and `dnssec-records`. Also self-skips when the MX DNS response is not assessable, when no ordinary MX host exists for a TLSA lookup, or when a TLSA lookup for an MX host is not assessable — every one of these is explicitly a "live certificate matching cannot be performed from this runtime" limit (`src/assessment/checks/tls/dane.ts`). |
| `tls-reporting` | warn | Exactly one valid `v=TLSRPTv1` TXT record at `_smtp._tls` naming at least one reporting destination. | The assessment domain or resolver context is unavailable (`src/assessment/checks/tlsrpt/record.ts`). |

**`tls-mta-sts`** cross-validates the three things that all have to agree for MTA-STS to actually
protect delivery: the `_mta-sts` discovery TXT record, the policy fetched over HTTPS, and the
domain's real MX hosts. Remediate by publishing one valid discovery record and a matching enforce-mode
HTTPS policy.

**`tls-dane`** checks that every MX host has DNSSEC-validated TLSA records with a sound certificate
association. Its skip conditions are explicit about a structural limit of this runtime: TrustHeader
can inspect published TLSA records over DNS, but it cannot open an SMTP connection and perform live
certificate matching against them from this Worker — see [How assessment
works](how-it-works.md) for the separate, unwired live-probing seam that would close this gap.
Remediate by publishing DNSSEC-validated TLSA records for every MX host, preferably usage 3 /
selector 1 / matching type 1 (DANE-EE SPKI SHA2-256).

**`tls-reporting`** confirms exactly one valid TLSRPT record exists with at least one reporting
destination, which is what directs aggregate transport-security reports back to the domain operator.
Remediate by publishing exactly one valid record at `_smtp._tls`.

## BIMI

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `bimi-record-logo` | warn | A valid default BIMI assertion and a structurally and security-bounded SVG logo. | Depends on `dmarc-policy`; force-skipped if that check is skipped or errors. |
| `bimi-certificate` | warn | The mark certificate referenced by a BIMI assertion. | Depends on `bimi-record-logo`. Also self-skips when no valid BIMI assertion is available, or when the assertion explicitly declines logo publication (`src/assessment/checks/bimi/certificate.ts`). |

**`bimi-record-logo`** validates the assertion and logo against an enforced structural and security
subset. Full Relax NG schema validation, including rendered two-colour verification, is not
performed. Same-document fragment references are accepted; external and relative resource links are
rejected. It names supporting providers directly because the fact is only useful named: Apple Mail,
Fastmail, Gmail, Yahoo and Zoho Mail are documented as supporting BIMI display; Microsoft is
documented as not supporting it. Even a
supporting provider applies its own eligibility and display policy on top, so a valid assertion here
never guarantees a logo is actually shown. Remediate by publishing a valid BIMI assertion only after
DMARC is fully enforced.

Logo assessment and hosted logo upload use the same SVG validation. Both reject inline style and
base URI attributes and external resource references. If a hosted logo uses `focusable` or
`zoomAndPan`, set them to `false` and `disable` respectively, or remove them; otherwise an upload is
rejected. Logo and certificate retrieval requires a public HTTPS destination whose resolved addresses
are public.
Correct the asset or its destination if the assessment reports that it cannot retrieve or validate it.

The destination must use a multi-label public hostname, HTTPS port `443` and no credentials or
control characters. IP literals, internal hostnames and redirects are rejected. If an existing BIMI
record uses one of these destinations, change it to an eligible HTTPS URL or its assessment cannot
retrieve the asset.

**`bimi-certificate`** inspects the mark certificate a BIMI assertion points to for expiry and
mark/domain match. Certificate type is inferred from the certificate's own `markType` claim rather
than issuer-authenticated, and full certificate-chain validation is not performed because this
runtime has no configured receiver trust store. Remediate by publishing a current mark certificate
whose mark and domains match the assertion.

## Hygiene

| Check ID | Severity | What it evaluates | Skip condition |
|---|---|---|---|
| `hygiene-bulk-sender` | warn | A checklist against bulk-sender mandates published by large mailbox providers. | **Never returns `pass`** — see below. |
| `hygiene-blocklist` | warn | Observed sender addresses against a reputation-listing provider. | <span class="status-disabled">Disabled by default</span> — see below. Also skips whenever no observed sender addresses are available yet. |

**`hygiene-bulk-sender` can never return a true pass.** Its status expression is `spf === "fail" ||
dkim === "fail" || dmarc === "fail" ? "fail" : "skipped"` — there is no third branch
(`src/assessment/checks/hygiene/bulk-sender.ts:79`). Most of the mandate checklist it documents is
not assessable from DNS alone at all: from-header alignment, one-click unsubscribe, PTR
forward-confirmation, TLS delivery evidence, and receiver-side spam-complaint rates each require
message headers, observed sending IPs, or postmaster data this check does not have, and every one of
those items is recorded in its `detail` as "not-assessable" rather than passed. The check documents
receiver-published thresholds directly because they're only useful named: Google's bulk-sender
threshold applies above 5,000 messages/day to personal Gmail accounts (receiver-scoped, not a
domain's total volume); Microsoft's applies above 5,000 emails/day to Outlook.com consumer addresses
at hotmail.com, live.com and outlook.com (not Exchange Online business recipients); Yahoo publishes
no numeric daily-volume threshold at all. Remediate every failed checklist item and verify
receiver-only evidence — PTR, TLS delivery, and spam rate — separately.

**`hygiene-blocklist` is <span class="status-disabled">Disabled by default</span>.** It stays off until an operator
sets the `BLOCKLIST_ENABLED` configuration key to `"true"` and supplies a provider key via the
`BLOCKLIST_DQS_KEY` deployment secret. Until then, every domain reports `skipped` for this check with
detail explaining the provider is disabled — deliberately, per `wrangler.jsonc`: *"Blocklist checking
is deliberately disabled until a deployment supplies its own provider key as a deployment secret."*
Once enabled, it distinguishes a real reputation listing from an unavailable result: a public-resolver
sentinel response or a provider outage is reported as `skipped`, never folded into a clean result,
because "unavailable is not a clean result" (`src/assessment/checks/blocklist/assessment.ts:274`). It
also separately skips whenever the domain has no observed sender addresses recorded yet. Remediate a
real listing by investigating and resolving the flagged sender address.

## Outside the registry

Two things in `src/assessment/` deliberately do not appear in the check catalogue above.

**Lookalike-domain monitoring** (`src/assessment/checks/lookalike/`) is a fully implemented feature
that never runs as a registered check. It executes through a separate scheduled cron pipeline
(`runLookalikeCron()`, `src/assessment/checks/lookalike/monitor.ts`), produces its own
`LookalikeFinding` type distinct from the `Finding` contract described above, and is never fed into
`scoreFindings()` — a lookalike domain observed against a monitored domain has no effect on that
domain's assessment score. It is bounded by four configuration keys, with the defaults currently
shipped in `wrangler.jsonc`:

| Configuration key | Default | Purpose |
|---|---|---|
| `LOOKALIKE_ENABLED` | `true` | Enables the cron pipeline. |
| `LOOKALIKE_MAX_DOMAINS` | `6` | Domains monitored per cron invocation. |
| `LOOKALIKE_CT_QUERY_BUDGET` | `16` | Certificate Transparency queries issued per invocation. |
| `LOOKALIKE_COMMUNITY_ENDPOINT` | `https://crt.sh/` | The community CT-search endpoint queried for candidate certificates. |

It is bounded this tightly because CT observation is cron-only and shares one invocation's query
budget across every monitored domain: the budget stays below the query provider's free hourly
allowance when several domains are monitored from the same invocation, rather than scaling
unboundedly with tenant count.

A candidate is skipped for the current sweep when its response is invalid, exceeds 1048576 bytes,
or reaches the page limit. Transient query failures are retried on later runs; after three consecutive
stalls at the same candidate, monitoring advances past it. The `lookalike-monitoring-complete` log
includes `skippedCandidates` with each candidate and reason. A skipped candidate has incomplete
coverage for that sweep.
