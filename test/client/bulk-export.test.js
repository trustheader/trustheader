import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  BulkExportForm,
  BulkExportGuidance,
  buildBulkExportPath,
  requestBulkExport,
  saveBulkExport,
} from "../../src/client/bulk-export.jsx";

describe("bulk export client contract", () => {
  it("builds only the strict export query and never includes a tenant selector", () => {
    const path = buildBulkExportPath({
      resource: "findings",
      format: "json",
      policyDomain: "Mail.Example.Invalid",
      from: "2026-08-01",
      to: "2026-08-24",
      status: "fail",
      severity: "critical",
      limit: "25000",
    });
    const url = new URL(path, "https://app.example.invalid");

    expect(url.pathname).toBe("/api/v1/export");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      resource: "findings",
      format: "json",
      policyDomain: "mail.example.invalid",
      from: "2026-08-01",
      to: "2026-08-24",
      status: "fail",
      severity: "critical",
      limit: "25000",
    });
    expect([...url.searchParams.keys()]).not.toContain("tenantId");
  });

  it.each(["reports", "sources"])("rejects finding-only filters for a %s export", (resource) => {
    expect(() =>
      buildBulkExportPath({
        resource,
        format: "csv",
        policyDomain: "",
        from: "",
        to: "",
        status: "fail",
        severity: "",
        limit: "10000",
      }),
    ).toThrow("available only for findings exports");
  });

  it.each([
    [{ policyDomain: "bad domain" }, "valid policy domain"],
    [{ from: "2026-02-30" }, "valid UTC start date"],
    [{ from: "2026-08-24", to: "2026-08-23" }, "on or after"],
    [{ limit: "100001" }, "1 through 100,000"],
  ])("rejects an invalid query draft", (change, message) => {
    expect(() => buildBulkExportPath({ ...reportsDraft(), ...change })).toThrow(message);
  });

  it("offers finding filters only when findings are selected", () => {
    const reportsMarkup = renderToStaticMarkup(
      createElement(BulkExportForm, {
        draft: reportsDraft(),
        onExport: () => {},
      }),
    );
    const findingsMarkup = renderToStaticMarkup(
      createElement(BulkExportForm, {
        draft: { ...reportsDraft(), resource: "findings" },
        onExport: () => {},
      }),
    );

    expect(reportsMarkup).not.toContain('name="status"');
    expect(reportsMarkup).not.toContain('name="severity"');
    expect(findingsMarkup).toContain('name="status"');
    expect(findingsMarkup).toContain('name="severity"');
  });

  it("uses labelled native controls and explains tenant-implicit scoping", () => {
    const formMarkup = renderToStaticMarkup(
      createElement(BulkExportForm, {
        draft: reportsDraft(),
        onExport: () => {},
      }),
    );
    const guidanceMarkup = renderToStaticMarkup(createElement(BulkExportGuidance));

    expect(formMarkup).toContain('<label class="field" for="resource">');
    expect(formMarkup).toContain('<label class="field" for="format">');
    expect(formMarkup).toContain('<label class="field" for="policyDomain">');
    expect(formMarkup).toContain('<label class="field" for="from">');
    expect(formMarkup).toContain('<label class="field" for="to">');
    expect(formMarkup).toContain('<button class="button button-primary" type="submit">');
    expect(guidanceMarkup).toContain("exported from the signed-in tenant");
    expect(guidanceMarkup).toContain("never changes which tenant is read");
    expect(guidanceMarkup).toContain('aria-controls="bulk-export-guidance-content"');
  });

  it("requests the streamed route once and preserves the server rejection reason", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        Response.json(
          {
            apiVersion: "v1",
            status: "error",
            error: { code: "invalid-request", message: "The end date is outside retention." },
          },
          { status: 400 },
        ),
      ),
    );

    await expect(requestBulkExport(reportsDraft(), request)).rejects.toThrow(
      "The end date is outside retention.",
    );
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("/api/v1/export?resource=reports&format=csv&limit=10000", {
      method: "GET",
      headers: { accept: "text/csv" },
    });
  });

  it("turns a complete successful response into a named download", async () => {
    const file = await requestBulkExport(reportsDraft(), () =>
      Promise.resolve(new Response("id,report_type\n", { status: 200 })),
    );

    expect(file.filename).toBe("reports.csv");
    await expect(file.blob.text()).resolves.toBe("id,report_type\n");

    const click = vi.fn();
    const remove = vi.fn();
    const append = vi.fn();
    const revokeObjectURL = vi.fn();
    let scheduledRevocation;
    const environment = {
      URL: {
        createObjectURL: vi.fn(() => "blob:export"),
        revokeObjectURL,
      },
      document: {
        createElement: vi.fn(() => ({ click, remove })),
        body: { append },
      },
      setTimeout: vi.fn((operation) => {
        scheduledRevocation = operation;
      }),
    };

    saveBulkExport(file, environment);

    expect(append).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
    expect(environment.setTimeout).toHaveBeenCalledWith(expect.any(Function), 0);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    scheduledRevocation();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:export");
  });

  it("discards a response whose stream terminates before the download is complete", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("id,report_type\n"));
        controller.error(new Error("stream interrupted"));
      },
    });

    await expect(
      requestBulkExport(reportsDraft(), () =>
        Promise.resolve(new Response(stream, { status: 200 })),
      ),
    ).rejects.toThrow("stream interrupted");
  });
});

function reportsDraft() {
  return {
    resource: "reports",
    format: "csv",
    policyDomain: "",
    from: "",
    to: "",
    status: "",
    severity: "",
    limit: "10000",
  };
}
