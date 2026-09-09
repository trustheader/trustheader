# dmarc-reporties

Email-security reporting and posture platform on Cloudflare Workers: ingests DMARC aggregate and
failure reports and SMTP TLS reports, assesses domain DNS posture, hosts MTA-STS policies. AGPL-3.0,
private today and intended to go public.

## Read before writing code

`backlog doc list --plain` lists these.

- **Email security domain contract** - the frozen seams: storage layout, queue message shape, parser
  contract, check identity, config keys, Worker boundaries. A lane that invents a name this document
  already fixes diverges silently from every other lane.
- **Cloudflare Workers design rules** - how code must behave on this runtime. The contract owns what
  the interfaces are; this owns how they are implemented.
- **Platform feasibility and capability findings** - verified platform limits, structural blockers
  and implementer traps. Read before concluding something is impossible, or re-deriving a limit.
- **Wave operating model** - this project's lane conventions and exclusive resources.

## Rules

### Verify RFC numbers, never recall them

RFC 7489 is obsolete. RFC 9989 (core), RFC 9990 (aggregate reporting) and RFC 9991 (failure
reporting) supersede it. Almost every source predates the change and cites the wrong document
confidently, model training data included, and a well-formed wrong citation is the default failure
mode here. Fetch the RFC.

### Every ingested payload is hostile input

The report ingest address is published in DNS and the channel is unauthenticated. The DOCTYPE/ENTITY
rejection, the decompressed-size ceiling and the container-nesting ceiling in
`src/ingest/decode/hardening.ts` are mandatory on every parsing path, not defence in depth to add
later. A path that bypasses them is a remote denial of service.

### A skipped check is never a pass

`skipped` is excluded from both the numerator and the denominator of the score. Conflating it with
`pass` inflates the grade, and a domain-security tool that overstates a customer's posture is worse
than no tool.

### The public and authenticated Workers never converge

Hosted policy files and the TLS report endpoint must be reachable by anonymous third-party mail
infrastructure; the dashboard must not be reachable at all. They are separate deployables so mixing
them is impossible rather than merely discouraged.

In-code JWT verification in the app Worker (`authenticateAccessRequest` in `src/security/access.ts`)
is mandatory however Access is configured. A Worker is simultaneously reachable at its `workers.dev`
subdomain, preview URLs, routes and custom domains, and a hostname-scoped Access policy enforces
nothing on the others.

### No competitor or vendor names in comparisons; third parties may be named as data

Never name a competing product, a vendor or a tool in a feature comparison, in tasks, docs, code
comments, commit messages or UI copy. Write "common in other tooling" or "a standard capability in
this category". Standing constraint from the project owner.

Any third party this product interoperates with MAY be named where naming it is what makes the
integration or the output usable: mail infrastructure operators and mailbox providers named by a
published standard or by an observed DNS or SMTP value (DKIM selector catalogues, receiver
bulk-sender policy thresholds, BIMI consumer support states, platform-specific ingest modes), and
equally integration targets (chat platforms, webhook destinations, identity providers, DNS
providers). A selector catalogue with anonymised keys cannot tell an operator which platform signs
their mail, and a notification integration that will not name its destination cannot be configured.

The line is purpose, not vocabulary. Naming a third party to attribute observed mail, or to make an
integration usable, is data. Naming any product to say this tool is better than it is a comparison,
and is forbidden.

### The tracker is bound for a public repository

No real monitored domains, account or zone identifiers, custom hostname values, report addresses or
tenant identifiers in `backlog/`, fixtures, tests or docs. Write the shape, not the instance.
Infrastructure identifiers are not credentials, which is exactly why they get waved through. Sweep
before committing.

### Never write a production Worker through the script API

No settings PATCH, no binding edit, no `wrangler deploy` against a production Worker. Every production
binding and code change goes through a release.

A script-API write marks the Worker last-updated-out-of-band, and the next
`wrangler versions upload --strict` refuses it - after the release job has already applied migrations,
so production is left half-advanced with new schema and old code. The release workflow now recognises
that one message and retries without `--strict`, which recovers the release but does not make the
out-of-band write safe: it is still silently discarded by the next deploy.

Staging is not covered by this. Change a staging binding directly whenever it is useful.

### Licence discipline on bundled data

Several IP-to-ASN and geolocation datasets are not redistributable under AGPL-3.0, or require the
self-hoster to supply their own key. Any task introducing a dataset records its licence and confirms
redistribution is permitted; prefer fetch-at-runtime over bundling. `just policy-check` enforces what
it can, and a shipped licence violation is not a bug to fix later.

## Task interface

`just check` is the gate. Run `just` with stdin from `/dev/null`. Recipes marked `[confirm]` mutate
live resources; never bypass one with `--yes` or `JUST_YES=1`.

## Tracker

- Never use the bare form of a field that has an `--append-*` variant (`--notes`, `--plan`,
  `--final-summary`). The bare flag silently replaces the whole section, an open upstream bug that
  destroys another session's writes with no warning. Check `--help` for an append variant before
  using any field-setting flag.
- A second `task edit` REPLACES what the first set, for every flag with set semantics and no
  `--append-` form: `--dep`, `--assignee`, `--label`, `--ref`, `--acceptance-criteria`,
  `--modified-file`. Repeating a flag within one call is additive and correct. Prefer the additive
  forms where they exist: `--add-label`, `--ac`, `--add-ref`.
- Finalize in one call, so an interrupted session cannot leave finished work looking unfinished:
  `backlog task edit MSS-0007 --check-ac 1 --check-ac 2 -s Done`.
- Section boundaries in task markdown are HTML-comment markers: break one and the section is
  silently dropped with exit code 0, and there is no repair command. One lane per task.

## Verification

Every task inherits the gate from `definition_of_done` in `backlog/config.yml`. Beyond it: parser
work is tested against real-world malformed input, not only spec-conformant fixtures - empty
elements, mixed-case enums, duplicate report IDs, trailing bytes after a valid gzip stream, enum
values that have never existed in any RFC. Anything touching the ingest path needs an adversarial
case: a compression bomb, a deeply nested container, an entity-expansion attempt.

`report-inbox/` is the operator's gitignored local corpus of real reports, in any mix of formats and
nesting: import walks it recursively and detects format from content, not from the extension. Prefer
it over the fixture corpus when proving a report or analytics surface, because it is real reporter
output rather than something written to satisfy a parser. Nothing derived from it may be quoted into
`backlog/`, tests, fixtures or docs; read `report-inbox/README.md` for what is in it and what is not
importable.

<!-- BACKLOG.MD GUIDELINES START -->
<!-- backlog.md-instructions-version: 1.50.1 -->
<CRITICAL_INSTRUCTION>

## Code graph

`graft/` is a local, gitignored index of this repo: every symbol, its `file:line` span, and the call
edges between them. Built by tree-sitter - no LLM, no key, no network. Six MCP tools serve it, and
each refreshes the graph before answering, so results include uncommitted edits. `just graft-build`
creates it on a fresh clone.

- `graft_repo_map` - directory clusters, per-directory hub symbols, global hotspots. One call for
  "explain this codebase" or landing in an unfamiliar area. Do not then walk every subsystem it names.
- `graft_file_api` - every signature in one file with spans, about a tenth of the cost of reading it.
  Use before editing or wiring into a file.
- `graft_find_all` - regex over every indexed file, hits grouped by enclosing symbol and ranked by
  coupling. **This is the reliable primitive.** Use it whenever you need every occurrence.
- `graft_find_code` - ranked natural-language retrieval, lexical only. It ranks on name overlap with
  your question, so it lands when the code is named the way you asked and drifts when it is not.
  Weak hits mean switch tool, not re-ask.
- `graft_trace_calls` - precomputed call edges. Correct for module-level functions. **It misses calls
  made through a receiver** (`obj.method(...)`, `Class.method(...)`). A "no indexed callers" result is
  not evidence a symbol is unused - confirm with `graft_find_all` before you rename it, change its
  signature or delete it.
- `graft_check_freshness` - drift report, never auto-refreshes.

Use `Grep` and `Read` freely for anything graft does not index. It covers source files only, so
markdown, YAML, Helm charts, the `justfile` and JSON fixtures are invisible to it.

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
