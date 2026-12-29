import { describe, expect, it, vi } from "vitest";

import { createInIsolateRateLimiter } from "../../src/mcp/security";
import { handleMcpRequest, type McpAuditSink, type McpDataSource } from "../../src/workers/mcp";

const TOKEN = "test-mcp-investigation-token";
const TENANT = "tenant-a";

describe("MCP investigation tools, resources, and prompts", () => {
  it("returns tenant overview via get_overview tool and trustheader://overview resource", async () => {
    const data = mockDataSource({
      getOverview: vi.fn().mockResolvedValue({
        monitoredDomains: 3,
        messageVolume: 1200,
        alignedPassRate: 96.5,
        sendingSources: 8,
        undeliverableAlertRules: 1,
        authenticityOrigins: {
          authenticallyIncluded: { messageVolume: 1000, alignedPassRate: 98, sendingSources: 6 },
          operatorIncluded: { messageVolume: 100, alignedPassRate: 90, sendingSources: 1 },
          unassessed: { messageVolume: 100, alignedPassRate: 88, sendingSources: 1 },
        },
        attention: [
          {
            policyDomain: "mail.example.invalid",
            state: "action-needed",
            status: "incomplete",
            stale: false,
            observedAt: "2026-08-01T00:00:00Z",
            actionNeededCount: 1,
            uncheckedCount: 0,
            recordsToReview: [
              { kind: "dmarc-policy", name: "_dmarc.mail.example.invalid", status: "missing" },
            ],
          },
        ],
        alignmentTrend: [{ day: "2026-08-01", alignedPassRate: 96.5, evaluatedMessages: 1200 }],
        recentActivity: [
          {
            id: "alert-1",
            kind: "alert",
            title: "Policy change",
            detail: "mail.example.invalid changed policy",
            occurredAt: "2026-08-01T12:00:00Z",
            tone: "warn",
          },
        ],
      }),
    });

    const toolResp = await callTool("get_overview", {}, data);
    expect(toolResp.isError).toBe(false);
    expect(toolResp.payload).toMatchObject({
      monitoredDomains: 3,
      messageVolume: 1200,
      alignedPassRate: 96.5,
      undeliverableAlertRules: 1,
      attentionCount: 1,
    });
    expect(toolResp.structuredContent).toEqual(toolResp.payload);

    const resourcesList = await rpcCall({ jsonrpc: "2.0", id: 2, method: "resources/list" }, data);
    expect(resourcesList.result.resources).toEqual([
      expect.objectContaining({ uri: "trustheader://overview", mimeType: "application/json" }),
    ]);

    const readResp = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "trustheader://overview" },
      },
      data,
    );
    const content = readResp.result.contents[0];
    expect(content?.uri).toBe("trustheader://overview");
    expect(JSON.parse(content?.text ?? "{}")).toEqual(toolResp.payload);
  });

  it("returns domain posture via get_domain_posture and trustheader://domains/{domain}/posture while redacting report tokens", async () => {
    const tokenCanary = "tok_secret_report_token_12345";
    const auditLines: string[] = [];
    const data = mockDataSource({
      getDomainPosture: vi.fn(async (_tenantId, domain) =>
        domain === "example.invalid"
          ? {
              domain: "example.invalid",
              active: true,
              ingestMode: "central",
              addedAt: "2026-01-01T00:00:00Z",
              intentionallyNonSending: false,
              reportToken: tokenCanary,
              health: {
                status: "verified",
                isStale: false,
                observedAt: "2026-08-01T00:00:00Z",
                actionNeededCount: 0,
                uncheckedCount: 0,
              },
              verification: {
                status: "verified",
                observedAt: "2026-08-01T00:00:00Z",
                records: [
                  {
                    kind: "dmarc-policy",
                    name: "_dmarc.example.invalid",
                    status: "published",
                    observedValue: `v=DMARC1; p=quarantine; rua=mailto:${tokenCanary}@reports.example.invalid`,
                    detail: null,
                  },
                ],
              },
              requiredRecords: [
                {
                  kind: "dmarc-policy",
                  name: "_dmarc.example.invalid",
                  type: "TXT",
                  value: `v=DMARC1; p=none; rua=mailto:${tokenCanary}@reports.example.invalid`,
                  status: "published",
                },
              ],
              rollout: {
                stage: "quarantine",
                label: "Quarantine",
                policy: "quarantine",
                effectivePolicy: "quarantine",
                daysInStage: 14,
                isStalled: false,
                recommendation: "hold",
                suitableForEnforcement: false,
              },
              hostedSpf: {
                configured: true,
                status: "active",
                targetName: "spf.example.invalid",
                lastVerifiedAt: "2026-08-01T00:00:00Z",
                failureCode: null,
                lookupCountBefore: 9,
                lookupCountAfter: 2,
                voidLookupCount: 0,
              },
              hostedMtaSts: {
                status: "present",
                discovery: "published",
                policyId: "20260801000000",
                mode: "testing",
                maxAge: 86400,
                mxPatterns: ["mx.example.invalid"],
                publishedAt: "2026-08-01T00:00:00Z",
              },
              hostedBimi: {
                configured: true,
                hasLogo: true,
                hasCertificate: false,
                logoSha256: "abc123",
                certificateSha256: null,
              },
            }
          : null,
      ),
    });

    const toolResp = await callTool(
      "get_domain_posture",
      { policyDomain: "EXAMPLE.INVALID" },
      data,
    );
    expect(toolResp.isError).toBe(false);
    expect(toolResp.rawText).not.toContain(tokenCanary);
    expect(toolResp.rawText).toContain("<report-token>");
    expect(toolResp.payload).toMatchObject({
      found: true,
      policyDomain: "example.invalid",
      posture: {
        rollout: { stage: "quarantine", daysInStage: 14 },
        hostedSpf: { status: "active", lookupCountAfter: 2 },
        hostedMtaSts: { mode: "testing" },
        hostedBimi: { configured: true, hasLogo: true },
      },
    });

    const templates = await rpcCall(
      { jsonrpc: "2.0", id: 10, method: "resources/templates/list" },
      data,
    );
    expect(templates.result.resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: "trustheader://domains/{domain}/posture" }),
    ]);

    const resourceRead = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "resources/read",
        params: { uri: "trustheader://domains/example.invalid/posture" },
      },
      data,
      auditLines,
    );
    expect(resourceRead.result.contents[0]?.text).not.toContain(tokenCanary);
    expect(JSON.parse(resourceRead.result.contents[0]?.text ?? "{}")).toMatchObject({
      domain: "example.invalid",
      hostedMtaSts: { mode: "testing" },
    });
    // Audit log records template URI, never the raw domain name
    expect(auditLines.join("\n")).toContain("trustheader://domains/{domain}/posture");
    expect(auditLines.join("\n")).not.toContain("example.invalid");

    const missing = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "resources/read",
        params: { uri: "trustheader://domains/missing.invalid/posture" },
      },
      data,
    );
    expect(missing.error.code).toBe(-32002);
  });

  it("returns report detail with alignment breakdown and strictly redacts failure-report PII/bodies", async () => {
    const data = mockDataSource({
      getReportDetail: vi.fn(async (_tenantId, reportId) => {
        if (reportId === 10) {
          return {
            metadata: {
              id: 10,
              reportType: "dmarc-aggregate",
              policyDomain: "example.invalid",
              periodStart: 1_700_000_000,
              periodEnd: 1_700_086_400,
              receivedAt: "2026-08-01T00:00:00Z",
              recordCount: 2,
              r2_key: "secret-archive-key",
              reporter_email: "reporter@example.invalid",
            },
            authenticity: {
              state: "high",
              label: "include",
              detail: "ARC sealed receipt verified.",
              spfAligned: true,
              dkimAligned: true,
              confidenceScore: 95,
              flagged: false,
              effectiveDisposition: "include",
              assessedAt: "2026-08-01T00:01:00Z",
            },
            alignmentBreakdown: {
              totalMessages: 100,
              compliantMessages: 90,
              failedMessages: 10,
              unknownMessages: 0,
              alignedPassRate: 90,
              buckets: [
                {
                  key: "both",
                  label: "DKIM and SPF",
                  messageCount: 90,
                  percentage: 90,
                  compliant: true,
                },
                {
                  key: "neither",
                  label: "Neither",
                  messageCount: 10,
                  percentage: 10,
                  compliant: false,
                },
              ],
            },
            rows: [
              {
                rowId: 1,
                sourceIp: "198.51.100.10",
                count: 90,
                disposition: "none",
                dkimEvaluated: "pass",
                spfEvaluated: "pass",
                headerFrom: "example.invalid",
                dkimAuth: [{ domain: "example.invalid", selector: "s1", result: "pass" }],
                spfAuth: [{ domain: "example.invalid", scope: "mfrom", result: "pass" }],
              },
              {
                rowId: 2,
                sourceIp: "198.51.100.99",
                count: 10,
                disposition: "none",
                dkimEvaluated: "fail",
                spfEvaluated: "fail",
                headerFrom: "example.invalid",
                dkimAuth: [],
                spfAuth: [],
              },
            ],
            totalRows: 2,
          };
        }
        return {
          metadata: {
            id: 11,
            reportType: "dmarc-failure",
            policyDomain: "example.invalid",
            periodStart: 1_700_000_000,
            periodEnd: 1_700_000_000,
            receivedAt: "2026-08-01T00:00:00Z",
            recordCount: 1,
          },
          authenticity: null,
          rows: [],
          failureReport: {
            id: 11,
            receivedAt: "2026-08-01T00:00:00Z",
            feedbackType: "auth-failure",
            authFailure: ["dmarc"],
            identityAlignment: "none",
            deliveryResult: "delivered",
            reportedDomain: "example.invalid",
            sourceIp: "198.51.100.77",
            arrivalDate: "2026-08-01T00:00:00Z",
            originalMailFromDomain: "sender.example.invalid",
            originalRcptToDomain: "recipient.example.invalid",
            dkimDomain: "sender.example.invalid",
            dkimSelector: "k1",
            dkimIdentityDomain: null,
            spfDns: "v=spf1 -all",
            schemaGeneration: "v1",
            // Hostile/PII fields that MUST be stripped by MCP serializer
            body: "PRIVATE EMAIL BODY CANARY",
            subject: "CONFIDENTIAL PAYROLL SUBJECT CANARY",
            rawHeaders: "To: alice@recipient.example.invalid",
            originalMailFrom: "bob@sender.example.invalid",
            originalRcptTo: "alice@recipient.example.invalid",
          },
        };
      }),
    });

    const agg = await callTool("get_report_detail", { reportId: 10, limit: 1 }, data);
    expect(agg.isError).toBe(false);
    expect(agg.rawText).not.toContain("secret-archive-key");
    expect(agg.rawText).not.toContain("reporter@example.invalid");
    expect(agg.payload).toMatchObject({
      found: true,
      report: {
        alignmentBreakdown: { totalMessages: 100, alignedPassRate: 90 },
        rows: { totalCount: 2, truncated: true },
      },
    });

    const failure = await callTool("get_report_detail", { reportId: 11 }, data);
    expect(failure.isError).toBe(false);
    expect(failure.rawText).not.toContain("PRIVATE EMAIL BODY CANARY");
    expect(failure.rawText).not.toContain("CONFIDENTIAL PAYROLL SUBJECT CANARY");
    expect(failure.rawText).not.toContain("bob@sender.example.invalid");
    expect(failure.rawText).not.toContain("alice@recipient.example.invalid");
    expect(failure.payload).toMatchObject({
      found: true,
      report: {
        failureReport: {
          originalMailFromDomain: "sender.example.invalid",
          originalRcptToDomain: "recipient.example.invalid",
          redactedFields: ["messageBody", "subject", "unnamedHeaders", "addressLocalParts"],
        },
      },
    });
  });

  it("supports get_source_detail by sourceIp or entityKey with strict argument validation", async () => {
    const data = mockDataSource({
      getSourceDetail: vi.fn(async (_tenantId, query) => {
        if (query.sourceIp === "198.51.100.10") {
          return {
            kind: "ip",
            source: {
              ip: "198.51.100.10",
              ptr: "mail.sender.example.invalid",
              fcrdnsOk: true,
              asn: 64500,
              networkOperator: "Example Cloud",
              providerKey: "example-cloud",
              classification: "esp",
              firstSeen: "2026-07-01T00:00:00Z",
              lastSeen: "2026-08-01T00:00:00Z",
            },
            decision: {
              decision: "authorized",
              tags: ["marketing"],
              note: "private operator note",
              decidedBy: "admin@example.invalid",
              mutedUntil: null,
              forwardingVerdict: null,
              decidedAt: "2026-07-15T00:00:00Z",
            },
            forwarding: { likelyForwarded: false, confidence: "low", detail: "Direct delivery." },
            selectors: [{ domain: "example.invalid", selector: "s1" }],
            observations: [
              {
                rowId: 1,
                reportId: 10,
                policyDomain: "example.invalid",
                periodStart: 1_700_000_000,
                periodEnd: 1_700_086_400,
                messageCount: 50,
                disposition: "none",
                dkimEvaluated: "pass",
                spfEvaluated: "pass",
              },
            ],
          };
        }
        if (query.entityKey === "catalogue:example-cloud") {
          return {
            kind: "entity",
            key: "catalogue:example-cloud",
            name: "Example Cloud",
            attribution: "catalogue",
            weak: false,
            decision: "authorized",
            proposedDecision: null,
            decisionConflict: null,
            messageCount: 50,
            compliancePercent: 100,
            addresses: [
              {
                ip: "198.51.100.10",
                ptr: "mail.sender.example.invalid",
                asn: 64500,
                networkOperator: "Example Cloud",
                firstSeen: "2026-07-01T00:00:00Z",
                lastSeen: "2026-08-01T00:00:00Z",
                messageCount: 50,
                passingMessages: 50,
              },
            ],
          };
        }
        return null;
      }),
    });

    const byIp = await callTool("get_source_detail", { sourceIp: "198.51.100.10" }, data);
    expect(byIp.isError).toBe(false);
    expect(byIp.rawText).not.toContain("admin@example.invalid");
    expect(byIp.rawText).not.toContain("private operator note");
    expect(byIp.payload).toMatchObject({
      found: true,
      source: { kind: "ip", asn: 64500, decision: { decision: "authorized" } },
    });

    const byEntity = await callTool(
      "get_source_detail",
      { entityKey: "catalogue:example-cloud" },
      data,
    );
    expect(byEntity.isError).toBe(false);
    expect(byEntity.payload).toMatchObject({
      found: true,
      source: { kind: "entity", name: "Example Cloud", addresses: { totalCount: 1 } },
    });

    const neither = await callTool("get_source_detail", {}, data);
    expect(neither.isError).toBe(true);
    expect(neither.rawText).toContain("sourceIp");

    const both = await callTool(
      "get_source_detail",
      { sourceIp: "198.51.100.10", entityKey: "catalogue:example-cloud" },
      data,
    );
    expect(both.isError).toBe(true);
    expect(both.rawText).toContain("entityKey");
  });

  it("supports get_rollout_readiness, list_incidents, get_incident, get_tls_health, get_ingest_diagnostics, list_pending_changes, and search_posture", async () => {
    const data = mockDataSource({
      getRolloutReadiness: vi.fn().mockResolvedValue([
        {
          policyDomain: "example.invalid",
          currentStage: {
            kind: "monitoring",
            label: "Monitoring",
            policy: "none",
            effectivePolicy: "none",
            daysInStage: 35,
            isStalled: true,
          },
          recommendation: "hold",
          recommendationDetail: "Resolve unauthenticated senders first.",
          observationWindow: {
            evidenceAvailability: "available",
            observedDays: 35,
            minimumDays: 30,
            adequate: true,
          },
          readiness: {
            state: "not-ready",
            suitableForEnforcement: false,
            hasObservedSources: true,
            blockingSourceCount: 1,
            basis: "1 blocking sender remains.",
          },
          blockers: [
            {
              id: "b1",
              kind: "unauthenticated-sender",
              severity: "critical",
              sourceIp: "198.51.100.20",
              sender: "Legacy Mailer",
              messageCount: 150,
              detail: "DKIM and SPF both failed.",
              remediation: "Configure DKIM signing.",
            },
          ],
          senderRemediations: [
            {
              rank: 1,
              blocking: true,
              sourceIp: "198.51.100.20",
              sender: "Legacy Mailer",
              messageCount: 150,
              decision: "uncategorized",
              progress: "needs-review",
              detail: "Needs review.",
            },
          ],
          warnings: [],
        },
      ]),
      listIncidents: vi.fn().mockResolvedValue({
        items: [
          {
            incidentId: "inc-01",
            sourceIp: "203.0.113.5",
            sourceNetwork: "203.0.113.0/24",
            sourceEntity: null,
            status: "open",
            openedAt: "2026-08-01T00:00:00Z",
            lastObservedAt: "2026-08-01T06:00:00Z",
            resolution: null,
            totalVolume: 42,
            observationCount: 2,
          },
        ],
        windowTruncated: false,
      }),
      getIncident: vi.fn().mockResolvedValue({
        incidentId: "inc-01",
        sourceIp: "203.0.113.5",
        sourceNetwork: "203.0.113.0/24",
        sourceEntity: null,
        status: "open",
        openedAt: "2026-08-01T00:00:00Z",
        lastObservedAt: "2026-08-01T06:00:00Z",
        resolution: null,
        totalVolume: 42,
        observationCount: 1,
        evidence: [
          {
            observationKey: "obs-1",
            reportId: 10,
            sourceIp: "203.0.113.5",
            sourceNetwork: "203.0.113.0/24",
            observedAt: "2026-08-01T06:00:00Z",
            volume: 42,
            verdict: "reject",
            verdictQuality: "observed",
            policyDomain: "example.invalid",
            recipientDomain: null,
            reporterOrg: "Receiver Org",
          },
        ],
        timeline: [
          {
            eventId: "ev-1",
            kind: "status",
            occurredAt: "2026-08-01T07:00:00Z",
            actor: "analyst@example.invalid",
            detail: "Investigating spoof burst.",
          },
        ],
      }),
      getTlsHealth: vi.fn().mockResolvedValue({
        policyDomain: "example.invalid",
        receivedSince: "2026-07-02T00:00:00Z",
        totals: { successfulSessions: 500, failedSessions: 3 },
        reporterCount: 2,
        failureTypes: [
          {
            resultType: "certificate-expired",
            failedSessions: 3,
            explanation: "The presented certificate expired.",
            registered: true,
          },
        ],
        failingMxHosts: [{ rank: 1, mxHost: "mx1.example.invalid", failedSessions: 3 }],
        policyEffectiveness: {
          evidenceAvailability: "available",
          servedPolicies: [{ policyId: "20260701", mode: "testing" }],
          failureSummary: {
            policyAttributable: 0,
            deliveryPath: 3,
            unrelatedPolicy: 0,
            unknown: 0,
          },
          testingToEnforce: {
            state: "not-ready",
            policyId: "20260701",
            reasons: ["TLS delivery-path failures were reported."],
          },
        },
      }),
      getIngestDiagnostics: vi.fn().mockResolvedValue({
        window: { days: 30, from: "2026-07-02T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z" },
        totals: {
          tenantAttributedReceivedPayloads: 120,
          payloadsWithAcceptedReportChildren: 118,
          payloadAcceptanceRate: 98.33,
          activeUnresolvedPayloads: { currentWindow: 2, previousWindow: 1 },
          acceptedReportChildren: 125,
          resolvedClassificationRecords: 5,
        },
        activeUnresolvedByProvenance: {
          "campaign-operator": 0,
          "structurally-invalid-non-report": 1,
          "standards-shaped-parser-routing-gap": 1,
          unavailable: 0,
        },
        lifecycleAnnotations: {
          deduplicatedPayloads: 4,
          deadLetteredPayloads: 0,
          externalDependencyFailurePayloads: 0,
        },
        retainedPayloadClasses: {
          standardsShapedNoStoredChild: 1,
          acceptedChildLifecycleHistory: 0,
          explicitHardeningRejections: 0,
          attachmentFreeOrNonReport: 1,
          opaqueRetryOrUnavailable: 0,
        },
        pipelineQuiet: {
          status: "active",
          isQuiet: false,
          applicableDomainCount: 2,
          quietSinceAt: "2026-08-01T00:00:00Z",
          lastSmtpReceivedAt: "2026-08-01T05:00:00Z",
          deadlineAt: "2026-08-02T05:00:00Z",
        },
        pipelineAlertHistory: [],
        throughput: {
          byReporter: [{ label: "reporter.example.invalid", state: "observed", parsed: 100 }],
          byDomain: [{ label: "example.invalid", state: "observed", parsed: 118 }],
        },
      }),
      listPendingChanges: vi.fn().mockResolvedValue([
        {
          id: "01JCHANGE000000000000000001",
          policyDomain: "example.invalid",
          recordKey: "dmarc",
          recordKind: "dmarc",
          recordName: "_dmarc.example.invalid",
          recordType: "TXT",
          currentValues: ["v=DMARC1; p=none"],
          proposedValues: ["v=DMARC1; p=quarantine"],
          state: "pending",
          detectedAt: "2026-08-01T00:00:00Z",
          expiresAt: "2026-08-08T00:00:00Z",
          decidedAt: null,
          decidedBy: "admin@example.invalid",
          appliedAt: null,
          verifiedAt: null,
          failureDetail: null,
          workflowId: "wf-internal-secret",
        },
      ]),
      searchPosture: vi.fn().mockResolvedValue({
        query: "example",
        totalResults: 2,
        truncated: false,
        groups: [
          {
            kind: "domains",
            label: "Monitored domains",
            results: [
              {
                label: "example.invalid",
                detail: "Monitored domain",
                href: "/domains/example.invalid",
              },
            ],
          },
        ],
      }),
    });

    const rollout = await callTool(
      "get_rollout_readiness",
      { policyDomain: "example.invalid" },
      data,
    );
    expect(rollout.payload).toMatchObject({
      found: true,
      readiness: {
        recommendation: "hold",
        readiness: { suitableForEnforcement: false, blockingSourceCount: 1 },
      },
    });

    const incidents = await callTool("list_incidents", { status: "open" }, data);
    expect(incidents.payload).toMatchObject({ totalCount: 1, truncated: false });

    const incident = await callTool("get_incident", { incidentId: "inc-01" }, data);
    expect(incident.rawText).not.toContain("analyst@example.invalid");
    expect(incident.rawText).toContain("[redacted]@example.invalid");
    expect(incident.payload).toMatchObject({
      found: true,
      incident: { evidenceSummary: { totalObservations: 1, policyDomains: ["example.invalid"] } },
    });

    const tls = await callTool(
      "get_tls_health",
      { policyDomain: "example.invalid", days: 30 },
      data,
    );
    expect(tls.payload).toMatchObject({
      policyDomain: "example.invalid",
      certificateHealth: { status: "failures-observed", affectedMxHostCount: 1 },
      policyEffectiveness: { testingToEnforce: { state: "not-ready" } },
    });

    const diag = await callTool("get_ingest_diagnostics", {}, data);
    expect(diag.payload).toMatchObject({
      totals: { tenantAttributedReceivedPayloads: 120 },
      pipelineQuiet: { status: "active", isQuiet: false },
    });

    const pending = await callTool(
      "list_pending_changes",
      { policyDomain: "example.invalid", state: "pending" },
      data,
    );
    expect(pending.rawText).not.toContain("admin@example.invalid");
    expect(pending.rawText).not.toContain("wf-internal-secret");
    expect(pending.payload).toMatchObject({ totalCount: 1, truncated: false });

    const search = await callTool("search_posture", { query: "example" }, data);
    expect(search.payload).toMatchObject({ query: "example", totalResults: 2, truncated: false });
  });

  it("exposes all three read-only MCP prompts and validates prompt arguments", async () => {
    const data = mockDataSource();
    const list = await rpcCall({ jsonrpc: "2.0", id: 50, method: "prompts/list" }, data);
    expect(list.result.prompts.map((p: { name: string }) => p.name)).toEqual([
      "triage-dmarc-failures",
      "assess-enforcement-readiness",
      "investigate-spoof-incident",
    ]);

    const triage = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 51,
        method: "prompts/get",
        params: { name: "triage-dmarc-failures", arguments: { policyDomain: "example.invalid" } },
      },
      data,
    );
    expect(triage.result.messages[0]?.content.text).toContain("get_domain_posture");
    expect(triage.result.messages[0]?.content.text).toContain("example.invalid");

    const readiness = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 52,
        method: "prompts/get",
        params: {
          name: "assess-enforcement-readiness",
          arguments: { policyDomain: "example.invalid" },
        },
      },
      data,
    );
    expect(readiness.result.messages[0]?.content.text).toContain("get_rollout_readiness");

    const spoof = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 53,
        method: "prompts/get",
        params: { name: "investigate-spoof-incident", arguments: { incidentId: "inc-42" } },
      },
      data,
    );
    expect(spoof.result.messages[0]?.content.text).toContain("get_incident");
    expect(spoof.result.messages[0]?.content.text).toContain("inc-42");

    const invalidPrompt = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 54,
        method: "prompts/get",
        params: { name: "triage-dmarc-failures", arguments: {} },
      },
      data,
    );
    expect(invalidPrompt.error.code).toBe(-32602);
    expect(invalidPrompt.error.message).toContain("policyDomain");

    const unknownPrompt = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 55,
        method: "prompts/get",
        params: { name: "delete-everything", arguments: {} },
      },
      data,
    );
    expect(unknownPrompt.error.code).toBe(-32602);
  });
});

function silentAuditSink(lines?: string[]): McpAuditSink {
  return {
    log: (line) => lines?.push(line),
    warn: (line) => lines?.push(line),
    error: (line) => lines?.push(line),
  };
}

async function rpcCall(message: unknown, data: McpDataSource, auditLines?: string[]) {
  const response = await handleMcpRequest(
    new Request("https://mcp.example.invalid/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        accept: "application/json",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify(message),
    }),
    { MCP_AUTH_TOKEN: TOKEN, DEFAULT_TENANT_ID: TENANT },
    {
      data,
      auditSink: silentAuditSink(auditLines),
      rateLimit: { limiter: createInIsolateRateLimiter({ maxRequests: 1_000 }) },
    },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    result: {
      isError: boolean;
      content: readonly { text: string }[];
      structuredContent?: Record<string, unknown>;
      resources: readonly { uri: string; mimeType: string }[];
      resourceTemplates: readonly { uriTemplate: string }[];
      contents: readonly { uri: string; text: string }[];
      prompts: readonly { name: string }[];
      messages: readonly { role: string; content: { text: string } }[];
    };
    error: { code: number; message: string };
  };
}

async function callTool(name: string, args: Record<string, unknown>, data: McpDataSource) {
  const body = await rpcCall(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    data,
  );
  const rawText = body.result.content[0]?.text ?? "";
  let payload: Record<string, unknown> = {};
  if (!body.result.isError) {
    payload = JSON.parse(rawText) as Record<string, unknown>;
  }
  return {
    isError: body.result.isError,
    rawText,
    payload,
    structuredContent: body.result.structuredContent,
  };
}

function mockDataSource(overrides: Partial<McpDataSource> = {}): McpDataSource {
  return {
    listDomains: vi.fn().mockResolvedValue([]),
    listReports: vi.fn().mockResolvedValue([]),
    listSources: vi.fn().mockResolvedValue([]),
    listAssessments: vi.fn().mockResolvedValue([]),
    getAssessment: vi.fn().mockResolvedValue(null),
    listAlertHistory: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}
