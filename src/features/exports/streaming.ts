import type { FindingExportRow, ReportExportRow, SourceExportRow } from "../../api/export";
import type { ExportDataStreams, ExportRow } from "./types";

export const EXPORT_CSV_HEADERS =
  "kind,id,report_type,reporter_org,reporter_email,external_report_id,policy_domain,period_start,period_end,r2_key,schema_generation,received_at,record_count,ip,ptr,fcrdns_ok,asn,as_org,provider_key,classification,first_seen,last_seen,assessment_run_id,check_id,status,severity,observed,expected,detail,default_included_report_count,operator_included_report_count\n";

const textEncoder = new TextEncoder();
const JSON_KEYS = ["reports", "sources", "findings"] as const;

export function createJsonBundleStream(
  streams: ExportDataStreams,
  reportInclusion: {
    readonly defaultIncludedReportCount: number;
    readonly operatorIncludedReportCount: number;
  },
): ReadableStream<Uint8Array> {
  const sections = [
    ["reports", streams.reports],
    ["sources", streams.sources],
    ["findings", streams.findings],
  ] as const;
  let sectionIndex = 0;
  let iterator: AsyncIterator<ExportRow> | null = null;
  let firstRow = true;
  let finished = false;
  let startedSection = false;
  let closedSection = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        textEncoder.encode(`{"reportInclusion":${JSON.stringify(reportInclusion)}`),
      );
    },
    async pull(controller) {
      try {
        while (sectionIndex < sections.length) {
          const section = sections[sectionIndex];
          if (section === undefined) break;
          if (iterator === null) {
            iterator = section[1][Symbol.asyncIterator]();
            const prefix = `,"${section[0]}":[`;
            controller.enqueue(textEncoder.encode(prefix));
            startedSection = true;
            closedSection = false;
            firstRow = true;
          }
          const next = await iterator.next();
          if (!next.done) {
            const prefix = firstRow ? "" : ",";
            firstRow = false;
            const projected = projectRow(section[0], next.value);
            controller.enqueue(textEncoder.encode(`${prefix}${JSON.stringify(projected)}`));
            return;
          }
          await closeIterator(iterator);
          iterator = null;
          if (startedSection && !closedSection) {
            controller.enqueue(textEncoder.encode("]"));
            closedSection = true;
          }
          sectionIndex += 1;
        }
        if (!finished) {
          finished = true;
          controller.enqueue(textEncoder.encode("}"));
          controller.close();
        }
      } catch (error) {
        await closeIterator(iterator);
        iterator = null;
        finished = true;
        controller.error(streamFailure("Scheduled JSON export stream failed", error));
      }
    },
    async cancel() {
      await closeIterator(iterator);
      iterator = null;
      finished = true;
    },
  });
}

export function createCsvBundleStream(
  streams: ExportDataStreams,
  reportInclusion: {
    readonly defaultIncludedReportCount: number;
    readonly operatorIncludedReportCount: number;
  },
): ReadableStream<Uint8Array> {
  const sections = [streams.reports, streams.sources, streams.findings];
  let sectionIndex = 0;
  let iterator: AsyncIterator<ExportRow> | null = null;
  let finished = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(textEncoder.encode(EXPORT_CSV_HEADERS));
      controller.enqueue(textEncoder.encode(inclusionCsvLine(reportInclusion)));
    },
    async pull(controller) {
      try {
        while (sectionIndex < sections.length) {
          const source = sections[sectionIndex];
          if (source === undefined) break;
          iterator ??= source[Symbol.asyncIterator]();
          const next = await iterator.next();
          if (!next.done) {
            const kind =
              sectionIndex === 0 ? "reports" : sectionIndex === 1 ? "sources" : "findings";
            controller.enqueue(textEncoder.encode(csvLine(kind, next.value)));
            return;
          }
          await closeIterator(iterator);
          iterator = null;
          sectionIndex += 1;
        }
        if (!finished) {
          finished = true;
          controller.close();
        }
      } catch (error) {
        await closeIterator(iterator);
        iterator = null;
        finished = true;
        controller.error(streamFailure("Scheduled CSV export stream failed", error));
      }
    },
    async cancel() {
      await closeIterator(iterator);
      iterator = null;
      finished = true;
    },
  });
}

function csvLine(kind: string, row: ExportRow): string {
  const projected = projectRow(kind, row);
  const values: readonly (string | number | null)[] = [
    kind,
    ...("report_type" in projected
      ? [
          projected.id,
          projected.report_type,
          projected.reporter_org,
          projected.reporter_email,
          projected.external_report_id,
          projected.policy_domain,
          projected.period_start,
          projected.period_end,
          projected.r2_key,
          projected.schema_generation,
          projected.received_at,
          projected.record_count,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        ]
      : "ip" in projected
        ? [
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            projected.ip,
            projected.ptr,
            projected.fcrdns_ok,
            projected.asn,
            projected.as_org,
            projected.provider_key,
            projected.classification,
            projected.first_seen,
            projected.last_seen,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
          ]
        : [
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            projected.assessment_run_id,
            projected.check_id,
            projected.status,
            projected.severity,
            projected.observed,
            projected.expected,
            projected.detail,
          ]),
    null,
    null,
  ];
  return `${values.map(csvCell).join(",")}\n`;
}

function inclusionCsvLine(reportInclusion: {
  readonly defaultIncludedReportCount: number;
  readonly operatorIncludedReportCount: number;
}): string {
  const values: readonly (string | number | null)[] = [
    "report-inclusion",
    ...Array<string | number | null>(28).fill(null),
    reportInclusion.defaultIncludedReportCount,
    reportInclusion.operatorIncludedReportCount,
  ];
  return `${values.map(csvCell).join(",")}\n`;
}

function projectRow(
  kind: string,
  row: ExportRow,
): ReportExportRow | SourceExportRow | FindingExportRow {
  if (kind === "reports" && "report_type" in row) {
    return {
      id: row.id,
      report_type: row.report_type,
      reporter_org: row.reporter_org,
      reporter_email: row.reporter_email,
      external_report_id: row.external_report_id,
      policy_domain: row.policy_domain,
      period_start: row.period_start,
      period_end: row.period_end,
      r2_key: row.r2_key,
      schema_generation: row.schema_generation,
      received_at: row.received_at,
      record_count: row.record_count,
    };
  }
  if (kind === "sources" && "ip" in row) {
    return {
      ip: row.ip,
      ptr: row.ptr,
      fcrdns_ok: row.fcrdns_ok,
      asn: row.asn,
      as_org: row.as_org,
      provider_key: row.provider_key,
      classification: row.classification,
      first_seen: row.first_seen,
      last_seen: row.last_seen,
    };
  }
  if (kind === "findings" && "assessment_run_id" in row) {
    return {
      assessment_run_id: row.assessment_run_id,
      check_id: row.check_id,
      status: row.status,
      severity: row.severity,
      observed: row.observed,
      expected: row.expected,
      detail: row.detail,
    };
  }
  throw new Error(`Scheduled export row does not match ${kind} section`);
}

function csvCell(value: string | number | null): string {
  if (value === null) return "";
  const stringValue = String(value);
  const safeValue = /^[=+\-@\t\r\n]/u.test(stringValue) ? `'${stringValue}` : stringValue;
  return /[",\n\r]/u.test(safeValue) ? `"${safeValue.replaceAll('"', '""')}"` : safeValue;
}

function streamFailure(fallback: string, error: unknown): Error {
  return error instanceof Error ? error : new Error(fallback);
}

async function closeIterator(iterator: AsyncIterator<ExportRow> | null): Promise<void> {
  if (iterator === null) return;
  try {
    await iterator.return?.();
  } catch {
    // The response is already ending; cleanup must not mask its result.
  }
}

export const JSON_EXPORT_SECTIONS = JSON_KEYS;
