import { describe, expect, it } from "vitest";

import {
  createCsvBundleStream,
  createJsonBundleStream,
  EXPORT_CSV_HEADERS,
} from "../../../src/features/exports/streaming";
import type { ExportDataStreams } from "../../../src/features/exports/types";

const report = {
  id: 1,
  report_type: "dmarc-aggregate",
  reporter_org: "Reporter",
  reporter_email: "reports@example.invalid",
  external_report_id: "report-1",
  policy_domain: "example.invalid",
  period_start: 1_000,
  period_end: 2_000,
  r2_key: "raw/dmarc-aggregate/date/id.xml",
  schema_generation: "rfc9990",
  received_at: "2026-08-02T00:00:00.000Z",
  record_count: 1,
} as const;

const streams = (pulled: string[]): ExportDataStreams => ({
  reports: {
    [Symbol.asyncIterator]() {
      return (async function* () {
        await Promise.resolve();
        pulled.push("reports");
        yield report;
      })();
    },
  },
  sources: {
    [Symbol.asyncIterator]() {
      return (async function* () {
        await Promise.resolve();
        pulled.push("sources");
        yield {
          ip: "192.0.2.1",
          ptr: "mail.example.invalid",
          fcrdns_ok: 1,
          asn: 64_496,
          as_org: "Example Network",
          provider_key: null,
          classification: "known",
          first_seen: "2026-08-01T00:00:00.000Z",
          last_seen: "2026-08-02T00:00:00.000Z",
        };
      })();
    },
  },
  findings: {
    [Symbol.asyncIterator]() {
      return (async function* () {
        await Promise.resolve();
        pulled.push("findings");
        yield {
          assessment_run_id: 2,
          check_id: "dmarc-policy",
          status: "fail",
          severity: "critical",
          observed: "=formula",
          expected: "reject",
          detail: 'Needs review, "quoted"',
        };
      })();
    },
  },
});

const reportInclusion = {
  defaultIncludedReportCount: 2,
  operatorIncludedReportCount: 1,
} as const;

async function text(body: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(body).text();
}

function parseCsv(value: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === undefined) continue;
    if (quoted) {
      if (character === '"') {
        if (value[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (character !== "\r") {
      field += character;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe("scheduled export streams", () => {
  it("does not pull any source row until the response body is consumed", async () => {
    const pulled: string[] = [];
    const body = createJsonBundleStream(streams(pulled), reportInclusion);

    expect(pulled).toEqual([]);
    await expect(text(body)).resolves.toContain('"reports"');
    expect(pulled).toEqual(["reports", "sources", "findings"]);
  });

  it("emits a tagged JSON bundle and a single stable CSV schema", async () => {
    const pulled: string[] = [];
    const json = await text(createJsonBundleStream(streams(pulled), reportInclusion));
    const csv = await text(createCsvBundleStream(streams([]), reportInclusion));

    expect(JSON.parse(json)).toEqual({
      reportInclusion,
      reports: [report],
      sources: [expect.objectContaining({ ip: "192.0.2.1" })],
      findings: [expect.objectContaining({ check_id: "dmarc-policy" })],
    });
    const parsed = parseCsv(csv);
    const expectedHeaders = EXPORT_CSV_HEADERS.trimEnd().split(",");
    expect(parsed[0]).toEqual(expectedHeaders);
    expect(parsed).toHaveLength(5);
    expect(parsed.slice(1).every((row) => row.length === expectedHeaders.length)).toBe(true);
    expect(parsed[1]?.[0]).toBe("report-inclusion");
    expect(parsed[1]?.[29]).toBe("2");
    expect(parsed[1]?.[30]).toBe("1");
    expect(parsed[4]?.[26]).toBe("'=formula");
    expect(parsed[4]?.[28]).toBe('Needs review, "quoted"');
  });

  it("preserves a CSV source failure for the scheduled-run failure record", async () => {
    const unavailable = new Error("D1 export read temporarily unavailable");
    const failingRows: ExportDataStreams = {
      reports: {
        [Symbol.asyncIterator]() {
          return (async function* () {
            await Promise.reject(unavailable);
            yield report;
          })();
        },
      },
      sources: streams([]).sources,
      findings: streams([]).findings,
    };

    await expect(text(createCsvBundleStream(failingRows, reportInclusion))).rejects.toThrow(
      "D1 export read temporarily unavailable",
    );
  });
});
