import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1MonitoredDomainStore } from "../../src/data/domains";
import type { Resolver } from "../../src/shared/resolver";
import type { IngestMessage } from "../../src/shared/types";
import { createArchivedReportProcessor } from "../../src/storage/report-processor";
import { createRollupBudget } from "../../src/storage/report-rollup";
import { createD1ReportDatabase } from "../../src/storage/report-writer";
import { createD1TriageDatabase } from "../../src/storage/triage";
import {
  createReportArcAuthenticationFixture,
  type ReportArcAuthenticationFixture,
} from "../fixtures/ingest/report-arc-authentication";

const tenantId = "arc-applied-schema";
const policyDomain = "example.invalid";
const receivedAt = "2026-08-20T00:00:00.000Z";

let arcFixture: ReportArcAuthenticationFixture;

beforeAll(async () => {
  const database = required(env.DB);
  await applyD1Migrations(database, env.TEST_MIGRATIONS);
  await database
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(tenantId, "ARC applied schema", receivedAt)
    .run();
  await createD1MonitoredDomainStore(database).insert(
    tenantId,
    policyDomain,
    "central",
    "c".repeat(48),
    receivedAt,
  );
  arcFixture = await createReportArcAuthenticationFixture();
});

describe("report ARC verification against the applied schema", () => {
  it.each([
    verifiedDefinition("pass", {}, "include"),
    verifiedDefinition("explicit-fail", { dmarcResult: "fail" }, "exclude"),
    verifiedDefinition("folded-canonicalization", { foldAar: true }, "include"),
    unavailableDefinition("absent", withoutArcSet),
    unavailableDefinition("duplicate", duplicateArcSet),
    unavailableDefinition("tampered-seal", (raw) => tamperArcSignature(raw, "ARC-Seal")),
    unavailableDefinition("reporter-mismatch", undefined, {
      reporterEmail: "reports@other.example.invalid",
    }),
    unavailableDefinition("dns-unavailable", undefined, undefined, "dns-unavailable"),
  ] satisfies readonly ArcCaseDefinition[])("persists $label", async (definition) => {
    const { label } = definition;
    const signed = await arcFixture.signedMessage({
      reportId: `workers-${label}`,
      ...definition.options,
    });
    const resolver: Resolver =
      definition.resolver === "dns-unavailable"
        ? { query: () => Promise.reject(new Error("synthetic DNS unavailable")) }
        : arcFixture.resolver();
    const testCase: ArcPersistenceCase = {
      label,
      raw: definition.transform(signed),
      resolver,
      provenance: definition.provenance,
      disposition: definition.disposition,
    };

    await processCase(testCase);
    const persisted = await required(env.DB)
      .prepare(
        `SELECT report.id, report.authenticity_provenance_source,
                report.authenticity_source_event_id,
                report.authenticity_excluded_by_default,
                report.authenticity_effective_disposition,
                COUNT(dmarc_row.id) AS detail_count
         FROM report
         LEFT JOIN dmarc_row
           ON dmarc_row.tenant_id = report.tenant_id
          AND dmarc_row.report_id = report.id
         WHERE report.tenant_id = ? AND report.r2_key = ?
         GROUP BY report.id`,
      )
      .bind(tenantId, r2Key(testCase.label))
      .first<{
        id: number;
        authenticity_provenance_source: string | null;
        authenticity_source_event_id: string | null;
        authenticity_excluded_by_default: number;
        authenticity_effective_disposition: string;
        detail_count: number;
      }>();

    expect(persisted, testCase.label).not.toBeNull();
    expect(persisted, testCase.label).toMatchObject({
      authenticity_provenance_source: testCase.provenance,
      authenticity_excluded_by_default: testCase.disposition === "include" ? 0 : 1,
      authenticity_effective_disposition: testCase.disposition,
      detail_count: 1,
    });
    if (testCase.provenance === "arc-sealed-receipt") {
      expect(persisted?.authenticity_source_event_id, testCase.label).toMatch(
        /^arc-sha256:[0-9a-f]{64}$/u,
      );
    } else {
      expect(persisted?.authenticity_source_event_id, testCase.label).toBeNull();
    }
  });
});

type SignedOptions = Parameters<ReportArcAuthenticationFixture["signedMessage"]>[0];

interface ArcCaseDefinition {
  readonly label: string;
  readonly options?: SignedOptions;
  readonly transform: (raw: string) => string;
  readonly resolver: "available" | "dns-unavailable";
  readonly provenance: "arc-sealed-receipt" | null;
  readonly disposition: "include" | "exclude";
}

interface ArcPersistenceCase {
  readonly label: string;
  readonly raw: string;
  readonly resolver: Resolver;
  readonly provenance: "arc-sealed-receipt" | null;
  readonly disposition: "include" | "exclude";
}

function verifiedDefinition(
  label: string,
  options: SignedOptions,
  disposition: "include" | "exclude",
): ArcCaseDefinition {
  return {
    label,
    options,
    transform: identity,
    resolver: "available",
    provenance: "arc-sealed-receipt",
    disposition,
  };
}

function unavailableDefinition(
  label: string,
  transform: ((raw: string) => string) | undefined,
  options?: SignedOptions,
  resolver: "available" | "dns-unavailable" = "available",
): ArcCaseDefinition {
  return {
    label,
    options,
    transform: transform ?? identity,
    resolver,
    provenance: null,
    disposition: "exclude",
  };
}

async function processCase(testCase: ArcPersistenceCase): Promise<void> {
  const database = required(env.DB);
  const archive = required(env.ARCHIVE);
  const raw = new TextEncoder().encode(testCase.raw);
  const key = r2Key(testCase.label);
  await archive.put(key, raw);
  await database
    .prepare(
      `INSERT INTO ingest_receipt_event
         (tenant_id, r2_key, reporter_domain, received_at, ingest_origin)
       VALUES (?, ?, 'receiver.example.invalid', ?, 'smtp')`,
    )
    .bind(tenantId, key, receivedAt)
    .run();
  const processor = createArchivedReportProcessor({
    archive,
    reports: createD1ReportDatabase(database),
    triage: createD1TriageDatabase(database),
    analytics: required(env.ANALYTICS),
    rollupBudgetFactory: createRollupBudget,
    maxDecompressedBytes: 1024 * 1024,
    arcAuthenticationResolver: testCase.resolver,
    now: () => new Date("2026-08-20T00:01:00.000Z"),
  });
  const message: IngestMessage = {
    tenantId,
    r2Key: key,
    reportTypeHint: "dmarc-aggregate",
    envelopeFrom: "reports@receiver.example.invalid",
    envelopeTo: `token@${required(env.REPORTING_DOMAIN)}`,
    messageId: `<${testCase.label}@receiver.example.invalid>`,
    receivedAt,
    rawSize: raw.byteLength,
    sha256: await sha256(raw),
    ingestOrigin: "smtp",
  };

  await processor.process(message, 1);
}

function withoutArcSet(raw: string): string {
  return raw.split("\r\n").slice(3).join("\r\n");
}

function identity(raw: string): string {
  return raw;
}

function duplicateArcSet(raw: string): string {
  const lines = raw.split("\r\n");
  return `${lines.slice(0, 3).join("\r\n")}\r\n${raw}`;
}

function tamperArcSignature(raw: string, headerName: string): string {
  const headerStart = raw.indexOf(`${headerName}:`);
  const headerEnd = raw.indexOf("\r\n", headerStart);
  const signatureStart = raw.indexOf("; b=", headerStart) + 4;
  if (headerStart < 0 || headerEnd < 0 || signatureStart < 4 || signatureStart >= headerEnd) {
    throw new Error("synthetic ARC signature is missing");
  }
  const replacement = raw[signatureStart] === "A" ? "B" : "A";
  return `${raw.slice(0, signatureStart)}${replacement}${raw.slice(signatureStart + 1)}`;
}

async function sha256(value: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function r2Key(label: string): string {
  return `raw/dmarc-aggregate/2026-08-20/arc-${label}.eml`;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
