// Synthetic API responses shared by the browser test and the design captures.
export const phoneDomain = "dispatch-with-a-deliberately-long-routing-label.example.invalid";
export const phoneSource = "Example regional sending service";
export const phoneReporter = "Fictional receiver with a long reporting name";
const observedAt = "2026-10-10T11:24:00.000Z";
const domain = {
  domain: phoneDomain,
  isActive: true,
  ingestMode: "central",
  health: {
    status: "incomplete",
    observedAt,
    isStale: true,
    staleAfterHours: 36,
    actionNeededCount: 2,
    uncheckedCount: 1,
    externalAuthorization: { required: true, status: "missing" },
  },
};
const domains = [
  domain,
  { domain: "warehouse.example.invalid", isActive: false, ingestMode: "per-zone", health: null },
];
const originCounts = { authenticallyIncluded: 987654, operatorIncluded: 16, unassessed: 20 };
const source = {
  key: "synthetic-dispatch",
  name: phoneSource,
  attribution: "ptr-base-domain",
  weak: false,
  decision: "uncategorized",
  decisionConflict: null,
  proposedDecision: "forwarder",
  showAddressesByDefault: false,
  compliancePercent: 97.4,
  messageCount: 987690,
  authenticityOrigins: originCounts,
  addresses: [
    {
      ip: "2001:db8::23",
      ptr: "gateway-with-a-deliberately-long-label.example.invalid",
      asn: null,
      networkOperator: null,
      messageCount: 987690,
      passingMessages: 962010,
      lastSeen: observedAt,
      authenticityOrigins: originCounts,
    },
  ],
};
const warnings = [{ code: "missing-field", message: "An optional field was absent.", path: null }];
const archive = {
  state: "available",
  objectKey: "raw/dmarc-aggregate/2026-10-10/synthetic-301.xml",
  downloadHref: "/api/v1/reports/301/raw",
  detail: "Raw payload is available.",
};
const report = {
  id: 301,
  reporterName: phoneReporter,
  reportType: "dmarc-aggregate",
  policyDomain: phoneDomain,
  periodStart: Date.UTC(2026, 9, 8) / 1000,
  periodEnd: Date.UTC(2026, 9, 10) / 1000 - 1,
  receivedAt: observedAt,
  recordCount: 4312,
  authenticity: { state: "medium", label: "Medium" },
  warnings: { state: "recorded", items: warnings },
  archive,
};
const reports = [
  report,
  {
    ...report,
    id: 302,
    reporterName: "Transport receiver",
    reportType: "tlsrpt",
    recordCount: 8,
    warnings: { state: "none", items: [] },
    archive: { state: "retention-expired", detail: "Raw archive expired." },
  },
];
const traffic = (messageVolume, alignedPassRate, sendingSources) => ({
  messageVolume,
  alignedPassRate,
  sendingSources,
});
const responses = new Map([
  ["/api/v1/instance", { demoMode: false }],
  ["/api/v1/viewer", { viewer: { identity: "operator@example.invalid", role: "operator" } }],
  ["/api/v1/domains", { domains }],
  [
    "/api/v1/overview",
    {
      overview: {
        monitoredDomains: domains.length,
        ...traffic(987690, 97.4, 4),
        authenticityOrigins: {
          authenticallyIncluded: traffic(originCounts.authenticallyIncluded, 97.4, 2),
          operatorIncluded: traffic(originCounts.operatorIncluded, 75, 1),
          unassessed: traffic(originCounts.unassessed, null, 1),
        },
        attention: [],
        recentActivity: [],
      },
    },
  ],
  [
    "/api/v1/source-entities",
    {
      entities: [
        source,
        {
          ...source,
          key: "synthetic-warehouse",
          name: "Example warehouse service",
          decision: "authorized",
          proposedDecision: null,
          addresses: [],
        },
      ],
    },
  ],
  ["/api/v1/sources/onboarding", { onboarding: [] }],
  ["/api/v1/reports", { reports, nextCursor: null }],
  [
    "/api/v1/report-surface",
    {
      policyDomain: phoneDomain,
      reports,
      triageItems: [],
      failureReports: [],
      failureReportPrivacy: { retained: "", discarded: "", rawArchive: "" },
      sourceVolume: { rows: [], longTail: null },
      alignment: {
        totalMessages: 0,
        compliantMessages: 0,
        failedMessages: 0,
        unknownMessages: 0,
        alignedPassRate: null,
        buckets: [],
        details: [],
      },
    },
  ],
  ["/api/v1/reports/301", { report }],
  ["/api/v1/reports/301/records", { availability: "available", rows: [], nextOffset: null }],
  [
    "/api/v1/reports/301/evidence",
    {
      evidence: {
        reportId: report.id,
        evidenceRecorded: true,
        receivedAt: observedAt,
        detectedFormat: report.reportType,
        schemaGeneration: "rfc9990",
        rawSize: 2401,
        sha256: "a".repeat(64),
        warnings,
        authenticity: { assessedAt: observedAt, provenance: null, reasons: [] },
      },
    },
  ],
]);

export async function routePhoneConsole(context, origin) {
  const blocked = [];
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || request.method() !== "GET") {
      blocked.push("unexpected origin or method");
      return route.abort();
    }
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const data = responses.get(url.pathname);
    if (data === undefined) {
      blocked.push(url.pathname);
      return route.abort();
    }
    return route.fulfill({ json: { apiVersion: "v1", status: "ok", data } });
  });
  return blocked;
}
