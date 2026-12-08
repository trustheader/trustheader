import { buildDomainPolicyRecommendation } from "../../src/features/recommendations/recommendation.ts";

export const intentFixtureOrigin = "http://fixture.invalid";
export const intentFixtureDomain = "example.invalid";
export const intentFixturePath = `/domains/${intentFixtureDomain}`;
const domain = intentFixtureDomain;
const domainApi = `/api/v1${intentFixturePath}`;
const checkedAt = "2026-12-01T12:00:00.000Z";
const dmarcName = `_dmarc.${domain}`;
const dmarcValue = "v=DMARC1; p=none; rua=mailto:reports@receiver.invalid";

export function domainIntentFixture({
  count,
  evidenceAvailability = "available",
  mx = "no-mx",
  spf = "absent",
  stale = false,
  reportingStatus = "verified",
  initialIntent = null,
  failJourney = false,
}) {
  let intent = initialIntent;
  const patches = [];
  const detail = () => ({
    domain,
    reportAddress: "reports@receiver.invalid",
    ingestMode: "central",
    isActive: true,
    intentionallyNonSending: intent,
    requiredRecords: [
      {
        kind: "dmarc-policy",
        name: dmarcName,
        type: "TXT",
        value: dmarcValue,
        publishedBy: "customer",
        rationale: "Directs aggregate reports to the reporting address.",
      },
    ],
    verification: {
      checkedAt,
      status: "verified",
      records: [
        { name: dmarcName, status: "published", observed: [dmarcValue], suggestedValue: null },
      ],
      missingRecords: [],
    },
    health: {
      status: reportingStatus,
      observedAt: checkedAt,
      isStale: stale,
      actionNeededCount: 0,
      uncheckedCount: 0,
    },
    removal: { summary: "Existing report history is retained." },
    recommendation: buildDomainPolicyRecommendation({
      policyDomain: domain,
      intentionallyNonSending: intent,
      observedMessageCount: count,
      evidenceAvailability,
      currentSnapshot: {
        domain,
        records: [
          {
            recordKind: "mx",
            lookupName: domain,
            recordType: "MX",
            state: mx === "no-mx" ? "absent" : mx === "unavailable" ? "unresolved" : "present",
            value: mx === "applicable" ? `mx.${domain}` : null,
            preference: mx === "applicable" ? 10 : null,
          },
          {
            recordKind: "spf",
            lookupName: domain,
            recordType: "TXT",
            state: spf,
            value: spf === "present" ? "v=spf1 ip4:192.0.2.1 -all" : null,
            preference: null,
          },
          {
            recordKind: "dmarc",
            lookupName: dmarcName,
            recordType: "TXT",
            state: "present",
            value: dmarcValue,
            preference: null,
          },
        ],
      },
      dmarc: {
        state: "unavailable",
        policy: null,
        existingSubdomainPolicy: null,
        nonExistentSubdomainPolicy: null,
        detail:
          "Assessment-backed DMARC policy evidence is not available on this domain detail read.",
      },
      spf: {
        state: "unavailable",
        recommendedRecord: null,
        detail:
          "Stored sending-platform evidence does not determine an exact SPF record on this domain detail read.",
      },
    }),
  });
  const ok = (data) => ({ json: { apiVersion: "v1", status: "ok", data } });
  const error = (status, message) => ({ status, json: { status: "error", error: { message } } });
  async function reply(route) {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "PATCH" && url.pathname === domainApi) {
      const body = request.postDataJSON();
      patches.push(body);
      const preview = body.preview === true;
      const requested = body.intentionallyNonSending;
      if (typeof requested !== "boolean" || Object.keys(body).length !== (preview ? 2 : 1)) {
        return route.fulfill(error(400, "Expected an intent-only request."));
      }
      const change = {
        currentIsActive: true,
        requestedIsActive: true,
        currentIngestMode: "central",
        requestedIngestMode: "central",
        currentIntentionallyNonSending: intent,
        requestedIntentionallyNonSending: requested,
        currentReportAddress: detail().reportAddress,
        resultingReportAddress: detail().reportAddress,
        effect: "report-address-unchanged",
        reportTokenPreserved: true,
        requiredRecordChanges: [],
        consequence: requested
          ? "This marks the domain as intentionally non-sending. It changes no DNS by itself; the recommendation remains withheld if stored reports show observed mail."
          : "This marks the domain as sending. It changes no DNS by itself; publishable recommendations still require assessment and sender evidence.",
      };
      if (!preview) intent = requested;
      return route.fulfill(ok({ domain: detail(), change, authorizationPublication: null }));
    }
    if (request.method() !== "GET") return route.fulfill(error(405, "Fixture is GET-only."));
    if (url.pathname === domainApi) return route.fulfill(ok({ domain: detail() }));
    if (url.pathname === `${domainApi}/mta-sts`)
      return route.fulfill(ok({ domain, state: "absent" }));
    if (url.pathname === "/api/v1/mta-sts/preview")
      return route.fulfill(
        ok({
          preview: {
            mode: "testing",
            mx: [`mx.${domain}`],
            dnsRecord: "v=STSv1; id=example",
            body: `version: STSv1\nmode: testing\nmx: mx.${domain}\nmax_age: 86400`,
          },
        }),
      );
    if (url.pathname === "/api/v1/setup-journey")
      return route.fulfill(
        failJourney
          ? error(503, "Report visibility could not be checked.")
          : ok({ policyDomain: domain, mtaStsApplicability: mx, observedMessageCount: count }),
      );
    if (url.pathname === "/api/v1/domains") return route.fulfill(ok({ domains: [detail()] }));
    if (url.pathname === "/api/v1/assessments") return route.fulfill(ok({ assessments: [] }));
    if (url.pathname === "/api/v1/instance") return route.fulfill(ok({ demoMode: false }));
    return route.fulfill(error(404, "No synthetic fixture for this read."));
  }
  return { reply, patches, savedIntent: () => intent };
}
