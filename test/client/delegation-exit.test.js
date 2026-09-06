import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  DelegationExitGuidance,
  DelegationExitPage,
  downloadDelegationExitBundle,
  isDelegationExitBundle,
  serializeDelegationExitBundle,
} from "../../src/client/delegation-exit.jsx";
import { createDelegationExitBundle } from "../../src/onboarding/delegation-exit.ts";

const bundle = createDelegationExitBundle({
  domain: "customer.example.invalid",
  dmarcRecord: "v=DMARC1; p=reject; rua=mailto:aggregate@customer.example.invalid",
  mtaStsPolicy: {
    id: "Policy2026A",
    mode: "enforce",
    maxAgeSeconds: 86400,
    mxPatterns: ["mx1.customer.example.invalid"],
    publishedAt: "2026-08-20T20:00:00.000Z",
  },
  tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@customer.example.invalid",
  changeHistory: [
    {
      at: "2026-08-19T20:00:00.000Z",
      kind: "mta-sts-policy",
      action: "updated",
      summary: "Synthetic policy update.",
    },
  ],
});

describe("delegation exit authenticated surface", () => {
  it("explains each exported record and the consequence of downloading the bundle", () => {
    const markup = renderToStaticMarkup(createElement(DelegationExitGuidance));

    expect(markup).toContain("What the exported records protect");
    expect(markup).toContain("tells receiving mail systems how to handle messages");
    expect(markup).toContain("requires encrypted delivery to the mail servers named by the domain");
    expect(markup).toContain("requests reports when encrypted delivery fails");
    expect(markup).toContain("Downloading only saves a local copy");
    expect(markup).toContain('aria-controls="delegation-exit-guidance-content"');
  });

  it("makes the complete exit path and no-cooperation promise discoverable", () => {
    const markup = renderToStaticMarkup(createElement(DelegationExitPage, { bundle }));

    expect(markup).toContain(">Exit and portability</h1>");
    expect(markup).toContain('data-v2-detail="delegation-exit"');
    expect(markup).toContain("Download exit bundle");
    expect(markup).toContain('aria-label="Download exit bundle for customer.example.invalid"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('aria-atomic="true"');
    expect(markup).toContain("No provider cooperation required");
    expect(markup).toContain("_dmarc.customer.example.invalid");
    expect(markup).toContain("_mta-sts.customer.example.invalid");
    expect(markup).toContain("_smtp._tls.customer.example.invalid");
    expect(markup).toContain('aria-label="Copy DNS value"');
    expect(markup).toContain('aria-label="Copy policy URL"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("https://mta-sts.customer.example.invalid/.well-known/mta-sts.txt");
    expect(markup).toContain("Certificate hostname");
    expect(markup).toContain("Trusted certificate");
    expect(markup).toContain("Synthetic policy update.");
    expect(markup).toContain(">MTA-STS policy</td>");
    expect(markup).toContain('data-action="download-exit-bundle"');
    expect(markup).toContain('data-action="remove-delegation"');
  });

  it("fails closed when no complete bundle is supplied", () => {
    const markup = renderToStaticMarkup(createElement(DelegationExitPage));

    expect(markup).toContain("Exit bundle is unavailable");
    expect(markup).toContain("No partial or synthetic export is available");
    expect(markup).not.toContain("Download exit bundle");
  });

  it("accepts the complete bundle produced by the exit builder", () => {
    expect(isDelegationExitBundle(bundle)).toBe(true);
  });

  it("rejects a bundle without exactly one record of every required kind", () => {
    expect(
      isDelegationExitBundle({
        ...bundle,
        directRecords: [bundle.directRecords[0], bundle.directRecords[0]],
      }),
    ).toBe(false);
  });

  it("rejects a bundle whose exit procedure is incomplete or out of order", () => {
    expect(
      isDelegationExitBundle({
        ...bundle,
        procedure: bundle.procedure.slice(1),
      }),
    ).toBe(false);
  });

  it("rejects a bundle with an invalid retained MTA-STS policy", () => {
    expect(
      isDelegationExitBundle({
        ...bundle,
        retainedData: {
          ...bundle.retainedData,
          mtaStsPolicy: {
            ...bundle.retainedData.mtaStsPolicy,
            mode: "invalid",
          },
        },
      }),
    ).toBe(false);
  });

  it("rejects an active MTA-STS policy without an MX pattern", () => {
    expect(
      isDelegationExitBundle({
        ...bundle,
        retainedData: {
          ...bundle.retainedData,
          mtaStsPolicy: {
            ...bundle.retainedData.mtaStsPolicy,
            mxPatterns: [],
          },
        },
      }),
    ).toBe(false);
  });

  it("rejects an MTA-STS policy whose max age exceeds one year", () => {
    expect(
      isDelegationExitBundle({
        ...bundle,
        retainedData: {
          ...bundle.retainedData,
          mtaStsPolicy: {
            ...bundle.retainedData.mtaStsPolicy,
            maxAgeSeconds: 31_557_601,
          },
        },
      }),
    ).toBe(false);
  });
});

describe("delegation exit download contract", () => {
  it("serializes every bundle field without rebuilding or dropping the procedure", () => {
    const serialized = serializeDelegationExitBundle(bundle);

    expect(serialized.endsWith("\n")).toBe(true);
    expect(JSON.parse(serialized)).toEqual(bundle);
  });

  it("invokes a browser download with the complete JSON bundle", () => {
    let capturedBlob = null;
    let createdElement = null;
    let clickCount = 0;
    let removalCount = 0;
    let revokedObjectUrl = null;
    let scheduledCleanup = null;
    let scheduledDelay = null;
    const body = {
      appendChild(element) {
        createdElement = element;
      },
      removeChild(element) {
        expect(element).toBe(createdElement);
        removalCount += 1;
      },
    };
    const link = {
      style: {},
      setAttribute() {},
      click() {
        clickCount += 1;
      },
      remove() {
        body.removeChild(this);
      },
    };
    class FakeBlob {
      constructor(parts, options) {
        this.parts = parts;
        this.type = options.type;
        capturedBlob = this;
      }
    }

    downloadDelegationExitBundle(bundle, {
      Blob: FakeBlob,
      URL: {
        createObjectURL(value) {
          expect(value).toBe(capturedBlob);
          return "blob:delegation-exit";
        },
        revokeObjectURL(value) {
          revokedObjectUrl = value;
        },
      },
      document: {
        body,
        createElement(tagName) {
          expect(tagName).toBe("a");
          return link;
        },
      },
      setTimeout(callback, delay) {
        scheduledCleanup = callback;
        scheduledDelay = delay;
      },
    });

    expect(clickCount).toBe(1);
    expect(removalCount).toBe(0);
    expect(revokedObjectUrl).toBeNull();
    expect(scheduledDelay).toBe(0);
    scheduledCleanup();
    expect(removalCount).toBe(1);
    expect(createdElement).toBe(link);
    expect(link.href).toBe("blob:delegation-exit");
    expect(link.download).toBe("customer.example.invalid-delegation-exit.json");
    expect(capturedBlob.type).toBe("application/json;charset=utf-8");
    expect(JSON.parse(capturedBlob.parts.join(""))).toEqual(bundle);
    expect(revokedObjectUrl).toBe("blob:delegation-exit");
  });

  it("cleans up synchronously when the environment has no timer API", () => {
    let removalCount = 0;
    let revokeCount = 0;
    const link = {
      style: {},
      setAttribute() {},
      click() {},
      remove() {
        removalCount += 1;
      },
    };

    downloadDelegationExitBundle(bundle, {
      Blob: globalThis.Blob,
      URL: {
        createObjectURL() {
          return "blob:delegation-exit";
        },
        revokeObjectURL() {
          revokeCount += 1;
        },
      },
      document: {
        body: { appendChild() {} },
        createElement() {
          return link;
        },
      },
    });

    expect(removalCount).toBe(1);
    expect(revokeCount).toBe(1);
  });

  it("revokes the object URL when link creation fails", () => {
    let revokeCount = 0;
    let scheduledCount = 0;
    expect(() =>
      downloadDelegationExitBundle(bundle, {
        Blob: globalThis.Blob,
        URL: {
          createObjectURL() {
            return "blob:delegation-exit";
          },
          revokeObjectURL() {
            revokeCount += 1;
          },
        },
        document: {
          body: { appendChild() {} },
          createElement() {
            throw new Error("link creation failed");
          },
        },
        setTimeout() {
          scheduledCount += 1;
        },
      }),
    ).toThrow("link creation failed");
    expect(revokeCount).toBe(1);
    expect(scheduledCount).toBe(0);
  });

  it("fails with the browser-boundary error when document.body is null", () => {
    expect(() =>
      downloadDelegationExitBundle(bundle, {
        Blob: globalThis.Blob,
        URL: { createObjectURL() {} },
        document: { body: null, createElement() {} },
      }),
    ).toThrow("The exit bundle download is unavailable in this browser.");
  });
});
