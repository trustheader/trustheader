import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import {
  boundCertificateField,
  createLineReader,
  createProbeServer,
  performSmtpDialogue,
  validateContainerInput,
} from "../../container/smtp-probe/server.mjs";

test("certificate metadata is bounded to the consumer contract", () => {
  assert.equal(boundCertificateField("x".repeat(2049), 2048).length, 2048);
  assert.equal(boundCertificateField("a".repeat(513), 512).length, 512);
});

test("the container accepts only a pinned address and the frozen port", () => {
  const valid = input();
  assert.deepEqual(validateContainerInput(valid), valid);
  assert.throws(
    () => validateContainerInput({ ...valid, pinnedAddress: "mx.example.invalid" }),
    /invalid/,
  );
  assert.throws(
    () =>
      validateContainerInput({
        ...valid,
        request: { ...valid.request, target: { ...valid.request.target, port: 587 } },
      }),
    /invalid/,
  );
  assert.throws(() => validateContainerInput({ ...valid, extra: true }), /invalid/);
  assert.throws(
    () =>
      validateContainerInput({
        ...valid,
        request: {
          ...valid.request,
          tlsaRecords: [{ ...valid.request.tlsaRecords[0], associationData: "abc" }],
        },
      }),
    /invalid/,
  );
});

test("the dialogue sends no SMTP commands beyond EHLO and STARTTLS", async () => {
  const writes = [];
  const replies = [
    { code: 220, lines: ["ready"] },
    { code: 250, lines: ["mx.example", "STARTTLS"] },
    { code: 220, lines: ["go ahead"] },
  ];
  const channel = {
    readReply: () => Promise.resolve(replies.shift()),
    write: (value) => {
      writes.push(value);
    },
    startTls: () =>
      Promise.resolve({
        certificates: [{ raw: Buffer.from("leaf"), spki: Buffer.from("leaf-spki") }],
        hostnameMatched: false,
      }),
  };
  const result = await performSmtpDialogue(input(), channel);
  assert.deepEqual(writes, ["EHLO probe.example.invalid\r\n", "STARTTLS\r\n"]);
  assert.equal(result.tlsa.status, "not-matched");
});

test("an oversized SMTP reply stops further socket reads", async () => {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => {
    socket.destroyed = true;
  };
  const reader = createLineReader(socket);
  const pending = reader.nextLine();

  socket.emit("data", Buffer.alloc(4097, "a"));

  await assert.rejects(pending, /too large/);
  assert.equal(socket.listenerCount("data"), 0);
  assert.equal(socket.destroyed, true);
});

test("excess complete SMTP lines cannot accumulate in memory", async () => {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => {
    socket.destroyed = true;
  };
  const reader = createLineReader(socket);

  socket.emit("data", Buffer.from("250-more\r\n".repeat(66)));

  await assert.rejects(reader.nextLine(), /too large/);
  assert.equal(socket.listenerCount("data"), 0);
  assert.equal(socket.destroyed, true);
});

test("STARTTLS detachment rejects buffered plaintext after the accepted reply", async () => {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => {
    socket.destroyed = true;
  };
  const reader = createLineReader(socket);
  const pending = reader.nextLine();

  socket.emit("data", Buffer.from("220 ready\r\nunexpected plaintext"));

  assert.equal(await pending, "220 ready");
  assert.throws(() => reader.detach(), /unexpected plaintext/u);
  assert.equal(socket.destroyed, true);
});

test("the server exposes GET /healthz and rejects unknown routes with 404", async () => {
  const server = createProbeServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const missing = await fetch(`http://127.0.0.1:${port}/unknown`);
    assert.equal(missing.status, 404);
    await missing.body?.cancel();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

function input() {
  return {
    pinnedAddress: "8.8.8.8",
    maximumSeconds: 30,
    request: {
      version: "smtp-probe.v1",
      requestId: "00000000-0000-4000-8000-000000000001",
      target: { policyDomain: "example.invalid", mxHost: "mx.example.invalid", port: 25 },
      clientHelloName: "probe.example.invalid",
      tlsaRecords: [{ usage: 3, selector: 1, matchingType: 1, associationData: "ab".repeat(32) }],
    },
  };
}
