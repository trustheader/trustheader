import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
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
});
