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
   names, and approved-header order. Non-approved names are stored only as the fixed `other-header`
   sentinel. Use count-only telemetry for cleanup. Never query, print, or
   export any raw message, header value, subject, correspondent, address local part, body, or
   identifier.

## Derive fixtures

Map a captured route to a reserved synthetic fixture containing only wrapper/direct shape, the two
header-name sequences, selected boundary, and approved-header order. Re-verify that the required
headers survived in this capture; an earlier observation is not substitute evidence. Do not copy a
real domain, address, subject fragment, message identifier, header value, or correspondent into the
fixture, source, test, tracker, documentation, commit text, or report.

The fixture proves header survival and shape only. It does not prove verdict quality, correspondent
mix, impersonation signals, authentication trust, or a provider's forwarding semantics.
If either the structural-header or approved-header cardinality ceiling is exceeded, the Worker omits
the capture instead of persisting a truncated sequence. Treat that outcome as non-assessable; it is
not evidence that a header was absent.

## Expiry and prove cleanup

1. At expiry, the edge and delayed persistence both disable capture from the stored window. No Worker
   configuration or trigger change is required.
2. The five-minute processor maintenance removes expired shape captures; daily audit-aligned retention
   removes activation ledger records in bounded batches. Read back counts only after expiry.
3. Record only the active/inactive transition, count, expiry-cleanup outcome, and any unproven
   boundary. Do not classify a missing capture as a passing fixture proof.
