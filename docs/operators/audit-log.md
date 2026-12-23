---
kind: reference
reader: operator
---

# Audit log

The authenticated audit log records every non-GET application API response after authorization and
dispatch. Each immutable event contains the tenant-owned actor identity key, HTTP method, matched
route template, decoded path parameters, response status and UTC timestamp. Query strings and request
bodies are not recorded. This keeps credentials and submitted content out of the trail while retaining
the action and target needed for an operator review.

The application exposes audit events through a read-only `GET /api/v1/audit` route. Filters are exact
matches for actor identity key, method, route template and response status. Results are newest first
and bounded to at most 100 events per request. There is no API operation that updates or deletes an
audit event.

`AUDIT_RETENTION_DAYS` controls the retention window and defaults to 365 days. The processor runs the
maintenance path daily. Each invocation deletes at most 500 events older than the effective window;
if more expired events remain, the next daily run continues. Invalid configured values fail without
deleting anything. Audit rows inside the effective window are never maintenance candidates.

The audit trail records the response outcome, not whether a person later judged the action correct.
An event also cannot prove that an external side effect completed after the application returned.
