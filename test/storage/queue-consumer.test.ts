import { expect, it, vi } from "vitest";

import {
  isIngestMessage,
  PermanentQueueFailure,
  processDeadLetterBatch,
  processQueueBatch,
} from "../../src/storage/queue-consumer";

it("dead-letters a permanent failure without blocking a successful sibling", async () => {
  const first = queueMessage(messageBody("first"));
  const second = queueMessage(messageBody("second"));
  const deadLetter = { send: vi.fn(() => Promise.resolve()) };

  await processQueueBatch(
    { messages: [first, second] },
    {
      process(message): Promise<void> {
        if (message.r2Key.includes("first")) {
          return Promise.reject(new PermanentQueueFailure("malformed", "payload is malformed"));
        }
        return Promise.resolve();
      },
    },
    deadLetter,
  );

  expect(deadLetter.send).toHaveBeenCalledOnce();
  expect(first.ack).toHaveBeenCalledOnce();
  expect(second.ack).toHaveBeenCalledOnce();
  expect(first.retry).not.toHaveBeenCalled();
  expect(second.retry).not.toHaveBeenCalled();
});

it("redacts failure-sensitive envelope metadata and raw detail before sending to DLQ", async () => {
  const failureMessage = queueMessage({
    ...messageBody("failure-dlq"),
    r2Key: "raw/dmarc-failure/2026-08-18/01K2FAIL000000000000000000.eml",
    reportTypeHint: "dmarc-failure",
    envelopeFrom: "private-user@sender.example.invalid",
    envelopeTo: "private-token@reports.example.invalid",
    messageId: "<private-id@sender.example.invalid>",
  });
  const sent: unknown[] = [];

  await processQueueBatch(
    { messages: [failureMessage] },
    {
      process: () =>
        Promise.reject(
          new PermanentQueueFailure(
            "failure-parse-failed",
            "sensitive raw body snippet: private-subject-text",
            true,
          ),
        ),
    },
    {
      send: async (envelope) => {
        sent.push(envelope);
      },
    },
  );

  expect(sent).toEqual([
    {
      body: expect.objectContaining({
        envelopeFrom: "sender.example.invalid",
        envelopeTo: "reports.example.invalid",
        messageId: null,
      }),
      attempts: 1,
      failure: {
        code: "failure-parse-failed",
        detail: "failure-parse-failed",
      },
    },
  ]);
  expect(JSON.stringify(sent)).not.toContain("private-user");
  expect(JSON.stringify(sent)).not.toContain("private-token");
  expect(JSON.stringify(sent)).not.toContain("private-id");
  expect(JSON.stringify(sent)).not.toContain("private-subject-text");
});

it("retries only the transiently failing message with explicit backoff", async () => {
  const message = queueMessage(messageBody("transient"));

  await processQueueBatch(
    { messages: [message] },
    { process: async () => Promise.reject(new Error("database unavailable")) },
    { send: () => Promise.resolve() },
    { retryDelaySeconds: 30 },
  );

  expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  expect(message.ack).not.toHaveBeenCalled();
});

it("records and acknowledges every message delivered to the dead-letter consumer", async () => {
  const wrapped = {
    body: messageBody("permanent"),
    attempts: 1,
    failure: { code: "malformed", detail: "payload is malformed" },
  };
  const message = queueMessage(wrapped);
  const record = vi.fn(() => Promise.resolve());

  await processDeadLetterBatch({ messages: [message] }, { record }, { maxRetries: 5 });

  expect(record).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledWith(wrapped);
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
});

it("normalizes a native retry-exhausted message into a dead-letter record", async () => {
  const body = messageBody("retry-exhausted");
  const message = queueMessage(body);
  const record = vi.fn(() => Promise.resolve());

  await processDeadLetterBatch({ messages: [message] }, { record }, { maxRetries: 5 });

  expect(record).toHaveBeenCalledWith({
    body,
    attempts: 5,
    failure: {
      code: "retry-exhausted",
      detail: "message exhausted the configured 5 retries",
    },
  });
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
});

it("signals only after the configured retries are exhausted", async () => {
  const wrapped = {
    body: messageBody("terminal-recording-failure"),
    attempts: 1,
    failure: { code: "malformed", detail: "payload is malformed" },
  };
  const retryFive = { ...queueMessage(wrapped), attempts: 5 };
  const terminal = { ...queueMessage(wrapped), attempts: 6 };
  const recordingFailure = new Error("D1 unavailable");
  const onTerminalFailure = vi.fn();

  await processDeadLetterBatch(
    { messages: [retryFive] },
    { record: () => Promise.reject(recordingFailure) },
    { maxRetries: 5, onTerminalFailure },
  );
  expect(onTerminalFailure).not.toHaveBeenCalled();
  expect(retryFive.retry).toHaveBeenCalledWith({ delaySeconds: 30 });

  await processDeadLetterBatch(
    { messages: [terminal] },
    { record: () => Promise.reject(recordingFailure) },
    { maxRetries: 5, onTerminalFailure },
  );

  expect(onTerminalFailure).toHaveBeenCalledWith(wrapped, recordingFailure, 6);
  expect(terminal.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  expect(terminal.ack).not.toHaveBeenCalled();
});

it("requires rawSize to be a safe nonnegative integer", () => {
  expect(isIngestMessage({ ...messageBody("zero"), rawSize: 0 })).toBe(true);
  expect(isIngestMessage({ ...messageBody("negative"), rawSize: -1 })).toBe(false);
  expect(isIngestMessage({ ...messageBody("fraction"), rawSize: 1.5 })).toBe(false);
  expect(
    isIngestMessage({
      ...messageBody("unsafe"),
      rawSize: Number.MAX_SAFE_INTEGER + 1,
    }),
  ).toBe(false);
});

it("requires a complete bounded authority stamp and its exact recipient lookup", () => {
  const recipientIdentity = {
    kind: "per-zone-domain" as const,
    reportToken: null,
    recipientDomain: "recipient.example.invalid",
  };
  const admissionAuthority = {
    tenantId: "tenant-a",
    recipientId: "per-zone-domain:recipient.example.invalid",
    revision: `ingest-address-v1:${"a".repeat(64)}`,
  };
  expect(
    isIngestMessage({ ...messageBody("authority"), recipientIdentity, admissionAuthority }),
  ).toBe(true);
  expect(isIngestMessage({ ...messageBody("missing-lookup"), admissionAuthority })).toBe(false);
  expect(
    isIngestMessage({
      ...messageBody("malformed-revision"),
      recipientIdentity,
      admissionAuthority: { ...admissionAuthority, revision: "revision-1" },
    }),
  ).toBe(false);
});

function queueMessage(body: unknown) {
  return {
    body,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function messageBody(suffix: string) {
  return {
    tenantId: "default",
    r2Key: `raw/unknown/2026-08-18/${suffix}.eml`,
    reportTypeHint: "unknown" as const,
    envelopeFrom: "sender@example.invalid",
    envelopeTo: "recipient@example.invalid",
    messageId: null,
    receivedAt: "2026-08-18T01:00:00.000Z",
    rawSize: 3,
    sha256: "a".repeat(64),
  };
}
