---
kind: guide
reader: user
---

# Enforce or roll back an MTA-STS policy

Use this workflow to move a stored MTA-STS policy between `testing` and
`enforce`, to prepare an enforce policy that preserves a readable incumbent,
or to make the first enforce policy where no readable incumbent exists. It is
not a DNS-change runbook. Each transition stores a new policy revision with
pending discovery; read that revision before the separately approved discovery
change.

For the hosted policy hostname, certificate, and anonymous-reachability
requirements that must be in place before discovery is advertised, read
[Hosted MTA-STS onboarding](../design/hosted-mta-sts-onboarding/README.md).

## Preconditions for every change

- Use an authenticated **operator** or **admin** session. The API rejects a
  policy-changing request from any other role (`src/api/modules/mta-sts-initial.ts`).
- Work on an active monitored domain. A missing domain is refused with `404`;
  an inactive domain is refused with `409` (`src/mta-sts/initial-preparation.ts`,
  `src/api/modules/mta-sts-initial.ts`).
- Review the console's MTA-STS preview and the stored policy body before
  acting. The preview is generated from live MX records without a publication
  side effect, and the console presents the stored policy ID, revision,
  `max_age`, MX patterns, and body (`src/client/domain-management/detail.jsx`).
- Confirm that the complete set of MX hosts intended to receive mail is
  present in the live DNS answer. The service derives the next policy from
  valid MX records in that answer, deduplicated and ordered by preference; it
  refuses an empty, malformed, or non-successful MX answer
  (`src/mta-sts/initial-preparation.ts`).
- For a `max_age` change or a first-time enforce action, enter a safe integer
  from **300** through **31,557,600** seconds, inclusive. Values outside that
  range are refused (`src/mta-sts/initial-preparation.ts`,
  `src/client/domain-management/detail.jsx`).

`pending` discovery is neither DNS nor HTTPS reachability proof. A stored body
may already be publicly available wherever the existing MTA-STS hostname is
routed, so treat it as a real policy rather than a private draft
(`src/client/domain-management/detail.jsx`).

## Promote a published testing policy

On **MTA-STS effectiveness**, use **Review promotion in Records** to reach the promotion control
when the latest served policy is in `testing` mode. The link does not promote the policy.

1. In the stored-policy view, verify that the displayed mode is `testing`, then
   record the displayed policy ID and revision. The transition is guarded by
   both values, so a changed policy is refused as stale rather than silently
   overwritten (`src/mta-sts/initial-preparation.ts`).
2. Confirm that discovery for that exact revision is `published` and that the
   policy is not being removed. Promotion is refused until publication and
   discovery confirmation have completed (`src/mta-sts/initial-preparation.ts`).
3. Recheck the live-MX coverage described above, then choose **Promote to
   enforce** and confirm the action. The service derives an `enforce` body from
   the current MX answer while retaining the current `max_age`; the response
   must have a new policy ID, a higher revision, and pending discovery
   (`src/mta-sts/initial-preparation.ts`, `src/client/domain-management.jsx`).
4. Read the returned policy body and ID before making the separately approved
   DNS discovery change. Promotion stores and serves the new body but does not
   write DNS (`src/client/domain-management.jsx`).
5. After the approved discovery workflow has made the new ID visible, use
   **Confirm published discovery**. Confirmation requires exactly one linked
   `v=STSv1` TXT record carrying the expected ID; otherwise it refuses the
   confirmation (`src/mta-sts/initial-preparation.ts`).

## Roll back an enforce policy to testing

1. Start from a displayed `enforce` policy whose discovery is `published` and
   record its current ID and revision. Rollback has the same active-domain,
   exact-revision, publication, and live-MX gates as promotion, but refuses a
   policy that is not currently `enforce` (`src/mta-sts/initial-preparation.ts`).
2. Choose **Revert to testing** and confirm the action. The service generates a
   new `testing` revision from the current MX answer at the same `max_age`, and
   returns it with pending discovery (`src/mta-sts/initial-preparation.ts`,
   `src/client/domain-management.jsx`).
3. Read the replacement body and ID, perform the separately approved discovery
   change, then confirm that discovery carries that ID. Rollback itself does
   not write DNS (`src/client/domain-management.jsx`,
   `src/mta-sts/initial-preparation.ts`).

## First-time enforce with a readable incumbent

Use this path only when an existing, readable incumbent policy is already in
`enforce` mode and its normalized MX set matches the current MX set. The
service checks all of those conditions rather than accepting a visual
comparison (`src/mta-sts/initial-preparation.ts`).

1. Choose **Prepare testing policy** to store a testing candidate from the
   live MX answer. If a stored candidate already exists, preparation returns it
   instead of replacing it (`src/mta-sts/initial-preparation.ts`).
2. Before discovery is published, verify the candidate's ID, revision, body,
   and chosen bounded `max_age`, then choose **Enforce before first
   publication**. The service requires the candidate to be `testing`, pending,
   never previously published, and unchanged at the supplied ID and revision
   (`src/mta-sts/initial-preparation.ts`).
3. Read back the returned enforce body and new ID before the separately
   approved discovery change. It is a pending enforce revision; it does not
   publish discovery by itself (`src/client/domain-management.jsx`,
   `src/client/domain-management/detail.jsx`).
4. Make discovery visible through the approved workflow and confirm it against
   the returned ID as described in step 5 of promotion
   (`src/mta-sts/initial-preparation.ts`).

Do not use the no-readable-incumbent action for this case: it refuses a
readable incumbent and directs the caller to the incumbent-parity path
(`src/api/modules/mta-sts-initial.ts`).

## First-time enforce without a readable incumbent

Use **Enforce without a readable incumbent** only when there is no readable
incumbent policy and no stored candidate. It creates an enforce policy from
the live MX answer at the chosen bounded `max_age`, with pending discovery
(`src/mta-sts/initial-preparation.ts`, `src/client/domain-management.jsx`).

This is the highest-risk path: an incorrect MX set can cause senders to fail
delivery. The console warns of that consequence and confirms that the action
does not write DNS. Read the returned body and ID before the separately
approved discovery change, then confirm the discovery record against that ID
(`src/client/domain-management/detail.jsx`, `src/mta-sts/initial-preparation.ts`).

## Refusal and recovery guide

| What the console or API reports | Meaning and safe next action |
| --- | --- |
| `MTA-STS policy revision is stale` | Reload the stored policy and restart from its current ID and revision; do not reuse the prior pair (`src/api/modules/mta-sts-initial.ts`). |
| `MTA-STS policy mode does not allow this transition` | The current mode is wrong for the selected action. Reload and choose the matching workflow; promotion needs `testing`, rollback and enforce-`max_age` need `enforce` (`src/mta-sts/initial-preparation.ts`). |
| `MTA-STS policy must be published and discovery-confirmed before transition` | Do not promote or roll back yet. First make the current policy's discovery visible through the approved workflow and confirm the exact current ID (`src/mta-sts/initial-preparation.ts`). |
| `The published MX state is invalid` or temporarily unavailable | Do not bypass the check. Correct the published MX answer or wait for the resolver failure to clear, then retry from a fresh policy state (`src/api/modules/mta-sts-initial.ts`, `src/mta-sts/initial-preparation.ts`). |
| `A readable incumbent MTA-STS policy exists` | Use the incumbent-parity path, not the no-readable-incumbent action (`src/api/modules/mta-sts-initial.ts`). |
| `Incumbent MTA-STS policy is unreadable`, `not enforce`, or its MX set does not match | Do not force the parity path. Restore a readable enforce incumbent or reconcile the live MX set first (`src/api/modules/mta-sts-initial.ts`). |
| `MTA-STS max_age is outside the permitted range` | Supply a safe integer from **300** through **31,557,600** seconds (`src/mta-sts/initial-preparation.ts`, `src/api/modules/mta-sts-initial.ts`). |

Changing an enforce policy's `max_age` is also a new pending revision. It
requires the active, published enforce policy's current ID and revision, and
does not replace the body when the requested value is unchanged
(`src/mta-sts/initial-preparation.ts`, `src/client/domain-management.jsx`).
