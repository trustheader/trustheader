# Compliance evidence export

Use **Policy → Compliance evidence** to build and download a point-in-time
evidence pack for the monitored estate. Choose an evidence point, load it, and
then choose **Download evidence pack** to save the JSON pack. The pack is a
record of posture evidence, not a compliance certification.
[src/client/compliance.jsx:150-207](../../src/client/compliance.jsx),
[src/client/compliance.jsx:219-223](../../src/client/compliance.jsx)

## Choose the evidence point

The chosen point is an exact UTC instant. The application selects the latest
completed assessment for each active monitored domain whose start and finish
are both no later than that point. A malformed timestamp, a repeated `at`
parameter, an unknown query parameter, a request body, or a future evidence
point is rejected.
[src/features/compliance/repository.ts:10-31](../../src/features/compliance/repository.ts),
[src/api/modules/compliance-evidence.ts:27-57](../../src/api/modules/compliance-evidence.ts)

The pack records the selected instant as both `chosenAt` and `generatedAt`, so
the same snapshot and chosen point reproduce byte-for-byte identical output.
[src/features/compliance/evidence.ts:167-191](../../src/features/compliance/evidence.ts),
[test/features/compliance/evidence.test.ts:97-105](../../test/features/compliance/evidence.test.ts)

## How to read the control mappings

Every mapping has one of two bases:

- **Mandated** means the named source requires the control when its scope
  applies.
- **Supported, not mandated** means the posture is relevant evidence for a
  broader control that does not name these email-authentication mechanisms.

For every mapping, applicability remains **not assessable** in this pack. The
pack does not establish receiver-scoped volume, message-level authentication,
or other conditions outside its estate snapshot.
[src/client/compliance.jsx:219-223](../../src/client/compliance.jsx),
[src/features/compliance/evidence.ts:194-210](../../src/features/compliance/evidence.ts)

The following table is the source mapping table implemented by the export. It
is the authority for the mandated-versus-supported distinction; do not promote
a support-only mapping to a mandate.
[src/features/compliance/evidence.ts:104-162](../../src/features/compliance/evidence.ts)

| Framework and requirement | Basis | What this pack establishes |
| --- | --- | --- |
| PCI DSS v4.0.1, 5.4.1 | Supported, not mandated | The requirement mandates phishing-detection and protection processes and mechanisms, but does not name SPF, DKIM or DMARC. Email-authentication posture is supporting evidence only. |
| Google email sender guidelines, requirements for senders of 5,000 or more messages per day to Gmail accounts | Mandated | SPF, DKIM, DMARC and From-domain alignment are mandated in scope. Receiver-scoped volume and message-level alignment are not established here. |
| Yahoo Sender Requirements & Recommendations, bulk-sender mail authentication | Mandated | SPF, DKIM, a valid passing DMARC policy of at least `p=none`, and From-domain alignment are mandated in scope. Bulk-sender classification and message-level alignment are not established here. |
| Outlook high-volume sender requirements, domains sending over 5,000 emails per day | Mandated | SPF, DKIM and DMARC are mandated for mail to Outlook consumer domains. Receiver-scoped volume and message-level authentication are not established here. |
| NIS2, Article 21(2)(g) | Supported, not mandated | The article requires basic cyber-hygiene practices and cybersecurity training; it does not name SPF, DKIM or DMARC. |
| DORA, Article 9 - Protection and prevention | Supported, not mandated | The article requires ICT protection and prevention measures; it does not name SPF, DKIM or DMARC. |

The pack includes the primary source link and its recorded source-check date for
each mapping. A recorded check date is provenance for the pack, not a claim that
the export republishes or certifies the full control text.
[src/features/compliance/evidence.ts:59-103](../../src/features/compliance/evidence.ts)

## Missing and skipped evidence

If a completed assessment is unavailable at the selected point, or a required
check is absent from that assessment, the export materializes that check as
**skipped** with an explanatory detail. It never converts skipped evidence into
a pass. If there are no active monitored domains at the chosen point, the
mapping's aggregate evidence status is also skipped.
[src/features/compliance/evidence.ts:214-260](../../src/features/compliance/evidence.ts)

Review the individual findings in the pack before relying on a mapping. A
passing evidence status describes the included checks only; it does not change
the mapping basis or make applicability assessable.
