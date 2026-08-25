import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  ManagedRecordDrift,
  managedRecordsPath,
} from "../../src/client/domain-managed-records.jsx";

describe("managed-record rollback domain section", () => {
  it("renders unmanaged prior and current values side by side with copyable restore content", () => {
    const markup = renderToStaticMarkup(
      createElement(ManagedRecordDrift, {
        domain: "example.invalid",
        records: [record("unmanaged")],
        onRestore: () => {},
        restoringKey: null,
      }),
    );

    expect(managedRecordsPath("example.invalid")).toBe(
      "/api/v1/managed-records?policyDomain=example.invalid",
    );
    expect(markup).toContain("Previous verified value");
    expect(markup).toContain("Current observed value");
    expect(markup).toContain("v=spf1 -all");
    expect(markup).toContain("v=spf1 ~all");
    expect(markup).toContain('data-copy-value="v=spf1 -all"');
    expect(markup).not.toContain("Restore known-good value");
  });

  it("offers restore only for a managed record and names the confirmation boundary", () => {
    const markup = renderToStaticMarkup(
      createElement(ManagedRecordDrift, {
        domain: "example.invalid",
        records: [record("managed")],
        onRestore: () => {},
        restoringKey: null,
      }),
    );

    expect(markup).toContain("Restore known-good value");
    expect(markup).toContain("Confirm that the current observed value is still shown");
    expect(markup).not.toContain("data-wave24-stub");
  });
});

function record(management) {
  return {
    recordKey: "spf:example.invalid:TXT",
    recordKind: "spf",
    recordName: "example.invalid",
    recordType: "TXT",
    management,
    previous: {
      state: "present",
      values: ["v=spf1 -all"],
      observedAt: "2026-08-23T00:00:00.000Z",
    },
    current: {
      state: "present",
      values: ["v=spf1 ~all"],
      observedAt: "2026-08-24T00:00:00.000Z",
    },
    restore: { available: management === "managed", value: "v=spf1 -all" },
  };
}
