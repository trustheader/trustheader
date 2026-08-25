import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  DemoModeBanner,
  hasDemoModeHint,
  loadInstanceStatus,
} from "../../src/client/app-shell.jsx";

describe("demo-mode shell indicator", () => {
  it("loads the authenticated instance status", async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ apiVersion: "v1", status: "ok", data: { demoMode: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await expect(loadInstanceStatus(request)).resolves.toEqual({ demoMode: true });
    expect(request).toHaveBeenCalledWith("/api/v1/instance", {
      headers: { accept: "application/json" },
    });
  });

  it("renders a global, unambiguous fictional-data banner only in demo mode", () => {
    const enabled = renderToStaticMarkup(createElement(DemoModeBanner, { demoMode: true }));
    const disabled = renderToStaticMarkup(createElement(DemoModeBanner, { demoMode: false }));

    expect(enabled).toContain('role="status"');
    expect(enabled).toContain("Demo mode");
    expect(enabled).toContain("Fictional evaluation data only");
    expect(disabled).toBe("");
  });

  it("loads instance state only from an exact server-rendered demo hint", () => {
    const document = {
      querySelector: vi.fn(() => ({ getAttribute: vi.fn(() => "true") })),
    };
    const falseDocument = {
      querySelector: vi.fn(() => ({ getAttribute: vi.fn(() => "TRUE") })),
    };

    expect(hasDemoModeHint(document)).toBe(true);
    expect(hasDemoModeHint(falseDocument)).toBe(false);
    expect(hasDemoModeHint(undefined)).toBe(false);
  });

  it("fails closed when the instance response is malformed", async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: "ok", data: { demoMode: "yes" } }), { status: 200 }),
    );
    await expect(loadInstanceStatus(request)).rejects.toThrow("invalid");
  });
});
