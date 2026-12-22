import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  handleReportArchiveRequest,
  handleReportImportRequest,
  type ReportArchiveDependencies,
  type ReportImportDependencies,
} from "../../src/api/report-import";
import type { MonitoredDomainStore } from "../../src/data/domains";
import type { ReportArchiveReference } from "../../src/features/reports/models";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { MonitoredDomainRow } from "../../src/shared/types";
import type { ArchiveBucket, ArchiveRawInput } from "../../src/storage/archive";

const TOKEN = "b".repeat(48);
const OBJECT_KEY = "raw/dmarc-aggregate/2026-08-19/01ARZ3NDEKTSV4RRFFQ69G5FAV.xml";
const SHA256 = "c".repeat(64);
const RECEIVED_AT = "2026-08-19T12:00:00.000Z";
const AGGREGATE_XML = "<feedback><report_metadata/><policy_published/></feedback>";
const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function monitoredDomain(): MonitoredDomainRow {
  return {
    tenant_id: "tenant-a",
    domain: "policy.example.invalid",
    added_at: "2026-08-18T00:00:00.000Z",
    ingest_mode: "central",
    report_token: TOKEN,
    is_active: 1,
  };
}

function domainStore(row: MonitoredDomainRow | null = monitoredDomain()) {
  return {
    list: vi.fn(() => Promise.resolve(row === null ? [] : [row])),
    find: vi.fn(() => Promise.resolve(row)),
    insert: vi.fn(() => Promise.resolve()),
    update: vi.fn(() => Promise.resolve(true)),
    remove: vi.fn(() => Promise.resolve(true)),
    retainedCounts: vi.fn(() => Promise.resolve({ reports: 0, assessmentRuns: 0 })),
  } satisfies MonitoredDomainStore;
}

function archiveBucket(getResult: Awaited<ReturnType<ArchiveBucket["get"]>> = null) {
  return {
    put: vi.fn(() => Promise.resolve({})),
    get: vi.fn(() => Promise.resolve(getResult)),
    delete: vi.fn(() => Promise.resolve()),
  } satisfies ArchiveBucket;
}

function dependencies(overrides: Partial<ReportImportDependencies> = {}): ReportImportDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(
        (): Promise<import("jose").JWTPayload> => Promise.resolve({ sub: "user-1" }),
      ),
    },
    tenantId: "tenant-a",
    reportingDomain: "reports.example.invalid",
    domains: domainStore(),
    reports: {
      findReportArchiveReference: vi.fn(() =>
        Promise.resolve<ReportArchiveReference>({
          reportId: 41,
          reportType: "dmarc-aggregate",
          r2Key: OBJECT_KEY,
          holdsFailureReport: false,
        }),
      ),
    },
    archive: archiveBucket(),
    queue: { send: vi.fn(() => Promise.resolve()) },
    maxRawBytes: 1024,
    now: () => new Date(RECEIVED_AT),
    archivePayload: vi.fn(() => Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 })),
    ...overrides,
  };
}

function importRequest(
  body: BodyInit = AGGREGATE_XML,
  headers: HeadersInit = {
    "content-type": "application/xml; charset=utf-8",
  },
): Request {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("cf-access-jwt-assertion", "synthetic-access-token");
  return new Request(
    "https://dashboard.example.invalid/api/v1/reports/import?policyDomain=policy.example.invalid",
    {
      method: "POST",
      headers: requestHeaders,
      body,
    },
  );
}

async function dataOf(response: Response): Promise<Record<string, unknown>> {
  const body: { data: Record<string, unknown> } = await response.json();
  return body.data;
}

describe("operator report import API", () => {
  it("authenticates before reading the body or touching storage", async () => {
    const domains = domainStore();
    const request = new Request(
      "https://dashboard.example.invalid/api/v1/reports/import?policyDomain=policy.example.invalid",
      {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: AGGREGATE_XML,
      },
    );
    const response = await handleReportImportRequest(request, dependencies({ domains }));

    expect(response.status).toBe(401);
    expect(domains.find).not.toHaveBeenCalled();
  });

  it("archives first with sentinel metadata and then queues an unchanged IngestMessage", async () => {
    const order: string[] = [];
    const archiveInputs: ArchiveRawInput[] = [];
    const archivePayload = vi.fn((input: ArchiveRawInput) => {
      order.push("archive");
      archiveInputs.push(input);
      return Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 });
    });
    const send = vi.fn(() => {
      order.push("queue");
      return Promise.resolve();
    });
    const response = await handleReportImportRequest(
      importRequest(),
      dependencies({ archivePayload, queue: { send } }),
    );

    expect(response.status).toBe(202);
    expect(order).toEqual(["archive", "queue"]);
    const input = archiveInputs[0];
    expect(input).toMatchObject({
      reportType: "dmarc-aggregate",
      receivedAt: RECEIVED_AT,
      extension: "xml",
      envelopeFrom: "operator-upload@invalid",
      envelopeTo: `${TOKEN}@reports.example.invalid`,
      messageId: null,
      rawSize: AGGREGATE_XML.length,
      ingestOrigin: "operator-upload",
    });
    expect(send).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      r2Key: OBJECT_KEY,
      reportTypeHint: "dmarc-aggregate",
      envelopeFrom: "operator-upload@invalid",
      envelopeTo: `${TOKEN}@reports.example.invalid`,
      messageId: null,
      receivedAt: RECEIVED_AT,
      rawSize: AGGREGATE_XML.length,
      sha256: SHA256,
      ingestOrigin: "operator-upload",
    });
    expect(await dataOf(response)).toEqual({
      import: {
        source: "operator-upload",
        objectKey: OBJECT_KEY,
        detectedFormat: "dmarc-aggregate",
        rawSize: AGGREGATE_XML.length,
        sha256: SHA256,
        queued: true,
        rejectedReason: null,
      },
    });
  });

  it("returns a recoverable queued false outcome when enqueue fails after archive", async () => {
    const response = await handleReportImportRequest(
      importRequest(),
      dependencies({
        queue: {
          send: vi.fn(() => Promise.reject(new Error("queue unavailable"))),
        },
      }),
    );

    expect(response.status).toBe(202);
    const data = (await dataOf(response)) as {
      import: { queued: boolean; rejectedReason: string | null };
    };
    expect(data.import.queued).toBe(false);
    expect(data.import.rejectedReason).toBeTruthy();
  });

  it("rejects an inactive or unmonitored domain before archive writes", async () => {
    const archivePayload = vi.fn(() => Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 }));
    const response = await handleReportImportRequest(
      importRequest(),
      dependencies({ domains: domainStore(null), archivePayload }),
    );

    expect(response.status).toBe(400);
    expect(archivePayload).not.toHaveBeenCalled();
  });

  it("rejects declared and actual over-limit bodies before archive writes", async () => {
    const archivePayload = vi.fn(() => Promise.resolve({ r2Key: OBJECT_KEY, sha256: SHA256 }));
    const declared = await handleReportImportRequest(
      importRequest("tiny", {
        "content-type": "application/xml",
        "content-length": "1025",
      }),
      dependencies({ archivePayload }),
    );
    const actual = await handleReportImportRequest(
      importRequest("x".repeat(1025)),
      dependencies({ archivePayload }),
    );

    expect(declared.status).toBe(400);
    expect(actual.status).toBe(400);
    expect(archivePayload).not.toHaveBeenCalled();
  });
});

describe("archive reprocess API", () => {
  it("accepts the request body published by the OpenAPI artifact", async () => {
    const artifact = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../docs/api/openapi-v1.json", import.meta.url)),
        "utf8",
      ),
    ) as {
      paths: Record<
        string,
        {
          post: {
            requestBody: {
              content: { "application/json": { schema: unknown } };
            };
          };
        }
      >;
    };
    const schema = artifact.paths["/api/v1/reports/reprocess"]?.post.requestBody.content[
      "application/json"
    ].schema as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["reportId"]);
    expect(Object.keys(schema.properties)).toEqual(["reportId"]);

    const response = await handleReportImportRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify(Object.fromEntries(schema.required.map((key) => [key, 41]))),
      }),
      dependencies({
        archive: archiveBucket({
          body: new ReadableStream<Uint8Array>(),
          customMetadata: {
            "envelope-from": "operator-upload@invalid",
            "envelope-to": `${TOKEN}@reports.example.invalid`,
            "ingest-origin": "operator-upload",
            "message-id": "",
            "received-at": RECEIVED_AT,
            "raw-size": "11",
            sha256: SHA256,
          },
        }),
      }),
    );

    expect(response.status).toBe(202);
  });

  it("denies a foreign-but-real report before reading R2 or enqueueing", async () => {
    const archive = archiveBucket({
      body: new ReadableStream<Uint8Array>(),
      customMetadata: {},
    });
    const send = vi.fn(() => Promise.resolve());
    const storedReports = new Map<string, ReportArchiveReference>([
      [
        "tenant-b:41",
        {
          reportId: 41,
          reportType: "dmarc-aggregate",
          r2Key: OBJECT_KEY,
          holdsFailureReport: false,
        },
      ],
    ]);
    const findReportArchiveReference = vi.fn((tenantId: string, reportId: number) =>
      Promise.resolve(storedReports.get(`${tenantId}:${String(reportId)}`) ?? null),
    );
    const scopedDependencies = dependencies({
      archive,
      queue: { send },
      reports: { findReportArchiveReference },
    });

    const response = await handleReportImportRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reportId: 41 }),
      }),
      scopedDependencies,
    );
    const absentResponse = await handleReportImportRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reportId: 99 }),
      }),
      scopedDependencies,
    );

    expect(response.status).toBe(404);
    expect(absentResponse.status).toBe(404);
    const foreignBody = await response.json();
    const absentBody = await absentResponse.json();
    expect(foreignBody).toMatchObject({
      status: "error",
      error: { code: "resource-not-found" },
    });
    expect(foreignBody).toEqual(absentBody);
    expect(findReportArchiveReference).toHaveBeenCalledWith("tenant-a", 41);
    expect(findReportArchiveReference).toHaveBeenCalledWith("tenant-a", 99);
    expect(archive.get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("reconstructs the queue message from metadata without writing or reading the body", async () => {
    const getReader = vi.fn();
    const archive = archiveBucket({
      body: { getReader } as unknown as ReadableStream<Uint8Array>,
      customMetadata: {
        "envelope-from": "operator-upload@invalid",
        "envelope-to": `${TOKEN}@reports.example.invalid`,
        "ingest-origin": "operator-upload",
        "message-id": "",
        "received-at": RECEIVED_AT,
        "raw-size": "11",
        sha256: SHA256,
      },
    });
    const send = vi.fn(() => Promise.resolve());
    const response = await handleReportImportRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reportId: 41 }),
      }),
      dependencies({ archive, queue: { send } }),
    );

    expect(response.status).toBe(202);
    expect(archive.put).not.toHaveBeenCalled();
    expect(archive.delete).not.toHaveBeenCalled();
    expect(getReader).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      r2Key: OBJECT_KEY,
      reportTypeHint: "dmarc-aggregate",
      envelopeFrom: "operator-upload@invalid",
      envelopeTo: `${TOKEN}@reports.example.invalid`,
      messageId: null,
      receivedAt: RECEIVED_AT,
      rawSize: 11,
      sha256: SHA256,
      ingestOrigin: "operator-upload",
    });
  });

  it("rejects malformed and absent keys before any body is read", async () => {
    const archive = archiveBucket(null);
    const requestFor = (reportId: unknown) =>
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reportId }),
      });

    const malformed = await handleReportImportRequest(requestFor("41"), dependencies({ archive }));
    const findReportArchiveReference = vi.fn(() =>
      Promise.resolve<ReportArchiveReference | null>(null),
    );
    const absent = await handleReportImportRequest(
      requestFor(41),
      dependencies({ archive, reports: { findReportArchiveReference } }),
    );

    expect(malformed.status).toBe(400);
    expect(absent.status).toBe(404);
    expect(archive.get).not.toHaveBeenCalled();
  });

  it("returns the stable error envelope when the archive lookup fails", async () => {
    const archive = archiveBucket();
    archive.get.mockRejectedValueOnce(new Error("R2 unavailable"));
    const response = await handleReportImportRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ reportId: 41 }),
      }),
      dependencies({ archive }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "internal-error" },
    });
  });

  it("does not reprocess a report whose raw archive retention expired", async () => {
    const archive = archiveBucket();
    const response = await handleReportImportRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ reportId: 41 }),
      }),
      dependencies({
        archive,
        reports: {
          findReportArchiveReference: vi.fn(() =>
            Promise.resolve({
              reportId: 41,
              reportType: "dmarc-aggregate" as const,
              r2Key: OBJECT_KEY,
              holdsFailureReport: false,
              rawDeletedAt: "2026-08-24T00:00:00.000Z",
            }),
          ),
        },
      }),
    );

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "retention-expired" },
    });
    expect(archive.get).not.toHaveBeenCalled();
  });

  it("reprocesses raw/unknown keys for parsed report types using R2 head without get", async () => {
    for (const reportType of ["dmarc-aggregate", "dmarc-failure", "tlsrpt"] as const) {
      const unknownKey = "raw/unknown/2026-08-19/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml";
      const head = vi.fn(() =>
        Promise.resolve({
          customMetadata: {
            "envelope-from": "operator-upload@invalid",
            "envelope-to": `${TOKEN}@reports.example.invalid`,
            "ingest-origin": "operator-upload",
            "message-id": "",
            "received-at": RECEIVED_AT,
            "raw-size": "11",
            sha256: SHA256,
          },
        }),
      );
      const archive = {
        ...archiveBucket(),
        head,
      };
      const send = vi.fn(() => Promise.resolve());
      const response = await handleReportImportRequest(
        new Request("https://dashboard.example.invalid/api/v1/reports/reprocess", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": "synthetic-access-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ reportId: 41 }),
        }),
        dependencies({
          archive,
          queue: { send },
          reports: {
            findReportArchiveReference: vi.fn(() =>
              Promise.resolve<ReportArchiveReference>({
                reportId: 41,
                reportType,
                r2Key: unknownKey,
                holdsFailureReport: false,
              }),
            ),
          },
        }),
      );

      expect(response.status).toBe(202);
      expect(head).toHaveBeenCalledWith(unknownKey);
      expect(archive.get).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          r2Key: unknownKey,
          reportTypeHint: reportType,
        }),
      );
    }
  });
});

describe("raw report retrieval and evidence API", () => {
  function archiveDependencies() {
    return {
      accessEnvironment,
      accessVerification: {
        verifyToken: vi.fn(
          (): Promise<import("jose").JWTPayload> => Promise.resolve({ sub: "user-1" }),
        ),
      },
      tenantId: "tenant-a",
      reports: {
        getSourceVolume: vi.fn(),
        listAlignmentObservations: vi.fn(),
        listReportBrowserItems: vi.fn(),
        listTriageBrowserItems: vi.fn(),
        findReportArchiveReference: vi.fn(() =>
          Promise.resolve<ReportArchiveReference | null>({
            reportId: 12,
            reportType: "dmarc-aggregate",
            r2Key: OBJECT_KEY,
            holdsFailureReport: false,
          }),
        ),
        findReportEvidence: vi.fn(() =>
          Promise.resolve({
            evidenceRecorded: true as const,
            reportId: 12,
            objectKey: OBJECT_KEY,
            receivedAt: RECEIVED_AT,
            rawSize: 11,
            sha256: SHA256,
            detectedFormat: "dmarc-aggregate" as const,
            schemaGeneration: "rfc9990",
            warnings: [],
            authenticity: {
              envelopeFrom: "receiver@example.invalid",
              spfAligned: null,
              dkimAligned: null,
              assessedAt: null,
              detail: null,
              provenance: null,
              confidenceScore: null,
              flagged: null,
              excludedFromAnalyticsByDefault: null,
              reasons: null,
              override: null,
            },
          }),
        ),
      },
      archive: archiveBucket({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("raw payload"));
            controller.close();
          },
        }),
      }),
    } satisfies ReportArchiveDependencies;
  }

  function retrievalRequest(suffix: "raw" | "evidence", authenticated = true) {
    const headers = authenticated
      ? { "cf-access-jwt-assertion": "synthetic-access-token" }
      : undefined;
    return new Request(
      `https://dashboard.example.invalid/api/v1/reports/12/${suffix}`,
      headers === undefined ? undefined : { headers },
    );
  }

  it("authenticates before validating the report ID or touching D1", async () => {
    const dependencies = archiveDependencies();
    const response = await handleReportArchiveRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/not-an-id/raw"),
      dependencies,
    );

    expect(response.status).toBe(401);
    expect(dependencies.reports.findReportArchiveReference).not.toHaveBeenCalled();
  });

  it("resolves the report through tenant-scoped D1 before streaming hostile bytes", async () => {
    const dependencies = archiveDependencies();
    const response = await handleReportArchiveRequest(retrievalRequest("raw"), dependencies);

    expect(response.status).toBe(200);
    expect(dependencies.reports.findReportArchiveReference).toHaveBeenCalledWith("tenant-a", 12);
    expect(dependencies.archive.get).toHaveBeenCalledWith(OBJECT_KEY);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="report-12.bin"',
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    await expect(response.text()).resolves.toBe("raw payload");
  });

  it("does not read R2 when the tenant-scoped report row is absent", async () => {
    const dependencies = archiveDependencies();
    dependencies.reports.findReportArchiveReference.mockResolvedValueOnce(null);

    const response = await handleReportArchiveRequest(retrievalRequest("raw"), dependencies);

    expect(response.status).toBe(404);
    expect(dependencies.archive.get).not.toHaveBeenCalled();
  });

  it("reports retention expiry without attempting to read a deleted raw object", async () => {
    const dependencies = archiveDependencies();
    dependencies.reports.findReportArchiveReference.mockResolvedValueOnce({
      reportId: 12,
      reportType: "dmarc-aggregate",
      r2Key: OBJECT_KEY,
      holdsFailureReport: false,
      rawDeletedAt: "2026-08-24T00:00:00.000Z",
    });

    const response = await handleReportArchiveRequest(retrievalRequest("raw"), dependencies);

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "retention-expired" },
    });
    expect(dependencies.archive.get).not.toHaveBeenCalled();
  });

  it("returns resource-not-found when a present report points at a missing archive object", async () => {
    const dependencies = archiveDependencies();
    dependencies.archive.get.mockResolvedValueOnce(null);
    const response = await handleReportArchiveRequest(retrievalRequest("raw"), dependencies);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "resource-not-found" },
    });
  });

  it("returns persisted evidence without touching the archive body", async () => {
    const dependencies = archiveDependencies();
    const response = await handleReportArchiveRequest(retrievalRequest("evidence"), dependencies);

    expect(response.status).toBe(200);
    expect(dependencies.reports.findReportEvidence).toHaveBeenCalledWith("tenant-a", 12);
    expect(dependencies.archive.get).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: { evidence: { reportId: 12, rawSize: 11 } },
    });
  });

  it("blocks viewer and operator from raw and evidence retrieval of dmarc-failure reports", async () => {
    for (const role of ["viewer", "operator"] as const) {
      for (const suffix of ["raw", "evidence"] as const) {
        const deps = archiveDependencies();
        deps.accessVerification.verifyToken = vi.fn(() =>
          Promise.resolve(
            attachAccessAuthorization(
              { email: `${role}@example.invalid` },
              {
                identityKey: `${role}@example.invalid`,
                role,
                source: "identity-role",
                bootstrapOpen: false,
              },
            ),
          ),
        );
        deps.reports.findReportArchiveReference.mockResolvedValueOnce({
          reportId: 12,
          reportType: "dmarc-failure",
          r2Key: "raw/dmarc-failure/2026-08-19/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml",
          holdsFailureReport: false,
        });

        const response = await handleReportArchiveRequest(retrievalRequest(suffix), deps);

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
          status: "error",
          error: { code: "access-denied" },
        });
        expect(deps.archive.get).not.toHaveBeenCalled();
        expect(deps.reports.findReportEvidence).not.toHaveBeenCalled();
      }
    }
  });

  it("limits a shared archive to admins when a sibling report is a failure report", async () => {
    for (const [role, status] of [
      ["viewer", 403],
      ["operator", 403],
      ["admin", 200],
    ] as const) {
      const deps = archiveDependencies();
      deps.accessVerification.verifyToken = vi.fn(() =>
        Promise.resolve(
          attachAccessAuthorization(
            { email: `${role}@example.invalid` },
            {
              identityKey: `${role}@example.invalid`,
              role,
              source: "identity-role",
              bootstrapOpen: false,
            },
          ),
        ),
      );
      deps.reports.findReportArchiveReference.mockResolvedValueOnce({
        reportId: 12,
        reportType: "dmarc-aggregate",
        r2Key: "raw/unknown/2026-08-19/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml",
        holdsFailureReport: true,
      });

      const response = await handleReportArchiveRequest(retrievalRequest("raw"), deps);

      expect(response.status).toBe(status);
      expect(deps.archive.get).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    }
  });

  it("allows admin to retrieve raw and evidence for dmarc-failure reports", async () => {
    for (const suffix of ["raw", "evidence"] as const) {
      const deps = archiveDependencies();
      deps.accessVerification.verifyToken = vi.fn(() =>
        Promise.resolve(
          attachAccessAuthorization(
            { email: "admin@example.invalid" },
            {
              identityKey: "admin@example.invalid",
              role: "admin",
              source: "identity-role",
              bootstrapOpen: false,
            },
          ),
        ),
      );
      deps.reports.findReportArchiveReference.mockResolvedValueOnce({
        reportId: 12,
        reportType: "dmarc-failure",
        r2Key: "raw/dmarc-failure/2026-08-19/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml",
        holdsFailureReport: false,
      });

      const response = await handleReportArchiveRequest(retrievalRequest(suffix), deps);
      expect(response.status).toBe(200);
    }
  });
});
