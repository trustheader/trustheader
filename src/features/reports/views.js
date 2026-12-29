import { Fragment, createElement as h, useEffect, useRef } from "react";
import { formatOperatorTimestamp } from "../../client/presentation.jsx";
import { useStatusAnnouncement } from "../../client/status-announcer.jsx";

export function SourceVolumeView({ projection }) {
  return h(
    "section",
    { "aria-labelledby": "source-volume-heading" },
    h("h2", { id: "source-volume-heading" }, "Top sending sources"),
    h(
      "p",
      null,
      "Volume is weighted by the number of messages represented by each report row. An aligned DKIM or SPF pass is sufficient for DMARC compliance.",
    ),
    inclusionOriginDisclosure(
      sourceVolumeInclusionOrigins(projection),
      "source-volume-inclusion-origin",
    ),
    projection.rows.length === 0
      ? h("p", { role: "status" }, "No source volume is available for this reporting period.")
      : h(
          "div",
          {
            style: { overflowX: "auto" },
            role: "region",
            tabIndex: 0,
            "aria-label": "Scrollable source volume table",
          },
          h(
            "table",
            null,
            h("caption", null, "Count-weighted source volume"),
            h(
              "thead",
              null,
              h(
                "tr",
                null,
                h("th", { scope: "col" }, "Source"),
                h("th", { scope: "col" }, "Messages"),
                h("th", { scope: "col" }, "Aligned pass"),
                h("th", { scope: "col" }, "Aligned fail"),
                h("th", { scope: "col" }, "Unknown"),
                h("th", { scope: "col" }, "Pass rate"),
                h("th", { scope: "col" }, "Report inclusion origin"),
              ),
            ),
            h(
              "tbody",
              null,
              ...projection.rows.map((row) =>
                h(
                  "tr",
                  { key: row.sourceIp },
                  h(
                    "th",
                    { scope: "row" },
                    row.sourceHref === null
                      ? h(
                          Fragment,
                          null,
                          h("span", null, row.sourceIp),
                          h(
                            "small",
                            { style: { display: "block" } },
                            row.providerName ?? "Source drilldown route unavailable",
                          ),
                        )
                      : h(
                          "a",
                          { className: "inline-link", href: row.sourceHref },
                          row.sourceIp,
                          row.providerName === null
                            ? null
                            : h("small", { style: { display: "block" } }, row.providerName),
                        ),
                  ),
                  h("td", null, formatNumber(row.totalMessages)),
                  h("td", null, `${formatNumber(row.passMessages)} aligned pass`),
                  h("td", null, `${formatNumber(row.failMessages)} aligned fail`),
                  h("td", null, `${formatNumber(row.unknownMessages)} unknown`),
                  h("td", null, formatPercentage(row.alignedPassRate)),
                  h("td", null, inclusionOriginCell(row.authenticityOrigins)),
                ),
              ),
              projection.longTail === null
                ? null
                : h(
                    "tr",
                    { key: "long-tail" },
                    h(
                      "th",
                      { scope: "row" },
                      `${formatNumber(projection.longTail.sourceCount)} additional sources`,
                    ),
                    h("td", null, formatNumber(projection.longTail.totalMessages)),
                    h("td", null, `${formatNumber(projection.longTail.passMessages)} aligned pass`),
                    h("td", null, `${formatNumber(projection.longTail.failMessages)} aligned fail`),
                    h("td", null, `${formatNumber(projection.longTail.unknownMessages)} unknown`),
                    h("td", null, "Grouped to keep this view bounded"),
                    h("td", null, inclusionOriginCell(projection.longTail.authenticityOrigins)),
                  ),
            ),
          ),
        ),
  );
}

export function AlignmentBreakdownView({ projection }) {
  return h(
    "section",
    { "aria-labelledby": "alignment-heading" },
    h("h2", { id: "alignment-heading" }, "Authentication and alignment"),
    h(
      "p",
      null,
      projection.totalMessages === 0
        ? "No authentication observations are available for this reporting period."
        : `${formatNumber(projection.compliantMessages)} of ${formatNumber(projection.compliantMessages + projection.failedMessages)} messages with known evaluated outcomes passed DMARC (${formatPercentage(projection.alignedPassRate)}). DKIM or SPF may satisfy DMARC; both are not required.${projection.unknownMessages === 0 ? "" : ` ${formatNumber(projection.unknownMessages)} messages had unknown outcomes and were excluded from both pass and fail rates.`}`,
    ),
    inclusionOriginDisclosure(projection.authenticityOrigins, "alignment-inclusion-origin"),
    h(
      "div",
      {
        style: { overflowX: "auto" },
        role: "region",
        tabIndex: 0,
        "aria-label": "Scrollable alignment table",
      },
      h(
        "table",
        null,
        h("caption", null, "Count-weighted alignment combinations"),
        h(
          "thead",
          null,
          h(
            "tr",
            null,
            h("th", { scope: "col" }, "Aligned mechanism"),
            h("th", { scope: "col" }, "Messages"),
            h("th", { scope: "col" }, "Share"),
            h("th", { scope: "col" }, "DMARC result"),
          ),
        ),
        h(
          "tbody",
          null,
          ...projection.buckets.map((bucket) =>
            h(
              "tr",
              { key: bucket.key },
              h("th", { scope: "row" }, bucket.label),
              h("td", null, formatNumber(bucket.messageCount)),
              h("td", null, formatPercentage(bucket.percentage)),
              h("td", null, alignmentResult(bucket.compliant)),
            ),
          ),
        ),
      ),
    ),
    ...projection.details.map((detail) =>
      h(
        "article",
        {
          key: detail.id,
          "aria-labelledby": `alignment-detail-${detail.id}`,
          style: { marginBlockStart: "1.5rem" },
        },
        h(
          "h3",
          { id: `alignment-detail-${detail.id}` },
          `${detail.sourceIp} · ${formatNumber(detail.count)} messages`,
        ),
        h("p", null, detail.explanation),
        h(
          "div",
          {
            style: {
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(16rem, 1fr))",
              gap: "1rem",
            },
          },
          h(
            "section",
            { "aria-label": "Raw authentication results" },
            h("h4", null, "Raw authentication results"),
            h("h5", null, "DKIM"),
            resultList(
              detail.rawDkim,
              (result) =>
                `${result.result} · ${result.domain ?? "domain not reported"} · selector ${result.selector ?? "not reported"}`,
              "No DKIM authentication result reported",
            ),
            h("h5", null, "SPF"),
            resultList(
              detail.rawSpf,
              (result) =>
                `${result.result} · ${result.domain ?? "domain not reported"} · ${result.scope}`,
              "No SPF authentication result reported",
            ),
          ),
          h(
            "section",
            { "aria-label": "Evaluated alignment" },
            h("h4", null, "Evaluated alignment"),
            h(
              "dl",
              null,
              h("div", null, h("dt", null, "Visible From"), h("dd", null, detail.headerFrom)),
              h("div", null, h("dt", null, "DKIM"), h("dd", null, detail.dkimEvaluated)),
              h("div", null, h("dt", null, "SPF"), h("dd", null, detail.spfEvaluated)),
              h(
                "div",
                null,
                h("dt", null, "Report inclusion origin"),
                h("dd", null, inclusionOriginLabel(detail.inclusionOrigin)),
              ),
              h(
                "div",
                null,
                h("dt", null, "DMARC"),
                h("dd", null, alignmentResult(detail.compliant)),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

function importStatusMessage(entry, policyDomain) {
  if (entry.state !== "complete" || !entry.outcome.queued) return null;
  const parse = entry.parseResult;
  if (parse?.status === "resolved") {
    const { importStatus } = parse;
    const { state } = importStatus;
    if (state === "stored" || state === "duplicate") {
      const selectedDomain = policyDomain ?? entry.outcome.selectedPolicyDomain ?? null;
      const { mismatchedDomains } = parsedImportScope(importStatus, selectedDomain);
      if (mismatchedDomains.length > 0) {
        const detail = `Parsed for ${mismatchedDomains.join(", ")} outside the selected domain ${selectedDomain}.`;
        return state === "duplicate"
          ? `Domain mismatch (duplicate). ${detail} An identical report is already stored.`
          : `Domain mismatch. ${detail}`;
      }
      return state === "stored"
        ? "Parsed and stored."
        : "Duplicate report. An identical report is already stored.";
    }
    // Triage and processing failures already have their own alert.
    if (state !== "pending") return null;
  }
  if (parse?.status === "timeout") return "Still waiting for parsing to finish.";
  if (parse?.status === "error") return "Could not check the import parse status.";
  return "Queued for parsing.";
}

export function ReportImportView({ policyDomain, outcomes, busy, onFiles }) {
  const announce = useStatusAnnouncement();
  const previous = useRef(null);
  useEffect(() => {
    const messages = new Map(
      outcomes.map((entry) => [entry.id, importStatusMessage(entry, policyDomain)]),
    );
    const last = previous.current;
    previous.current = { policyDomain, busy, messages };
    if (last === null || last.policyDomain !== policyDomain) return;
    const updates = busy && !last.busy ? ["Uploading files…"] : [];
    for (const entry of outcomes) {
      const message = messages.get(entry.id);
      if (message && message !== last.messages.get(entry.id)) {
        updates.push(`${entry.fileName}: ${message}`);
      }
    }
    if (updates.length > 0) announce(updates.join(" "));
  }, [announce, busy, outcomes, policyDomain]);

  const selectFiles = (event) => {
    onFiles(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
  };
  const dropFiles = (event) => {
    event.preventDefault();
    if (!busy) onFiles(event.dataTransfer.files);
  };

  return h(
    "section",
    { "aria-labelledby": "report-import-heading" },
    h("h2", { id: "report-import-heading", tabIndex: -1 }, "Import report files"),
    h(
      "p",
      null,
      `Files are archived and queued for parsing while ${policyDomain} is selected. Acceptance here does not mean a report has parsed successfully, and the parser establishes the report type and policy domain from the payload.`,
    ),
    h(
      "label",
      {
        onDragOver: /** @param {import("react").DragEvent} event */ (event) =>
          event.preventDefault(),
        onDrop: dropFiles,
        style: {
          display: "block",
          border: "2px dashed currentColor",
          padding: "1.5rem",
        },
      },
      h("strong", null, "Drop report files here"),
      h("span", { style: { display: "block" } }, "or select them below"),
      h("input", {
        type: "file",
        multiple: true,
        disabled: busy,
        accept:
          ".eml,.gz,.gzip,.zip,.xml,.json,message/rfc822,application/gzip,application/zip,application/xml,text/xml,application/json",
        onChange: selectFiles,
        "aria-label": "Select report files",
      }),
    ),
    busy ? h("p", null, "Uploading files…") : null,
    outcomes.length === 0
      ? null
      : h(
          "ol",
          { "aria-label": "Report import outcomes" },
          ...outcomes.map((entry) =>
            h(
              "li",
              { key: entry.id },
              h("strong", null, entry.fileName),
              entry.state === "pending"
                ? h("p", null, "Uploading…")
                : entry.state === "rejected"
                  ? h("p", { role: "alert" }, h("strong", null, "Rejected. "), entry.reason)
                  : importOutcomeView(entry.outcome, {
                      selectedPolicyDomain: policyDomain,
                      parseResult: entry.parseResult,
                    }),
            ),
          ),
        ),
  );
}

export function ReportBrowserView({
  section = "all",
  filters,
  reports,
  triageItems,
  onReprocess,
  onReviewEvidence = undefined,
  reviewingEvidenceReportId = null,
  onAuthenticityOverride = undefined,
  authenticityOverrideResults = {},
  reprocessingReportId = null,
  reprocessResults = {},
}) {
  return h(
    Fragment,
    null,
    section === "triage"
      ? null
      : h(
          "section",
          { "aria-labelledby": "report-browser-heading" },
          h("h2", { id: "report-browser-heading" }, "Report browser"),
          h(
            "form",
            { role: "search", "aria-label": "Filter reports" },
            h("h3", null, "Filter reports"),
            filterInput("Policy domain", "policyDomain", filters.policyDomain),
            filterInput("Reporter", "reporter", filters.reporter),
            h(
              "label",
              null,
              "Report type ",
              h(
                "select",
                { name: "reportType", defaultValue: filters.reportType ?? "" },
                h("option", { value: "" }, "All report types"),
                h("option", { value: "dmarc-aggregate" }, "DMARC aggregate"),
                h("option", { value: "dmarc-failure" }, "DMARC failure"),
                h("option", { value: "tlsrpt" }, "SMTP TLS"),
                h("option", { value: "unknown" }, "Unknown"),
              ),
            ),
            filterInput(
              "Period starts on or after",
              "periodStart",
              filters.periodStart === undefined ? "" : formatEpoch(filters.periodStart),
            ),
            filterInput(
              "Period ends on or before",
              "periodEnd",
              filters.periodEnd === undefined ? "" : formatEpoch(filters.periodEnd),
            ),
            h("button", { type: "submit" }, "Apply filters"),
          ),
          reports.length === 0
            ? h("p", { role: "status" }, "No reports match these filters.")
            : reportTable(
                reports,
                onReprocess,
                reprocessingReportId,
                reprocessResults,
                onReviewEvidence,
                reviewingEvidenceReportId,
                onAuthenticityOverride,
                authenticityOverrideResults,
              ),
        ),
    section === "reports"
      ? null
      : h(
          "section",
          { "aria-labelledby": "triage-heading" },
          h("h2", { id: "triage-heading" }, "Unknown and unparsed payloads"),
          triageItems.length === 0
            ? h("p", null, "There are no unresolved payloads waiting for triage.")
            : h(
                "ul",
                { "aria-label": "Payloads needing triage" },
                ...triageItems.map((item) =>
                  triageItemView(item, onReprocess, reprocessingReportId, reprocessResults),
                ),
              ),
        ),
  );
}

function reportTable(
  reports,
  onReprocess,
  reprocessingReportId,
  reprocessResults,
  onReviewEvidence,
  reviewingEvidenceReportId,
  onAuthenticityOverride,
  authenticityOverrideResults,
) {
  return h(
    "div",
    {
      style: { overflowX: "auto" },
      tabIndex: 0,
      role: "region",
      "aria-label": "Scrollable report table",
    },
    h(
      "table",
      null,
      h("caption", null, "Ingested reports, newest first"),
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          h("th", { scope: "col" }, "Reporter · type"),
          h("th", { scope: "col" }, "Period · received"),
          h("th", { scope: "col" }, "Warnings"),
          h("th", { scope: "col" }, "Authenticity"),
          h("th", { scope: "col" }, "Archive"),
        ),
      ),
      h(
        "tbody",
        null,
        ...reports.map((report) =>
          h(
            "tr",
            { key: report.id },
            h(
              "th",
              { scope: "row", id: `report-${report.id}` },
              report.reporterName ?? "Reporter not supplied",
              h(
                "small",
                { style: { display: "block" } },
                `${report.policyDomain} · ${report.reportType} · ${formatNumber(report.recordCount)} records`,
              ),
            ),
            h(
              "td",
              null,
              `${formatEpoch(report.periodStart)} to ${formatEpoch(report.periodEnd)}`,
              h(
                "small",
                { style: { display: "block" } },
                `Received ${formatOperatorTimestamp(report.receivedAt)}`,
              ),
            ),
            h("td", null, warningView(report.warnings)),
            h(
              "td",
              null,
              authenticityView(
                report,
                onAuthenticityOverride,
                authenticityOverrideResults[report.id],
              ),
            ),
            h(
              "td",
              null,
              report.archive.state === "available" && report.archive.downloadHref !== null
                ? h(
                    "a",
                    {
                      className: "inline-link",
                      href: report.archive.downloadHref,
                      download: true,
                    },
                    "Download original archived bytes",
                  )
                : h(
                    "p",
                    null,
                    h("strong", null, "Original download unavailable. "),
                    report.archive.detail,
                  ),
              typeof onReprocess === "function" &&
                typeof report.archive.objectKey === "string" &&
                report.archive.objectKey.length > 0
                ? h(
                    "button",
                    {
                      type: "button",
                      disabled: reprocessingReportId !== null,
                      onClick: () => onReprocess(report),
                    },
                    reprocessingReportId === report.id
                      ? "Queueing reprocess…"
                      : "Reprocess archived report",
                  )
                : null,
              typeof onReviewEvidence === "function"
                ? h(
                    "button",
                    {
                      type: "button",
                      "aria-controls": "report-evidence-detail",
                      "aria-expanded": reviewingEvidenceReportId === report.id,
                      onClick: /** @param {import("react").MouseEvent} event */ (event) =>
                        onReviewEvidence(report, event.currentTarget),
                    },
                    "Review receipt evidence",
                  )
                : null,
              reprocessResultView(reprocessResults[report.id]),
            ),
          ),
        ),
      ),
    ),
  );
}

function authenticityView(report, onAuthenticityOverride, requestResult) {
  const authenticity = report.authenticity;
  const reasons = Array.isArray(authenticity.reasons) ? authenticity.reasons : [];
  return h(
    Fragment,
    null,
    h(
      "p",
      null,
      h("strong", null, `Authenticity confidence: ${authenticity.label}. `),
      authenticity.detail,
    ),
    authenticity.evidenceRecorded === true && authenticity.provenanceAvailable === false
      ? h(
          "p",
          null,
          h("strong", null, "Trusted receipt provenance unavailable. "),
          "This confidence assessment could not use a platform-owned authentication observation.",
        )
      : null,
    reasons.length === 0
      ? null
      : h(
          "ol",
          { "aria-label": "Authenticity assessment reasons" },
          ...reasons.map((reason, index) =>
            h(
              "li",
              { key: `${reason.code}-${String(index)}` },
              h("strong", null, `${reason.signal}: `),
              reason.detail,
            ),
          ),
        ),
    authenticity.override === null || authenticity.override === undefined
      ? null
      : h(
          "p",
          null,
          h("strong", null, `Operator override: ${authenticity.override.decision}. `),
          authenticity.override.reason,
          " ",
          replayStateLabel(authenticity.override.replayState),
        ),
    authenticity.effectiveDisposition === null || authenticity.effectiveDisposition === undefined
      ? null
      : h("p", null, `Effective analytics disposition: ${authenticity.effectiveDisposition}.`),
    h(
      "p",
      null,
      "Analytics Engine is append-only: excluding a report prevents future use but cannot subtract rollups that were already written.",
    ),
    typeof onAuthenticityOverride !== "function" ||
      authenticity.evidenceRecorded !== true ||
      authenticity.excludedFromAnalyticsByDefault === null ||
      authenticity.excludedFromAnalyticsByDefault === undefined
      ? null
      : authenticityOverrideForm(report, onAuthenticityOverride),
    requestResult === undefined
      ? null
      : h(
          "p",
          {
            role: requestResult.state === "failed" ? "alert" : "status",
            "aria-live": "polite",
          },
          requestResult.detail,
        ),
  );
}

function authenticityOverrideForm(report, onAuthenticityOverride) {
  return h(
    "form",
    {
      "aria-label": `Authenticity override for report ${String(report.id)}`,
      onSubmit: (event) => {
        event.preventDefault();
        const submitter = event.nativeEvent?.submitter;
        const decision = submitter?.getAttribute("value");
        if (decision !== "include" && decision !== "exclude") return;
        if (!(event.currentTarget instanceof globalThis.HTMLFormElement)) return;
        const reason = new globalThis.FormData(event.currentTarget).get("reason");
        if (typeof reason === "string" && reason.trim() !== "") {
          onAuthenticityOverride(report, decision, reason.trim());
        }
      },
    },
    h(
      "label",
      null,
      "Operator reason ",
      h("textarea", { name: "reason", required: true, maxLength: 1000 }),
    ),
    h(
      "button",
      { type: "submit", name: "decision", value: "include" },
      "Include in future analytics",
    ),
    h(
      "button",
      { type: "submit", name: "decision", value: "exclude" },
      "Exclude from future analytics",
    ),
    authenticityHasOverride(report.authenticity)
      ? h(
          "button",
          {
            type: "button",
            onClick: () => onAuthenticityOverride(report, "clear", ""),
          },
          "Clear override",
        )
      : null,
  );
}

function authenticityHasOverride(authenticity) {
  return authenticity.override !== null && authenticity.override !== undefined;
}

function replayStateLabel(state) {
  switch (state) {
    case "pending":
      return "Replay pending.";
    case "completed":
      return "Replay completed.";
    case "failed":
      return "Replay failed.";
    default:
      return "No replay required.";
  }
}

function triageKindLabel(kind) {
  const labels = {
    unknown: "Unknown format",
    malformed: "Malformed payload",
    "processing-failure": "Processing failure",
    unmonitored: "Unmonitored domain",
    unsupported: "Unsupported report",
    "archive-missing": "Archive missing",
    "rollup-overflow": "Rollup overflow",
    "rollup-failed": "Rollup failed",
    "dead-letter": "Dead letter",
  };
  return labels[kind] ?? "Other triage item";
}

function triageItemView(item, _onReprocess, _reprocessingReportId, reprocessResults) {
  const resultKey = `triage-${item.id}`;
  return h(
    "li",
    { key: item.id, "aria-labelledby": `triage-item-${item.id}` },
    h(
      "strong",
      { id: `triage-item-${item.id}` },
      `${triageKindLabel(item.kind)} · `,
      h("code", null, item.errorCode),
      ` · ${formatOperatorTimestamp(item.receivedAt)}`,
    ),
    h("p", null, item.errorDetail),
    h("p", null, `Reprocessing: ${item.reprocessStatus}`),
    typeof item.objectKey === "string" && item.objectKey.length > 0
      ? h(
          "p",
          { role: "note" },
          "Unindexed triage payloads cannot be reprocessed by report ID. Resolve the format or domain issue and re-import the report file from the Reports tab.",
        )
      : null,
    reprocessResultView(reprocessResults[resultKey]),
  );
}

function reprocessResultView(result) {
  if (result === undefined) return null;
  return result.state === "complete"
    ? importOutcomeView(result.outcome)
    : h("p", { role: "alert" }, h("strong", null, "Reprocess request rejected. "), result.reason);
}

function importOutcomeView(outcome, options = {}) {
  const selectedPolicyDomain = options.selectedPolicyDomain ?? outcome.selectedPolicyDomain ?? null;
  const parseResult = options.parseResult ?? null;
  const resolved =
    parseResult?.status === "resolved" && parseResult.importStatus?.state !== "pending"
      ? parseResult.importStatus
      : null;

  if (outcome.source === "operator-upload" && outcome.queued && resolved !== null) {
    return resolvedOperatorImportView(outcome, selectedPolicyDomain, resolved);
  }

  const isOperatorUpload = outcome.source === "operator-upload";
  const pendingHint =
    outcome.detectedFormat === "unknown"
      ? "Not yet known (pending parse)"
      : `Pending parse (pre-parse hint: ${outcome.detectedFormat})`;
  const pendingStatusCopy =
    parseResult?.status === "timeout"
      ? "Still waiting for parser completion; report type and policy domain are not yet known. Check the report browser or triage shortly."
      : parseResult?.status === "error"
        ? `Report type and policy domain are not yet known (status check failed: ${parseResult.reason}).`
        : isOperatorUpload
          ? "Report type and policy domain are not yet known until parsing finishes."
          : "The parser will process the archived bytes asynchronously.";

  return h(
    Fragment,
    null,
    outcome.queued
      ? h(
          "p",
          isOperatorUpload ? null : { role: "status" },
          h("strong", null, "Queued for parsing. "),
          pendingStatusCopy,
        )
      : h(
          "p",
          { role: "alert" },
          h("strong", null, "Stored, but not queued. "),
          outcome.rejectedReason,
        ),
    h(
      "dl",
      null,
      outcomeField("Source", outcome.source),
      outcomeField("Archive object", outcome.objectKey),
      isOperatorUpload && selectedPolicyDomain !== null
        ? outcomeField("Selected domain", selectedPolicyDomain)
        : null,
      isOperatorUpload
        ? outcomeField(
            "Report type",
            outcome.queued
              ? pendingHint
              : outcome.detectedFormat === "unknown"
                ? "Not yet known (not parsed)"
                : `Not parsed (pre-parse hint: ${outcome.detectedFormat})`,
          )
        : outcomeField("Detected report type", outcome.detectedFormat),
      isOperatorUpload
        ? outcomeField(
            "Policy domain",
            outcome.queued ? "Not yet known (pending parse)" : "Not parsed",
          )
        : null,
      outcomeField("Raw size", `${formatNumber(outcome.rawSize)} bytes`),
      outcomeField("SHA-256", outcome.sha256),
    ),
  );
}

function parsedImportScope(importStatus, selectedPolicyDomain) {
  const { state, reports, triageItems } = importStatus;
  const storedDomains =
    state === "stored" ? uniqueNonEmpty(reports.map((report) => report.policyDomain)) : [];
  const duplicateItems = triageItems.filter((item) => item.kind === "duplicate");
  const extraTriage = triageItems.filter(
    (item) => item.kind !== "duplicate" && item.reprocessStatus !== "resolved",
  );
  const parsedItems = state === "stored" ? [...duplicateItems, ...extraTriage] : triageItems;
  const parsedDomains = uniqueNonEmpty([
    ...storedDomains,
    ...parsedItems.map((item) => item.policyDomain),
  ]);
  const mismatchedDomains =
    selectedPolicyDomain === null
      ? []
      : parsedDomains.filter(
          (domain) => domain.toLowerCase() !== selectedPolicyDomain.toLowerCase(),
        );
  return { storedDomains, duplicateItems, extraTriage, parsedDomains, mismatchedDomains };
}

function resolvedOperatorImportView(outcome, selectedPolicyDomain, importStatus) {
  if (importStatus.state === "stored") {
    const { storedDomains, duplicateItems, extraTriage, parsedDomains, mismatchedDomains } =
      parsedImportScope(importStatus, selectedPolicyDomain);
    const duplicateDomains = uniqueNonEmpty(duplicateItems.map((item) => item.policyDomain));
    const parsedTypes = uniqueNonEmpty([
      ...importStatus.reports.map((report) => report.reportType),
      ...duplicateItems.map((item) => item.detectedReportType),
      ...extraTriage.map((item) => item.detectedReportType),
    ]);
    const linkedMismatchedDomains =
      selectedPolicyDomain === null
        ? []
        : uniqueNonEmpty([...storedDomains, ...duplicateDomains]).filter(
            (domain) => domain.toLowerCase() !== selectedPolicyDomain.toLowerCase(),
          );
    const hasMismatch = mismatchedDomains.length > 0;
    const includesSelectedDomain =
      selectedPolicyDomain !== null &&
      parsedDomains.some((domain) => domain.toLowerCase() === selectedPolicyDomain.toLowerCase());
    return h(
      Fragment,
      null,
      hasMismatch
        ? h(
            "p",
            { "data-import-domain-mismatch": "true" },
            h("strong", null, "Domain mismatch. "),
            includesSelectedDomain
              ? `Parsed as ${parsedTypes.join(", ")} covering ${parsedDomains.join(", ")}, including ${mismatchedDomains.join(", ")} outside the selected domain ${selectedPolicyDomain}.`
              : `Parsed as ${parsedTypes.join(", ")} for ${parsedDomains.join(", ")}, not the selected domain ${selectedPolicyDomain}. The report was filed under ${storedDomains.join(", ")} rather than ${selectedPolicyDomain}.`,
          )
        : h(
            "p",
            null,
            h("strong", null, "Parsed and stored. "),
            `Filed as ${parsedTypes.join(", ")} for ${storedDomains.join(", ")}.`,
          ),
      ...linkedMismatchedDomains.map((domain) =>
        h(
          "p",
          { key: `view-domain-${domain}` },
          h(
            "a",
            {
              className: "inline-link",
              href: `/reports?policyDomain=${encodeURIComponent(domain)}`,
            },
            `View reports for ${domain}`,
          ),
        ),
      ),
      duplicateItems.length === 0
        ? null
        : h(
            "p",
            null,
            `Additional duplicate payload items already stored: ${formatDuplicateItems(duplicateItems)}.`,
          ),
      extraTriage.length === 0
        ? null
        : h("p", null, `Additional payload items in triage: ${formatTriageItems(extraTriage)}.`),
      h(
        "dl",
        null,
        outcomeField("Source", outcome.source),
        outcomeField("Archive object", outcome.objectKey),
        selectedPolicyDomain === null
          ? null
          : outcomeField("Selected domain", selectedPolicyDomain),
        outcomeField("Parsed report type", parsedTypes.join(", ")),
        outcomeField("Parsed policy domain", parsedDomains.join(", ")),
        outcomeField("Raw size", `${formatNumber(outcome.rawSize)} bytes`),
        outcomeField("SHA-256", outcome.sha256),
      ),
    );
  }

  if (importStatus.state === "duplicate") {
    const { parsedDomains, mismatchedDomains } = parsedImportScope(
      importStatus,
      selectedPolicyDomain,
    );
    const parsedTypes = uniqueNonEmpty(
      importStatus.triageItems.map((item) => item.detectedReportType),
    );
    const hasMismatch = mismatchedDomains.length > 0;
    return h(
      Fragment,
      null,
      hasMismatch
        ? h(
            "p",
            { "data-import-domain-mismatch": "true" },
            h("strong", null, "Domain mismatch (duplicate). "),
            `Parsed as ${parsedTypes.join(", ") || "report"} for ${parsedDomains.join(", ")}, not the selected domain ${selectedPolicyDomain}. An identical report is already stored under ${parsedDomains.join(", ")}.`,
          )
        : h(
            "p",
            null,
            h("strong", null, "Duplicate report. "),
            parsedDomains.length > 0
              ? `Parsed as ${parsedTypes.join(", ") || "report"} for ${parsedDomains.join(", ")}; an identical report is already stored.`
              : "An identical report is already stored.",
          ),
      ...mismatchedDomains.map((domain) =>
        h(
          "p",
          { key: `view-duplicate-domain-${domain}` },
          h(
            "a",
            {
              className: "inline-link",
              href: `/reports?policyDomain=${encodeURIComponent(domain)}`,
            },
            `View reports for ${domain}`,
          ),
        ),
      ),
      h(
        "dl",
        null,
        outcomeField("Source", outcome.source),
        outcomeField("Archive object", outcome.objectKey),
        selectedPolicyDomain === null
          ? null
          : outcomeField("Selected domain", selectedPolicyDomain),
        outcomeField("Parsed report type", parsedTypes.join(", ") || "Not established"),
        outcomeField("Parsed policy domain", parsedDomains.join(", ") || "Not established"),
        outcomeField("Raw size", `${formatNumber(outcome.rawSize)} bytes`),
        outcomeField("SHA-256", outcome.sha256),
      ),
    );
  }

  if (importStatus.state === "triage") {
    const unresolvedNonDuplicates = importStatus.triageItems.filter(
      (item) => item.kind !== "duplicate" && item.reprocessStatus !== "resolved",
    );
    const unresolvedChildFailures = unresolvedNonDuplicates.filter(
      (item) => item.kind !== "dead-letter",
    );
    const resolvedNonDuplicates = importStatus.triageItems.filter(
      (item) => item.kind !== "duplicate" && item.reprocessStatus === "resolved",
    );
    const duplicateItems = importStatus.triageItems.filter((item) => item.kind === "duplicate");
    const primary =
      unresolvedChildFailures[0] ??
      unresolvedNonDuplicates[0] ??
      resolvedNonDuplicates[0] ??
      importStatus.triageItems[0] ??
      null;
    const remainingFailures = unresolvedNonDuplicates.filter((item) => item !== primary);
    const triageDomains = uniqueNonEmpty(importStatus.triageItems.map((item) => item.policyDomain));
    const triageTypes = uniqueNonEmpty(
      importStatus.triageItems.map((item) => item.detectedReportType),
    );
    const duplicateDomains = uniqueNonEmpty(duplicateItems.map((item) => item.policyDomain));
    const linkedDuplicateMismatchDomains =
      selectedPolicyDomain === null
        ? []
        : duplicateDomains.filter(
            (domain) => domain.toLowerCase() !== selectedPolicyDomain.toLowerCase(),
          );
    const isUnmonitored =
      primary?.kind === "unmonitored" ||
      unresolvedNonDuplicates.some((item) => item.kind === "unmonitored");
    const hasMismatch =
      selectedPolicyDomain !== null &&
      triageDomains.some((domain) => domain.toLowerCase() !== selectedPolicyDomain.toLowerCase());
    const domainSummary = triageDomains.join(", ");
    const typeSummary = triageTypes.join(", ") || "Not classified";
    const statusNode = isUnmonitored
      ? h(
          "p",
          {
            role: "alert",
            ...(hasMismatch || triageDomains.length > 0
              ? { "data-import-domain-mismatch": "true" }
              : {}),
          },
          h("strong", null, "Domain mismatch (unmonitored domain). "),
          `Parsed as ${typeSummary} for ${domainSummary || "an unmonitored domain"}, not the selected domain ${selectedPolicyDomain ?? "selected domain"}. Recorded in unmonitored triage under ${domainSummary || "that domain"} rather than filed under ${selectedPolicyDomain ?? "the selected domain"}.`,
        )
      : hasMismatch
        ? h(
            "p",
            { role: "alert", "data-import-domain-mismatch": "true" },
            h("strong", null, `Domain mismatch (${primary?.kind ?? "triage"}). `),
            `Parsed for ${domainSummary}, not the selected domain ${selectedPolicyDomain}. Recorded in triage (${primary?.errorCode ?? "triage"}): ${primary?.errorDetail ?? ""}`,
          )
        : primary?.policyDomain
          ? h(
              "p",
              { role: "alert" },
              h("strong", null, `Recorded in triage (${primary.kind}). `),
              `Parsed for ${primary.policyDomain} (${primary.errorCode}): ${primary.errorDetail}`,
            )
          : triageDomains.length > 0
            ? h(
                "p",
                { role: "alert" },
                h("strong", null, `Recorded in triage (${primary?.kind ?? "triage"}). `),
                `A payload item failed (${primary?.errorCode ?? "triage"}): ${primary?.errorDetail ?? ""}`,
              )
            : h(
                "p",
                { role: "alert" },
                h("strong", null, `Recorded in triage (${primary?.kind ?? "triage"}). `),
                `No policy domain could be established from the payload (${primary?.errorCode ?? "triage"}): ${primary?.errorDetail ?? ""}`,
              );

    return h(
      Fragment,
      null,
      statusNode,
      ...linkedDuplicateMismatchDomains.map((domain) =>
        h(
          "p",
          { key: `view-triage-duplicate-domain-${domain}` },
          h(
            "a",
            {
              className: "inline-link",
              href: `/reports?policyDomain=${encodeURIComponent(domain)}`,
            },
            `View reports for ${domain}`,
          ),
        ),
      ),
      remainingFailures.length === 0
        ? null
        : h(
            "p",
            { role: "alert" },
            `Additional payload items in triage: ${formatTriageItems(remainingFailures)}.`,
          ),
      duplicateItems.length === 0
        ? null
        : h(
            "p",
            { role: "status" },
            `Additional duplicate payload items already stored: ${formatDuplicateItems(duplicateItems)}.`,
          ),
      h(
        "dl",
        null,
        outcomeField("Source", outcome.source),
        outcomeField("Archive object", outcome.objectKey),
        selectedPolicyDomain === null
          ? null
          : outcomeField("Selected domain", selectedPolicyDomain),
        outcomeField("Parsed report type", typeSummary),
        outcomeField("Parsed policy domain", domainSummary || "Not established (unkeyed triage)"),
        primary === null
          ? null
          : outcomeField(
              "Triage detail",
              `${primary.kind} (${primary.errorCode}): ${primary.errorDetail}`,
            ),
        outcomeField("Raw size", `${formatNumber(outcome.rawSize)} bytes`),
        outcomeField("SHA-256", outcome.sha256),
      ),
    );
  }

  return h(
    Fragment,
    null,
    h(
      "p",
      { role: "alert" },
      h("strong", null, "Processing failed. "),
      "The queued payload was dead-lettered before a report was stored.",
    ),
    h(
      "dl",
      null,
      outcomeField("Source", outcome.source),
      outcomeField("Archive object", outcome.objectKey),
      selectedPolicyDomain === null ? null : outcomeField("Selected domain", selectedPolicyDomain),
      outcomeField("Parsed report type", "Not established"),
      outcomeField("Parsed policy domain", "Not established"),
      outcomeField("Raw size", `${formatNumber(outcome.rawSize)} bytes`),
      outcomeField("SHA-256", outcome.sha256),
    ),
  );
}

function uniqueNonEmpty(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function formatDuplicateItems(items) {
  return items
    .map((item) => {
      const type = item.detectedReportType ?? "report";
      return item.policyDomain ? `${type} for ${item.policyDomain}` : type;
    })
    .join("; ");
}

function formatTriageItems(items) {
  return items
    .map((item) =>
      item.policyDomain
        ? `${item.kind} for ${item.policyDomain} (${item.errorCode})`
        : `${item.kind} (${item.errorCode})`,
    )
    .join("; ");
}

function outcomeField(label, value) {
  return h("div", null, h("dt", null, label), h("dd", null, value));
}

export function FailureReportsView({ reports }) {
  return h(
    "section",
    { "aria-labelledby": "failure-reports-heading" },
    h("h2", { id: "failure-reports-heading" }, "DMARC failure reports"),
    reports.length === 0
      ? h(
          "div",
          { role: "status" },
          h("h3", null, "No failure reports received"),
          h(
            "p",
            null,
            "Most major providers do not send DMARC failure reports, even when the domain publishes a failure-reporting address. An empty list is normal and does not mean aggregate reporting is broken.",
          ),
        )
      : h(
          "ol",
          null,
          ...reports.map((report) =>
            h(
              "li",
              { key: report.id },
              h(
                "article",
                { "aria-labelledby": `failure-report-${report.id}` },
                h(
                  "h3",
                  { id: `failure-report-${report.id}` },
                  report.authFailure.length === 0
                    ? report.title
                    : `${report.title} · ${report.authFailure.join(", ")}`,
                ),
                h("p", null, `Received ${formatOperatorTimestamp(report.receivedAt)}`),
                h(
                  "dl",
                  null,
                  minimizedField("Original mail from", report.originalMailFrom),
                  minimizedField("Original recipient", report.originalRecipient),
                  minimizedField("Message body", report.messageBody),
                  minimizedField("Subject", report.subject),
                  minimizedField("Unnamed headers", report.unnamedHeaders),
                ),
                correlationView(report.aggregateCorrelation),
              ),
            ),
          ),
        ),
  );
}

function warningView(warnings) {
  if (warnings.state === "unavailable") {
    return h("p", null, h("strong", null, "Parse warning history unavailable. "), warnings.detail);
  }
  if (warnings.state === "none") {
    return h("p", null, "No parse warnings were recorded for this report.");
  }
  return h(
    Fragment,
    null,
    h("h4", null, "Parse warnings"),
    h(
      "ul",
      null,
      ...warnings.items.map((warning) =>
        h(
          "li",
          { key: `${warning.code}:${warning.path ?? ""}` },
          h("strong", null, `${warning.code}: `),
          warning.message,
          warning.path === null ? null : ` (${warning.path})`,
        ),
      ),
    ),
  );
}

function minimizedField(label, field) {
  let value = "Not present";
  if (field.state === "retained") value = field.value;
  if (field.state === "redacted") {
    value =
      field.retainedValue === null
        ? `Redacted — ${field.reason}`
        : `Redacted — retained domain ${field.retainedValue}. ${field.reason}`;
  }
  return h("div", null, h("dt", null, label), h("dd", null, value));
}

function correlationView(correlation) {
  if (correlation.state === "matched") {
    return h(
      "p",
      null,
      `Matched aggregate report ${correlation.reportId} for ${correlation.sourceIp}, representing ${formatNumber(correlation.messageCount)} messages.`,
    );
  }
  return h(
    "p",
    null,
    correlation.state === "not-found"
      ? `No aggregate correlation found. ${correlation.detail}`
      : `Aggregate correlation unavailable. ${correlation.detail}`,
  );
}

function resultList(results, format, emptyText) {
  return results.length === 0
    ? h("p", null, emptyText)
    : h(
        "ul",
        null,
        ...results.map((result, index) =>
          h("li", { key: `${index}:${format(result)}` }, format(result)),
        ),
      );
}

function inclusionOriginDisclosure(origins, idPrefix) {
  if (!isInclusionOriginCounts(origins)) return null;
  return h(
    "section",
    {
      "aria-labelledby": `${idPrefix}-heading`,
      "data-report-inclusion-origins": "",
    },
    h("h3", { id: `${idPrefix}-heading` }, "Report inclusion origin"),
    h(
      "p",
      null,
      "Message totals are split by how the report entered analytics. Operator-included reports were admitted after operator review; that does not make the receipt authentic. Unassessed reports have no recorded receipt disposition.",
    ),
    h(
      "dl",
      { "aria-label": "Report inclusion origin message totals" },
      inclusionOriginField("Authentically included", origins.authenticallyIncluded),
      inclusionOriginField("Operator included", origins.operatorIncluded),
      inclusionOriginField("Unassessed", origins.unassessed),
    ),
  );
}

function sourceVolumeInclusionOrigins(projection) {
  const populations = [
    ...projection.rows.map((row) => row.authenticityOrigins),
    projection.longTail?.authenticityOrigins,
  ].filter(isInclusionOriginCounts);
  if (populations.length === 0) return undefined;
  return populations.reduce(
    (totals, origins) => ({
      authenticallyIncluded: totals.authenticallyIncluded + origins.authenticallyIncluded,
      operatorIncluded: totals.operatorIncluded + origins.operatorIncluded,
      unassessed: totals.unassessed + origins.unassessed,
    }),
    { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 },
  );
}

function inclusionOriginField(label, count) {
  return h(
    "div",
    { key: label },
    h("dt", null, label),
    h("dd", null, `${formatNumber(count)} messages`),
  );
}

function inclusionOriginCell(origins) {
  if (!isInclusionOriginCounts(origins)) return "Unavailable";
  return `${inclusionOriginLabel("authentically-included")}: ${formatNumber(origins.authenticallyIncluded)}; ${inclusionOriginLabel("operator-included")}: ${formatNumber(origins.operatorIncluded)}; ${inclusionOriginLabel("unassessed")}: ${formatNumber(origins.unassessed)}`;
}

function inclusionOriginLabel(value) {
  if (value === "authentically-included") return "Authentically included";
  if (value === "operator-included") return "Operator included";
  if (value === "unassessed") return "Unassessed";
  return "Unavailable";
}

function isInclusionOriginCounts(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isSafeInteger(value.authenticallyIncluded) &&
    value.authenticallyIncluded >= 0 &&
    Number.isSafeInteger(value.operatorIncluded) &&
    value.operatorIncluded >= 0 &&
    Number.isSafeInteger(value.unassessed) &&
    value.unassessed >= 0
  );
}

function filterInput(label, name, value) {
  return h("label", null, `${label} `, h("input", { name, defaultValue: value ?? "" }));
}

function formatNumber(value) {
  return new Intl.NumberFormat("en").format(value);
}

function alignmentResult(compliant) {
  if (compliant === null) return "Excluded · unknown";
  return compliant ? "Pass" : "Fail";
}

function formatPercentage(value) {
  return value === null ? "Not available" : `${value.toFixed(1)}%`;
}

function formatEpoch(value) {
  return new Date(value * 1_000).toISOString().slice(0, 10);
}
