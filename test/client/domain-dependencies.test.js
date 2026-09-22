import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainDependenciesPage, {
  DependencyList,
  DependencyLoadState,
  dependenciesHref,
  isDependencyResponse,
} from "../../src/client/domain-dependencies.jsx";

describe("domain dependency section", () => {
  it("uses one encoded tenant-scoped domain query", () => {
    expect(dependenciesHref("example.invalid/path")).toBe(
      "/api/v1/dependencies?policyDomain=example.invalid%2Fpath",
    );
  });

  it("renders hard and transient states with last-checked provenance and no stub", () => {
    const markup = renderToStaticMarkup(
      createElement(DependencyList, {
        dependencies: [
          dependency({ status: "hard-failure" }),
          dependency({
            kind: "mta-sts-policy",
            dependency: "mta-sts.example.invalid",
            status: "transient-unreachable",
          }),
        ],
      }),
    );
    const page = renderToStaticMarkup(
      createElement(DomainDependenciesPage, { domain: "example.invalid" }),
    );

    expect(markup).toContain("Failure needs action");
    expect(markup).toContain("Could not reach yet");
    expect(markup).toContain("Last checked");
    expect(page).toContain('data-screen="domain-dependencies"');
    expect(page).toContain('data-v2-list="dependencies"');
    expect(page).toContain('aria-label="Checking dependency state"');
    expect(page).not.toContain("data-wave24-stub");
  });

  it("distinguishes failed and empty reads without presenting either as healthy", () => {
    const failed = renderToStaticMarkup(
      createElement(DependencyLoadState, {
        result: { state: "error", dependencies: [] },
        onRetry: () => undefined,
      }),
    );
    const empty = renderToStaticMarkup(
      createElement(DependencyLoadState, {
        result: { state: "ready", dependencies: [] },
        onRetry: () => undefined,
      }),
    );

    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("Healthy");
    expect(empty).toContain('role="status"');
    expect(empty).toContain("No dependencies observed");
  });

  it("rejects a response whose domain or dependency provenance is invalid", () => {
    const valid = {
      status: "ok",
      data: { policyDomain: "example.invalid", dependencies: [dependency({})] },
    };
    expect(isDependencyResponse(valid, "example.invalid")).toBe(true);
    expect(isDependencyResponse(valid, "other.invalid")).toBe(false);
    expect(
      isDependencyResponse(
        {
          ...valid,
          data: {
            ...valid.data,
            dependencies: [{ ...dependency({}), checkedAt: null }],
          },
        },
        "example.invalid",
      ),
    ).toBe(false);
  });
});

function dependency(overrides) {
  return {
    policyDomain: "example.invalid",
    kind: "spf-include",
    dependency: "spf.example.invalid",
    status: "healthy",
    detail: "The dependency was checked.",
    checkedAt: "2026-08-24T12:00:00.000Z",
    stateChangedAt: "2026-08-24T12:00:00.000Z",
    previousStatus: null,
    ...overrides,
  };
}
