---
id: doc-0005
title: Cloudflare Workers design rules
type: guide
created_date: '2026-08-17 16:22'
updated_date: '2026-08-22 07:53'
---
# Cloudflare Workers design rules

Standing rules for building on this platform. They are instructions, not suggestions — each one
exists because the obvious approach is wrong here in a way that is expensive or silent.

Read before writing code. The domain contract doc owns *what* the interfaces are; this owns *how*
code must behave on this runtime.

**Verify limits live before relying on a number.** They move — the per-invocation subrequest cap went
from 1,000 to 10,000 in February 2026. Numbers here are correct as of 2026-08-17 and are given so you
know what to check, not so you can skip checking.

**Prefer retrieval over recall for API signatures, config fields and binding shapes.** This platform
changes faster than any model's training data. Fetch the current Workers types and the Wrangler
config schema rather than writing a signature from memory.


## 1. Assert freshness, not liveness. Alert on absence, not presence.

**Liveness and freshness are different claims, and only freshness matters for a data feed.**

A public streaming service used in this space resolves, returns HTTP 200, serves well-formed JSON,
and completes a full WebSocket upgrade — while shipping data hundreds of days stale and delivering
zero frames. Every layer a normal health check inspects reports success. A failure that returns 500
gets noticed in an hour; this one reports green forever.

- **Never health-check the transport.** "The connection opened" says nothing about whether data is
  flowing.
- **Assert on the newest timestamp in data you already fetched.** A feed whose most recent record is
  older than its expected interval is broken regardless of what the HTTP status said.
- **Do not add a probe. Add an assertion to work already scheduled.** A cron job that queries an API
  *is* the liveness check — a separate probe is duplicated spend for a weaker signal.
- **Alert on absence.** Track time-since-last-new-record as a metric derived from ingestion and alert
  when it exceeds the established interval. Costs one counter and no network calls, and catches the
  silent-death case a transport probe structurally cannot.

This product's real failure modes are quiet ones: a reporter that stops sending, a format change
pushing everything into the unknown bucket, a missing authorisation record. None of them throw. They
all look like nothing happening.

## 2. Never hold a connection you are billed for

**Durable Object WebSocket hibernation only applies when the DO is the WebSocket *server*.** An
outbound client connection does not qualify, so it bills for wall-clock duration continuously. A
month of held connection is roughly 2.6 million seconds; at the DO's billed memory that consumes most
of the monthly included duration allowance for a single connection.

A TCP socket opened from a DO also keeps that DO in memory and incurs duration charges for up to 15
minutes per connection.

**Prefer poll-on-cron over a persistent connection.** For anything that is not genuinely real-time,
a scheduled query is cheaper, simpler, restartable, and observable.

## 3. The 6-connection cap is the real concurrency limit

Both plans cap simultaneous connections awaiting response headers at **6**, shared across `fetch`,
KV, Cache, R2, Queues and TCP sockets together.

This binds long before the subrequest count does (50 per invocation on Free, 10,000 default on Paid,
configurable to 10 million).

- **Never `Promise.all` an unbounded list of lookups.** Use a bounded worker pool sized against the
  cap.
- Deduplicate and coalesce identical in-flight requests before issuing them.
- An assessment run doing dozens of DNS lookups is exactly the shape that stalls here.

## 4. Put fallible work in a handler that can retry

Handlers differ in whether a failure is recoverable, and the difference is not obvious:

| Handler | On exception |
|---|---|
| `email()` | **No documented retry, no DLQ.** Surfaces as an Error status in the activity log. The message is gone |
| Queue consumer | Retries with configurable count, then DLQ |
| `scheduled()` | Next tick only |
| `fetch()` | Client sees the error |

**Identify the non-replayable handler and do the minimum in it.** Here that means the email handler
archives to R2 and enqueues a pointer, and nothing else. All parsing, decompression and storage
happens in the Queue consumer.

Corollary: a queue consumer must be idempotent, because delivery is at-least-once and unordered.
Enforce with a database UNIQUE constraint, never with KV — KV has no atomic compare-and-swap.

## 5. Memory is 128 MB on every plan. Stream, never buffer.

Free and Paid are identical here. Buying a bigger plan does not fix an OOM.

- **Enforce size ceilings incrementally while streaming.** Materialising output and then checking its
  size is too late; the isolate is already dead.
- Pipe to storage rather than reading into memory and writing out.
- Compute digests during the stream, not by re-reading.

## 6. Cold start is the caching boundary for immutable data — and only immutable data

Large read-only datasets belong in module scope, loaded once per isolate from R2, not fetched per
request and not bundled into the script.

- Script size caps at 3 MB (Free) / 10 MB (Paid), so sizeable data cannot ship in the bundle.
- A module-scope typed array survives across requests in the same isolate: zero subrequests and zero
  network cost on warm requests.
- Refresh on a cron and **keep the previous version as an N-1 rollback** — a bad upstream refresh
  must never be able to empty the live table.

**The distinction is immutable versus request-scoped, and getting it backwards is a data leak.**
Module scope is shared by every request that isolate serves. Read-only reference data is exactly what
belongs there. **Never put request-scoped mutable state in a module-level variable** — no current
user, no tenant id, no per-request accumulator, no cached response object. It leaks across requests,
goes stale unpredictably, and produces I/O errors when a binding handle outlives the request that
created it.

If a value differs per request, it is a parameter or lives on the request context. It is never a
module-level `let`.

## 7. Static assets are free. Worker invocations are not.

Asset requests consume no Worker invocation and are not billed.

Keep the shell static and reserve Worker execution for the API. For an authenticated single-user
dashboard with no search-engine surface, client-side rendering is the correct default — server-side
rendering adds cost and adapter complexity to buy nothing.

## 8. Know what each store bills for

Cost follows a different axis in each primitive, and the naive query is expensive in a different way
each time:

- **D1 bills rows *scanned*, not returned.** An unindexed scan on a large table bills the whole
  table. Index design is a cost decision, not only a latency one.
- **Analytics Engine samples**, and a bare `COUNT(*)` silently undercounts. Weight by
  `_sample_interval` — counts as `SUM(_sample_interval)`, sums as `SUM(_sample_interval * col)`.
  There is exactly one index field and it becomes the sampling unit; the trigger threshold is
  undocumented.
- **R2 has zero egress** but bills operation classes differently — many small reads are the
  expensive shape.
- **KV** is cheap to read and expensive to write, caps at 1 write/sec/key, and offers no
  compare-and-swap. Never use it for counters or dedupe.

## 9. Every hostname a Worker answers on is an attack surface

A Worker is simultaneously reachable at its `workers.dev` subdomain, its preview URLs, its routes and
its custom domains. **A hostname-scoped Access policy covers exactly one of those.**

- Prefer Worker-level Access policies over hostname-level ones.
- Disable `workers_dev` on anything non-public.
- **Verify the JWT in code regardless.** It is the only control that is routing-independent.
- Worker-level Access policies do not support WebSockets and return 403 on upgrade.
- Bypass policies carrying device-posture rules do not function when a Worker intercepts the request.

## 10. Fail open on enrichment, fail closed on security

An enrichment lookup that fails must not fail the pipeline — a source without ASN data is still a
usable source. An authentication or authorisation check that fails must fail closed, always.

State which one a new dependency is before adding it.

## 11. Config that silently no-ops

Several settings deploy successfully while doing nothing:

- **`observability` has separate `enabled` flags for logs and traces.** Enabling one does not enable
  the other, and a typo ships with the signal off.
- **OTLP export is HTTP/protobuf only.** Binary gRPC OTLP is not supported.
- Destinations are configured in the dashboard and referenced *by name* from the Worker config — a
  name mismatch is not a deploy error.
- `persist` defaults to `true`, so data is stored in the dashboard *and* forwarded, and billed twice
  unless set deliberately.

**Verify telemetry by observing a real span and a real log line at the destination.** A successful
deploy proves nothing here.

## 12. Cron is not a scheduler with guarantees

- Minimum granularity is 1 minute. Caps at 5 triggers per Worker (Free) / 250 (Paid).
- Wall clock caps at 15 minutes for intervals of an hour or more.
- No documented delivery SLA. Do not assume exactly-once, and make scheduled work idempotent and
  safe to skip a tick.

## 13. Streams are single-use

`message.raw` in the email handler, and request and response bodies generally, can be consumed **once**.
A second read returns empty — silently, with no error.

This bites precisely where this product needs it not to: the ingest handler must both archive the raw
bytes and compute a digest over them. Doing those as two reads yields an empty second pass.

**Tee the stream, or compute the digest inline while piping.** Do not buffer the whole body just to
read it twice — that reintroduces the memory problem from rule 5.

## 14. Code-level rules that are cheap to follow and expensive to retrofit

- **Generate the `Env` type with `wrangler types`. Never hand-write the binding interface** — a
  hand-written one drifts from the actual config silently, and the drift surfaces at runtime.
- **Set `compatibility_date` to the current date on a new project**, and update it deliberately
  rather than never.
- **Do not destructure `ctx`.** `const { waitUntil } = ctx` loses the `this` binding and throws
  "Illegal invocation" at runtime. Call `ctx.waitUntil(...)`.
- **The same trap applies to the global `fetch`, and it is far easier to hit.** Storing it
  (`this.fetcher = config.fetch ?? fetch`), destructuring it, or calling it through a parenthesised
  expression (`(options.fetcher ?? fetch)(url)`) all detach it from `globalThis`, and workerd throws
  "Illegal invocation" at runtime. Always fall back to `defaultFetch` from `src/shared/fetcher.ts`.
  **No test can catch this**, because every test injects its own fetcher and a plain function has no
  receiver requirement, so the fault appears only in production. The policy check enforces it
  statically for exactly that reason.
- **Every promise is awaited, returned, voided, or handed to `ctx.waitUntil()`.** A floating promise
  drops its result and swallows its error. Enable the lint rule for this.
- **Use bindings, never the Cloudflare REST API, from inside a Worker** for resources the Worker has
  a binding to. The REST call adds a network hop, auth overhead and a failure mode for nothing.
- **Use service bindings for Worker-to-Worker calls**, not public HTTP. Relevant here: five Workers
  that occasionally need each other.
- **`crypto.randomUUID()` / `crypto.getRandomValues()` for anything that must be unguessable.** Never
  `Math.random()`. This applies directly to the per-domain report tokens, which end up published in
  customer DNS.
- **Compare secrets with `crypto.subtle.timingSafeEqual`**, not `===`. Applies to webhook signature
  verification and service-token checks.
- **No `ctx.passThroughOnException()`.** Use explicit try/catch with a structured error response, or
  failures become invisible.
- **`extends`, not `implements`, on platform base classes** (`DurableObject`, `WorkerEntrypoint`,
  `Workflow`), and use `this.env` / `this.ctx` inside them. `implements` is legacy and loses both.
- **No `any` on `Env` or handler parameters, and no `as unknown as T` double-casts.** Both defeat the
  type safety that makes binding access reliable.

## 15. Blocked at the platform level, not solvable in code

Do not spend time engineering around these:

- **Outbound TCP on port 25.** No plan tier or opt-in lifts it. Submission ports are not a substitute
  — see the feasibility findings doc.
- **Outbound `connect()` to Cloudflare IP ranges**, which rules out DNS-over-TCP to 1.1.1.1.
- **Raw UDP.** DNS is DoH-over-`fetch()` only, which is what makes public-resolver blocklists
  unusable.
- **Inbound TCP connections.**
- **`request.cf` for arbitrary addresses** — it describes only the Worker's own inbound connection
  and cannot be repointed at an IP parsed from a payload.

## 16. Pin the production configuration path

Framework development tooling can generate `.wrangler/deploy/config.json`. Automatic configuration
discovery can then select that generated local application configuration instead of the repository
root `wrangler.jsonc`, so a dry-run may validate the wrong entrypoint and binding set while still
exiting successfully.

- Every production dry-run, deploy and migration command passes `--config wrangler.jsonc` (or an
  explicitly resolved equivalent).
- Generated configuration below `.wrangler/` is local-tooling state, never production authority.
- Verify the dry-run output names four distinct Worker entrypoints and their expected binding sets.
  One successful bundle is not evidence that all four deployables were checked.

## 17. Resolve shared bindings before parallel deployment

Automatic provisioning may rewrite the configuration file when a binding has no live resource identifier. That is a single-owner operation, not something parallel Worker deployments may race. Provision each shared D1, R2, KV or Queue resource once, resolve its identifier once, and make every Worker deployment reuse that same resolution.

When live identifiers must not enter the repository, deploy from an ephemeral untracked configuration assembled by the campaign root. Keep the tracked configuration as the public shape: binding names, resource names, migration paths and policy settings, but no account-specific identifiers. Never let a lane deploy an unresolved shared binding or copy the resolved file back into the repository.
