import { describe, expect, it } from "vitest";

import { createExportDownloadResponse } from "../../../src/features/exports/download";
import type { DownloadableExportArtifact } from "../../../src/features/exports/types";

const artifact: DownloadableExportArtifact = {
  artifactId: "artifact-1",
  tenantId: "tenant-a",
  scheduleId: "schedule-1",
  periodKey: "2026-08-01T09:00:00.000Z/2026-08-02T09:00:00.000Z",
  kind: "json",
  filename: "scheduled-report.json",
  contentType: "application/json; charset=utf-8",
  createdAt: "2026-08-02T09:01:00.000Z",
  byteLength: 2,
  body: new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{}"));
      controller.close();
    },
  }),
};

describe("scheduled export downloads", () => {
  it("returns a no-store attachment with nosniff protection", async () => {
    const response = createExportDownloadResponse(artifact);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="scheduled-report.json"',
    );
    await expect(response.text()).resolves.toBe("{}");
  });

  it("downloads the formatted stakeholder HTML artifact safely", async () => {
    const response = createExportDownloadResponse({
      ...artifact,
      kind: "stakeholder",
      filename: "scheduled-summary-2026-08-02.html",
      contentType: "text/html; charset=utf-8",
      byteLength: 30,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("<h1>DMARC posture summary</h1>"));
          controller.close();
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="scheduled-summary-2026-08-02.html"',
    );
    await expect(response.text()).resolves.toBe("<h1>DMARC posture summary</h1>");
  });
});
