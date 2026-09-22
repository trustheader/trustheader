import { describe, expect, it, vi } from "vitest";

import {
  createD1ChatIdentityCapability,
  createD1ChatIdentityStore,
  createMappedChatIdentityCapability,
} from "../../../src/integrations/chat/identity";
import { databaseThrough, sqliteTenantDatabase } from "./sqlite";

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

  it("derives all chat roles from the existing Access role state", async () => {
    const sqlite = databaseThrough("0053_chat_identity.sql");
    try {
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES
          ('tenant-synthetic', 'Synthetic tenant', '2026-08-26T00:00:00.000Z');
        INSERT INTO identity_role (
          tenant_id, identity_key, role, updated_at, updated_by
        ) VALUES (
          'tenant-synthetic', 'operator@example.invalid', 'operator',
          '2026-08-26T00:00:00.000Z', 'admin@example.invalid'
        );
      `);
      const database = sqliteTenantDatabase(sqlite);
      const mappings = createD1ChatIdentityStore(database);
      await mappings.map({
        tenantId: "tenant-synthetic",
        platform: "slack",
        installationId: "workspace-synthetic",
        userId: "operator-synthetic",
        accessEmail: "operator@example.invalid",
        mappedBy: "admin@example.invalid",
        at: "2026-08-26T00:00:00.000Z",
      });
      await mappings.map({
        tenantId: "tenant-synthetic",
        platform: "slack",
        installationId: "workspace-synthetic",
        userId: "viewer-synthetic",
        accessEmail: "viewer@example.invalid",
        mappedBy: "admin@example.invalid",
        at: "2026-08-26T00:00:00.000Z",
      });
      await mappings.map({
        tenantId: "tenant-synthetic",
        platform: "slack",
        installationId: "workspace-synthetic",
        userId: "admin-synthetic",
        accessEmail: "admin@example.invalid",
        mappedBy: "admin@example.invalid",
        at: "2026-08-26T00:00:00.000Z",
      });

      const capability = createD1ChatIdentityCapability(database, {
        adminIdentities: "admin@example.invalid",
      });
      await expect(
        capability.resolve({
          platform: "slack",
          installationId: "workspace-synthetic",
          userId: "operator-synthetic",
        }),
      ).resolves.toMatchObject({
        tenantId: "tenant-synthetic",
        accessEmail: "operator@example.invalid",
        role: "operator",
      });
      await expect(
        capability.resolve({
          platform: "slack",
          installationId: "workspace-synthetic",
          userId: "viewer-synthetic",
        }),
      ).resolves.toMatchObject({ role: "viewer" });
      await expect(
        capability.resolve({
          platform: "slack",
          installationId: "workspace-synthetic",
          userId: "admin-synthetic",
        }),
      ).resolves.toMatchObject({ role: "admin" });
      await expect(
        capability.resolve({
          platform: "slack",
          installationId: "workspace-synthetic",
          userId: "unmapped-synthetic",
        }),
      ).resolves.toBeNull();

      await expect(
        mappings.revoke({
          tenantId: "tenant-synthetic",
          platform: "slack",
          installationId: "workspace-synthetic",
          userId: "operator-synthetic",
          at: "2026-08-27T00:00:00.000Z",
        }),
      ).resolves.toBe(true);
      await expect(
        capability.resolve({
          platform: "slack",
          installationId: "workspace-synthetic",
          userId: "operator-synthetic",
        }),
      ).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("persists and revokes mappings without allowing cross-tenant identity reuse", async () => {
    const sqlite = databaseThrough("0053_chat_identity.sql");
    try {
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES
          ('tenant-a', 'Tenant A', '2026-08-26T00:00:00.000Z'),
          ('tenant-b', 'Tenant B', '2026-08-26T00:00:00.000Z');
      `);
      const store = createD1ChatIdentityStore(sqliteTenantDatabase(sqlite));
      const mapping = await store.map({
        tenantId: "tenant-a",
        platform: "teams",
        installationId: "tenant-a:app-synthetic",
        userId: "user-synthetic",
        accessEmail: "operator@example.invalid",
        mappedBy: "admin@example.invalid",
        at: "2026-08-26T00:00:00.000Z",
      });

      await expect(
        store.resolve({
          platform: "teams",
          installationId: "tenant-a:app-synthetic",
          userId: "user-synthetic",
        }),
      ).resolves.toEqual(mapping);
      await expect(
        store.resolve({
          platform: "teams",
          installationId: "tenant-a:app-synthetic",
          userId: "unmapped-synthetic",
        }),
      ).resolves.toBeNull();
      await expect(
        store.map({
          tenantId: "tenant-b",
          platform: "teams",
          installationId: "tenant-a:app-synthetic",
          userId: "user-synthetic",
          accessEmail: "other@example.invalid",
          mappedBy: "other-admin@example.invalid",
          at: "2026-08-26T00:00:00.000Z",
        }),
      ).rejects.toThrow("chat identity is mapped to another tenant");
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS count FROM chat_identity WHERE platform = 'teams'")
          .get(),
      ).toEqual({ count: 1 });

      await expect(
        store.revoke({
          tenantId: "tenant-a",
          platform: "teams",
          installationId: "tenant-a:app-synthetic",
          userId: "user-synthetic",
          at: "2026-08-27T00:00:00.000Z",
        }),
      ).resolves.toBe(true);
      await expect(
        store.resolve({
          platform: "teams",
          installationId: "tenant-a:app-synthetic",
          userId: "user-synthetic",
        }),
      ).resolves.toMatchObject({ state: "revoked" });
      await expect(
        store.revoke({
          tenantId: "tenant-a",
          platform: "teams",
          installationId: "tenant-a:app-synthetic",
          userId: "user-synthetic",
          at: "2026-08-27T00:00:00.000Z",
        }),
      ).resolves.toBe(false);
    } finally {
      sqlite.close();
    }
  });
});
