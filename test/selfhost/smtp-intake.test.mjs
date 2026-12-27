import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSmtpListener } from "../../deploy/compose/intake/smtp.mjs";
import {
  buildAdversarialEmail,
  buildDmarcAggregateEmail,
  generateSelfSignedCert,
  startLocalIntakeServer,
  TEST_INTAKE_TOKEN,
  TEST_REPORT_ADDRESS,
  TEST_REPORTING_DOMAIN,
} from "./intake-pipeline-fixture.mjs";

/** Minimal test SMTP client over TCP / STARTTLS for deterministic wire-level assertions. */
async function connectSmtpClient(port) {
  let socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => resolve(s));
    s.once("error", reject);
  });

  let buffer = "";
  let waiter = null;
  let closed = false;

  const attach = (target) => {
    target.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (waiter) {
        const w = waiter;
        waiter = null;
        w();
      }
    });
    target.on("close", () => {
      closed = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w();
      }
    });
    target.on("error", () => {
      closed = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w();
      }
    });
  };

  attach(socket);

  const readReply = async () => {
    const lines = [];
    for (;;) {
      let crlf = buffer.indexOf("\r\n");
      while (crlf < 0) {
        if (closed) {
          return lines.join("\r\n");
        }
        await new Promise((resolve) => {
          waiter = resolve;
        });
        crlf = buffer.indexOf("\r\n");
      }
      const line = buffer.slice(0, crlf);
      buffer = buffer.slice(crlf + 2);
      lines.push(line);
      if (/^\d{3} /u.test(line)) {
        return lines.join("\r\n");
      }
    }
  };

  const sendRaw = async (data) => {
    await new Promise((resolve, reject) => {
      socket.write(data, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  };

  const command = async (line) => {
    await sendRaw(`${line}\r\n`);
    return readReply();
  };

  const startTls = async (ca) => {
    const reply = await command("STARTTLS");
    expect(reply).toMatch(/^220 /u);
    const plain = socket;
    plain.removeAllListeners("data");
    plain.removeAllListeners("close");
    plain.removeAllListeners("error");
    socket = await new Promise((resolve, reject) => {
      const tlsSocket = tls.connect(
        { socket: plain, host: "127.0.0.1", ca, rejectUnauthorized: true },
        () => resolve(tlsSocket),
      );
      tlsSocket.once("error", reject);
    });
    attach(socket);
  };

  const greeting = await readReply();

  return {
    greeting,
    command,
    sendRaw,
    readReply,
    startTls,
    setNoDelay(enabled) {
      socket.setNoDelay(enabled);
    },
    close() {
      socket.destroy();
    },
  };
}

function dotStuff(buffer) {
  return Buffer.from(buffer.toString("latin1").replace(/(^|\r\n)\./gu, "$1.."), "latin1");
}

describe("self-hosted SMTP intake listener", () => {
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn();
    }
  });

  function makeTempDir() {
    const dir = mkdtempSync(path.join(tmpdir(), "trustheader-smtp-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it("accepts a valid DMARC report, unstuffs dots, and defends against bare-LF smuggling", async () => {
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    const client = await connectSmtpClient(bound.port);
    cleanups.push(() => client.close());

    expect(client.greeting).toMatch(/^220 reports\.example\.net ESMTP/u);
    const ehlo = await client.command("EHLO sender.example.org");
    expect(ehlo).toContain("250-SIZE ");
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);

    const rawReport = buildDmarcAggregateEmail({
      reportId: "smtp-valid-1",
      extraHeaders: ["X-Dot-Test: value"],
    });
    // Include a dot-stuffed line and a bare-LF ".\n" sequence that must NOT terminate DATA.
    const wireBody = Buffer.concat([
      dotStuff(rawReport),
      Buffer.from("..leading-dot\r\nsmuggle-attempt\n.\nstill-body\r\n.\r\n", "latin1"),
    ]);
    await client.sendRaw(wireBody);
    const dataReply = await client.readReply();
    expect(dataReply).toMatch(/^250 /u);

    // Null reverse-path (MAIL FROM:<>) also succeeds on the same connection.
    expect(await client.command("MAIL FROM:<>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        dotStuff(buildDmarcAggregateEmail({ reportId: "smtp-null-sender" })),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(/^250 /u);
    expect(await client.command("QUIT")).toMatch(/^221 /u);

    expect(intake.queued).toHaveLength(2);
    expect(intake.decoded[0]?.result.reports[0]?.reportType).toBe("dmarc-aggregate");
    expect(intake.decoded[0]?.result.reports[0]?.error).toBeNull();
    const archivedText = intake.decoded[0]?.rawBytes.toString("latin1") ?? "";
    expect(archivedText).toContain("\r\n.leading-dot\r\n");
    expect(archivedText).toContain("smuggle-attempt\n.\nstill-body\r\n");
    expect(intake.queued[1]?.envelopeFrom).toBe("");
  });

  it("enforces STARTTLS when required and rejects pipelined plaintext after STARTTLS", async () => {
    const dir = makeTempDir();
    const cert = generateSelfSignedCert(dir);
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      tls: { cert: cert.cert, key: cert.key },
      requireTls: true,
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    // Client 1: MAIL FROM before STARTTLS is rejected with 530; succeeds after STARTTLS.
    const client = await connectSmtpClient(bound.port);
    cleanups.push(() => client.close());
    const ehlo = await client.command("EHLO sender.example.org");
    expect(ehlo).toContain("250-STARTTLS");
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^530 /u);

    await client.startTls(cert.cert);
    const tlsEhlo = await client.command("EHLO sender.example.org");
    expect(tlsEhlo).not.toContain("STARTTLS");
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        dotStuff(buildDmarcAggregateEmail({ reportId: "smtp-starttls-1" })),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(/^250 /u);
    expect(intake.queued).toHaveLength(1);

    // Client 2: pipelining plaintext commands after STARTTLS is rejected immediately.
    const attacker = await connectSmtpClient(bound.port);
    cleanups.push(() => attacker.close());
    await attacker.sendRaw("STARTTLS\r\nMAIL FROM:<injected@example.org>\r\n");
    expect(await attacker.readReply()).toMatch(/^500 /u);
  });

  it("AC2: enforces SMTP size, line, recipient, rate, and existing hostile-input decoder limits", async () => {
    const maxBytes = 8 * 1024;
    const intake = await startLocalIntakeServer({
      maxRawReportBytes: maxBytes,
      maxDecompressedBytes: 64 * 1024,
    });
    cleanups.push(() => intake.close());

    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      maxBytes,
      maxRecipients: 2,
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    const client = await connectSmtpClient(bound.port);
    cleanups.push(() => client.close());

    // 1. Declared SIZE above ceiling -> 552 before DATA.
    expect(
      await client.command(`MAIL FROM:<dmarc@reporter.example.org> SIZE=${String(maxBytes + 1)}`),
    ).toMatch(/^552 /u);

    // 2. Streaming DATA above ceiling -> 552 without delivering to /intake.
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        Buffer.from("From: a@example.org\r\n\r\n", "latin1"),
        Buffer.from("A".repeat(maxBytes + 100) + "\r\n.\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(/^552 /u);
    expect(intake.queued).toHaveLength(0);

    // 3. Recipient count ceiling -> 452 on 3rd recipient.
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<dmarc@example.com>`)).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<reports@example.org>`)).toMatch(/^452 /u);
    expect(await client.command("RSET")).toMatch(/^250 /u);

    // 4. Out-of-scope recipient -> rejected by ingest handler (422 -> SMTP 550).
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command("RCPT TO:<nobody@unrelated.example.org>")).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        dotStuff(
          buildDmarcAggregateEmail({
            reportId: "smtp-out-of-scope",
            to: "nobody@unrelated.example.org",
          }),
        ),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(
      /^550 5\.7\.1 recipient is outside the reporting domain/u,
    );

    // 5. Adversarial payloads (zip bomb, oversized decompressed stream, nested containers,
    //    DOCTYPE/ENTITY) pass through the exact existing hostile-input decoder hardening.
    for (const fixtureId of [
      "zip-bomb",
      "oversized-decompressed-payload",
      "deeply-nested-containers",
      "billion-laughs",
    ]) {
      expect(await client.command("MAIL FROM:<hostile@reporter.example.org>")).toMatch(/^250 /u);
      expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
      expect(await client.command("DATA")).toMatch(/^354 /u);
      await client.sendRaw(
        Buffer.concat([dotStuff(buildAdversarialEmail(fixtureId)), Buffer.from(".\r\n", "latin1")]),
      );
      expect(await client.readReply()).toMatch(/^250 /u);
    }

    const errorCodes = intake.decoded.map((entry) => entry.result.reports[0]?.error?.code ?? null);
    expect(errorCodes).toEqual([
      "zip-entry-size-exceeded",
      "decompressed-size-exceeded",
      "container-depth-exceeded",
      "doctype-or-entity",
    ]);

    // 6. Rate limiter exhaustion -> rejected by ingest handler (422 -> SMTP 550).
    intake.setRateLimitAllow(() => false);
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        dotStuff(buildDmarcAggregateEmail({ reportId: "smtp-rate-limited" })),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(/^550 5\.7\.1 recipient admission budget exceeded/u);

    // 7. Transient 503 from intake -> temporary SMTP 451.
    intake.setRateLimitAllow(() => true);
    intake.setFailNextRequests(1);
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        dotStuff(buildDmarcAggregateEmail({ reportId: "smtp-transient-503" })),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(/^451 4\.3\.0 /u);

    // 8. Oversized SMTP command line -> 500 and disconnects cleanly.
    const longLineClient = await connectSmtpClient(bound.port);
    cleanups.push(() => longLineClient.close());
    await longLineClient.sendRaw(`EHLO ${"a".repeat(2500)}\r\n`);
    expect(await longLineClient.readReply()).toMatch(/^500 5\.5\.2 /u);
  });

  it("enforces a handshake deadline on stalled STARTTLS and releases the connection slot", async () => {
    const dir = makeTempDir();
    const cert = generateSelfSignedCert(dir);
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      maxConnections: 1,
      socketTimeoutMs: 150,
      tls: { cert: cert.cert, key: cert.key },
      requireTls: true,
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    // Client 1 requests STARTTLS and stalls without sending any TLS handshake bytes.
    const stalled = await new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port: bound.port }, () => resolve(s));
      s.once("error", reject);
    });
    cleanups.push(() => stalled.destroy());
    stalled.on("error", () => {});

    let stalledBuf = "";
    const readStalledLine = () =>
      new Promise((resolve, reject) => {
        const check = () => {
          const idx = stalledBuf.indexOf("\r\n");
          if (idx >= 0) {
            const line = stalledBuf.slice(0, idx);
            stalledBuf = stalledBuf.slice(idx + 2);
            stalled.off("data", onData);
            stalled.off("close", onClose);
            resolve(line);
          }
        };
        const onData = (chunk) => {
          stalledBuf += chunk.toString("latin1");
          check();
        };
        const onClose = () => {
          stalled.off("data", onData);
          reject(new Error("stalled socket closed before reply"));
        };
        stalled.on("data", onData);
        stalled.once("close", onClose);
        check();
      });

    const closedPromise = new Promise((resolve) => {
      stalled.once("close", () => resolve("closed"));
    });

    expect(await readStalledLine()).toMatch(/^220 /u);
    stalled.write("STARTTLS\r\n");
    expect(await readStalledLine()).toMatch(/^220 2\.0\.0 Ready to start TLS/u);

    // While client 1 holds the single connection slot, a concurrent connection is rejected with 421.
    const rejectedClient = await connectSmtpClient(bound.port);
    cleanups.push(() => rejectedClient.close());
    expect(rejectedClient.greeting).toMatch(/^421 4\.7\.0 Too many connections/u);

    // Server must destroy the stalled STARTTLS socket shortly after socketTimeoutMs.
    const closeOutcome = await Promise.race([
      closedPromise,
      new Promise((resolve) => setTimeout(() => resolve("still-open"), 1000)),
    ]);
    expect(closeOutcome).toBe("closed");

    // Once the stalled socket is destroyed, the connection slot is free and the next client succeeds.
    const nextClient = await connectSmtpClient(bound.port);
    cleanups.push(() => nextClient.close());
    expect(nextClient.greeting).toMatch(/^220 /u);
    await nextClient.startTls(cert.cert);
    expect(await nextClient.command("EHLO sender.example.org")).toMatch(/^250/u);
    expect(await nextClient.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await nextClient.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await nextClient.command("DATA")).toMatch(/^354 /u);
    await nextClient.sendRaw(
      Buffer.concat([
        dotStuff(buildDmarcAggregateEmail({ reportId: "smtp-after-stalled-starttls" })),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await nextClient.readReply()).toMatch(/^250 /u);
    expect(intake.queued).toHaveLength(1);
  });

  it("destroys half-open idle sockets after timeout and releases the connection slot promptly", async () => {
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      maxConnections: 1,
      socketTimeoutMs: 100,
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    // Client 1 stays half-open (keeps its TCP write side open after server sends 421 + FIN).
    const halfOpen = await new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port: bound.port, allowHalfOpen: true }, () =>
        resolve(s),
      );
      s.once("error", reject);
    });
    cleanups.push(() => halfOpen.destroy());
    halfOpen.on("error", () => {});

    let received = "";
    const halfOpenEnded = new Promise((resolve) => {
      halfOpen.once("end", () => resolve(true));
    });
    const halfOpenClosed = new Promise((resolve) => {
      halfOpen.once("close", () => resolve("closed"));
    });
    halfOpen.on("data", (chunk) => {
      received += chunk.toString("latin1");
    });

    await Promise.race([
      halfOpenEnded,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("half-open client never received server FIN")), 1000),
      ),
    ]);
    expect(received).toContain("220 ");
    expect(received).toContain("421 4.4.2 Connection timeout");
    expect(halfOpen.writableEnded).toBe(false);

    // Shortly after the bounded close-grace deadline, the slot must be released so a second
    // client connects with 220 (instead of 421 Too many connections) and delivers a report.
    const deadline = Date.now() + 1000;
    let secondClient = null;
    let lastGreeting = "";
    while (Date.now() < deadline) {
      const candidate = await connectSmtpClient(bound.port);
      lastGreeting = candidate.greeting;
      if (/^220 /u.test(candidate.greeting)) {
        secondClient = candidate;
        break;
      }
      candidate.close();
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    expect(lastGreeting).toMatch(/^220 /u);
    expect(secondClient).not.toBeNull();
    cleanups.push(() => secondClient.close());

    // Probing the first half-open client confirms the server destroyed its socket rather than
    // only removing it from activeSockets.
    halfOpen.write("NOOP\r\n");
    const firstCloseOutcome = await Promise.race([
      halfOpenClosed,
      new Promise((resolve) => setTimeout(() => resolve("still-open"), 500)),
    ]);
    expect(firstCloseOutcome).toBe("closed");

    expect(await secondClient.command("EHLO sender.example.org")).toMatch(/^250/u);
    expect(await secondClient.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await secondClient.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await secondClient.command("DATA")).toMatch(/^354 /u);
    await secondClient.sendRaw(
      Buffer.concat([
        dotStuff(buildDmarcAggregateEmail({ reportId: "smtp-after-half-open-timeout" })),
        Buffer.from(".\r\n", "latin1"),
      ]),
    );
    expect(await secondClient.readReply()).toMatch(/^250 /u);
    expect(intake.queued).toHaveLength(1);
  });

  it("accumulates large CRLF-dense SMTP DATA with bounded heap overhead and exact reconstruction", async () => {
    const delivered = [];
    const maxBytes = 1024 * 1024 + 1024;
    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: "http://127.0.0.1:8789",
      intakeToken: TEST_INTAKE_TOKEN,
      maxBytes,
      fetchImpl: async (_url, init) => {
        delivered.push(Buffer.from(init.body));
        return new Response(null, { status: 202 });
      },
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    const client = await connectSmtpClient(bound.port);
    cleanups.push(() => client.close());

    // Pre-allocate all client buffers before sampling baseline heap so heap delta measures
    // server-side DATA accumulation overhead.
    const header = Buffer.from(
      "From: dmarc@reporter.example.org\r\nSubject: crlf-density-test\r\n\r\n",
      "latin1",
    );
    const crlfChunk = Buffer.from("\r\n".repeat(32_768), "latin1"); // 64 KiB = 32,768 empty lines
    const chunkCount = 16; // 1 MiB = 524,288 empty CRLF lines
    const trailerWire = Buffer.from("..leading-dot\r\nfinal-line\r\n", "latin1");
    const trailerExpected = Buffer.from(".leading-dot\r\nfinal-line\r\n", "latin1");

    expect(await client.command("EHLO sender.example.org")).toMatch(/^250/u);
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);

    const baselineHeap = process.memoryUsage().heapUsed;
    let peakHeapDelta = 0;
    const recordHeap = () => {
      const delta = process.memoryUsage().heapUsed - baselineHeap;
      if (delta > peakHeapDelta) peakHeapDelta = delta;
    };

    await client.sendRaw(header);
    for (let i = 0; i < chunkCount; i += 1) {
      await client.sendRaw(crlfChunk);
      await new Promise((resolve) => setImmediate(resolve));
      recordHeap();
    }
    await client.sendRaw(trailerWire);
    // Allow server to finish draining loopback buffers while DATA is still held live.
    await new Promise((resolve) => setTimeout(resolve, 150));
    recordHeap();

    // Per-line Buffer/array-entry retention allocates ~50-70 MiB of V8 heap for 1 MiB of CRLF;
    // bounded 64 KiB blocks keep V8 heap delta tiny.
    expect(peakHeapDelta).toBeLessThan(16 * 1024 * 1024);

    await client.sendRaw(Buffer.from(".\r\n", "latin1"));
    expect(await client.readReply()).toMatch(/^250 /u);

    expect(delivered).toHaveLength(1);
    const reconstructed = delivered[0];
    const crlfBytes = crlfChunk.byteLength * chunkCount;
    expect(reconstructed.byteLength).toBe(
      header.byteLength + crlfBytes + trailerExpected.byteLength,
    );
    expect(reconstructed.subarray(0, header.byteLength).equals(header)).toBe(true);
    for (let i = 0; i < chunkCount; i += 1) {
      const start = header.byteLength + i * crlfChunk.byteLength;
      expect(reconstructed.subarray(start, start + crlfChunk.byteLength).equals(crlfChunk)).toBe(
        true,
      );
    }
    expect(reconstructed.subarray(header.byteLength + crlfBytes).equals(trailerExpected)).toBe(
      true,
    );

    // Block-boundary edge cases: CRLF straddling 64 KiB boundary + dot-stuffed line + >64 KiB line.
    const boundaryLine = Buffer.from("x".repeat(65_535), "latin1");
    const longLine = Buffer.from("y".repeat(70_000), "latin1");
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    await client.sendRaw(
      Buffer.concat([
        boundaryLine,
        Buffer.from("\r\n..after-boundary\r\n", "latin1"),
        longLine,
        Buffer.from("\r\n.\r\n", "latin1"),
      ]),
    );
    expect(await client.readReply()).toMatch(/^250 /u);
    expect(delivered).toHaveLength(2);
    const expectedBoundary = Buffer.concat([
      boundaryLine,
      Buffer.from("\r\n.after-boundary\r\n", "latin1"),
      longLine,
      Buffer.from("\r\n", "latin1"),
    ]);
    expect(delivered[1].equals(expectedBoundary)).toBe(true);

    // Enforcing maxBytes over CRLF-dense DATA still rejects with 552 and skips delivery.
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);
    for (let i = 0; i < chunkCount; i += 1) {
      await client.sendRaw(crlfChunk);
    }
    await client.sendRaw(Buffer.from("\r\n".repeat(600) + ".\r\n", "latin1"));
    expect(await client.readReply()).toMatch(/^552 5\.3\.4 /u);
    expect(delivered).toHaveLength(2);
  });

  it("streams large unfinished DATA lines without quadratic Buffer.concat copying and preserves cross-chunk framing", async () => {
    const delivered = [];
    const chunkSize = 8 * 1024;
    const chunkCount = 384; // 3 MiB single unfinished line without CRLF
    const payloadBytes = chunkSize * chunkCount;
    const maxBytes = payloadBytes + 64 * 1024;
    const smtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: "http://127.0.0.1:8789",
      intakeToken: TEST_INTAKE_TOKEN,
      maxBytes,
      fetchImpl: async (_url, init) => {
        delivered.push(Buffer.from(init.body));
        return new Response(null, { status: 202 });
      },
    });
    const bound = await smtp.start();
    cleanups.push(() => smtp.close());

    const client = await connectSmtpClient(bound.port);
    cleanups.push(() => client.close());
    client.setNoDelay(true);

    // Pre-allocate distinct 8 KiB chunks (no CR or LF bytes) so we verify exact order and content.
    const chunks = Array.from({ length: chunkCount }, (_, index) =>
      Buffer.alloc(chunkSize, 0x41 + (index % 26)),
    );
    const header = Buffer.from(
      "From: dmarc@reporter.example.org\r\nSubject: unfinished-line-test\r\n\r\n",
      "latin1",
    );

    expect(await client.command("EHLO sender.example.org")).toMatch(/^250/u);
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);

    const originalConcat = Buffer.concat.bind(Buffer);
    let concatBytesCopied = 0;
    const concatSpy = vi.spyOn(Buffer, "concat").mockImplementation((list, totalLength) => {
      const result = originalConcat(list, totalLength);
      concatBytesCopied += result.byteLength;
      return result;
    });

    const baselineHeap = process.memoryUsage().heapUsed;
    let peakHeapDelta = 0;
    const recordHeap = () => {
      const delta = process.memoryUsage().heapUsed - baselineHeap;
      if (delta > peakHeapDelta) peakHeapDelta = delta;
    };
    const startedAt = Date.now();
    try {
      await client.sendRaw(header);
      for (const chunk of chunks) {
        await client.sendRaw(chunk);
        await new Promise((resolve) => setImmediate(resolve));
        recordHeap();
      }
      await client.sendRaw(Buffer.from("\r\n.\r\n", "latin1"));
      expect(await client.readReply()).toMatch(/^250 /u);
    } finally {
      concatSpy.mockRestore();
    }
    const elapsedMs = Date.now() - startedAt;

    // On quadratic Buffer.concat([buffer, chunk]) per chunk, 3 MiB in 8 KiB chunks copies
    // hundreds of MiB. Streaming directly into ChunkedByteAccumulator stays linear (<= 2x).
    expect(concatBytesCopied).toBeLessThanOrEqual(payloadBytes * 2);
    expect(peakHeapDelta).toBeLessThan(24 * 1024 * 1024);
    expect(elapsedMs).toBeLessThan(5_000);

    expect(delivered).toHaveLength(1);
    const expectedLarge = originalConcat([header, ...chunks, Buffer.from("\r\n", "latin1")]);
    expect(delivered[0].byteLength).toBe(expectedLarge.byteLength);
    expect(delivered[0].equals(expectedLarge)).toBe(true);

    // Cross-chunk dot-unstuffing, bare-CR after leading dot, and bare-LF smuggling resistance
    // delivered across 1-byte chunks so every boundary state transition is exercised.
    expect(await client.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await client.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await client.command("DATA")).toMatch(/^354 /u);

    const boundaryWire = Buffer.from(
      "From: a@example.org\r\n\r\n..dot-across-chunks\r\n...two-dots\r\nsmuggle\n.\nstill-body\r\n.\nbare-lf-dot\r\n.\rbare-cr-dot\r\n.\r\r\n.\r\n",
      "latin1",
    );
    for (let i = 0; i < boundaryWire.byteLength; i += 1) {
      await client.sendRaw(boundaryWire.subarray(i, i + 1));
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await client.readReply()).toMatch(/^250 /u);
    expect(delivered).toHaveLength(2);
    const expectedBoundary = Buffer.from(
      "From: a@example.org\r\n\r\n.dot-across-chunks\r\n..two-dots\r\nsmuggle\n.\nstill-body\r\n\nbare-lf-dot\r\n\rbare-cr-dot\r\n\r\r\n",
      "latin1",
    );
    expect(delivered[1].equals(expectedBoundary)).toBe(true);

    // Oversized unfinished line without CRLF must close with 552 promptly without delivery.
    const smallSmtp = createSmtpListener({
      host: "127.0.0.1",
      port: 0,
      hostname: TEST_REPORTING_DOMAIN,
      intakeUrl: "http://127.0.0.1:8789",
      intakeToken: TEST_INTAKE_TOKEN,
      maxBytes: 8 * 1024,
      fetchImpl: async () => new Response(null, { status: 202 }),
    });
    const smallBound = await smallSmtp.start();
    cleanups.push(() => smallSmtp.close());

    const smallClient = await connectSmtpClient(smallBound.port);
    cleanups.push(() => smallClient.close());
    smallClient.setNoDelay(true);
    expect(await smallClient.command("EHLO sender.example.org")).toMatch(/^250/u);
    expect(await smallClient.command("MAIL FROM:<dmarc@reporter.example.org>")).toMatch(/^250 /u);
    expect(await smallClient.command(`RCPT TO:<${TEST_REPORT_ADDRESS}>`)).toMatch(/^250 /u);
    expect(await smallClient.command("DATA")).toMatch(/^354 /u);

    const filler = Buffer.alloc(8 * 1024, 0x5a);
    for (let i = 0; i < 16; i += 1) {
      try {
        await smallClient.sendRaw(filler);
      } catch {
        break;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await smallClient.readReply()).toMatch(/^552 5\.3\.4 /u);
    expect(delivered).toHaveLength(2);
  });
});
