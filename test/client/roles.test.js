import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  assignIdentityRole,
  loadRoles,
  RolesView,
  removeIdentityRole,
} from "../../src/client/roles.jsx";

const roles = {
  authorizationBootstrapOpen: true,
  configuredAdmins: [],
  assignments: [],
  currentIdentity: {
    identityKey: "admin@example.invalid",
    role: "admin",
    source: "bootstrap-open",
    bootstrapOpen: true,
  },
};

describe("roles client", () => {
  it("renders the bootstrap warning and role model without the stub", () => {
    const markup = renderToStaticMarkup(createElement(RolesView, { roles }));

    expect(markup).toContain('data-screen="roles"');
    expect(markup).toContain("Authorization is bootstrap-open");
    expect(markup).toContain("Viewers have read-only access");
    expect(markup).not.toContain("data-wave24-stub");
  });

  it("uses the mounted read and mutation routes", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(success(roles))
      .mockResolvedValueOnce(
        success({
          assignment: {
            identityKey: "automation-client",
            role: "viewer",
            updatedAt: "2026-08-24T12:00:00.000Z",
            updatedBy: "admin@example.invalid",
          },
        }),
      )
      .mockResolvedValueOnce(success({ removed: true }));

    await loadRoles(request);
    await assignIdentityRole("automation-client", "viewer", request);
    await removeIdentityRole("automation-client", request);

    expect(request.mock.calls.map(([path, init]) => [path, init?.method ?? "GET"])).toEqual([
      ["/api/v1/roles", "GET"],
      ["/api/v1/roles/automation-client", "PUT"],
      ["/api/v1/roles/automation-client", "DELETE"],
    ]);
  });

  it("renders a selected assignment as an editor target without a per-row action column", () => {
    const markup = renderToStaticMarkup(
      createElement(RolesView, {
        roles: {
          ...roles,
          authorizationBootstrapOpen: false,
          assignments: [
            {
              identityKey: "automation-client",
              role: "viewer",
              updatedAt: "2026-08-24T12:00:00.000Z",
              updatedBy: "admin@example.invalid",
            },
          ],
        },
        selectedIdentityKey: "automation-client",
      }),
    );

    expect(markup).toContain('data-v2-list="roles"');
    expect(markup).toContain('aria-label="Edit role for automation-client"');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain("Role editor");
    expect(markup).not.toContain(">Action<");
  });

  it("keeps an operator role neutral rather than treating it as a warning", () => {
    const markup = renderToStaticMarkup(
      createElement(RolesView, {
        roles: { ...roles, currentIdentity: { ...roles.currentIdentity, role: "operator" } },
      }),
    );

    expect(markup).toContain('data-status="info"');
    expect(markup).toContain("</svg>Operator</span>");
    expect(markup).not.toContain('data-status="warn"');
  });
});

function success(data) {
  return new Response(JSON.stringify({ apiVersion: "v1", status: "ok", data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
