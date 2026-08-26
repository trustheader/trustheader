import { describe, expect, it, vi } from "vitest";

import { createMappedChatIdentityCapability } from "../../../src/integrations/chat/identity";

describe("chat identity capability", () => {
  it("maps a verified chat identity to the established Access email and inherited role", async () => {
    const resolveMapping = vi.fn(async () => ({
      tenantId: "tenant-synthetic",
      platform: "slack" as const,
      installationId: "workspace-synthetic",
      userId: "user-synthetic",
      accessEmail: "operator@example.invalid",
      mappedBy: "admin@example.invalid",
      state: "active" as const,
      createdAt: "2026-08-26T00:00:00.000Z",
      updatedAt: "2026-08-26T00:00:00.000Z",
    }));
    const resolveRole = vi.fn(async () => "operator" as const);
    const capability = createMappedChatIdentityCapability(
      { resolve: resolveMapping },
      { resolve: resolveRole },
    );

    await expect(
      capability.resolve({
        platform: "slack",
        installationId: "workspace-synthetic",
        userId: "user-synthetic",
      }),
    ).resolves.toEqual({
      tenantId: "tenant-synthetic",
      accessEmail: "operator@example.invalid",
      role: "operator",
    });
    expect(resolveRole).toHaveBeenCalledWith({
      tenantId: "tenant-synthetic",
      accessEmail: "operator@example.invalid",
    });
  });

  it("returns no capability for an unmapped identity without asking for a role", async () => {
    const resolveMapping = vi.fn(async () => null);
    const resolveRole = vi.fn(async () => "admin" as const);
    const capability = createMappedChatIdentityCapability(
      { resolve: resolveMapping },
      { resolve: resolveRole },
    );

    await expect(
      capability.resolve({
        platform: "teams",
        installationId: "tenant-synthetic:app-synthetic",
        userId: "user-synthetic",
      }),
    ).resolves.toBeNull();
    expect(resolveRole).not.toHaveBeenCalled();
  });
});
