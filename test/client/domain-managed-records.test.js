import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainManagedRecordsPage, {
  ManagedRecordDrift,
  ManagedRecordHistory,
  managedRecordsPath,
  managedRecordsState,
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
    expect(markup).toContain('aria-label="Copy previous verified value: v=spf1 -all"');
    expect(markup).toContain('aria-label="Copy current observed value: v=spf1 ~all"');
    expect(markup).toContain('data-copy-value="v=spf1 ~all"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).not.toContain("Restore known-good value");
  });

  it("marks changes to an unordered RRset but does not infer additions across unresolved DNS", () => {
    const changed = record("unmanaged");
    changed.previous.values = ["removed", "shared"];
    changed.current.values = ["shared", "added"];
    const unresolved = record("unmanaged");
    unresolved.recordKey = "unresolved-record";
    unresolved.previous = { ...unresolved.previous, state: "unresolved", values: [] };

    const markup = renderToStaticMarkup(
      createElement(ManagedRecordDrift, {
        domain: "example.invalid",
        records: [changed, unresolved],
        onRestore: () => {},
        restoringKey: null,
      }),
    );

    expect(markup.match(/>Removed: <\/span>/gu)).toHaveLength(1);
    expect(markup.match(/>Added: <\/span>/gu)).toHaveLength(1);
    expect(markup).toContain('aria-label="Copy current observed value: added"');
    expect(markup).toContain('aria-label="Copy previous verified value: removed"');
    expect(markup).toContain("The two observations cannot be compared");
  });

  it("shows earlier observations without a restore action when the latest comparison is empty", () => {
    const historical = record("managed");
    const data = managedRecordsState({
      policyDomain: "example.invalid",
      records: [],
      history: [{ snapshotId: "older-snapshot", records: [historical] }],
    });
    const markup = renderToStaticMarkup(
      createElement(ManagedRecordHistory, { history: data.history }),
    );

    expect(markup).toContain('aria-label="Copy earlier observed value: v=spf1 -all"');
    expect(markup).toContain('aria-label="Copy later observed value: v=spf1 ~all"');
    expect(markup).toContain(historical.previous.observedAt);
    expect(markup).toContain(historical.current.observedAt);
    expect(markup).not.toContain("Restore known-good value");
  });

  it("keeps a focusable restore status region mounted outside the confirmation dialog", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainManagedRecordsPage, { domain: "example.invalid" }),
    );

    expect(markup).toContain('data-restore-status="idle"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('tabindex="-1"');
  });

  it("offers restore only for a managed record and names the confirmation boundary", () => {
    const markup = renderToStaticMarkup(
      createElement(ManagedRecordDrift, {
        domain: "example.invalid",
        records: [record("managed")],
        onRestore: () => {},
        restoringKey: null,
        confirmationRecord: record("managed"),
        onCancelRestore: () => {},
        onConfirmRestore: () => {},
      }),
    );

    expect(markup).toContain("Restore known-good value");
    expect(markup).toContain("Confirm that the current observed value is still shown");
    expect(markup).toContain('role="alertdialog"');
    expect(markup).toContain("<dialog");
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('tabindex="-1"');
    expect(markup).toContain('aria-labelledby="managed-record-restore-heading"');
    expect(markup).toContain('aria-describedby="managed-record-restore-consequence"');
    expect(markup).toContain("Restore the previous verified value?");
    expect(markup).toContain("Confirm restore");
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
