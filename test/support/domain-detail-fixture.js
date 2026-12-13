export const origin = "https://fixture.invalid";
export const domain = "example.invalid";
export const recordsPath = `/domains/${domain}`;
export const detailApi = `/api/v1${recordsPath}`;
export const domainApis = {
  detail: detailApi,
  viewer: "/api/v1/overview",
  preview: `/api/v1/mta-sts/preview?policyDomain=${domain}`,
  policy: `${detailApi}/mta-sts`,
  journey: `/api/v1/setup-journey?policyDomain=${domain}`,
  grade: `/api/v1/assessments?policyDomain=${domain}&limit=1`,
};
export const dmarcName = `_dmarc.${domain}`;
export const dmarcObserved = "v=DMARC1; p=reject; rua=mailto:previous@example.invalid";
export const dmarcExpected = `${dmarcObserved},mailto:reports@receiver.invalid`;
const checkedAt = "2026-11-30T12:00:00.000Z";
const authorizationName = `${domain}._report._dmarc.receiver.invalid`;

export const detail = {
  domain,
  reportAddress: "reports@receiver.invalid",
  ingestMode: "central",
  isActive: true,
  intentionallyNonSending: null,
  health: { status: "incomplete", observedAt: checkedAt, isStale: false, actionNeededCount: 1 },
  recommendation: null,
  removal: { summary: "Removing this domain stops attribution. Existing reports are retained." },
  requiredRecords: [
    {
      kind: "dmarc-policy",
      name: dmarcName,
      type: "TXT",
      value: dmarcExpected,
      publishedBy: "customer",
      rationale: "Preserves the enforcement policy and adds the new reporting address.",
    },
    {
      kind: "external-authorization",
      name: authorizationName,
      type: "TXT",
      value: "v=DMARC1;",
      publishedBy: "platform",
      rationale: "Authorises reports at the reporting destination.",
    },
  ],
  verification: {
    status: "incomplete",
    checkedAt,
    missingRecords: [],
    records: [
      {
        name: dmarcName,
        status: "mismatch",
        detail: "The published record does not include the new reporting address.",
        observed: [dmarcObserved],
        suggestedValue: dmarcExpected,
      },
      { name: authorizationName, status: "published", observed: ["v=DMARC1;"] },
    ],
  },
};

export const fixtures = new Map([
  [domainApis.viewer, { viewer: { identity: "operator@example.invalid", role: "operator" } }],
  [domainApis.detail, { domain: detail }],
  [domainApis.grade, { assessments: [{ policyDomain: domain, grade: "B" }] }],
  [domainApis.journey, { policyDomain: domain, mtaStsApplicability: "applicable", steps: [] }],
  [
    domainApis.preview,
    {
      preview: {
        mode: "testing",
        mx: [`mx.${domain}`],
        dnsRecord: "v=STSv1; id=abc123",
        body: `version: STSv1\nmode: testing\nmx: mx.${domain}\nmax_age: 3600`,
      },
    },
  ],
  [domainApis.policy, { domain, state: "absent" }],
  [
    `/api/v1/subdomains?policyDomain=${domain}`,
    {
      policyDomain: domain,
      inventory: [],
      inventoryTruncated: false,
      certificateTransparencyCoverage: "persisted-observations-only",
    },
  ],
]);

export function fixtureResponse(path) {
  return fixtures.has(path)
    ? { json: { status: "ok", data: fixtures.get(path) } }
    : { status: 404, json: { status: "error", error: { message: "No fixture for this read." } } };
}
