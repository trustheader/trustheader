---
kind: guide
reader: operator
---

# Inbound structure capture

This runbook produces sanitized provider-shape fixtures from a brief live inbound window.
It is not an email archive, a diagnostic mode for general use, or authority to change a provider
route. Leave `INBOUND_ANALYSIS_ENABLED=true`; do not issue, revoke, or reconfigure an inbound address.

## Preconditions

- The intended code revision and migrations `0054_inbound_capture.sql`,
  `0055_inbound_capture_shape.sql`, and `0074_inbound_capture_window.sql` have passed their
  exact-head gate and are deployed to app, ingest, and processor.
- A security review covers the ingestion, queue, persistence, retention, and fixture-derivation
  path. Repeat it after any change to that path.
- The tenant is already opted in and its provider route is active. Do not use a setup endpoint as a
  capture prerequisite.
- An administrator or operator has approved one window of no more than 60 minutes.

## Enable and verify

1. In the authenticated inbound-setup surface, open one capture window. Select 1, 5, 15, or 60
   minutes. The API accepts an integer duration from 1 to 3,600 seconds. The app resolves the tenant
   and server time; it accepts no tenant, timestamp,
   selector, or message-derived input.
2. Read the returned active state and expiry. A live window cannot be extended or replaced; wait for
   expiry before another opening attempt. Do not record an operational identity in a public tracker,
   fixture, test, or report.
3. Send only the operator-coordinated traffic authorized for the window. Do not replay existing mail.
   A re-sent-original proof needs a sender mechanism that survives the forwarding hop. Origin SPF
   alone cannot authorize that hop; preflight a surviving mechanism such as DKIM before opening the
   window. A copy rejected before the Worker is loss evidence, not a direct-shape capture.
4. Read back only `captured_at`, `expires_at`, wrapper, selected boundary, outer/embedded header
   names, and approved-header order. A run of consecutive non-approved names is stored as one fixed
   `other-header` sentinel. Use count-only telemetry for cleanup. Never query, print, or
   export any raw message, header value, subject, correspondent, address local part, body, or
   identifier.

## Check whether a qualifying copy reached the edge

Open **Ingest diagnostics > Inbound capture edge outcomes** and set the time range to when the
copy was expected. To verify arrival by count without reading log lines, query Loki under the
production ingest service and replace `1h` with that interval:

```logql
sum(count_over_time({service_name="prd-trustheader-ingest"} |= "inbound-capture-edge-outcome" [1h]))
```

The marker is a native Worker log and contains only the event name, outcome and classification. It
is emitted for admitted, assessable copies. `capture-not-requested` means the edge did not observe
an active window; do not open a window just to check this marker. Even `capture-present` describes
only the edge decision, not a successful queue write or stored capture. If the marker is absent,
check `inbound-admission-outcome`, `inbound-extraction-rejection` and ingest log traffic over the
same interval before concluding the provider route was silent.

## Derive fixtures

Map a captured route to a reserved synthetic fixture containing only wrapper/direct shape, the two
header-name sequences, selected boundary, and approved-header order. Re-verify that the required
headers survived in this capture; an earlier observation is not substitute evidence. Do not copy a
real domain, address, subject fragment, message identifier, header value, or correspondent into the
fixture, source, test, tracker, documentation, commit text, or report.

The fixture proves header survival and shape only. It does not prove verdict quality, correspondent
mix, impersonation signals, authentication trust, or a provider's forwarding semantics.
The 96-name structural ceiling counts the collapsed sequence, with one `other-header` sentinel for
each run of consecutive non-approved names. If that ceiling, the 32-entry approved-header ceiling,
or the 4 KiB structure-byte ceiling is exceeded, the Worker omits the capture rather than truncating
it. The corresponding outcomes are `header-name-cardinality-exceeded`,
`approved-header-cardinality-exceeded`, and `capture-structure-bytes-exceeded`. Treat each as
non-assessable; it is not evidence that a header was absent.

## Expiry and prove cleanup

1. At expiry, the edge and delayed persistence both disable capture from the stored window. No Worker
   configuration or trigger change is required.
2. The five-minute processor maintenance can remove expired shape captures; daily audit-aligned retention
   removes activation ledger records in bounded batches. Scheduled maintenance is not proof of an explicit
   disposal, even when its later read returns zero.
3. Record only the active/inactive transition, count, expiry-cleanup outcome, and any unproven
   boundary. Do not classify a missing capture as a passing fixture proof.

## Explicit disposal and count-only proof

The authenticated application also provides `GET` and `POST`
`/api/v1/inbound/capture-disposition`. Both methods require an Access JWT with the tenant's `admin`
or `operator` role. They accept no query string and no body; the tenant and server time come from the
verified request context.

After the capture window has expired, first call `GET`. It returns either `disposition: null` or the
durable count-only record for the latest expired activation: `disposedAt`, `beforeCount`,
`deletedCount`, and `afterCount`. It does not return an activation ID, activation actor, capture row,
structure, or message-derived field.

Call `POST` once to dispose that same latest expired activation. It refuses a currently active window
with `409`, returns `404` when no expired activation exists, and refuses a cohort above the 4,096-row
bound with `409` before deleting any row. Do not bypass the cap with a direct database operation or a
partial deletion. A repeated POST returns the committed record for the same activation, which makes a
network-uncertain request safe to reconcile by reading `GET` again.

The disposal transaction counts, deletes only the capture cohort tied to that tenant and activation
window, records the before/deleted/after counts, and requires `afterCount` to be zero. It leaves the
activation ledger, generic audit events, inbound evidence, and all other tenant data untouched. The
count-only disposition record follows the activation's existing retention through a foreign-key cascade;
it has no separate retention policy. Record `beforeCount == deletedCount` and `afterCount == 0` as the
explicit-disposal proof. A scheduled expiry cleanup that happened first is recorded separately and is
not attributed to this command.
