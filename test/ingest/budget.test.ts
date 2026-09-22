import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { RECEIPT_INGEST_BUDGET_LIMITS, ReceiptIngestBudget } from "../../src/ingest/budget";
import { decodeMessage, extractZip, parseMimeMessage } from "../../src/ingest/decode";
import { parseAggregateReport } from "../../src/ingest/parse/aggregate";
import { parseFailureReport } from "../../src/ingest/parse/failure";

const PLAIN_MESSAGE = "From: sender@example.invalid\r\n\r\nbody";

const FAILURE_MESSAGE = [
  'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
  "",
  "--arf",
  "Content-Type: text/plain",
  "",
  "diagnostic",
  "--arf",
  "Content-Type: message/feedback-report",
  "",
  "Feedback-Type: auth-failure",
  "User-Agent: synthetic/1",
  "Version: 1",
  "Auth-Failure: dmarc",
  "Identity-Alignment: none",
  "--arf",
  "Content-Type: text/rfc822-headers",
  "",
  "From: sender@example.invalid",
  "--arf--",
  "",
].join("\r\n");

describe("receipt ingest cardinality budget", () => {
  it.each(Object.entries(RECEIPT_INGEST_BUDGET_LIMITS))(
    "accepts %s at N and rejects N+1 without advancing the counter",
    (dimension, maximum) => {
      const budget = new ReceiptIngestBudget();
      budget.charge(dimension as keyof typeof RECEIPT_INGEST_BUDGET_LIMITS, maximum);
      expect(budget.used(dimension as keyof typeof RECEIPT_INGEST_BUDGET_LIMITS)).toBe(maximum);

      expect(() => budget.charge(dimension as keyof typeof RECEIPT_INGEST_BUDGET_LIMITS)).toThrow(
        expect.objectContaining({
          kind: "malformed-input",
          code: "cardinality-budget-exceeded",
          dimension,
          maximum,
          attempted: maximum + 1,
        }),
      );
      expect(budget.used(dimension as keyof typeof RECEIPT_INGEST_BUDGET_LIMITS)).toBe(maximum);
    },
  );

  it("wires the MIME header guard at N and reports N+1 through the decode boundary", async () => {
    const atLimit = new ReceiptIngestBudget();
    atLimit.charge("mimeHeaders", RECEIPT_INGEST_BUDGET_LIMITS.mimeHeaders - 1);
    await expect(parseMimeMessage(PLAIN_MESSAGE, { ingestBudget: atLimit })).resolves.toMatchObject(
      {
        ok: true,
        decodeError: null,
      },
    );

    const overLimit = new ReceiptIngestBudget();
    overLimit.charge("mimeHeaders", RECEIPT_INGEST_BUDGET_LIMITS.mimeHeaders);
    await expect(decodeMessage(PLAIN_MESSAGE, { ingestBudget: overLimit })).resolves.toMatchObject({
      mime: { ok: false },
      reports: [
        {
          error: {
            code: "cardinality-budget-exceeded",
            dimension: "mimeHeaders",
            maximum: RECEIPT_INGEST_BUDGET_LIMITS.mimeHeaders,
            attempted: RECEIPT_INGEST_BUDGET_LIMITS.mimeHeaders + 1,
          },
        },
      ],
    });
  });

  it("shares MIME accounting through nested containers", async () => {
    const nested = [
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/mixed; boundary="inner"',
      "",
      "--inner",
      "Content-Type: application/xml",
      "",
      "<feedback/>",
      "--inner--",
      "--outer--",
      "",
    ].join("\r\n");
    const budget = new ReceiptIngestBudget();

    await expect(parseMimeMessage(nested, { ingestBudget: budget })).resolves.toMatchObject({
      ok: true,
    });
    expect(budget.used("mimeParts")).toBe(3);
    expect(budget.used("mimeHeaders")).toBe(3);
  });

  it("does not let direct failure parsing reset or bypass the receipt budget", async () => {
    const budget = new ReceiptIngestBudget();
    budget.charge("mimeParts", RECEIPT_INGEST_BUDGET_LIMITS.mimeParts);

    await expect(parseFailureReport(FAILURE_MESSAGE, budget)).rejects.toMatchObject({
      kind: "malformed-input",
      code: "cardinality-budget-exceeded",
      dimension: "mimeParts",
      maximum: RECEIPT_INGEST_BUDGET_LIMITS.mimeParts,
      attempted: RECEIPT_INGEST_BUDGET_LIMITS.mimeParts + 1,
    });
  });

  it("rejects cumulative ZIP entry N+1 from the central directory before inflating entries", async () => {
    const atLimitArchive = zipSync(
      Object.fromEntries(
        Array.from({ length: RECEIPT_INGEST_BUDGET_LIMITS.archiveEntries }, (_, index) => [
          `${String(index)}.xml`,
          new TextEncoder().encode("<feedback/>"),
        ]),
      ),
    );
    const atLimitBudget = new ReceiptIngestBudget();
    await expect(extractZip(atLimitArchive, {}, atLimitBudget)).resolves.toHaveLength(
      RECEIPT_INGEST_BUDGET_LIMITS.archiveEntries,
    );

    const archive = zipSync({
      ...Object.fromEntries(
        Array.from({ length: RECEIPT_INGEST_BUDGET_LIMITS.archiveEntries }, (_, index) => [
          `${String(index)}.xml`,
          new TextEncoder().encode("<feedback/>"),
        ]),
      ),
      "rejected.xml": new TextEncoder().encode("<feedback/>"),
    });
    const budget = new ReceiptIngestBudget();

    await expect(extractZip(archive, {}, budget)).rejects.toMatchObject({
      code: "cardinality-budget-exceeded",
      dimension: "archiveEntries",
      maximum: RECEIPT_INGEST_BUDGET_LIMITS.archiveEntries,
      attempted: RECEIPT_INGEST_BUDGET_LIMITS.archiveEntries + 1,
    });
  });

  it("charges aggregate records before creating them", () => {
    const budget = new ReceiptIngestBudget();
    budget.charge("aggregateRecords", RECEIPT_INGEST_BUDGET_LIMITS.aggregateRecords - 1);

    expect(() => parseAggregateReport("<feedback><record/><record/></feedback>", budget)).toThrow(
      expect.objectContaining({
        code: "cardinality-budget-exceeded",
        dimension: "aggregateRecords",
        attempted: RECEIPT_INGEST_BUDGET_LIMITS.aggregateRecords + 1,
      }),
    );
    expect(budget.used("aggregateRecords")).toBe(RECEIPT_INGEST_BUDGET_LIMITS.aggregateRecords);
  });

  it("charges authentication children before creating them", () => {
    const aggregate = `<feedback><record><auth_results><dkim><domain>a.invalid</domain><selector>s</selector><result>pass</result></dkim></auth_results></record></feedback>`;
    const atLimit = new ReceiptIngestBudget();
    atLimit.charge("parsedChildren", RECEIPT_INGEST_BUDGET_LIMITS.parsedChildren - 1);
    expect(() => parseAggregateReport(aggregate, atLimit)).not.toThrow();
    expect(atLimit.used("parsedChildren")).toBe(RECEIPT_INGEST_BUDGET_LIMITS.parsedChildren);

    const budget = new ReceiptIngestBudget();
    budget.charge("parsedChildren", RECEIPT_INGEST_BUDGET_LIMITS.parsedChildren);

    expect(() => parseAggregateReport(aggregate, budget)).toThrow(
      expect.objectContaining({
        code: "cardinality-budget-exceeded",
        dimension: "parsedChildren",
        attempted: RECEIPT_INGEST_BUDGET_LIMITS.parsedChildren + 1,
      }),
    );
  });
});
