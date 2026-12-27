import { scopeLabel } from "./cadence";
import type { ExportDomainPosture, ExportSnapshot, ExportSourceSummary } from "./types";

export function renderTechnicalReport(snapshot: ExportSnapshot): string {
  const scope = scopeLabel(snapshot.scope);
  const { totals } = snapshot;
  const lines = [
    "# Technical DMARC report",
    "",
    `Scope: ${scope}`,
    `Period: ${snapshot.period.start} through ${snapshot.period.end}`,
    `Generated: ${snapshot.generatedAt}`,
    "",
    "## Measured totals",
    "",
    `- Messages: ${integerOrUnavailable(totals.messageCount)}`,
    `- Aligned messages: ${integerOrUnavailable(totals.alignedMessageCount)}`,
    `- Failed messages: ${integerOrUnavailable(totals.failedMessageCount)}`,
    `- Reports: ${integerOrUnavailable(totals.reportCount)}`,
    `- Domains: ${String(totals.domainsChecked)} of ${String(totals.domainsTotal)} checked`,
    "",
    "## Report inclusion",
    "",
    `- Default-included reports: ${String(snapshot.reportInclusion.defaultIncludedReportCount)}`,
    `- Operator-included reports: ${String(snapshot.reportInclusion.operatorIncludedReportCount)}`,
    "- Default inclusion is an inclusion decision, not evidence that a report passed authenticity checks.",
    "",
    "## Domain detail",
    "",
  ];

  if (snapshot.domains.length === 0) {
    lines.push("No domain detail was available for this period.", "");
  } else {
    for (const domain of snapshot.domains) {
      lines.push(
        `### ${domain.policyDomain}`,
        "",
        `- Posture: ${postureLabel(domain.posture)}`,
        `- Messages: ${integerOrUnavailable(domain.messageCount)}`,
        `- Aligned pass rate: ${percentageOrUnavailable(domain.alignedPassRate)}`,
        `- Reports: ${integerOrUnavailable(domain.reportCount)}`,
        `- Assessment score: ${scoreOrUnavailable(domain.assessmentScore, domain.assessmentGrade)}`,
        `- Critical findings: ${String(domain.criticalFindings)}`,
        `- Warning findings: ${String(domain.warningFindings)}`,
        `- Detail: ${domain.detail ?? "No additional detail was recorded."}`,
        "",
      );
    }
  }

  lines.push("## Findings", "");
  if (snapshot.findings.length === 0) {
    lines.push("No findings were recorded for this period.", "");
  } else {
    for (const finding of snapshot.findings) {
      lines.push(
        `- [${finding.status}/${finding.severity}] ${finding.title}${
          finding.policyDomain === null ? "" : ` (${finding.policyDomain})`
        }${finding.detail === null ? "" : `: ${finding.detail}`}`,
      );
    }
    lines.push("");
  }

  lines.push("## Changes and notable movement", "");
  if (snapshot.changes.length === 0) {
    lines.push("No changes were recorded for this period.", "");
  } else {
    for (const change of snapshot.changes) {
      lines.push(
        `- ${change.at}${
          change.policyDomain === null ? "" : ` (${change.policyDomain})`
        }: ${change.description}`,
      );
    }
    lines.push("");
  }

  lines.push(
    "## Interpretation notes",
    "",
    "- Counts describe observed report data for this tenant and period.",
    "- A skipped, stale, unchecked, or unavailable check is not treated as a pass.",
    "- This report does not infer missing data as a pass.",
  );
  return `${lines.join("\n")}\n`;
}

export function renderStakeholderSummary(snapshot: ExportSnapshot): string {
  const posture = stakeholderPosture(snapshot);
  const next = nextAction(snapshot);
  const observationsAvailable = snapshot.totals.messageCount !== null;
  const openFindings = snapshot.findings.filter(
    ({ status }) => status !== "pass" && status !== "info",
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DMARC posture summary</title>
<style>
body{margin:0;background:#f4f7f6;color:#17211e;font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:760px;margin:0 auto;padding:32px 20px}header,section{background:#fff;border:1px solid #d9e2df;border-radius:10px;padding:20px;margin:0 0 16px}h1,h2{line-height:1.2;margin-top:0}h1{font-size:28px}h2{font-size:20px}.eyebrow{color:#45625a;font-size:14px;margin:0 0 8px}.summary{font-size:20px;margin-bottom:0}.metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.metric{background:#f4f7f6;border-radius:8px;padding:12px}.metric strong{display:block;font-size:22px}.muted{color:#52645f}.notice{border-left:4px solid #9b6b00;padding-left:12px}ul{padding-left:22px;margin-bottom:0}li+li{margin-top:8px}@media(max-width:560px){.metrics{grid-template-columns:1fr}main{padding:16px 10px}}
</style>
</head>
<body>
<main>
<header>
<p class="eyebrow">${escapeHtml(scopeLabel(snapshot.scope))} · ${escapeHtml(snapshot.period.start)} through ${escapeHtml(snapshot.period.end)}</p>
<h1>DMARC posture summary</h1>
<p class="summary"><strong>Overall: ${escapeHtml(posture)}</strong></p>
</header>
<section aria-labelledby="volume-heading">
<h2 id="volume-heading">Observed volume</h2>
${
  observationsAvailable
    ? `<div class="metrics">
<div class="metric"><span>Messages observed</span><strong>${formatInteger(snapshot.totals.messageCount)}</strong></div>
<div class="metric"><span>Aligned messages</span><strong>${formatInteger(snapshot.totals.alignedMessageCount)}</strong></div>
<div class="metric"><span>Failed messages</span><strong>${formatInteger(snapshot.totals.failedMessageCount)}</strong></div>
<div class="metric"><span>Reports received</span><strong>${formatInteger(snapshot.totals.reportCount)}</strong></div>
<div class="metric"><span>Aligned pass rate</span><strong>${percentageOrNotMeasured(currentAlignedPassRate(snapshot))}</strong></div>
</div>`
    : '<p class="notice"><strong>Not measured.</strong> No report observations were available for this period; zeros would not be a truthful substitute.</p>'
}
</section>
<section aria-labelledby="comparison-heading">
<h2 id="comparison-heading">Previous-period change</h2>
<p>${escapeHtml(previousPeriodSentence(snapshot))}</p>
</section>
<section aria-labelledby="inclusion-heading">
<h2 id="inclusion-heading">Report inclusion</h2>
<div class="metrics">
<div class="metric"><span>Default-included reports</span><strong>${formatInteger(snapshot.reportInclusion.defaultIncludedReportCount)}</strong></div>
<div class="metric"><span>Operator-included reports</span><strong>${formatInteger(snapshot.reportInclusion.operatorIncludedReportCount)}</strong></div>
</div>
<p class="notice">Default inclusion is an inclusion decision. It does not claim that a report passed authenticity checks.</p>
</section>
<section aria-labelledby="trend-heading">
<h2 id="trend-heading">Compliance trend</h2>
<p>${escapeHtml(complianceTrendLabel(snapshot))}</p>
</section>
<section aria-labelledby="sources-heading">
<h2 id="sources-heading">Top sending sources</h2>
${
  snapshot.topSources.length === 0
    ? '<p class="muted">No source observations were available for this period.</p>'
    : `<ol>${snapshot.topSources
        .map(
          (source) =>
            `<li><strong>${escapeHtml(source.name)}</strong> — ${formatInteger(source.messageCount)} messages; ${sourceAlignmentLabel(source)}</li>`,
        )
        .join("")}</ol>`
}
</section>
<section aria-labelledby="posture-heading">
<h2 id="posture-heading">Current posture</h2>
${
  snapshot.domains.length === 0
    ? '<p class="muted">No domain result was available.</p>'
    : `<ul>${snapshot.domains
        .map(
          (domain) =>
            `<li><strong>${escapeHtml(domain.policyDomain)}</strong>: ${escapeHtml(postureLabel(domain.posture))} — ${escapeHtml(domain.detail ?? stakeholderDomainDetail(domain.posture))}</li>`,
        )
        .join("")}</ul>`
}
</section>
<section aria-labelledby="changes-heading">
<h2 id="changes-heading">Notable changes</h2>
${
  snapshot.changes.length === 0
    ? '<p class="muted">No notable movement was recorded for this period.</p>'
    : `<ul>${snapshot.changes
        .map(
          (change) =>
            `<li><strong>${escapeHtml(change.policyDomain ?? "All monitored domains")}</strong>: ${escapeHtml(change.description)}</li>`,
        )
        .join("")}</ul>`
}
</section>
<section aria-labelledby="issues-heading">
<h2 id="issues-heading">Open issues</h2>
${
  openFindings.length === 0
    ? '<p class="muted">No open issues were recorded in the available checks.</p>'
    : `<ul>${openFindings
        .map(
          (finding) =>
            `<li><strong>${escapeHtml(finding.title)}</strong>${finding.policyDomain === null ? "" : ` (${escapeHtml(finding.policyDomain)})`}${finding.detail === null ? "" : ` — ${escapeHtml(finding.detail)}`}</li>`,
        )
        .join("")}</ul>`
}
</section>
<section aria-labelledby="next-heading">
<h2 id="next-heading">What to do next</h2>
<p>${escapeHtml(next)}</p>
<p class="muted">No conclusion is drawn where data was unavailable. A skipped or unavailable check is never treated as a pass.</p>
</section>
</main>
</body>
</html>
`;
}

export function renderPeriodicSummaryText(snapshot: ExportSnapshot): string {
  const { reportCount } = snapshot.totals;
  const attention = attentionItems(snapshot);
  const changes = previousPeriodText(snapshot);
  const lines = [
    "DMARC periodic summary",
    `Period: [${snapshot.period.start}, ${snapshot.period.end})`,
    `Posture: ${stakeholderPosture(snapshot)}`,
    `Messages observed: ${integerOrUnavailable(snapshot.totals.messageCount)}`,
    `Aligned pass rate: ${percentageOrNotMeasured(currentAlignedPassRate(snapshot))}`,
    `Reports received: ${integerOrUnavailable(reportCount)}`,
    `Previous period: ${changes}`,
    "Needs attention:",
    ...(attention.length === 0
      ? ["- No open issues were recorded in the available checks."]
      : attention.map(
          (finding) =>
            `- ${singleLine(finding.title)}${
              finding.policyDomain === null ? "" : ` (${singleLine(finding.policyDomain)})`
            }${finding.detail === null ? "" : `: ${singleLine(finding.detail)}`}`,
        )),
    "Unavailable evidence is not treated as healthy or as a pass.",
  ];
  return `${lines.join("\n")}\n`;
}

export function periodicSummaryData(snapshot: ExportSnapshot) {
  const { reportCount } = snapshot.totals;
  const { reportCount: previousReportCount } = snapshot.previousPeriod;
  const selectedAttention = attentionItems(snapshot);
  const attentionItemCount = attentionCandidates(snapshot).length;
  return {
    posture: stakeholderPosture(snapshot),
    messageCount: snapshot.totals.messageCount,
    alignedPassRate: percentageValue(currentAlignedPassRate(snapshot)),
    reportCount,
    previousMessageCount: snapshot.previousPeriod.messageCount,
    previousAlignedPassRate: percentageValue(snapshot.previousPeriod.alignedPassRate),
    previousReportCount,
    attentionItemCount,
    attentionItemsOmitted: attentionItemCount - selectedAttention.length,
    attentionItems: selectedAttention.map(({ title, policyDomain, detail }) => ({
      title: singleLine(title),
      policyDomain: policyDomain === null ? null : singleLine(policyDomain),
      detail: detail === null ? null : singleLine(detail),
    })),
  };
}

function complianceTrendLabel(snapshot: ExportSnapshot): string {
  const trend = snapshot.complianceTrend;
  if (
    trend.direction === "unavailable" ||
    trend.startScore === null ||
    trend.endScore === null ||
    trend.domainsCompared === 0
  ) {
    return "Not enough assessment history was available during this period to measure a trend.";
  }
  const comparison = `${scoreLabel(trend.startScore)} to ${scoreLabel(trend.endScore)}`;
  const population = `${String(trend.domainsCompared)} ${trend.domainsCompared === 1 ? "domain" : "domains"}`;
  switch (trend.direction) {
    case "improved":
      return `Improved from ${comparison} across ${population}.`;
    case "declined":
      return `Declined from ${comparison} across ${population}.`;
    case "unchanged":
      return `Unchanged at ${scoreLabel(trend.endScore)} across ${population}.`;
  }
}

function sourceAlignedPassRate(source: ExportSourceSummary): number | null {
  if (source.alignedPassRate !== undefined) {
    return source.alignedPassRate;
  }
  if (source.messageCount === 0) return null;
  return source.alignedMessageCount / source.messageCount;
}

function sourceAlignmentLabel(source: ExportSourceSummary): string {
  const percentage = percentageValue(sourceAlignedPassRate(source));
  if (percentage === null) return "alignment not measured";
  return `${String(percentage)}% aligned`;
}

function currentAlignedPassRate(snapshot: ExportSnapshot): number | null {
  if (snapshot.totals.alignedPassRate !== undefined) {
    return snapshot.totals.alignedPassRate;
  }
  const messages = snapshot.totals.messageCount;
  const aligned = snapshot.totals.alignedMessageCount;
  if (messages === null || aligned === null || messages === 0) return null;
  return aligned / messages;
}

function percentageValue(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10_000) / 100;
}

function percentageOrNotMeasured(value: number | null): string {
  const percentage = percentageValue(value);
  return percentage === null ? "Not measured" : `${String(percentage)}%`;
}

function previousPeriodSentence(snapshot: ExportSnapshot): string {
  const previous = snapshot.previousPeriod;
  const currentRate = currentAlignedPassRate(snapshot);
  if (
    snapshot.totals.messageCount === null ||
    previous.messageCount === null ||
    previous.messageCount === 0 ||
    currentRate === null ||
    previous.alignedPassRate === null
  ) {
    return "Previous-period comparison unavailable because one or both periods were not measured.";
  }
  return `${messageDelta(snapshot.totals.messageCount, previous.messageCount)} than the previous period; ${passRateDelta(currentRate, previous.alignedPassRate)} than the previous period.`;
}

function previousPeriodText(snapshot: ExportSnapshot): string {
  const previous = snapshot.previousPeriod;
  const currentRate = currentAlignedPassRate(snapshot);
  if (
    snapshot.totals.messageCount === null ||
    previous.messageCount === null ||
    previous.messageCount === 0 ||
    currentRate === null ||
    previous.alignedPassRate === null
  ) {
    return "comparison unavailable because one or both periods were not measured";
  }
  return `${messageDelta(snapshot.totals.messageCount, previous.messageCount)}; ${passRateDelta(currentRate, previous.alignedPassRate)} pass rate`;
}

function messageDelta(current: number, previous: number): string {
  const delta = Math.round(((current - previous) / previous) * 1_000) / 10;
  if (delta === 0) return "unchanged message volume";
  return `${String(Math.abs(delta))}% ${delta > 0 ? "more messages" : "fewer messages"}`;
}

function passRateDelta(current: number, previous: number): string {
  const delta = Math.round((current - previous) * 1_000) / 10;
  if (delta === 0) return "unchanged pass rate";
  return `${String(Math.abs(delta))} percentage points ${delta > 0 ? "higher" : "lower"}`;
}

function attentionItems(snapshot: ExportSnapshot) {
  return attentionCandidates(snapshot)
    .toSorted((left, right) => {
      const status = attentionStatusRank(left.status) - attentionStatusRank(right.status);
      if (status !== 0) return status;
      return attentionSeverityRank(left.severity) - attentionSeverityRank(right.severity);
    })
    .slice(0, 5);
}

function attentionCandidates(snapshot: ExportSnapshot) {
  return snapshot.findings.filter(({ status }) => status !== "pass" && status !== "info");
}

function attentionStatusRank(status: ExportSnapshot["findings"][number]["status"]): number {
  if (status === "fail" || status === "error" || status === "warn") return 0;
  return 1;
}

function attentionSeverityRank(severity: ExportSnapshot["findings"][number]["severity"]): number {
  if (severity === "critical") return 0;
  if (severity === "warn") return 1;
  return 2;
}

function singleLine(value: string): string {
  return value.replaceAll(/\s+/gu, " ").trim().slice(0, 512);
}

function formatInteger(value: number | null): string {
  return value === null ? "Not measured" : new Intl.NumberFormat("en-GB").format(value);
}

function scoreLabel(value: number): string {
  return String(Math.round(value * 10) / 10);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stakeholderPosture(snapshot: ExportSnapshot): string {
  if (snapshot.domains.length === 0) return "Could not check";
  if (snapshot.domains.some(({ posture }) => posture === "action-needed")) {
    return "Action needed";
  }
  if (
    snapshot.domains.some(({ posture }) => posture === "could-not-check" || posture === "unchecked")
  ) {
    return "Could not check";
  }
  if (snapshot.domains.some(({ posture }) => posture === "stale")) {
    return "Needs attention";
  }
  return "Looking good";
}

function nextAction(snapshot: ExportSnapshot): string {
  const critical = snapshot.findings.find(
    ({ severity, status }) => severity === "critical" && status !== "pass",
  );
  if (critical !== undefined) return `Review ${critical.title}.`;
  if (snapshot.domains.some(({ posture }) => posture === "action-needed")) {
    return "Review the domain findings in the protected dashboard.";
  }
  if (snapshot.domains.some(({ posture }) => posture === "could-not-check")) {
    return "Run the checks again when the unavailable data source is reachable.";
  }
  return "Continue monitoring the next reporting period.";
}

function stakeholderDomainDetail(posture: ExportDomainPosture): string {
  switch (posture) {
    case "healthy":
      return "No action was identified.";
    case "action-needed":
      return "One or more findings need review.";
    case "could-not-check":
      return "Some checks could not complete.";
    case "stale":
      return "The latest check is older than expected.";
    case "unchecked":
      return "No check result is available yet.";
  }
}

function postureLabel(posture: ExportDomainPosture): string {
  switch (posture) {
    case "healthy":
      return "Healthy";
    case "action-needed":
      return "Action needed";
    case "could-not-check":
      return "Could not check";
    case "stale":
      return "Stale";
    case "unchecked":
      return "Unchecked";
  }
}

function integerOrUnavailable(value: number | null): string {
  return value === null ? "Unavailable" : String(value);
}

function percentageOrUnavailable(value: number | null): string {
  return value === null ? "Unavailable" : `${String(Math.round(value * 10000) / 100)}%`;
}

function scoreOrUnavailable(score: number | null, grade: string | null): string {
  if (score === null) return "Unavailable";
  return `${String(score)}${grade === null ? "" : ` (${grade})`}`;
}
