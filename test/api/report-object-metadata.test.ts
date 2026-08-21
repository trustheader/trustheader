import { describe, expect, it, vi } from "vitest";

import {
  handleReportObjectMetadataRequest,
  type ReportObjectMetadataBucket,
  type ReportObjectMetadataDependencies,
} from "../../src/api/report-object-metadata";
import type { ReportArchiveReference } from "../../src/features/reports/models";

const OBJECT_KEY = "private-object-key-must-not-leak";
const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function archiveBucket(headResult: Awaited<ReturnType<ReportObjectMetadataBucket["head"]>> = null) {
  const object = {
    head: vi.fn(() => Promise.resolve(headResult)),
    get: vi.fn(() => {
      throw new Error("metadata route must not read an archive object");
    }),
  };
  return object as ReportObjectMetadataBucket & { readonly get: typeof object.get };
}

function metadataDependencies(
  overrides: Partial<ReportObjectMetadataDependencies> = {},
): ReportObjectMetadataDependencies {
  const headResult = {
    size: 42,
    httpMetadata: { contentType: "application/gzip" },
    customMetadata: {
      "envelope-from": "receiver@metadata.example.invalid",
      "envelope-to": "reports@metadata.example.invalid",
      sha256: "a".repeat(64),
    },
    get body(): never {
      throw new Error("metadata route must not read an archive body");
    },
  };
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
    reports: {
      findReportArchiveReference: vi.fn(() =>
        Promise.resolve<ReportArchiveReference>({
          reportId: 12,
          reportType: "dmarc-aggregate",
          r2Key: OBJECT_KEY,
        }),
      ),
    },
    archive: archiveBucket(headResult),
    ...overrides,
  };
}

function request(path = "/api/v1/reports/12/object-metadata", authenticated = true): Request {
  const url = `https://dashboard.example.invalid${path}`;
  return authenticated
    ? new Request(url, { headers: { "cf-access-jwt-assertion": "synthetic-access-token" } })
    : new Request(url);
}

describe("report object metadata API", () => {
  it("returns tenant-scoped R2 HEAD metadata without an archive body", async () => {
    const dependencies = metadataDependencies();
    const response = await handleReportObjectMetadataRequest(request(), dependencies);

    expect(response.status).toBe(200);
    expect(dependencies.reports.findReportArchiveReference).toHaveBeenCalledWith("tenant-a", 12);
    expect(dependencies.archive.head).toHaveBeenCalledWith(OBJECT_KEY);
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        metadata: {
          size: 42,
          checksum: "a".repeat(64),
          contentType: "application/gzip",
          customMetadata: {
            envelopeFrom: {
              present: true,
              operatorUploadSentinel: false,
            },
            envelopeTo: { present: true },
          },
        },
      },
    });
  });

  it("authenticates before validating the request or touching storage", async () => {
    const dependencies = metadataDependencies();
    const response = await handleReportObjectMetadataRequest(
      request("/api/v1/reports/not-an-id/object-metadata", false),
      dependencies,
    );

    expect(response.status).toBe(401);
    expect(dependencies.reports.findReportArchiveReference).not.toHaveBeenCalled();
    expect(dependencies.archive.head).not.toHaveBeenCalled();
  });

  it("validates the path and query before touching storage", async () => {
    const dependencies = metadataDependencies();
    const response = await handleReportObjectMetadataRequest(
      request("/api/v1/reports/12/object-metadata?objectKey=forbidden"),
      dependencies,
    );

    expect(response.status).toBe(400);
    expect(dependencies.reports.findReportArchiveReference).not.toHaveBeenCalled();
    expect(dependencies.archive.head).not.toHaveBeenCalled();
  });

  it("does not head R2 when the report is absent or foreign to the tenant", async () => {
    const dependencies = metadataDependencies({
      reports: { findReportArchiveReference: vi.fn(() => Promise.resolve(null)) },
    });
    const response = await handleReportObjectMetadataRequest(request(), dependencies);

    expect(response.status).toBe(404);
    expect(dependencies.archive.head).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "resource-not-found" },
    });
  });

  it("does not disclose archive metadata when its object is missing", async () => {
    const archive = archiveBucket(null);
    const dependencies = metadataDependencies({ archive });
    const response = await handleReportObjectMetadataRequest(request(), dependencies);

    expect(response.status).toBe(404);
    expect(archive.head).toHaveBeenCalledWith(OBJECT_KEY);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "resource-not-found" },
    });
  });

  it("allows only the frozen metadata fields in a successful response", async () => {
    const response = await handleReportObjectMetadataRequest(request(), metadataDependencies());
    const body = (await response.json()) as { data: { metadata: Record<string, unknown> } };

    expect(Object.keys(body.data.metadata).sort()).toEqual([
      "checksum",
      "contentType",
      "customMetadata",
      "size",
    ]);
    expect(body.data.metadata).not.toHaveProperty("key");
    expect(body.data.metadata).not.toHaveProperty("body");
    expect(body.data.metadata).not.toHaveProperty("stream");
    expect(body.data.metadata).not.toHaveProperty("path");
    expect(JSON.stringify(body)).not.toContain(OBJECT_KEY);
    expect(JSON.stringify(body)).not.toContain("receiver@metadata.example.invalid");
    expect(JSON.stringify(body)).not.toContain("reports@metadata.example.invalid");
  });
});
