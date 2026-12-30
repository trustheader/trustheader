import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { gzipSync } from "fflate";
import { assert, describe, expect, it } from "vitest";

import { ReceiptIngestBudget } from "../../../src/ingest/budget";
import { unwrapPayload } from "../../../src/ingest/decode/unwrap";
import {
  parseTlsRptReport,
  TLS_RPT_RESULT_TYPE_MEANINGS,
  TLS_RPT_RESULT_TYPES,
} from "../../../src/ingest/parse/tlsrpt";

const encoder = new TextEncoder();
const TLS_DEVIATION_FIXTURE = readFileSync(
  fileURLToPath(
    new URL("../../fixtures/ingest/tlsrpt/real-world-deviations.json", import.meta.url),
  ),
  "utf8",
);

function fixtureBytes(): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      "organization-name": "Synthetic Transport Reporter",
      "date-range": {
        "start-datetime": "2026-08-17T00:00:00Z",
        "end-datetime": "2026-08-17T23:59:59Z",
      },
      "contact-info": "reports@reporter.example.invalid",
      "report-id": "synthetic-tlsrpt-001",
      policies: [
        {
          policy: {
            "policy-type": "sts",
            "policy-string": ["version: STSv1", "mode: testing"],
            "policy-domain": "example.invalid",
            "mx-host": "*.mail.example.invalid",
          },
          summary: {
            "total-successful-session-count": 5326,
            "total-failure-session-count": 303,
          },
          "failure-details": TLS_RPT_RESULT_TYPES.map((resultType, index) => ({
            "result-type": resultType,
            "sending-mta-ip": `192.0.2.${String(index + 1)}`,
            "receiving-mx-hostname": `mx-${String(index + 1)}.example.invalid`,
            "failed-session-count": index + 1,
          })),
        },
      ],
    }),
  );
}

describe("TLS-RPT parser", () => {
  it("parses RFC 8460 metadata, policy, summary, and every registered result type", () => {
    const result = parseTlsRptReport(fixtureBytes());

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.data).toMatchObject({
      organizationName: "Synthetic Transport Reporter",
      contactInfo: "reports@reporter.example.invalid",
      reportId: "synthetic-tlsrpt-001",
      dateRange: {
        startDatetime: "2026-08-17T00:00:00Z",
        endDatetime: "2026-08-17T23:59:59Z",
      },
    });

    const policy = result.data?.policies[0];
    expect(policy?.policy).toEqual({
      policyType: "sts",
      policyString: ["version: STSv1", "mode: testing"],
      policyDomain: "example.invalid",
      mxHost: "*.mail.example.invalid",
    });
    expect(policy?.summary).toEqual({
      totalSuccessfulSessionCount: 5326,
      totalFailureSessionCount: 303,
    });
    expect(policy?.failureDetails).toHaveLength(TLS_RPT_RESULT_TYPES.length);

    for (const [index, resultType] of TLS_RPT_RESULT_TYPES.entries()) {
      const detail = policy?.failureDetails[index];
      expect(detail).toMatchObject({
        resultType,
        operationalMeaning: TLS_RPT_RESULT_TYPE_MEANINGS[resultType],
        failedSessionCount: index + 1,
      });
    }
  });

  it("normalises enum case and IPv6 while retaining unknown result types", () => {
    const source = JSON.stringify({
      "organization-name": "Synthetic Reporter",
      "date-range": {
        "start-datetime": "2026-08-17T00:00:00Z",
        "end-datetime": "2026-08-17T01:00:00Z",
      },
      "contact-info": "reports@reporter.example.invalid",
      "report-id": "synthetic-unknown-001",
      policies: [
        {
          policy: {
            "policy-type": "STS",
            "policy-string": [],
            "policy-domain": "example.invalid",
          },
          summary: {
            "total-successful-session-count": 0,
            "total-failure-session-count": 1,
          },
          "failure-details": [
            {
              "result-type": "Future-TLS-Result",
              "sending-mta-ip": "2001:0DB8:0000:0000:0000:0000:0000:0001",
              "failed-session-count": 1,
            },
          ],
        },
      ],
    });

    const result = parseTlsRptReport(source);

    expect(result.ok).toBe(true);
    expect(result.data?.policies[0]?.policy.policyType).toBe("sts");
    expect(result.data?.policies[0]?.failureDetails[0]).toMatchObject({
      resultType: "future-tls-result",
      operationalMeaning: null,
      sendingMtaIp: "2001:db8::1",
    });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "mixed-case-enum" }),
        expect.objectContaining({ code: "unknown-result-type" }),
        expect.objectContaining({ code: "ipv6-normalized" }),
      ]),
    );
  });

  it("retains reporter-shaped empty fields and unknown values from the deviation fixture", () => {
    const result = parseTlsRptReport(TLS_DEVIATION_FIXTURE);
    const policy = result.data?.policies[0];
    const detail = policy?.failureDetails[0];

    expect(result.ok).toBe(true);
    expect(result.data?.reportId).toBe("synthetic-tlsrpt-deviation-001");
    expect(policy?.policy.policyType).toBe("sts");
    expect(policy?.policy.mxHost).toEqual(["mx-a.example.invalid"]);
    expect(detail).toMatchObject({
      resultType: "future-tls-result",
      operationalMeaning: null,
      sendingMtaIp: "2001:db8::1",
      receivingMxHostname: null,
      receivingMxHelo: null,
      receivingIp: null,
      additionalInformation: null,
      failureReasonCode: null,
    });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "mixed-case-enum",
          path: "policies/0/policy/policy-type",
        }),
        expect.objectContaining({
          code: "empty-field",
          path: "policies/0/policy/mx-host/1",
        }),
        expect.objectContaining({
          code: "unknown-result-type",
          path: "policies/0/failure-details/0/result-type",
        }),
        expect.objectContaining({
          code: "ipv6-normalized",
          path: "policies/0/failure-details/0/sending-mta-ip",
        }),
        expect.objectContaining({
          code: "empty-field",
          path: "policies/0/failure-details/0/receiving-mx-hostname",
        }),
      ]),
    );
  });

  it("trims MX host arrays and treats empty entries as absent", () => {
    const report = JSON.parse(new TextDecoder().decode(fixtureBytes())) as {
      policies: { policy: { "mx-host": unknown } }[];
    };
    const firstPolicy = report.policies[0];
    if (firstPolicy === undefined) throw new Error("fixture has no policy");
    firstPolicy.policy["mx-host"] = [" mx-a.example.invalid ", "   ", "mx-b.example.invalid"];

    const result = parseTlsRptReport(JSON.stringify(report));

    expect(result.ok).toBe(true);
    expect(result.data?.policies[0]?.policy.mxHost).toEqual([
      "mx-a.example.invalid",
      "mx-b.example.invalid",
    ]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "empty-field",
          path: "policies/0/policy/mx-host/1",
        }),
      ]),
    );
  });

  it("parses an uncompressed report and a gzip report through the decode limits", async () => {
    const bytes = fixtureBytes();
    for (const input of [bytes, gzipSync(bytes)]) {
      const ingestBudget = new ReceiptIngestBudget();
      const payloads = await unwrapPayload(input, {
        maxDecompressedBytes: bytes.byteLength + 1,
        ingestBudget,
      });
      expect(payloads).toMatchObject([{ format: "json" }]);
      const [payload] = payloads;
      assert.isDefined(payload);
      const result = parseTlsRptReport(payload.bytes, ingestBudget);
      expect(result.ok).toBe(true);
      expect(result.data?.reportId).toBe("synthetic-tlsrpt-001");
    }
  });

  it("accepts a valid TLS-RPT gzip member followed by reporter trailer bytes", async () => {
    const payload = fixtureBytes();
    const compressed = gzipSync(payload);
    const trailer = encoder.encode("reporter trailer");
    const withTrailer = new Uint8Array(compressed.byteLength + trailer.byteLength);
    withTrailer.set(compressed);
    withTrailer.set(trailer, compressed.byteLength);

    const ingestBudget = new ReceiptIngestBudget();
    const payloads = await unwrapPayload(withTrailer, {
      maxDecompressedBytes: payload.byteLength + 1,
      ingestBudget,
    });
    expect(payloads).toMatchObject([{ format: "json" }]);
    const [decoded] = payloads;
    assert.isDefined(decoded);
    const result = parseTlsRptReport(decoded.bytes, ingestBudget);

    expect(result.ok).toBe(true);
    expect(result.data?.reportId).toBe("synthetic-tlsrpt-001");
  });

  it("returns structured failures for malformed JSON and missing required fields", () => {
    const malformed = parseTlsRptReport('{"organization-name":');
    expect(malformed.ok).toBe(false);
    expect(malformed.data).toBeNull();
    expect(malformed.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-json" })]),
    );

    const missing = parseTlsRptReport(
      JSON.stringify({
        "organization-name": "Synthetic Reporter",
        policies: [],
      }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.data).toBeNull();
    expect(missing.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-field" })]),
    );
  });

  it("rejects decompressed output above the configured ceiling", async () => {
    const bytes = fixtureBytes();

    await expect(
      unwrapPayload(gzipSync(bytes), {
        maxDecompressedBytes: bytes.byteLength - 1,
      }),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "decompressed-size-exceeded",
    });
  });

  it("rejects an entity-bearing payload before any report parser sees it", async () => {
    await expect(
      unwrapPayload('<!DOCTYPE report [<!ENTITY x "unsafe">]><report/>'),
    ).rejects.toMatchObject({
      kind: "malformed-input",
      code: "doctype-or-entity",
    });
  });
});

describe("policy-type no-policy-found", () => {
  function noPolicyFoundBytes(): Uint8Array {
    return encoder.encode(
      JSON.stringify({
        "organization-name": "Synthetic Transport Reporter",
        "date-range": {
          "start-datetime": "2026-08-17T00:00:00Z",
          "end-datetime": "2026-08-17T23:59:59Z",
        },
        "contact-info": "reports@reporter.example.invalid",
        "report-id": "synthetic-tlsrpt-no-policy",
        policies: [
          {
            policy: {
              "policy-type": "no-policy-found",
              "policy-domain": "example.invalid",
            },
            summary: {
              "total-successful-session-count": 1,
              "total-failure-session-count": 0,
            },
          },
        ],
      }),
    );
  }

  it("accepts a report whose policy carries no policy-string", () => {
    const result = parseTlsRptReport(noPolicyFoundBytes());

    expect(result.error).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.data?.policies).toHaveLength(1);
    expect(result.data?.policies[0]?.policy.policyType).toBe("no-policy-found");
    expect(result.data?.policies[0]?.policy.policyString).toEqual([]);
    expect(result.data?.policies[0]?.summary.totalSuccessfulSessionCount).toBe(1);
  });

  it("still requires policy-string when a policy was actually applied", () => {
    const bytes = encoder.encode(
      JSON.stringify({
        "organization-name": "Synthetic Transport Reporter",
        "date-range": {
          "start-datetime": "2026-08-17T00:00:00Z",
          "end-datetime": "2026-08-17T23:59:59Z",
        },
        "contact-info": "reports@reporter.example.invalid",
        "report-id": "synthetic-tlsrpt-sts-no-string",
        policies: [
          {
            policy: {
              "policy-type": "sts",
              "policy-domain": "example.invalid",
            },
            summary: {
              "total-successful-session-count": 1,
              "total-failure-session-count": 0,
            },
          },
        ],
      }),
    );

    expect(parseTlsRptReport(bytes).ok).toBe(false);
  });

  it("accepts lowercase RFC 3339 t/z timestamps and omitted policy-string on fetch errors", () => {
    const bytes = encoder.encode(
      JSON.stringify({
        "organization-name": "Synthetic Transport Reporter",
        "date-range": {
          "start-datetime": "2026-08-17t00:00:00z",
          "end-datetime": "2026-08-17t23:59:59z",
        },
        "contact-info": "reports@reporter.example.invalid",
        "report-id": "synthetic-tlsrpt-fetch-error",
        policies: [
          {
            policy: {
              "policy-type": "sts",
              "policy-domain": "example.invalid",
            },
            summary: {
              "total-successful-session-count": 0,
              "total-failure-session-count": 3,
            },
            "failure-details": [
              {
                "result-type": "sts-policy-fetch-error",
                "failed-session-count": 3,
              },
            ],
          },
        ],
      }),
    );

    const result = parseTlsRptReport(bytes);
    expect(result.ok).toBe(true);
    expect(result.data?.policies[0]?.policy.policyString).toEqual([]);
  });

  it("caps 300+ benign TLS-RPT warnings at 256 with a truncation marker", () => {
    const details = Array.from({ length: 300 }, (_, index) => ({
      "result-type": `custom-result-${String(index)}`,
      "failed-session-count": 1,
    }));
    const bytes = encoder.encode(
      JSON.stringify({
        "organization-name": "Synthetic Transport Reporter",
        "date-range": {
          "start-datetime": "2026-08-17T00:00:00Z",
          "end-datetime": "2026-08-17T23:59:59Z",
        },
        "contact-info": "reports@reporter.example.invalid",
        "report-id": "synthetic-tlsrpt-many-warnings",
        policies: [
          {
            policy: {
              "policy-type": "sts",
              "policy-string": ["version: STSv1"],
              "policy-domain": "example.invalid",
            },
            summary: {
              "total-successful-session-count": 0,
              "total-failure-session-count": 300,
            },
            "failure-details": details,
          },
        ],
      }),
    );

    const result = parseTlsRptReport(bytes);
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(256);
    expect(result.warnings.at(-1)).toMatchObject({ code: "parse-warnings-truncated" });
  });
});
