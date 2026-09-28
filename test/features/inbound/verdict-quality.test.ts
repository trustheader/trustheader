import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";
import type { DomainDnsSnapshot, DomainDnsSnapshotRecord } from "../../../src/domains/snapshot";
import {
  assessInboundEvidence,
  createD1InboundAssessabilityStore,
  createTrustedInboundMxObservation,
  type InboundAssessabilityStore,
  persistInboundNotAssessableMessage,
  persistInboundQuality,
  summariseInboundVerdicts,
} from "../../../src/features/inbound/verdict-quality";
import { parseAuthenticationEvidence } from "../../../src/ingest/inbound/authentication-results";
import type { InboundNotAssessableMessage } from "../../../src/ingest/inbound/types";

const directMx = {
  status: "available" as const,
  hosts: ["mx.mailbox.invalid"],
  expectedMailboxDomains: ["mx.mailbox.invalid"],
};

const directHeaders = {
  senderDomain: "sender.invalid",
  authenticationResults: ["mx.mailbox.invalid; dmarc=pass"],
};

describe("inbound verdict quality", () => {
  it("derives a trusted MX observation from the tenant-bound current snapshot", () => {
    const trusted = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: snapshot(),
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      now: new Date("2026-08-26T12:00:00.000Z"),
    });

    expect(trusted).toMatchObject({
      status: "available",
      source: "domain-dns-snapshot",
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      observedAt: "2026-08-26T00:00:00.000Z",
      hosts: ["mx.mailbox.invalid"],
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      unavailableReason: null,
    });
    expect(
      assessInboundEvidence({ trustedMxObservation: trusted, headers: directHeaders }),
    ).toMatchObject({
      status: "assessable",
      scoreable: true,
    });
  });

  it.each([
    ["snapshot-unavailable", null, "2026-08-26T12:00:00.000Z"],
    [
      "snapshot-tenant-mismatch",
      snapshot({ tenantId: "other-tenant" }),
      "2026-08-26T12:00:00.000Z",
    ],
    ["snapshot-domain-mismatch", snapshot({ domain: "other.invalid" }), "2026-08-26T12:00:00.000Z"],
    [
      "snapshot-stale",
      snapshot({ observedAt: "2026-08-24T11:59:59.999Z" }),
      "2026-08-26T12:00:00.000Z",
    ],
  ] as const)("returns unavailable for %s", (reason, current, now) => {
    const trusted = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: current,
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      now: new Date(now),
    });

    expect(trusted).toMatchObject({
      status: "unavailable",
      hosts: [],
      unavailableReason: reason,
    });
    expect(
      assessInboundEvidence({ trustedMxObservation: trusted, headers: directHeaders }),
    ).toMatchObject({
      status: "unavailable",
      reason: "mx-observation-unavailable",
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });
  });

  it.each([
    ["absent", "absent", null],
    ["unresolved", "unresolved", null],
    ["malformed value", "present", "not-an-mx-record"],
    ["missing MX record", null, null],
  ] as const)("does not accept %s snapshot MX evidence", (_label, state, value) => {
    const current =
      state === null
        ? snapshot({ records: [] })
        : snapshot({
            records: [
              mxRecord({
                state,
                value,
                preference: state === "present" && value === "not-an-mx-record" ? null : 10,
              }),
            ],
          });
    const trusted = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: current,
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      now: new Date("2026-08-26T12:00:00.000Z"),
    });

    expect(trusted.status).toBe("unavailable");
    expect(trusted.hosts).toEqual([]);
  });

  it("does not retain malformed snapshot RDATA or expose the internal brand", () => {
    const secret = "snapshot-rdata-must-not-leak";
    const trusted = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: snapshot({
        records: [mxRecord({ value: `${"x".repeat(2_000)}.${secret}`, preference: null })],
      }),
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      now: new Date("2026-08-26T12:00:00.000Z"),
    });

    expect(trusted.status).toBe("unavailable");
    expect(JSON.stringify(trusted)).not.toContain(secret);
    expect(Object.keys(trusted)).not.toContain("trustedInboundMxObservationBrand");
  });

  it("requires explicit bounded mailbox and gateway configuration", () => {
    const input = {
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: snapshot(),
      now: new Date("2026-08-26T12:00:00.000Z"),
    };

    expect(
      createTrustedInboundMxObservation({
        ...input,
        expectedMailboxDomains: [],
        skipListedGatewayDomains: [],
      }),
    ).toMatchObject({ status: "unavailable", unavailableReason: "mailbox-domains-unavailable" });
    expect(
      createTrustedInboundMxObservation({
        ...input,
        expectedMailboxDomains: ["mx.mailbox.invalid"],
      }),
    ).toMatchObject({ status: "unavailable", unavailableReason: "gateway-list-unavailable" });
  });

  it("uses only the trusted observation and ignores attacker-controlled recipient domains", () => {
    const trusted = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: snapshot(),
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      now: new Date("2026-08-26T12:00:00.000Z"),
    });

    const assessment = assessInboundEvidence({
      trustedMxObservation: trusted,
      mxObservation: {
        status: "unavailable",
        hosts: [],
      },
      headers: {
        ...directHeaders,
        recipientDomains: ["attacker.invalid"],
      },
    });

    expect(assessment).toMatchObject({ status: "assessable", scoreable: true });
    expect(JSON.stringify(assessment.evidence)).not.toContain("attacker.invalid");
  });

  it("detects an unlisted gateway from a trusted snapshot and honours the approved list", () => {
    const snapshotWithGateway = snapshot({
      records: [mxRecord({ value: "10 edge.gateway.invalid.", preference: 10 })],
    });
    const unapproved = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: snapshotWithGateway,
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: [],
      now: new Date("2026-08-26T12:00:00.000Z"),
    });
    const approved = createTrustedInboundMxObservation({
      tenantId: "tenant-a",
      receivingDomain: "tenant.invalid",
      snapshot: snapshotWithGateway,
      expectedMailboxDomains: ["mx.mailbox.invalid"],
      skipListedGatewayDomains: ["edge.gateway.invalid"],
      now: new Date("2026-08-26T12:00:00.000Z"),
    });

    expect(
      assessInboundEvidence({
        trustedMxObservation: unapproved,
        expectedMailboxDomains: ["edge.gateway.invalid"],
        skipListedGatewayDomains: ["edge.gateway.invalid"],
        headers: directHeaders,
      }),
    ).toMatchObject({
      status: "not-assessable",
      reason: "gateway-in-path",
    });
    expect(
      assessInboundEvidence({ trustedMxObservation: approved, headers: directHeaders }),
    ).toMatchObject({
      status: "assessable",
    });
  });

  it("keeps a direct mailbox path assessable and exposes score inclusion", () => {
    const assessment = assessInboundEvidence({
      mxObservation: directMx,
      headers: directHeaders,
    });

    expect(assessment).toMatchObject({
      status: "assessable",
      qualityState: "assessable",
      scoreable: true,
      exclusion: { fromScores: false, fromRates: false, visible: true, detail: null },
    });
    expect(
      summariseInboundVerdicts(assessment, ["pass", "fail", "none", "not-assessable"]),
    ).toMatchObject({
      eligibleCount: 2,
      excludedCount: 2,
      passRate: 0.5,
      score: 50,
      excludedFromScores: false,
    });
  });

  it("detects an unlisted gateway from MX and receiver evidence, but honours an explicit skip-list", () => {
    const gateway = assessInboundEvidence({
      mxObservation: {
        status: "available",
        hosts: ["edge.gateway.invalid"],
        expectedMailboxDomains: ["mx.mailbox.invalid"],
      },
      headers: { authenticationResults: ["mx.mailbox.invalid; dmarc=pass"] },
    });
    expect(gateway).toMatchObject({
      status: "not-assessable",
      reason: "gateway-in-path",
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });
    expect(gateway.remediation).toContain("MX");

    const approved = assessInboundEvidence({
      mxObservation: {
        status: "available",
        hosts: ["edge.gateway.invalid"],
        expectedMailboxDomains: ["mx.mailbox.invalid"],
        skipListedGatewayDomains: ["edge.gateway.invalid"],
      },
      headers: { authenticationResults: ["mx.mailbox.invalid; dmarc=pass"] },
    });
    expect(approved.status).toBe("assessable");
  });

  it("detects an unlisted gateway even when its hostname has no gateway-like label", () => {
    const assessment = assessInboundEvidence({
      mxObservation: {
        status: "available",
        hosts: ["edge.example.invalid"],
        expectedMailboxDomains: ["mx.mailbox.invalid"],
      },
      headers: { authenticationResults: ["edge.example.invalid; dmarc=pass"] },
    });

    expect(assessment).toMatchObject({
      status: "not-assessable",
      reason: "gateway-in-path",
      scoreable: false,
    });
  });

  it("does not let one approved MX hide another unapproved path", () => {
    const assessment = assessInboundEvidence({
      mxObservation: {
        status: "available",
        hosts: ["approved.gateway.invalid", "unapproved.example.invalid"],
        expectedMailboxDomains: ["mx.mailbox.invalid"],
        skipListedGatewayDomains: ["approved.gateway.invalid"],
      },
      headers: { authenticationResults: ["mx.mailbox.invalid; dmarc=pass"] },
    });

    expect(assessment).toMatchObject({
      status: "not-assessable",
      reason: "gateway-in-path",
      scoreable: false,
    });
  });

  it.each([
    ["forwarded-re-evaluation", { forwardedReevaluation: true }],
    ["wrapper-only-evidence", { wrapperOnly: true }],
    ["missing-expected-headers", { headers: {} }],
  ] as const)("returns visible %s state", (reason, overrides) => {
    const assessment = assessInboundEvidence({
      mxObservation: directMx,
      headers: directHeaders,
      ...overrides,
    });
    expect(assessment).toMatchObject({
      status: "not-assessable",
      reason,
      scoreable: false,
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });
    expect(summariseInboundVerdicts(assessment, ["pass", "fail"])).toMatchObject({
      eligibleCount: 0,
      excludedCount: 2,
      passRate: null,
      score: null,
      excludedFromScores: true,
      excludedFromRates: true,
    });
  });

  it("does not infer a pass when MX evidence is unavailable", () => {
    const assessment = assessInboundEvidence({
      mxObservation: { status: "unavailable", hosts: [] },
      headers: directHeaders,
    });
    expect(assessment).toMatchObject({
      status: "unavailable",
      reason: "mx-observation-unavailable",
      scoreable: false,
    });
  });

  it("does not let a parsed Received-SPF observation stand in for Authentication-Results", () => {
    const authentication = parseAuthenticationEvidence(
      {
        authenticationResults: [],
        receivedSpf: ["pass receiver=mx.mailbox.invalid"],
      },
      { dialect: "rfc8601" },
    );
    const assessment = assessInboundEvidence({
      mxObservation: directMx,
      authentication,
    });

    expect(assessment).toMatchObject({
      status: "not-assessable",
      reason: "missing-expected-headers",
      scoreable: false,
    });
  });

  it("keeps extension-only observations visible but non-evaluable", () => {
    const authentication = parseAuthenticationEvidence(
      { authenticationResults: ["mx.mailbox.invalid; invented=pass"] },
      { dialect: "rfc8601" },
    );
    const assessment = assessInboundEvidence({
      mxObservation: directMx,
      headers: { authenticationResults: ["mx.mailbox.invalid; invented=pass"] },
      authentication,
    });

    expect(authentication.observations[0]?.resultClass).toBe("unregistered-extension");
    expect(assessment).toMatchObject({
      status: "not-assessable",
      reason: "no-evaluable-evidence",
      scoreable: false,
    });
  });

  it("persists a tenant state after bounded evaluation", async () => {
    const save = vi.fn<InboundAssessabilityStore["save"]>(() => Promise.resolve());
    const store: InboundAssessabilityStore = {
      load: vi.fn(() => Promise.resolve(null)),
      save,
    };
    const assessment = await persistInboundQuality({
      tenantId: "tenant-a",
      store,
      assessedAt: "2026-08-26T00:00:00.000Z",
      mxObservation: directMx,
      headers: directHeaders,
    });
    expect(assessment.status).toBe("assessable");
    expect(save).toHaveBeenCalledWith("tenant-a", assessment, "2026-08-26T00:00:00.000Z", null);
  });

  it("persists an explicitly attributed no-evaluable-evidence message", async () => {
    const save = vi.fn<InboundAssessabilityStore["save"]>(() => Promise.resolve());
    const message: InboundNotAssessableMessage = {
      kind: "inbound-not-assessable",
      tenantId: "tenant-a",
      receiptId: "receipt-unassessable",
      receivingChannelId: "a".repeat(32),
      receivedAt: "2026-08-26T00:00:00.000Z",
      reason: "no-evaluable-evidence",
    };
    const assessment = await persistInboundNotAssessableMessage(message, {
      load: vi.fn(() => Promise.resolve(null)),
      save,
    });

    expect(assessment).toMatchObject({
      status: "not-assessable",
      reason: "no-evaluable-evidence",
      scoreable: false,
    });
    expect(save).toHaveBeenCalledWith("tenant-a", assessment, message.receivedAt, null);
  });

  it("does not let an older queued quality observation replace a newer assessment", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
      CREATE TABLE inbound_assessability (
        tenant_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        assessed_at TEXT NOT NULL,
        reason TEXT,
        receiving_channel_id TEXT
      );
      CREATE TABLE inbound_channel_v2 (
        tenant_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        opt_in_state TEXT NOT NULL
      );
      CREATE TABLE inbound_channel_assessability (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, status TEXT NOT NULL,
        assessed_at TEXT NOT NULL, reason TEXT, PRIMARY KEY (tenant_id, channel_id)
      );
      INSERT INTO tenant (tenant_id) VALUES ('tenant-a');
    `);
    const store = createD1InboundAssessabilityStore(sqliteTenantDatabase(sqlite));

    await persistInboundQuality({
      tenantId: "tenant-a",
      store,
      assessedAt: "2026-08-26T01:00:00.000Z",
      mxObservation: directMx,
      headers: directHeaders,
    });
    await persistInboundNotAssessableMessage(
      {
        kind: "inbound-not-assessable",
        tenantId: "tenant-a",
        receiptId: "receipt-older",
        receivingChannelId: "a".repeat(32),
        receivedAt: "2026-08-26T02:00:00.000+02:00",
        reason: "no-evaluable-evidence",
      },
      store,
    );

    expect(
      sqlite.prepare("SELECT status, assessed_at, reason FROM inbound_assessability").get(),
    ).toEqual({ status: "assessable", assessed_at: "2026-08-26T01:00:00.000Z", reason: null });
    sqlite.close();
  });

  it("converges the compatibility singleton for reversed equal-time replays", async () => {
    const assessedAt = "2026-08-26T01:00:00.000Z";
    const channelId = "a".repeat(32);
    const assessable = assessInboundEvidence({ mxObservation: directMx, headers: directHeaders });
    const unavailable = assessInboundEvidence({ mxObservation: null, headers: directHeaders });
    const sameStatusReasons = [
      assessInboundEvidence({ mxObservation: directMx, headers: {} }),
      assessInboundEvidence({ mxObservation: directMx, headers: {}, wrapperOnly: true }),
    ];
    expect(assessable.status).toBe("assessable");
    expect(unavailable.status).toBe("unavailable");
    expect(sameStatusReasons.map(({ status, reason }) => [status, reason])).toEqual([
      ["not-assessable", "missing-expected-headers"],
      ["not-assessable", "wrapper-only-evidence"],
    ]);

    for (const pair of [
      [assessable, unavailable],
      [unavailable, assessable],
      sameStatusReasons,
      [...sameStatusReasons].reverse(),
    ]) {
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec(`
        CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
        CREATE TABLE inbound_assessability (
          tenant_id TEXT PRIMARY KEY, status TEXT NOT NULL, assessed_at TEXT NOT NULL, reason TEXT,
          receiving_channel_id TEXT
        );
        CREATE TABLE inbound_channel_assessability (
          tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, status TEXT NOT NULL,
          assessed_at TEXT NOT NULL, reason TEXT, PRIMARY KEY (tenant_id, channel_id)
        );
        INSERT INTO tenant (tenant_id) VALUES ('tenant-a');
      `);
      const store = createD1InboundAssessabilityStore(sqliteTenantDatabase(sqlite));
      for (const assessment of pair)
        await store.save("tenant-a", assessment, assessedAt, channelId);
      const singleton = sqlite
        .prepare("SELECT status, assessed_at, reason FROM inbound_assessability")
        .get();
      const keyed = sqlite
        .prepare("SELECT status, assessed_at, reason FROM inbound_channel_assessability")
        .get();
      expect(singleton).toEqual(keyed);
      expect(singleton).toMatchObject({
        status: pair[0]?.status === "not-assessable" ? "not-assessable" : "unavailable",
        assessed_at: assessedAt,
        reason:
          pair[0]?.status === "not-assessable"
            ? "wrapper-only-evidence"
            : "mx-observation-unavailable",
      });
      sqlite.close();
    }
  });

  it("makes a stale tenant-wide assessment unavailable as soon as a second route is enabled", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
      CREATE TABLE inbound_assessability (
        tenant_id TEXT PRIMARY KEY, status TEXT NOT NULL, assessed_at TEXT NOT NULL, reason TEXT,
        receiving_channel_id TEXT
      );
      CREATE TABLE inbound_channel_v2 (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, opt_in_state TEXT NOT NULL
      );
      CREATE TABLE inbound_evidence (
        tenant_id TEXT NOT NULL, receiving_channel_id TEXT
      );
      INSERT INTO tenant (tenant_id) VALUES ('tenant-a');
      INSERT INTO inbound_assessability VALUES ('tenant-a', 'assessable', '2026-09-09T00:00:00.000Z', NULL, NULL);
      INSERT INTO inbound_channel_v2 VALUES
        ('tenant-a', '${"a".repeat(32)}', 'enabled'),
        ('tenant-a', '${"b".repeat(32)}', 'enabled');
    `);
    const store = createD1InboundAssessabilityStore(sqliteTenantDatabase(sqlite));
    await expect(store.load("tenant-a")).resolves.toMatchObject({
      status: "unavailable",
      reason: "multiple-receiving-channels",
    });
    sqlite.close();
  });

  it("does not return a stale assessable state when no receiving channel is enabled", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
      CREATE TABLE inbound_assessability (
        tenant_id TEXT PRIMARY KEY, status TEXT NOT NULL, assessed_at TEXT NOT NULL, reason TEXT,
        receiving_channel_id TEXT
      );
      CREATE TABLE inbound_channel_v2 (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, opt_in_state TEXT NOT NULL
      );
      CREATE TABLE inbound_evidence (
        tenant_id TEXT NOT NULL, receiving_channel_id TEXT
      );
      INSERT INTO tenant (tenant_id) VALUES ('tenant-a');
      INSERT INTO inbound_assessability VALUES ('tenant-a', 'assessable', '2026-09-09T00:00:00.000Z', NULL, NULL);
    `);
    const store = createD1InboundAssessabilityStore(sqliteTenantDatabase(sqlite));
    await expect(store.load("tenant-a")).resolves.toMatchObject({
      status: "unavailable",
      reason: "receiving-route-unavailable",
    });
    sqlite.close();
  });

  it("does not let historical NULL evidence override a current explicitly attributed route", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
      CREATE TABLE inbound_assessability (
        tenant_id TEXT PRIMARY KEY, status TEXT NOT NULL, assessed_at TEXT NOT NULL, reason TEXT,
        receiving_channel_id TEXT
      );
      CREATE TABLE inbound_channel_v2 (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, opt_in_state TEXT NOT NULL
      );
      CREATE TABLE monitored_domain (
        tenant_id TEXT NOT NULL, domain TEXT NOT NULL, is_active INTEGER NOT NULL
      );
      CREATE TABLE inbound_receiving_route_v2 (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, receiving_domain TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE inbound_evidence (
        tenant_id TEXT NOT NULL, receiving_channel_id TEXT
      );
      INSERT INTO tenant (tenant_id) VALUES ('tenant-a');
      INSERT INTO inbound_assessability VALUES ('tenant-a', 'assessable', '2026-09-09T01:00:00.000Z', NULL, '${"a".repeat(32)}');
      INSERT INTO inbound_channel_v2 VALUES ('tenant-a', '${"a".repeat(32)}', 'enabled');
      INSERT INTO monitored_domain VALUES ('tenant-a', 'route.example.invalid', 1);
      INSERT INTO inbound_receiving_route_v2 VALUES ('tenant-a', '${"a".repeat(32)}', 'route.example.invalid', '2026-09-09T00:00:00.000Z');
      INSERT INTO inbound_evidence VALUES ('tenant-a', NULL);
    `);
    const store = createD1InboundAssessabilityStore(sqliteTenantDatabase(sqlite));
    await expect(store.load("tenant-a")).resolves.toMatchObject({
      status: "assessable",
      reason: null,
    });
    sqlite.close();
  });

  it("requires the current assessable state to match its enabled channel and route version", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
      CREATE TABLE inbound_assessability (
        tenant_id TEXT PRIMARY KEY, status TEXT NOT NULL, assessed_at TEXT NOT NULL, reason TEXT,
        receiving_channel_id TEXT
      );
      CREATE TABLE inbound_channel_v2 (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, opt_in_state TEXT NOT NULL
      );
      CREATE TABLE monitored_domain (
        tenant_id TEXT NOT NULL, domain TEXT NOT NULL, is_active INTEGER NOT NULL
      );
      CREATE TABLE inbound_receiving_route_v2 (
        tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, receiving_domain TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO tenant (tenant_id) VALUES ('tenant-a');
      INSERT INTO inbound_channel_v2 VALUES ('tenant-a', '${"a".repeat(32)}', 'enabled');
      INSERT INTO monitored_domain VALUES ('tenant-a', 'route.example.invalid', 1);
      INSERT INTO inbound_receiving_route_v2 VALUES ('tenant-a', '${"a".repeat(32)}', 'route.example.invalid', '2026-09-09T01:00:00.000Z');
      INSERT INTO inbound_assessability VALUES ('tenant-a', 'assessable', '2026-09-09T00:00:00.000Z', NULL, '${"b".repeat(32)}');
    `);
    const store = createD1InboundAssessabilityStore(sqliteTenantDatabase(sqlite));
    await expect(store.load("tenant-a")).resolves.toMatchObject({
      status: "unavailable",
      reason: "unattributed-inbound-message",
    });
    sqlite
      .prepare("UPDATE inbound_assessability SET receiving_channel_id = ? WHERE tenant_id = ?")
      .run("a".repeat(32), "tenant-a");
    await expect(store.load("tenant-a")).resolves.toMatchObject({
      status: "unavailable",
      reason: "receiving-route-unavailable",
    });
    sqlite.close();
  });

  it("bounds hostile MX/header values before retaining evidence", () => {
    const secret = "should-not-be-retained";
    const assessment = assessInboundEvidence({
      mxObservation: {
        status: "available",
        hosts: ["gateway.invalid", `${"x".repeat(1_000)}.${secret}`],
        expectedMailboxDomains: ["mx.mailbox.invalid"],
      },
      headers: {
        authenticationResults: [`mx.mailbox.invalid; dmarc=pass ${secret}`],
      },
    });
    const serialized = JSON.stringify(assessment.evidence);
    expect(serialized.length).toBeLessThan(16_384);
    expect(serialized).not.toContain(secret);
    expect(assessment.status).toBe("not-assessable");
  });

  it("excludes forwarding-hop verdicts even when the retained ARC evidence says pass", () => {
    const assessment = assessInboundEvidence({
      mxObservation: directMx,
      headers: {
        ...directHeaders,
        arcAuthenticationResults: ["i=1; mx.mailbox.invalid; dmarc=pass"],
        arcSeals: ["i=1; a=rsa-sha256; d=forwarder.invalid"],
      },
    });

    expect(assessment).toMatchObject({
      status: "not-assessable",
      qualityState: "not-assessable",
      reason: "forwarded-re-evaluation",
      scoreable: false,
      exclusion: { fromScores: true, fromRates: true, visible: true },
    });
    expect(summariseInboundVerdicts(assessment, ["pass", "fail", "none"])).toMatchObject({
      observed: { pass: 1, fail: 1, none: 1, "not-assessable": 0 },
      included: { pass: 0, fail: 0 },
      eligibleCount: 0,
      excludedCount: 3,
      passRate: null,
      score: null,
      excludedFromScores: true,
      excludedFromRates: true,
      exclusionVisible: true,
    });
  });
});

function snapshot(overrides: Partial<DomainDnsSnapshot> = {}): DomainDnsSnapshot {
  return {
    id: "snapshot-a",
    tenantId: "tenant-a",
    domain: "tenant.invalid",
    observedAt: "2026-08-26T00:00:00.000Z",
    trigger: "scheduled",
    records: [mxRecord()],
    ...overrides,
  };
}

function mxRecord(overrides: Partial<DomainDnsSnapshotRecord> = {}): DomainDnsSnapshotRecord {
  return {
    recordKind: "mx",
    lookupName: "tenant.invalid",
    recordType: "MX",
    selectorKey: "",
    answerIndex: 0,
    state: "present",
    value: "10 mx.mailbox.invalid.",
    preference: 10,
    errorCode: null,
    ...overrides,
  };
}

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql: string): TenantStatement {
      let bindings: readonly unknown[] = [];
      return {
        bind(...values) {
          bindings = values;
          return this;
        },
        async first() {
          return sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) };
        },
        async run() {
          return sqlite.prepare(sql).run(...sqliteBindings(bindings));
        },
      };
    },
  };
}

function sqliteBindings(values: readonly unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number") return value;
    throw new Error("test database received a non-SQL binding");
  });
}
