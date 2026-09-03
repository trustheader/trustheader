import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("relay and probe migrations", () => {
  it("keeps relay credentials hash-only and deletes relay/probe state with the monitored domain", () => {
    const database = new DatabaseSync(":memory:");
    database.exec(
      readFileSync(new URL("../../migrations/0001_initial.sql", import.meta.url), "utf8"),
    );
    database.exec(
      readFileSync(new URL("../../migrations/0050_relay.sql", import.meta.url), "utf8"),
    );
    database.exec(
      readFileSync(new URL("../../migrations/0051_probe_address.sql", import.meta.url), "utf8"),
    );
    database.exec(
      readFileSync(
        new URL("../../migrations/0063_relay_provider_message_id.sql", import.meta.url),
        "utf8",
      ),
    );
    database.exec(
      readFileSync(
        new URL("../../migrations/0071_relay_report_proof.sql", import.meta.url),
        "utf8",
      ),
    );
    database.exec(
      "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00.000Z')",
    );
    database.exec(
      "INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES ('tenant-a', 'sender.example.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token', 1)",
    );
    database.exec(
      "INSERT INTO relay_credential (tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, issued_at) VALUES ('tenant-a', 'credential', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'sender.example.invalid', '[\"operator@example.invalid\"]', 1, 'active', '2026-01-01T00:00:00.000Z')",
    );
    database.exec(
      "INSERT INTO relay_send (tenant_id, send_id, credential_id, from_domain, destination_hash, outcome, reason, created_at) VALUES ('tenant-a', 'send', 'credential', 'sender.example.invalid', NULL, 'accepted', 'admitted', '2026-01-01T00:00:00.000Z')",
    );
    database.exec(
      "INSERT INTO probe_address (tenant_id, domain, token_hash, issued_at, expires_at) VALUES ('tenant-a', 'sender.example.invalid', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
    );
    database.exec(
      "INSERT INTO probe_result (tenant_id, result_id, domain, received_at, verdicts_json, explanation_json) VALUES ('tenant-a', 'result', 'sender.example.invalid', '2026-01-01T00:00:01.000Z', '[]', '[]')",
    );

    expect(database.prepare("SELECT secret_hash FROM relay_credential").get()).toEqual({
      secret_hash: "a".repeat(64),
    });
    expect(
      database.prepare("SELECT provider_message_id FROM relay_send WHERE send_id = 'send'").get(),
    ).toEqual({ provider_message_id: null });
    database.exec(
      "UPDATE relay_send SET provider_message_id = 'provider-message-id' WHERE send_id = 'send'",
    );
    expect(
      database.prepare("SELECT provider_message_id FROM relay_send WHERE send_id = 'send'").get(),
    ).toEqual({ provider_message_id: "provider-message-id" });
    database.exec(
      "INSERT INTO relay_report_proof (tenant_id, proof_id, send_id, expected_external_report_id, created_at) VALUES ('tenant-a', 'proof', 'send', 'opaque-report-id', '2026-01-01T00:00:00.000Z')",
    );
    expect(
      database.prepare("SELECT send_id, expected_external_report_id FROM relay_report_proof").get(),
    ).toEqual({
      send_id: "send",
      expected_external_report_id: "opaque-report-id",
    });
    expect(database.prepare("SELECT outcome FROM relay_send WHERE send_id = 'send'").get()).toEqual(
      {
        outcome: "accepted",
      },
    );
    database.exec("DELETE FROM relay_credential WHERE credential_id = 'credential'");
    expect(database.prepare("SELECT tenant_id, credential_id FROM relay_send").get()).toEqual({
      tenant_id: "tenant-a",
      credential_id: null,
    });
    database.exec(
      "INSERT INTO relay_credential (tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, issued_at) VALUES ('tenant-a', 'credential-2', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'sender.example.invalid', '[\"operator@example.invalid\"]', 1, 'active', '2026-01-01T00:00:02.000Z')",
    );
    database.exec(
      "DELETE FROM monitored_domain WHERE tenant_id = 'tenant-a' AND domain = 'sender.example.invalid'",
    );
    expect(database.prepare("SELECT count(*) AS count FROM relay_credential").get().count).toBe(0);
    expect(database.prepare("SELECT count(*) AS count FROM relay_report_proof").get().count).toBe(
      0,
    );
    expect(database.prepare("SELECT count(*) AS count FROM probe_address").get().count).toBe(0);
    expect(database.prepare("SELECT count(*) AS count FROM probe_result").get().count).toBe(0);
    database.close();
  });
});
