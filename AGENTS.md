# dmarc-reporties

An email-security reporting and posture platform built on Cloudflare Workers. It receives DMARC
aggregate reports, DMARC failure reports and SMTP TLS reports, assesses domain DNS posture, and hosts
MTA-STS policies.

Licensed AGPL-3.0. Currently private, intended to go public.

## Read these first

Three documents carry everything a session needs. `backlog doc list --plain` shows them.

- **Agent fan-out protocol (canonical)** — the campaign model. Generated from a canonical source and
  identical across every repository that uses it. **Never edit this repo's copy**; an edit is
  discarded by the next render and silently makes this board disagree with every other one.
- **Wave operating model** — this project's own rules, lane conventions and exclusive resources.
- **Email security domain contract** — the frozen seams. Storage layout, queue message shape, parser
  contract, check identity, config keys, Worker boundaries. **Read before writing any code.** A lane
  that invents a name this document already fixes diverges silently from every other lane.
- **Cloudflare Workers design rules** — how code must behave on this runtime. **Read before writing
  any code.** The domain contract owns *what* the interfaces are; this owns *how* they must be
  implemented. Every rule exists because the obvious approach is wrong here in a way that is
  expensive or silent.
- **Platform feasibility and capability findings** — verified platform limits, structural blockers,
  and 27 implementer traps drawn from primary sources. Reading it prevents re-deriving expensive
  facts and re-walking known dead ends.

## Non-negotiable rules

### Verify RFC numbers. Never recall them.

**DMARC was re-standardised in May 2026.** RFC 7489 is **obsolete**, superseded by RFC 9989 (core),
RFC 9990 (aggregate reporting) and RFC 9991 (failure reporting).

Nearly all writing about DMARC — vendor docs, blog posts, forum answers, model training data —
predates this and confidently cites the wrong document. During the assessment session a research pass
guessed plausible-looking RFC numbers for the new documents and produced two belonging to entirely
unrelated protocols. This is a domain where a confident, well-formed, wrong citation is the default
failure mode. Fetch the RFC.

### Every ingested payload is hostile input

The report ingest address is published in DNS. Anyone can mail it anything, and there is no
authentication on the channel.

The DOCTYPE/ENTITY rejection, the decompressed-size ceiling and the nesting-depth ceiling are
**mandatory**, not defence-in-depth to add later. A parsing path that bypasses them is a remote
denial-of-service.

### A skipped check is never a pass

Assessment findings distinguish `pass` from `skipped` deliberately. A check that could not run is
excluded from both numerator and denominator of the score.

Conflating them inflates the grade dishonestly, and a domain-security tool that overstates a
customer's posture is worse than no tool.

### The public and authenticated Workers never converge

Some endpoints must be reachable by anonymous third-party mail infrastructure — hosted policy files
and the TLS report endpoint. The dashboard must not be reachable at all. They are separate deployables
so mixing them is impossible rather than merely discouraged.

**In-code JWT verification in the app Worker is mandatory regardless of how Access is configured.** A
Worker is simultaneously reachable at its `workers.dev` subdomain, preview URLs, routes and custom
domains; a hostname-scoped Access policy enforces nothing on the others.

### No competitor or vendor names in comparisons; third parties may be named as data

**Never** name a competing product, a vendor, or a tool in a feature comparison. Write "common in
other tooling" or "a standard capability in this category". This applies to tasks, docs, code
comments, commit messages and UI copy. Standing constraint from the project owner.

**Any third party this product interoperates with MAY be named** where naming it is what makes the
integration or the output usable. That covers mail infrastructure operators and mailbox providers
named by a published standard, an observed DNS value or an observed SMTP value — DKIM selector
catalogues, receiver bulk-sender policy thresholds, BIMI consumer support states, platform-specific
ingest modes — and equally the targets of an integration: chat platforms, webhook destinations,
identity providers, DNS providers. A selector catalogue whose keys are anonymised cannot tell an
operator which platform signs their mail, and a notification integration that will not name its
destination cannot be configured.

The line is purpose, not vocabulary. Naming a third party to attribute observed mail, or to make an
integration usable, is data. Naming any product to say this tool is better than it is a comparison,
and is forbidden.

### The tracker is bound for a public repository

No real monitored domains, account or zone identifiers, custom hostname values, report addresses or
tenant identifiers in `backlog/`, fixtures, tests or docs. Write the shape, not the instance.

Infrastructure identifiers are not credentials, which is exactly why they get waved through. Sweep
before committing.

### Licence discipline on bundled data

AGPL-3.0. Several IP-to-ASN and geolocation datasets are **not** redistributable under those terms,
or require the self-hoster to supply their own key.

Any task introducing a dataset records its licence and confirms redistribution is permitted. Prefer
fetch-at-runtime over bundling. A shipped licence violation is not a bug to fix later.

## Task interface

The top-level `justfile` is the repository's only task surface. Use `just --list` to discover it and
`just check` as the complete local gate. Run `just` with stdin from `/dev/null`; recipes marked
`[confirm]` are destructive and must never be bypassed with `--yes` or `JUST_YES=1`.

## Tracker rules

**Never use the bare form of any field that has an `--append-*` variant.** The bare flag *silently
replaces* the whole section — an open upstream bug that destroys another session's writes with no
warning. `--notes` → `--append-notes`, `--plan` → `--append-plan`, `--final-summary` →
`--append-final-summary`. Check `--help` for an append variant before using any field-setting flag.

**A second `task edit` REPLACES what the first set**, for every flag with set semantics and no
`--append-` form: `--dep`, `--assignee`, `--label`, `--ref`, `--acceptance-criteria`,
`--modified-file`. Repeating a flag *within one call* is additive and correct; a second invocation
discards the first. Prefer the additive forms where they exist: `--add-label`, `--ac`, `--add-ref`.

**Finalize in one call**, so an interrupted agent cannot leave finished work looking unfinished:

```bash
backlog task edit MSS-0007 --check-ac 1 --check-ac 2 -s Done
```

**Never hand-edit task markdown.** Section boundaries are HTML-comment markers; break one and the
section is silently dropped with exit code 0. There is no repair command.

**Never let two agents edit the same task.**

## Verification

Every task inherits the gate from `definition_of_done`. Beyond it:

**Parser work is tested against real-world malformed input, not just spec-conformant fixtures.** Real
reporters emit empty elements, mixed-case enums, duplicate report IDs, trailing bytes after valid
gzip streams, and enum values that have never existed in any RFC. A parser that only handles valid
input has not been tested.

**Anything touching the ingest path needs an adversarial case** — a compression bomb, a deeply nested
container, an entity-expansion attempt.

**Evidence, not assertion.** Never claim green without having seen the output.

**`report-inbox/` is the operator's local drop folder for real reports**, gitignored and never
committed. It holds whatever the operator has collected — exports from other tooling, saved messages,
files of unknown provenance — in any mix of formats and nesting. Import walks it recursively and
detects format from content, not from the extension.

Prefer it over the fixture corpus when proving a report or analytics surface: it is real reporter
output rather than something written to satisfy a parser. Its contents are real monitored domains and
real reporter addresses, so nothing derived from it may be quoted into `backlog/`, tests, fixtures or
docs. Write the shape, not the instance.

<!-- BACKLOG.MD GUIDELINES START -->
<!-- backlog.md-instructions-version: 1.50.1 -->
<CRITICAL_INSTRUCTION>

## Backlog.md Workflow

This project uses Backlog.md for task and project management.

**For every user request in this project, run `backlog instructions overview` before answering or taking action.**

Use the overview to decide whether to search, read, create, or update Backlog tasks.

Before task lifecycle actions, read the matching detailed guide:
- `backlog instructions task-creation` before creating or splitting tasks
- `backlog instructions task-execution` before planning, changing status or assignee, adding a plan or implementation notes, or implementing task work
- `backlog instructions task-finalization` before checking acceptance criteria, writing final summaries, or moving tasks to terminal statuses

Use `backlog <command> --help` before running unfamiliar commands. Help shows options, fields, and examples.

Do not edit Backlog task, draft, document, decision, or milestone markdown files directly. Use the `backlog` CLI so metadata, relationships, and history stay consistent.

</CRITICAL_INSTRUCTION>
<!-- BACKLOG.MD GUIDELINES END -->
