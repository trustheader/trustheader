import { expect } from "@playwright/test";

/**
 * Selects a monitored domain that carries the deployed evidence required by a proof.
 * The helper never exposes a production domain in an error message.
 *
 * @param {import('@playwright/test').Page} page
 * @param {{ minimumReports?: number, minimumAssessments?: number }} requirements
 */
export async function monitoredDomainWithEvidence(page, requirements = {}) {
  const minimumReports = requirements.minimumReports ?? 0;
  const minimumAssessments = requirements.minimumAssessments ?? 0;
  const domainsResponse = await page.request.get("/api/v1/domains", {
    headers: { accept: "application/json" },
  });
  expect(domainsResponse.ok()).toBe(true);
  const domainsBody = await domainsResponse.json();
  const domainRows = /** @type {unknown[]} */ (
    Array.isArray(domainsBody?.data?.domains) ? domainsBody.data.domains : []
  );
  const domains = domainRows.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const domain = Reflect.get(entry, "domain");
    return typeof domain === "string" && domain !== "" ? [domain] : [];
  });

  for (const domain of domains) {
    const encodedDomain = encodeURIComponent(domain);
    const [reportsResponse, assessmentsResponse] = await Promise.all([
      minimumReports > 0
        ? page.request.get(
            `/api/v1/reports?policyDomain=${encodedDomain}&limit=${String(minimumReports)}`,
            { headers: { accept: "application/json" } },
          )
        : null,
      minimumAssessments > 0
        ? page.request.get(
            `/api/v1/assessments?policyDomain=${encodedDomain}&limit=${String(minimumAssessments)}`,
            { headers: { accept: "application/json" } },
          )
        : null,
    ]);
    if (reportsResponse !== null) expect(reportsResponse.ok()).toBe(true);
    if (assessmentsResponse !== null) expect(assessmentsResponse.ok()).toBe(true);
    const reportsBody = reportsResponse === null ? null : await reportsResponse.json();
    const assessmentsBody =
      assessmentsResponse === null ? null : await assessmentsResponse.json();
    const reportCount = Array.isArray(reportsBody?.data?.reports)
      ? reportsBody.data.reports.length
      : 0;
    const assessmentCount = Array.isArray(assessmentsBody?.data?.assessments)
      ? assessmentsBody.data.assessments.length
      : 0;
    if (reportCount >= minimumReports && assessmentCount >= minimumAssessments) return domain;
  }

  throw new Error("No monitored domain carries the required deployed proof population.");
}
