import { describe, expect, it, vi } from "vitest";

import { createIngestHandler } from "../../src/workers/ingest";

const dsnContentType = 'multipart/report; report-type=delivery-status; boundary="delivery"';
const copiedDsnContentType =
  'MuLtIpArT/RePoRt; boundary="delivery"; RePoRt-TyPe (synthetic) = "Delivery-Status"';
const journalContentType = 'multipart/mixed; boundary="delivery"';

// A journal failed delivery for an original whose receiver applied p=reject.
// All identities and values here are synthetic. The original has no verdict headers.
function deliveryCopy(contentType: string, copied: boolean, hasReturnedOriginal: boolean) {
  const outerSender = "mailer-daemon@relay.invalid";
  const outerRecipient = "journal-ndr@tenant.invalid";
  const [mediaType, ...parameters] = contentType.split(";");
  // A copied DSN can enclose a deeply nested original. The edge must not traverse it.
  const nestedParts = Array.from({ length: 20 }, (_, index) => `layer-${index}`);
  const original = !hasReturnedOriginal
    ? []
    : [
        "--delivery",
        "Content-Type: message/rfc822",
        "",
        "From: sender@enforcing.invalid",
        "To: recipient@tenant.invalid",
        ...(copied
          ? [
              "Content-Type: multipart/mixed; boundary=layer-0",
              "",
              ...nestedParts.flatMap((boundary, index) => [
                `--${boundary}`,
                index === nestedParts.length - 1
                  ? "Content-Type: text/plain"
                  : `Content-Type: multipart/mixed; boundary=layer-${index + 1}`,
                "",
              ]),
              "Synthetic original body.",
              ...nestedParts.reverse().map((boundary) => `--${boundary}--`),
            ]
          : ["", "Synthetic original body."]),
      ];
  const raw = new TextEncoder().encode(
    [
      `From: ${outerSender}`,
      `To: ${outerRecipient}`,
      "MIME-Version: 1.0",
      // Model the raw fold and the runtime's unfolded Headers view separately.
      `Content-Type: ${mediaType};`,
      ` ${parameters.join(";").trim()}`,
      ...(copied ? ["Authentication-Results: copy.invalid; dkim=pass header.d=relay.invalid"] : []),
      "",
      "--delivery",
      "Content-Type: text/plain",
      "",
      "The journal report could not be delivered.",
      "",
      "--delivery",
      "Content-Type: message/delivery-status",
      "",
      "Reporting-MTA: dns; relay.invalid",
      "",
      "Final-Recipient: rfc822; journal@reports.invalid",
      "Action: failed",
      "Status: 5.7.1",
      "Diagnostic-Code: smtp; 550 5.7.1 DMARC policy p=reject",
      "",
      ...original,
      "--delivery--",
      "",
    ].join("\r\n"),
  );
  return runCopy({
    raw,
    contentType,
    from: copied ? "mailer-daemon@copy.invalid" : "",
    providerPath: copied ? "google-workspace" : "microsoft-365",
  });
}

async function runCopy(input: {
  raw: Uint8Array;
  contentType: string;
  from: string;
  providerPath: "google-workspace" | "microsoft-365";
}) {
  const queued: unknown[] = [];
  const events: { event?: string }[] = [];
  const cancelled = vi.fn();
  const pulled = vi.fn();
  const rejected = vi.fn();
  const archive = vi.fn(async () => undefined);
  const reserve = vi.fn(async () => ({
    decision: "admit",
    dailyBudget: {
      messages: { used: 1, limit: 10, remaining: 9 },
      bytes: {
        used: input.raw.byteLength,
        limit: 10_000,
        remaining: 10_000 - input.raw.byteLength,
      },
    },
  }));
  const database = {
    prepare(sql: string) {
      return {
        bind: () => ({
          all: async () => ({
            results: sql.includes("FROM inbound_channel_v2")
              ? [
                  {
                    tenant_id: "tenant-shape",
                    channel_id: "c".repeat(32),
                    opt_in_state: "enabled",
                    provider_path: input.providerPath,
                  },
                ]
              : [{ domain: "tenant.invalid" }],
          }),
          first: async () => null,
        }),
      };
    },
  } as unknown as D1Database;
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => {
    events.push(JSON.parse(line));
  });
  try {
    await createIngestHandler().email(
      {
        from: input.from,
        to: `inbound-${"a".repeat(48)}@reports.invalid`,
        headers: new Headers({ "content-type": input.contentType }),
        raw: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled();
              if (pulled.mock.calls.length === 1) controller.enqueue(input.raw);
              else controller.close();
            },
            cancel: cancelled,
          },
          { highWaterMark: 0 },
        ),
        rawSize: input.raw.byteLength,
        setReject: rejected,
      },
      {
        ARCHIVE: { put: archive, get: async () => null, delete: async () => undefined },
        DB: database,
        INGEST_QUEUE: { send: async (message) => void queued.push(message) },
        INGEST_RECIPIENT_WINDOW_LIMIT: "120",
        INGEST_RATE_LIMITER: { limit: async () => ({ success: true }) },
        INBOUND_ANALYSIS_ENABLED: "true",
        INBOUND_ADMISSION_STATE: { getByName: () => ({ reserve }) } as never,
        // The admission helper reads these optional bindings from the raw environment.
        ...{
          INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: "10",
          INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: "10",
        },
        TELEMETRY_SUBJECT_KEY_SECRET: "synthetic-dsn-fixture-key",
        REPORTING_DOMAIN: "reports.invalid",
        DEFAULT_TENANT_ID: "tenant-shape",
      },
    );
    return { queued, events, archive, reserve, rejected, cancelled, pulled };
  } finally {
    log.mockRestore();
  }
}

describe("delivery status notifications at the ingest email edge", () => {
  it.each([
    ["directly", dsnContentType, false, true],
    ["as a dual-delivery copy", copiedDsnContentType, true, true],
    ["without a returned original", dsnContentType, false, false],
  ] as const)(
    "discards a journal bounce arriving %s before it can become evidence",
    async (_, contentType, copied, hasReturnedOriginal) => {
      const result = await deliveryCopy(contentType, copied, hasReturnedOriginal);

      expect(result.queued).toEqual([]);
      expect(result.archive).not.toHaveBeenCalled();
      expect(result.reserve).not.toHaveBeenCalled();
      expect(result.rejected).not.toHaveBeenCalled();
      expect(result.cancelled).toHaveBeenCalledOnce();
      expect(result.pulled).not.toHaveBeenCalled();
      expect(
        result.events.filter((event) => event.event === "inbound-extraction-rejection"),
      ).toEqual([
        { event: "inbound-extraction-rejection", reason: "inbound-delivery-status-notification" },
      ]);
    },
  );

  it.each([
    ["a genuine journal shape", journalContentType],
    [
      "a quoted parameter containing DSN text",
      'multipart/report; report-type=other; boundary="delivery"; name="x; report-type=delivery-status;"',
    ],
  ])(
    "keeps embedded journal evidence for %s without an authentication header",
    async (_, contentType) => {
      const raw = new TextEncoder().encode(
        [
          `Content-Type: ${contentType}`,
          "From: journal-agent@relay.invalid",
          "To: journal@reports.invalid",
          "",
          "--delivery",
          "Content-Type: text/plain",
          "",
          "Synthetic journal envelope.",
          "--delivery",
          "Content-Type: message/rfc822",
          "",
          "From: sender@enforcing.invalid",
          "To: recipient@tenant.invalid",
          "",
          "Synthetic original body.",
          "--delivery--",
          "",
        ].join("\r\n"),
      );
      const result = await runCopy({
        raw,
        contentType,
        from: "journal-agent@relay.invalid",
        providerPath: "microsoft-365",
      });
      expect(result.queued).toEqual([
        expect.objectContaining({
          kind: "inbound-copy",
          classification: "journal-wrapper",
          correspondent: expect.objectContaining({ senderDomain: "enforcing.invalid" }),
          headers: expect.objectContaining({ authenticationResults: [] }),
        }),
      ]);
      expect(result.reserve).toHaveBeenCalledOnce();
      expect(result.events).not.toContainEqual({
        event: "inbound-extraction-rejection",
        reason: "inbound-delivery-status-notification",
      });
    },
  );
});
