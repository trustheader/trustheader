import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  POLICY_DOMAIN_SCOPE_STORAGE_KEY,
  readRememberedPolicyDomain,
  resolvePolicyDomainScope,
  writeRememberedPolicyDomain,
} from "../../src/client/app-shell.jsx";
import { DomainScopeSelector } from "../../src/client/domain-scope.jsx";

describe("persistent domain scope", () => {
  it("restores a remembered domain into scoped URLs and leaves unrelated URLs unchanged", () => {
    const storage = memoryStorage([[POLICY_DOMAIN_SCOPE_STORAGE_KEY, "mail.example.invalid"]]);

    expect(resolvePolicyDomainScope("/reports", "?reportType=dmarc-aggregate", storage)).toEqual({
      policyDomain: "mail.example.invalid",
      search: "?reportType=dmarc-aggregate&policyDomain=mail.example.invalid",
      restored: true,
    });
    expect(
      resolvePolicyDomainScope("/assessments", "?policyDomain=other.example.invalid", storage),
    ).toEqual({
      policyDomain: "other.example.invalid",
      search: "?policyDomain=other.example.invalid",
      restored: false,
    });
    expect(resolvePolicyDomainScope("/diagnostics", "", storage)).toEqual({
      policyDomain: "mail.example.invalid",
      search: "",
      restored: false,
    });
  });

  it("uses an owned domain or rollout visit for the monitoring links", () => {
    const storage = memoryStorage([[POLICY_DOMAIN_SCOPE_STORAGE_KEY, "mail.example.invalid"]]);
    for (const [path, search] of [
      ["/domains/other.example.invalid", ""],
      ["/domains/other%2Eexample.invalid/probe", ""],
      ["/rollout", "?domain=other.example.invalid"],
    ]) {
      expect(resolvePolicyDomainScope(path, search, storage, readyDomains()).policyDomain).toBe(
        "other.example.invalid",
      );
    }
    expect(
      resolvePolicyDomainScope(
        "/rollout",
        "?domain=unowned.example.invalid",
        storage,
        readyDomains(),
      ).policyDomain,
    ).toBe("mail.example.invalid");
  });

  it("persists a confirmed domain and tolerates unavailable browser storage", () => {
    const storage = memoryStorage();

    writeRememberedPolicyDomain(" mail.example.invalid ", storage);

    expect(storage.setItem).toHaveBeenCalledWith(
      POLICY_DOMAIN_SCOPE_STORAGE_KEY,
      "mail.example.invalid",
    );
    expect(readRememberedPolicyDomain(storage)).toBe("mail.example.invalid");
    expect(readRememberedPolicyDomain(null)).toBeNull();
    expect(() => writeRememberedPolicyDomain("mail.example.invalid", null)).not.toThrow();
  });

  it("renders a selected scope as one compact form rather than an expanded picker card", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainScopeSelector, {
        surface: "Reports",
        path: "/reports",
        policyDomain: "mail.example.invalid",
        state: readyDomains(),
      }),
    );

    expect(markup).toContain('data-domain-scope="compact"');
    expect(markup).toContain('<select name="policyDomain"');
    expect(markup).toContain('<option value="mail.example.invalid" selected="">');
    expect(markup).toContain("Viewing mail.example.invalid");
    expect(markup).not.toContain("Choose a monitored domain");
    expect(markup).not.toContain("<ul");
  });

  it("renders a compact useful prompt when no domain is selected", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainScopeSelector, {
        surface: "TLS reporting",
        path: "/tls",
        state: readyDomains(),
      }),
    );

    expect(markup).toContain('data-domain-scope="compact"');
    expect(markup).toContain("Choose a domain to view TLS reporting evidence.");
    expect(markup).toContain("Apply scope");
    expect(markup).not.toContain("Choose a monitored domain");
  });
});

function readyDomains() {
  return {
    status: "ready",
    data: {
      domains: [{ domain: "mail.example.invalid" }, { domain: "other.example.invalid" }],
    },
  };
}

function memoryStorage(entries = []) {
  const values = new Map(entries);
  return {
    getItem: vi.fn((key) => values.get(key) ?? null),
    setItem: vi.fn((key, value) => values.set(key, value)),
  };
}
