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
  policy-changing request from any other role. [MTA-STS API role check](../../src/api/modules/mta-sts-initial.ts#L50-L69)
- Work on an active monitored domain. A missing domain is refused with `404`;
  an inactive domain is refused with `409`. [Domain lookup and active-state
  check](../../src/mta-sts/initial-preparation.ts#L797-L806), [API refusal
  mapping](../../src/api/modules/mta-sts-initial.ts#L192-L198)
- Review the console's MTA-STS preview and the stored policy body before
  acting. The preview is generated from live MX records without a publication
  side effect, and the console presents the stored policy ID, revision,
  `max_age`, MX patterns, and body. [Preview and stored-policy
  controls](../../src/client/domain-management/detail.jsx#L159-L200), [stored
  policy display](../../src/client/domain-management/detail.jsx#L437-L481)
- Confirm that the complete set of MX hosts intended to receive mail is
  present in the live DNS answer. The service derives the next policy from
  valid MX records in that answer, deduplicated and ordered by preference; it
  refuses an empty, malformed, or non-successful MX answer. [MX-derived policy
  generation](../../src/mta-sts/initial-preparation.ts#L856-L920)
- For a `max_age` change or a first-time enforce action, enter a safe integer
  from **300** through **31,557,600** seconds, inclusive. Values outside that
  range are refused. [Bound validation](../../src/mta-sts/initial-preparation.ts#L937-L940), [console
  bounds](../../src/client/domain-management/detail.jsx#L300-L306)

`pending` discovery is neither DNS nor HTTPS reachability proof. A stored body
may already be publicly available wherever the existing MTA-STS hostname is
routed, so treat it as a real policy rather than a private draft. [Console
warning](../../src/client/domain-management/detail.jsx#L428-L435), [preparation
warning](../../src/client/domain-management/detail.jsx#L337-L344)

## Promote a published testing policy

1. In the stored-policy view, verify that the displayed mode is `testing`, then
   record the displayed policy ID and revision. The transition is guarded by
   both values, so a changed policy is refused as stale rather than silently
   overwritten. [Transition identity check](../../src/mta-sts/initial-preparation.ts#L648-L675)
2. Confirm that discovery for that exact revision is `published` and that the
   policy is not being removed. Promotion is refused until publication and
   discovery confirmation have completed. [Promotion publication gate](../../src/mta-sts/initial-preparation.ts#L674-L675)
3. Recheck the live-MX coverage described above, then choose **Promote to
   enforce** and confirm the action. The service derives an `enforce` body from
   the current MX answer while retaining the current `max_age`; the response
   must have a new policy ID, a higher revision, and pending discovery.
   [Promotion implementation](../../src/mta-sts/initial-preparation.ts#L447-L458), [console response
   checks](../../src/client/domain-management.jsx#L177-L222)
4. Read the returned policy body and ID before making the separately approved
   DNS discovery change. Promotion stores and serves the new body but does not
   write DNS. [Console transition notice](../../src/client/domain-management.jsx#L817-L823)
5. After the approved discovery workflow has made the new ID visible, use
   **Confirm published discovery**. Confirmation requires exactly one linked
   `v=STSv1` TXT record carrying the expected ID; otherwise it refuses the
   confirmation. [Discovery confirmation](../../src/mta-sts/initial-preparation.ts#L587-L643)

## Roll back an enforce policy to testing

1. Start from a displayed `enforce` policy whose discovery is `published` and
   record its current ID and revision. Rollback has the same active-domain,
   exact-revision, publication, and live-MX gates as promotion, but refuses a
   policy that is not currently `enforce`. [Rollback mode and transition
   gate](../../src/mta-sts/initial-preparation.ts#L461-L472), [shared transition
   checks](../../src/mta-sts/initial-preparation.ts#L648-L683)
2. Choose **Revert to testing** and confirm the action. The service generates a
   new `testing` revision from the current MX answer at the same `max_age`, and
   returns it with pending discovery. [Rollback implementation](../../src/mta-sts/initial-preparation.ts#L461-L472), [console response
   checks](../../src/client/domain-management.jsx#L224-L238)
3. Read the replacement body and ID, perform the separately approved discovery
   change, then confirm that discovery carries that ID. Rollback itself does
   not write DNS. [Console rollback notice](../../src/client/domain-management.jsx#L825-L830), [discovery
   confirmation](../../src/mta-sts/initial-preparation.ts#L613-L643)

## First-time enforce with a readable incumbent

Use this path only when an existing, readable incumbent policy is already in
`enforce` mode and its normalized MX set matches the current MX set. The
service checks all of those conditions rather than accepting a visual
comparison. [Incumbent parity checks](../../src/mta-sts/initial-preparation.ts#L475-L538)

1. Choose **Prepare testing policy** to store a testing candidate from the
   live MX answer. If a stored candidate already exists, preparation returns it
   instead of replacing it. [Preparation behavior](../../src/mta-sts/initial-preparation.ts#L309-L346)
2. Before discovery is published, verify the candidate's ID, revision, body,
   and chosen bounded `max_age`, then choose **Enforce before first
   publication**. The service requires the candidate to be `testing`, pending,
   never previously published, and unchanged at the supplied ID and revision.
   [Pre-publication enforce gates](../../src/mta-sts/initial-preparation.ts#L475-L505)
3. Read back the returned enforce body and new ID before the separately
   approved discovery change. It is a pending enforce revision; it does not
   publish discovery by itself. [Console pre-publication response
   checks](../../src/client/domain-management.jsx#L240-L273), [console transition
   warning](../../src/client/domain-management/detail.jsx#L627-L633)
4. Make discovery visible through the approved workflow and confirm it against
   the returned ID as described in step 5 of promotion. [Discovery
   confirmation](../../src/mta-sts/initial-preparation.ts#L613-L643)

Do not use the no-readable-incumbent action for this case: it refuses a
readable incumbent and directs the caller to the incumbent-parity path.
[Readable-incumbent refusal](../../src/api/modules/mta-sts-initial.ts#L215-L220)

## First-time enforce without a readable incumbent

Use **Enforce without a readable incumbent** only when there is no readable
incumbent policy and no stored candidate. It creates an enforce policy from
the live MX answer at the chosen bounded `max_age`, with pending discovery.
[Incumbentless-enforce implementation](../../src/mta-sts/initial-preparation.ts#L349-L385), [console request and response
checks](../../src/client/domain-management.jsx#L275-L303)

This is the highest-risk path: an incorrect MX set can cause senders to fail
delivery. The console warns of that consequence and confirms that the action
does not write DNS. Read the returned body and ID before the separately
approved discovery change, then confirm the discovery record against that ID.
[Console warning](../../src/client/domain-management/detail.jsx#L370-L405), [discovery
confirmation](../../src/mta-sts/initial-preparation.ts#L613-L643)

## Refusal and recovery guide

| What the console or API reports | Meaning and safe next action |
| --- | --- |
| `MTA-STS policy revision is stale` | Reload the stored policy and restart from its current ID and revision; do not reuse the prior pair. [Stale-revision refusal](../../src/api/modules/mta-sts-initial.ts#L241-L243) |
| `MTA-STS policy mode does not allow this transition` | The current mode is wrong for the selected action. Reload and choose the matching workflow; promotion needs `testing`, rollback and enforce-`max_age` need `enforce`. [Mode checks](../../src/mta-sts/initial-preparation.ts#L447-L472), [enforce-`max_age` check](../../src/mta-sts/initial-preparation.ts#L541-L560) |
| `MTA-STS policy must be published and discovery-confirmed before transition` | Do not promote or roll back yet. First make the current policy's discovery visible through the approved workflow and confirm the exact current ID. [Publication gate](../../src/mta-sts/initial-preparation.ts#L674-L675), [confirmation behavior](../../src/mta-sts/initial-preparation.ts#L613-L643) |
| `The published MX state is invalid` or temporarily unavailable | Do not bypass the check. Correct the published MX answer or wait for the resolver failure to clear, then retry from a fresh policy state. [MX refusal mapping](../../src/api/modules/mta-sts-initial.ts#L261-L268), [MX validation](../../src/mta-sts/initial-preparation.ts#L856-L898) |
| `A readable incumbent MTA-STS policy exists` | Use the incumbent-parity path, not the no-readable-incumbent action. [Refusal mapping](../../src/api/modules/mta-sts-initial.ts#L215-L220) |
| `Incumbent MTA-STS policy is unreadable`, `not enforce`, or its MX set does not match | Do not force the parity path. Restore a readable enforce incumbent or reconcile the live MX set first. [Parity refusal mapping](../../src/api/modules/mta-sts-initial.ts#L222-L230) |
| `MTA-STS max_age is outside the permitted range` | Supply a safe integer from **300** through **31,557,600** seconds. [Bound validation](../../src/mta-sts/initial-preparation.ts#L937-L940), [API refusal mapping](../../src/api/modules/mta-sts-initial.ts#L202-L204) |

Changing an enforce policy's `max_age` is also a new pending revision. It
requires the active, published enforce policy's current ID and revision, and
does not replace the body when the requested value is unchanged. [Enforce
`max_age` transition](../../src/mta-sts/initial-preparation.ts#L541-L584), [console response
checks](../../src/client/domain-management.jsx#L304-L337)
