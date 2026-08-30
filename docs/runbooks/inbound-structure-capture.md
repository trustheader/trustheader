# Inbound structure capture

This root-only runbook produces sanitized provider-shape fixtures from a brief live inbound window.
It is not an email archive, a diagnostic mode for general use, or authority to change a provider
route. Leave `INBOUND_ANALYSIS_ENABLED=true`; do not issue, revoke, or reconfigure an inbound address.

## Preconditions

- The intended code revision and migrations `0054_inbound_capture.sql` and
  `0055_inbound_capture_shape.sql` have passed their exact-head gate and are deployed to ingest and
  processor.
- A security review covers the ingestion, queue, persistence, retention, and fixture-derivation
  path. Repeat it after any change to that path.
- The tenant is already opted in and its provider route is active. Do not use a setup endpoint as a
  capture prerequisite.
- The operator has approved one window of no more than 60 minutes.

## Enable and verify

1. Set the ingest-only `INBOUND_CAPTURE_MODE` through the approved deployment control to exactly
   `tenant=<tenant-id>;issued=<RFC3339 UTC Z instant>;expires=<RFC3339 UTC Z instant>`. The current
   time must be inside that interval and the issued-to-expiry interval must be no more than 60
   minutes. Do not put it in tracked configuration.
2. Read the deployed value back. Confirm its tenant exactly matches the resolved channel tenant and
   record only the fact that the window is active and its expiry; do not record the tenant value in a
   public tracker, fixture, test, or report.
3. Add the processor's `* * * * *` expiry trigger for this window only and read the deployed set
   back. The handler logs successful passes only when it deletes rows. Never leave this temporary
   trigger in the steady-state configuration.
4. Send only the operator-coordinated traffic authorized for the window. Do not replay existing mail.
   A re-sent-original proof needs a sender mechanism that survives the forwarding hop. Origin SPF
   alone cannot authorize that hop; preflight a surviving mechanism such as DKIM before opening the
   window. A copy rejected before the Worker is loss evidence, not a direct-shape capture.
5. Read back only `captured_at`, `expires_at`, wrapper, selected boundary, outer/embedded header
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

## Disable and prove cleanup

1. Remove `INBOUND_CAPTURE_MODE` from ingest immediately after the bounded read-back; do not replace
   it with an empty or longer-lived value.
2. Remove the temporary processor expiry trigger, restore the tracked steady-state trigger set, and
   read it back. Read the ingest deployment configuration back and confirm the capture variable is
   absent. The ingest path also retains bounded lazy expiry cleanup before any later valid capture
   write; no permanent capture-expiry cron is deployed.
3. After the recorded expiry, read back a count only and use the root-only teardown operation until
   it is zero. A later valid capture write also deletes at most 2,048 expired rows before inserting,
   but do not wait for future traffic to perform this window's teardown.
4. Record only the active/inactive transition, count, expiry-cleanup outcome, and any unproven
   boundary. Do not classify a missing capture as a passing fixture proof.
