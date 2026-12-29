import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntakeCheckpointStore } from "../../deploy/compose/intake/checkpoint.mjs";
import {
  buildMailboxKey,
  ImapProtocolError,
  pollMailboxOnce,
  startImapPoller,
} from "../../deploy/compose/intake/imap.mjs";
import {
  buildAdversarialEmail,
  buildDmarcAggregateEmail,
  generateSelfSignedCert,
  startLocalIntakeServer,
  TEST_INTAKE_TOKEN,
  TEST_REPORT_ADDRESS,
  TEST_REPORTING_DOMAIN,
} from "./intake-pipeline-fixture.mjs";

vi.mock("node:timers/promises", { spy: true });

/**
 * Minimal RFC 3501 mock IMAP4 server over loopback TCP (with optional STARTTLS)
 * that records every command so tests can prove oversized bodies are never fetched.
 */
async function startMockImapServer({ uidvalidity = 1001, messages = [], tlsConfig = null } = {}) {
  let currentUidValidity = uidvalidity;
  const mailbox = messages.map((m) => ({
    uid: m.uid,
    raw: Buffer.isBuffer(m.raw) ? m.raw : Buffer.from(m.raw),
    declaredSize: m.declaredSize,
    seen: false,
  }));
  const commands = [];
  const bodyFetchedUids = [];
  const markedSeenUids = [];
  const activeSockets = new Set();

  const server = net.createServer({ noDelay: true }, (initialSocket) => {
    let socket = initialSocket;
    let buffer = "";
    activeSockets.add(socket);

    const write = (chunk) => {
      if (!socket.destroyed) socket.write(chunk);
    };

    const handleLine = (line) => {
      const space = line.indexOf(" ");
      if (space < 0) return;
      const tag = line.slice(0, space);
      const rest = line.slice(space + 1);
      commands.push(rest);
      const upper = rest.toUpperCase();

      if (upper === "STARTTLS" && tlsConfig) {
        const plain = socket;
        plain.pause();
        plain.removeAllListeners("data");
        plain.write(`${tag} OK Begin TLS negotiation\r\n`, () => {
          const tlsSocket = new tls.TLSSocket(plain, {
            isServer: true,
            cert: tlsConfig.cert,
            key: tlsConfig.key,
          });
          activeSockets.delete(plain);
          activeSockets.add(tlsSocket);
          socket = tlsSocket;
          attach(tlsSocket);
          plain.resume();
        });
        return;
      }

      if (upper.startsWith("LOGIN ")) {
        write(`${tag} OK LOGIN completed\r\n`);
        return;
      }

      if (upper.startsWith("SELECT ") || upper.startsWith("EXAMINE ")) {
        write(`* ${String(mailbox.length)} EXISTS\r\n`);
        write(`* OK [UIDVALIDITY ${String(currentUidValidity)}] UIDs valid\r\n`);
        write(`${tag} OK SELECT completed\r\n`);
        return;
      }

      if (upper.startsWith("UID SEARCH ")) {
        const criteria = upper.slice("UID SEARCH ".length).trim();
        let matched = mailbox.map((m) => m.uid);
        const boundedMatch = /^UID\s+(\d+):(\d+)$/u.exec(criteria);
        const openMatch = /^UID\s+(\d+):\*$/u.exec(criteria);
        if (boundedMatch !== null) {
          const low = Math.min(Number(boundedMatch[1]), Number(boundedMatch[2]));
          const high = Math.max(Number(boundedMatch[1]), Number(boundedMatch[2]));
          matched = matched.filter((uid) => uid >= low && uid <= high);
        } else if (openMatch !== null) {
          const start = Number(openMatch[1]);
          // Match RFC 3501 §9 behavior: when start > highest UID, return the highest UID.
          const above = matched.filter((uid) => uid >= start);
          matched =
            above.length > 0 ? above : matched.length > 0 ? [matched[matched.length - 1]] : [];
        }
        write(`* SEARCH${matched.length > 0 ? ` ${matched.join(" ")}` : ""}\r\n`);
        write(`${tag} OK UID SEARCH completed\r\n`);
        return;
      }

      if (upper.startsWith("UID FETCH ")) {
        const starMatch = /^UID FETCH\s+\*\s+\((.+)\)$/iu.exec(rest);
        if (starMatch !== null) {
          if (mailbox.length > 0) {
            const lastIndex = mailbox.length - 1;
            const lastMsg = mailbox[lastIndex];
            write(`* ${String(lastIndex + 1)} FETCH (UID ${String(lastMsg.uid)})\r\n`);
          }
          write(`${tag} OK UID FETCH completed\r\n`);
          return;
        }
        const match = /^UID FETCH\s+(\d+)\s+\((.+)\)$/iu.exec(rest);
        if (match === null) {
          write(`${tag} BAD invalid FETCH\r\n`);
          return;
        }
        const uid = Number(match[1]);
        const attrs = match[2].toUpperCase();
        const index = mailbox.findIndex((m) => m.uid === uid);
        if (index < 0) {
          write(`${tag} OK UID FETCH completed\r\n`);
          return;
        }
        const msg = mailbox[index];
        if (attrs.includes("RFC822.SIZE")) {
          const size = msg.declaredSize ?? msg.raw.byteLength;
          write(
            `* ${String(index + 1)} FETCH (UID ${String(uid)} RFC822.SIZE ${String(size)})\r\n`,
          );
          write(`${tag} OK UID FETCH completed\r\n`);
          return;
        }
        if (attrs.includes("BODY.PEEK[]")) {
          bodyFetchedUids.push(uid);
          write(
            Buffer.concat([
              Buffer.from(
                `* ${String(index + 1)} FETCH (UID ${String(uid)} BODY[] {${String(msg.raw.byteLength)}}\r\n`,
                "utf8",
              ),
              msg.raw,
              Buffer.from(")\r\n", "utf8"),
              Buffer.from(`${tag} OK UID FETCH completed\r\n`, "utf8"),
            ]),
          );
          return;
        }
      }

      if (upper.startsWith("UID STORE ")) {
        const match = /^UID STORE\s+(\d+)\s+/iu.exec(rest);
        if (match !== null) {
          const uid = Number(match[1]);
          markedSeenUids.push(uid);
          const msg = mailbox.find((m) => m.uid === uid);
          if (msg) msg.seen = true;
        }
        write(`${tag} OK UID STORE completed\r\n`);
        return;
      }

      if (upper === "LOGOUT") {
        write("* BYE logging out\r\n");
        write(`${tag} OK LOGOUT completed\r\n`);
        socket.end();
        return;
      }

      write(`${tag} BAD unsupported command\r\n`);
    };

    const attach = (target) => {
      target.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        for (;;) {
          const crlf = buffer.indexOf("\r\n");
          if (crlf < 0) break;
          const line = buffer.slice(0, crlf);
          buffer = buffer.slice(crlf + 2);
          handleLine(line);
        }
      });
      target.on("close", () => activeSockets.delete(target));
      target.on("error", () => activeSockets.delete(target));
    };

    attach(socket);
    write("* OK IMAP4rev1 mock ready\r\n");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    host: "127.0.0.1",
    port,
    commands,
    bodyFetchedUids,
    markedSeenUids,
    addMessage(message) {
      mailbox.push({
        uid: message.uid,
        raw: Buffer.isBuffer(message.raw) ? message.raw : Buffer.from(message.raw),
        declaredSize: message.declaredSize,
        seen: false,
      });
    },
    resetUidValidity(nextUidValidity, replacementMessages) {
      currentUidValidity = nextUidValidity;
      mailbox.length = 0;
      for (const message of replacementMessages) {
        mailbox.push({
          uid: message.uid,
          raw: Buffer.isBuffer(message.raw) ? message.raw : Buffer.from(message.raw),
          declaredSize: message.declaredSize,
          seen: false,
        });
      }
    },
    async close() {
      for (const sock of activeSockets) sock.destroy();
      activeSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

describe("self-hosted IMAP mailbox intake", () => {
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn();
    }
  });

  function makeTempDir() {
    const dir = mkdtempSync(path.join(tmpdir(), "trustheader-imap-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it("AC1: ingests an IMAP report once, including after a full restart and new arrivals", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    const reportOne = buildDmarcAggregateEmail({ reportId: "imap-once-1" });
    const imap = await startMockImapServer({
      uidvalidity: 4201,
      messages: [{ uid: 10, raw: reportOne }],
    });
    cleanups.push(() => imap.close());

    // First process lifecycle: ingests UID 10 once.
    const store1 = new IntakeCheckpointStore(dbPath);
    const first = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store1,
      markSeen: true,
    });
    store1.close();

    expect(first).toMatchObject({
      uidvalidity: 4201,
      examined: 1,
      accepted: 1,
      deduplicated: 0,
      rejected: 0,
      oversized: 0,
      retried: 0,
    });
    expect(intake.queued).toHaveLength(1);
    expect(intake.decoded[0]?.result.reports[0]?.reportType).toBe("dmarc-aggregate");
    expect(intake.decoded[0]?.result.reports[0]?.error).toBeNull();
    expect(imap.markedSeenUids).toEqual([10]);

    // Simulated restart: fresh IntakeCheckpointStore opened against the same SQLite file.
    const store2 = new IntakeCheckpointStore(dbPath);
    const afterRestart = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
    });
    expect(afterRestart).toMatchObject({
      uidvalidity: 4201,
      examined: 0,
      accepted: 0,
    });
    expect(intake.queued).toHaveLength(1);
    expect(imap.bodyFetchedUids).toEqual([10]);

    // A new report arrives after restart and is ingested once.
    const reportTwo = buildDmarcAggregateEmail({ reportId: "imap-once-2" });
    imap.addMessage({ uid: 11, raw: reportTwo });

    const secondArrival = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
    });
    store2.close();

    expect(secondArrival).toMatchObject({ examined: 1, accepted: 1 });
    expect(intake.queued).toHaveLength(2);
    expect(imap.bodyFetchedUids).toEqual([10, 11]);
  });

  it("AC1: deduplicates across an IMAP UIDVALIDITY reset and retries after transient 503", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const intake = await startLocalIntakeServer({ failNextRequests: 1 });
    cleanups.push(() => intake.close());

    const reportOne = buildDmarcAggregateEmail({ reportId: "imap-retry-1" });
    const imap = await startMockImapServer({
      uidvalidity: 5001,
      messages: [{ uid: 1, raw: reportOne }],
    });
    cleanups.push(() => imap.close());

    // First poll hits transient 503 -> must NOT advance checkpoint.
    const store1 = new IntakeCheckpointStore(dbPath);
    const retryCycle = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store1,
    });
    store1.close();
    expect(retryCycle).toMatchObject({ examined: 1, accepted: 0, retried: 1 });
    expect(intake.queued).toHaveLength(0);

    // After restart, transient failure is gone -> UID 1 is now ingested once.
    const store2 = new IntakeCheckpointStore(dbPath);
    const recovered = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
    });
    expect(recovered).toMatchObject({ examined: 1, accepted: 1, retried: 0 });
    expect(intake.queued).toHaveLength(1);

    // Server resets UIDVALIDITY and renumbers reportOne to UID 1 while adding reportTwo as UID 2.
    const reportTwo = buildDmarcAggregateEmail({ reportId: "imap-uidvalidity-2" });
    imap.resetUidValidity(6002, [
      { uid: 1, raw: reportOne },
      { uid: 2, raw: reportTwo },
    ]);

    const afterReset = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
    });
    store2.close();

    expect(afterReset).toMatchObject({
      uidvalidity: 6002,
      examined: 2,
      deduplicated: 1,
      accepted: 1,
    });
    expect(intake.queued).toHaveLength(2);
  });

  it("supports STARTTLS upgrade and IMAP_ENVELOPE_TO fallback for third-party mailboxes", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const cert = generateSelfSignedCert(dir);
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    const externalReport = buildDmarcAggregateEmail({
      reportId: "imap-starttls-1",
      to: "dmarc-inbox@mail-provider.example",
    });
    const imap = await startMockImapServer({
      uidvalidity: 7001,
      messages: [{ uid: 5, raw: externalReport }],
      tlsConfig: { cert: cert.cert, key: cert.key },
    });
    cleanups.push(() => imap.close());

    const store = new IntakeCheckpointStore(dbPath);
    const result = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "starttls",
      tlsOptions: { ca: cert.cert },
      user: "dmarc-inbox@mail-provider.example",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      envelopeTo: TEST_REPORT_ADDRESS,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
    });
    store.close();

    expect(result).toMatchObject({ accepted: 1 });
    expect(imap.commands).toContain("STARTTLS");
    expect(intake.queued[0]?.envelopeTo).toBe(TEST_REPORT_ADDRESS);
  });

  it("AC2: enforces size ceilings before downloading and runs existing hostile-input limits", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const maxBytes = 8 * 1024;
    const intake = await startLocalIntakeServer({
      maxRawReportBytes: maxBytes,
      maxDecompressedBytes: 64 * 1024,
    });
    cleanups.push(() => intake.close());

    const validReport = buildDmarcAggregateEmail({ reportId: "imap-after-hostile" });
    const oversizedBody = Buffer.concat([
      buildDmarcAggregateEmail({ reportId: "imap-oversized" }),
      Buffer.alloc(maxBytes + 512, 0x41),
    ]);
    const lyingBody = Buffer.concat([
      buildDmarcAggregateEmail({ reportId: "imap-lying" }),
      Buffer.alloc(maxBytes + 512, 0x42),
    ]);
    const zipBomb = buildAdversarialEmail("zip-bomb");
    const oversizedDecompressed = buildAdversarialEmail("oversized-decompressed-payload");
    const deeplyNested = buildAdversarialEmail("deeply-nested-containers");
    const billionLaughs = buildAdversarialEmail("billion-laughs");
    const outOfScope = buildDmarcAggregateEmail({
      reportId: "imap-out-of-scope",
      to: "nobody@unrelated.example.org",
    });

    const imap = await startMockImapServer({
      uidvalidity: 8001,
      messages: [
        // UID 1: declared RFC822.SIZE exceeds ceiling -> must NOT fetch BODY.PEEK[].
        { uid: 1, raw: oversizedBody, declaredSize: maxBytes + 1024 },
        // UID 2: valid report behind oversized message -> must still succeed.
        { uid: 2, raw: validReport },
        // UID 3: zip bomb -> hits existing zip entry size ceiling.
        { uid: 3, raw: zipBomb },
        // UID 4: oversized decompressed stream -> hits existing decompressed-size ceiling.
        { uid: 4, raw: oversizedDecompressed },
        // UID 5: deeply nested container -> hits existing container-depth ceiling.
        { uid: 5, raw: deeplyNested },
        // UID 6: DOCTYPE / ENTITY expansion -> hits existing doctype-or-entity guard.
        { uid: 6, raw: billionLaughs },
        // UID 7: out-of-scope recipient -> rejected by existing ingest handler (422).
        { uid: 7, raw: outOfScope },
        // UID 8: hostile server lies about RFC822.SIZE, sends oversized literal -> aborted.
        { uid: 8, raw: lyingBody, declaredSize: 128 },
      ],
    });
    cleanups.push(() => imap.close());

    const store = new IntakeCheckpointStore(dbPath);
    const result = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      maxBytes,
    });

    expect(result).toMatchObject({
      examined: 8,
      oversized: 2,
      rejected: 1,
      accepted: 5,
    });
    // Oversized UID 1 was rejected on RFC822.SIZE without ever downloading BODY.PEEK[].
    expect(imap.bodyFetchedUids).not.toContain(1);
    expect(imap.bodyFetchedUids).toContain(2);

    // Every hostile attachment delivered through IMAP hit the exact existing decoder hardening.
    const errorCodes = intake.decoded.map((entry) => entry.result.reports[0]?.error?.code ?? null);
    expect(errorCodes).toEqual([
      null,
      "zip-entry-size-exceeded",
      "decompressed-size-exceeded",
      "container-depth-exceeded",
      "doctype-or-entity",
    ]);

    // Exhausted SMTP admission rate limiter defers IMAP delivery without advancing the checkpoint.
    intake.setRateLimitAllow(() => false);
    imap.addMessage({ uid: 9, raw: buildDmarcAggregateEmail({ reportId: "imap-rate-limited" }) });
    const rateLimited = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      maxBytes,
    });
    const ac2MailboxKey = buildMailboxKey({
      host: imap.host,
      port: imap.port,
      user: "dmarc@example.org",
      mailbox: "INBOX",
    });
    expect(store.getCheckpoint(ac2MailboxKey)?.lastUid).toBe(8);
    store.close();

    expect(rateLimited).toMatchObject({ examined: 1, rejected: 0, retried: 1, accepted: 0 });
  });

  it("logs safe reasons for checkpointed IMAP rejections", async () => {
    const imap = await startMockImapServer({
      messages: [
        { uid: 1, raw: "" },
        { uid: 2, raw: "", declaredSize: 10 },
        ...[3, 4, 5].map((uid) => ({
          uid,
          raw: buildDmarcAggregateEmail({ reportId: `imap-${uid}` }),
        })),
      ],
    });
    cleanups.push(() => imap.close());
    const store = new IntakeCheckpointStore(path.join(makeTempDir(), "state.sqlite"));
    cleanups.push(() => store.close());
    const user = "dmarc@example.org";
    const mailboxKey = buildMailboxKey({
      host: imap.host,
      port: imap.port,
      user,
      mailbox: "INBOX",
    });
    const logs = [];
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ reason: "recipient is outside the reporting domain" }, { status: 422 }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { reason: "rejected for private@example.org\r\nsynthetic-message-content" },
          { status: 422 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 413 }));

    const result = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user,
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: "http://intake.example.org",
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      fetchImpl,
      log: (entry) => logs.push(entry),
    });

    expect(result).toMatchObject({ examined: 5, rejected: 4, oversized: 1, retried: 0 });
    expect(store.getCheckpoint(mailboxKey)?.lastUid).toBe(5);
    expect(imap.bodyFetchedUids).toEqual([2, 3, 4, 5]);
    expect(logs).toEqual([
      { event: "imap-message-rejected", uid: 1, reason: "empty-message" },
      { event: "imap-message-rejected", uid: 2, reason: "empty-message" },
      {
        event: "imap-message-rejected",
        uid: 3,
        httpStatus: 422,
        reason: "recipient is outside the reporting domain",
      },
      {
        event: "imap-message-rejected",
        uid: 4,
        httpStatus: 422,
        reason: "message rejected by intake",
      },
      { event: "imap-message-rejected", uid: 5, reason: "message exceeds maximum intake size" },
    ]);
  });

  it.each([
    {
      name: "drains a full IMAP batch before waiting for the poll interval",
      retry: false,
      lastUid: 51,
      waitMs: 60_000,
      polls: 2,
    },
    {
      name: "backs off when the last message in a full IMAP batch needs a retry",
      retry: true,
      lastUid: 49,
      waitMs: 67_500,
      polls: 1,
    },
  ])("$name", async ({ retry, lastUid, waitMs, polls }) => {
    const raw = buildDmarcAggregateEmail({ reportId: "imap-backlog" });
    const imap = await startMockImapServer({
      messages: Array.from({ length: 51 }, (_, i) => ({
        uid: i + 1,
        raw: i < 49 ? raw : buildDmarcAggregateEmail({ reportId: `imap-backlog-${i + 1}` }),
      })),
    });
    cleanups.push(() => imap.close());
    const store = new IntakeCheckpointStore(path.join(makeTempDir(), "state.sqlite"));
    cleanups.push(() => store.close());
    const user = "dmarc@example.org";
    const mailboxKey = buildMailboxKey({
      host: imap.host,
      port: imap.port,
      user,
      mailbox: "INBOX",
    });
    const firstWait = Promise.withResolvers();
    vi.mocked(delay).mockImplementationOnce((ms, _value, options) => {
      firstWait.resolve(ms);
      return new Promise((resolve) =>
        options.signal.addEventListener("abort", resolve, { once: true }),
      );
    });

    const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }));
    if (retry) {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 202 }));
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
    }
    const poller = startImapPoller({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user,
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: "http://intake.example.org",
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      fetchImpl,
      maxMessagesPerPoll: 50,
      pollIntervalMs: 60_000,
      maxBackoffMs: 120_000,
      random: () => 0.5,
      socketTimeoutMs: 1000,
    });
    cleanups.push(() => poller.stop());

    expect(await firstWait.promise).toBe(waitMs);
    expect(store.getCheckpoint(mailboxKey)?.lastUid).toBe(lastUid);
    expect(imap.commands.filter((cmd) => cmd.startsWith("EXAMINE "))).toHaveLength(polls);
  });

  it("times out stalled implicit-TLS and STARTTLS handshakes and lets stop() resolve cleanly", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    // 1. Implicit TLS stall: accepts TCP and never sends any TLS handshake bytes.
    const implicitSockets = new Set();
    const stalledImplicitServer = net.createServer((sock) => {
      implicitSockets.add(sock);
      sock.on("close", () => implicitSockets.delete(sock));
      sock.on("error", () => implicitSockets.delete(sock));
    });
    await new Promise((resolve, reject) => {
      stalledImplicitServer.once("error", reject);
      stalledImplicitServer.listen(0, "127.0.0.1", () => {
        stalledImplicitServer.off("error", reject);
        resolve();
      });
    });
    cleanups.push(async () => {
      for (const s of implicitSockets) s.destroy();
      implicitSockets.clear();
      await new Promise((resolve) => stalledImplicitServer.close(() => resolve()));
    });
    const implicitPort = stalledImplicitServer.address().port;

    const store = new IntakeCheckpointStore(dbPath);
    cleanups.push(() => store.close());

    const implicitResult = await Promise.race([
      pollMailboxOnce({
        host: "127.0.0.1",
        port: implicitPort,
        tlsMode: "implicit",
        tlsOptions: { rejectUnauthorized: false },
        user: "dmarc@example.org",
        password: "synthetic-password",
        reportingDomain: TEST_REPORTING_DOMAIN,
        intakeUrl: intake.url,
        intakeToken: TEST_INTAKE_TOKEN,
        checkpointStore: store,
        socketTimeoutMs: 150,
      }).then(
        () => ({ status: "resolved" }),
        (error) => ({ status: "rejected", error }),
      ),
      new Promise((resolve) => setTimeout(() => resolve({ status: "hung" }), 1000)),
    ]);
    expect(implicitResult.status).toBe("rejected");
    expect(implicitResult.error).toBeInstanceOf(ImapProtocolError);
    expect(implicitResult.error.code).toBe("timeout");

    const implicitPoller = startImapPoller({
      host: "127.0.0.1",
      port: implicitPort,
      tlsMode: "implicit",
      tlsOptions: { rejectUnauthorized: false },
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      socketTimeoutMs: 150,
      pollIntervalMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const implicitStop = await Promise.race([
      implicitPoller.stop().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 1000)),
    ]);
    expect(implicitStop).toBe("stopped");

    // 2. STARTTLS stall: sends greeting, accepts STARTTLS with OK, then never completes TLS.
    const starttlsSockets = new Set();
    const stalledStartTlsServer = net.createServer((sock) => {
      starttlsSockets.add(sock);
      sock.on("close", () => starttlsSockets.delete(sock));
      sock.on("error", () => starttlsSockets.delete(sock));
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        const crlf = buf.indexOf("\r\n");
        if (crlf >= 0) {
          const line = buf.slice(0, crlf);
          buf = buf.slice(crlf + 2);
          const tag = line.split(" ", 1)[0];
          if (line.toUpperCase().endsWith(" STARTTLS")) {
            sock.write(`${tag} OK Begin TLS negotiation\r\n`);
          }
        }
      });
      sock.write("* OK IMAP4rev1 stalled-starttls ready\r\n");
    });
    await new Promise((resolve, reject) => {
      stalledStartTlsServer.once("error", reject);
      stalledStartTlsServer.listen(0, "127.0.0.1", () => {
        stalledStartTlsServer.off("error", reject);
        resolve();
      });
    });
    cleanups.push(async () => {
      for (const s of starttlsSockets) s.destroy();
      starttlsSockets.clear();
      await new Promise((resolve) => stalledStartTlsServer.close(() => resolve()));
    });
    const starttlsPort = stalledStartTlsServer.address().port;

    const starttlsResult = await Promise.race([
      pollMailboxOnce({
        host: "127.0.0.1",
        port: starttlsPort,
        tlsMode: "starttls",
        tlsOptions: { rejectUnauthorized: false },
        user: "dmarc@example.org",
        password: "synthetic-password",
        reportingDomain: TEST_REPORTING_DOMAIN,
        intakeUrl: intake.url,
        intakeToken: TEST_INTAKE_TOKEN,
        checkpointStore: store,
        socketTimeoutMs: 150,
      }).then(
        () => ({ status: "resolved" }),
        (error) => ({ status: "rejected", error }),
      ),
      new Promise((resolve) => setTimeout(() => resolve({ status: "hung" }), 1000)),
    ]);
    expect(starttlsResult.status).toBe("rejected");
    expect(starttlsResult.error).toBeInstanceOf(ImapProtocolError);
    expect(starttlsResult.error.code).toBe("timeout");

    const starttlsPoller = startImapPoller({
      host: "127.0.0.1",
      port: starttlsPort,
      tlsMode: "starttls",
      tlsOptions: { rejectUnauthorized: false },
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      socketTimeoutMs: 150,
      pollIntervalMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const starttlsStop = await Promise.race([
      starttlsPoller.stop().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 1000)),
    ]);
    expect(starttlsStop).toBe("stopped");
  });

  it("bounds UID searches on large mailboxes (15,000 UIDs) without tripping line-too-long", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const intake = await startLocalIntakeServer();
    cleanups.push(() => intake.close());

    async function startLargeRangeImapServer({
      uidvalidity,
      firstUid,
      lastUid,
      advertiseUidNext = true,
    }) {
      const count = lastUid - firstUid + 1;
      const searchCommands = [];
      const activeSockets = new Set();
      const server = net.createServer((socket) => {
        activeSockets.add(socket);
        let buf = "";
        socket.on("close", () => activeSockets.delete(socket));
        socket.on("error", () => activeSockets.delete(socket));
        const write = (chunk) => {
          if (!socket.destroyed) socket.write(chunk);
        };
        socket.on("data", (chunk) => {
          buf += chunk.toString("latin1");
          for (;;) {
            const crlf = buf.indexOf("\r\n");
            if (crlf < 0) break;
            const line = buf.slice(0, crlf);
            buf = buf.slice(crlf + 2);
            const space = line.indexOf(" ");
            if (space < 0) continue;
            const tag = line.slice(0, space);
            const rest = line.slice(space + 1);
            const upper = rest.toUpperCase();

            if (upper.startsWith("LOGIN ")) {
              write(`${tag} OK LOGIN completed\r\n`);
              continue;
            }
            if (upper.startsWith("SELECT ") || upper.startsWith("EXAMINE ")) {
              write(`* ${String(count)} EXISTS\r\n`);
              write(`* OK [UIDVALIDITY ${String(uidvalidity)}] UIDs valid\r\n`);
              if (advertiseUidNext) {
                write(`* OK [UIDNEXT ${String(lastUid + 1)}] Predicted next UID\r\n`);
              }
              write(`${tag} OK SELECT completed\r\n`);
              continue;
            }
            if (upper.startsWith("UID SEARCH ")) {
              const criteria = upper.slice("UID SEARCH ".length).trim();
              searchCommands.push(criteria);
              let low = firstUid;
              let high = lastUid;
              const bounded = /^UID\s+(\d+):(\d+)$/u.exec(criteria);
              const open = /^UID\s+(\d+):\*$/u.exec(criteria);
              if (bounded !== null) {
                low = Math.max(firstUid, Math.min(Number(bounded[1]), Number(bounded[2])));
                high = Math.min(lastUid, Math.max(Number(bounded[1]), Number(bounded[2])));
              } else if (open !== null) {
                const start = Number(open[1]);
                low = start > lastUid ? lastUid : Math.max(firstUid, start);
                high = lastUid;
              }
              const uids = [];
              for (let u = low; u <= high; u += 1) uids.push(String(u));
              write(`* SEARCH${uids.length > 0 ? ` ${uids.join(" ")}` : ""}\r\n`);
              write(`${tag} OK UID SEARCH completed\r\n`);
              continue;
            }
            if (upper.startsWith("UID FETCH ")) {
              if (/^UID FETCH\s+\*\s+\((.+)\)$/iu.test(rest)) {
                write(`* ${String(count)} FETCH (UID ${String(lastUid)})\r\n`);
                write(`${tag} OK UID FETCH completed\r\n`);
                continue;
              }
              const match = /^UID FETCH\s+(\d+)\s+\((.+)\)$/iu.exec(rest);
              if (match !== null) {
                const uid = Number(match[1]);
                const attrs = match[2].toUpperCase();
                const raw = buildDmarcAggregateEmail({ reportId: `imap-large-${String(uid)}` });
                if (attrs.includes("RFC822.SIZE")) {
                  write(
                    `* ${String(uid - firstUid + 1)} FETCH (UID ${String(uid)} RFC822.SIZE ${String(raw.byteLength)})\r\n`,
                  );
                  write(`${tag} OK UID FETCH completed\r\n`);
                  continue;
                }
                if (attrs.includes("BODY.PEEK[]")) {
                  write(
                    Buffer.concat([
                      Buffer.from(
                        `* ${String(uid - firstUid + 1)} FETCH (UID ${String(uid)} BODY[] {${String(raw.byteLength)}}\r\n`,
                        "utf8",
                      ),
                      raw,
                      Buffer.from(")\r\n", "utf8"),
                      Buffer.from(`${tag} OK UID FETCH completed\r\n`, "utf8"),
                    ]),
                  );
                  continue;
                }
              }
            }
            if (upper.startsWith("FETCH ")) {
              const seqMatch = /^FETCH\s+(\d+)\s+\(UID\)$/iu.exec(rest);
              if (seqMatch !== null) {
                const seq = Number(seqMatch[1]);
                if (seq >= 1 && seq <= count) {
                  write(`* ${String(seq)} FETCH (UID ${String(firstUid + seq - 1)})\r\n`);
                }
                write(`${tag} OK FETCH completed\r\n`);
                continue;
              }
            }
            if (upper === "LOGOUT") {
              write("* BYE logging out\r\n");
              write(`${tag} OK LOGOUT completed\r\n`);
              socket.end();
              continue;
            }
            write(`${tag} BAD unsupported command\r\n`);
          }
        });
        write("* OK IMAP4rev1 large-mailbox mock ready\r\n");
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const port = server.address().port;
      cleanups.push(async () => {
        for (const s of activeSockets) s.destroy();
        activeSockets.clear();
        await new Promise((resolve) => server.close(() => resolve()));
      });
      return { host: "127.0.0.1", port, searchCommands };
    }

    // Case 1: UIDs 1..15000 with UIDNEXT advertised (an unbounded UID 1:* search is ~78.9 KiB > 64 KiB).
    const largeWithUidNext = await startLargeRangeImapServer({
      uidvalidity: 9001,
      firstUid: 1,
      lastUid: 15_000,
      advertiseUidNext: true,
    });
    const store = new IntakeCheckpointStore(dbPath);
    cleanups.push(() => store.close());

    const firstPoll = await pollMailboxOnce({
      host: largeWithUidNext.host,
      port: largeWithUidNext.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      maxMessagesPerPoll: 5,
    });
    expect(firstPoll).toMatchObject({
      uidvalidity: 9001,
      examined: 5,
      accepted: 5,
      retried: 0,
    });
    const key1 = buildMailboxKey({
      host: largeWithUidNext.host,
      port: largeWithUidNext.port,
      user: "dmarc@example.org",
      mailbox: "INBOX",
    });
    expect(store.getCheckpoint(key1)).toEqual({ uidvalidity: 9001, lastUid: 5 });
    expect(largeWithUidNext.searchCommands.length).toBeGreaterThan(0);
    expect(largeWithUidNext.searchCommands.every((cmd) => /^UID \d+:\d+$/u.test(cmd))).toBe(true);

    const secondPoll = await pollMailboxOnce({
      host: largeWithUidNext.host,
      port: largeWithUidNext.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      maxMessagesPerPoll: 5,
    });
    expect(secondPoll).toMatchObject({ examined: 5, accepted: 5 });
    expect(store.getCheckpoint(key1)).toEqual({ uidvalidity: 9001, lastUid: 10 });

    // Case 2: UIDs 1501..16500 without UIDNEXT (empty leading ranges must advance without tripping line-too-long).
    const largeWithoutUidNext = await startLargeRangeImapServer({
      uidvalidity: 9002,
      firstUid: 1501,
      lastUid: 16_500,
      advertiseUidNext: false,
    });
    const sparsePoll = await pollMailboxOnce({
      host: largeWithoutUidNext.host,
      port: largeWithoutUidNext.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store,
      maxMessagesPerPoll: 3,
    });
    expect(sparsePoll).toMatchObject({
      uidvalidity: 9002,
      examined: 3,
      accepted: 3,
    });
    const key2 = buildMailboxKey({
      host: largeWithoutUidNext.host,
      port: largeWithoutUidNext.port,
      user: "dmarc@example.org",
      mailbox: "INBOX",
    });
    expect(store.getCheckpoint(key2)).toEqual({ uidvalidity: 9002, lastUid: 1503 });
    expect(largeWithoutUidNext.searchCommands.length).toBeGreaterThan(1);
    expect(largeWithoutUidNext.searchCommands.every((cmd) => /^UID \d+:\d+$/u.test(cmd))).toBe(
      true,
    );
  });

  it("defers rate-limited mailbox messages without advancing the checkpoint and retries on the next poll", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.sqlite");
    const intake = await startLocalIntakeServer();
    intake.setRateLimitAllow(() => intake.queued.length < 1);
    cleanups.push(() => intake.close());

    const imap = await startMockImapServer({
      uidvalidity: 9501,
      messages: [
        { uid: 1, raw: buildDmarcAggregateEmail({ reportId: "imap-budget-1" }) },
        { uid: 2, raw: buildDmarcAggregateEmail({ reportId: "imap-budget-2" }) },
        { uid: 3, raw: buildDmarcAggregateEmail({ reportId: "imap-budget-3" }) },
      ],
    });
    cleanups.push(() => imap.close());

    const mailboxKey = buildMailboxKey({
      host: imap.host,
      port: imap.port,
      user: "dmarc@example.org",
      mailbox: "INBOX",
    });

    // Poll 1: UID 1 succeeds (202), UID 2 hits 422 "recipient admission budget exceeded".
    // Checkpoint must stop at UID 1 and UID 3 must not jump ahead.
    const store1 = new IntakeCheckpointStore(dbPath);
    const poll1 = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store1,
      markSeen: true,
    });
    expect(poll1).toMatchObject({
      uidvalidity: 9501,
      examined: 2,
      accepted: 1,
      rejected: 0,
      retried: 1,
    });
    expect(store1.getCheckpoint(mailboxKey)).toEqual({ uidvalidity: 9501, lastUid: 1 });
    expect(store1.isUidProcessed(mailboxKey, 9501, 2)).toBe(false);
    expect(store1.isUidProcessed(mailboxKey, 9501, 3)).toBe(false);
    expect(imap.bodyFetchedUids).toEqual([1, 2]);
    expect(imap.markedSeenUids).toEqual([1]);
    expect(intake.queued).toHaveLength(1);
    store1.close();

    // Poll 2: admission budget resets -> UID 2 and UID 3 are delivered and checkpoint advances to 3.
    intake.setRateLimitAllow(() => true);
    const store2 = new IntakeCheckpointStore(dbPath);
    cleanups.push(() => store2.close());
    const poll2 = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
      markSeen: true,
    });
    expect(poll2).toMatchObject({
      uidvalidity: 9501,
      examined: 2,
      accepted: 2,
      rejected: 0,
      retried: 0,
    });
    expect(store2.getCheckpoint(mailboxKey)).toEqual({ uidvalidity: 9501, lastUid: 3 });
    expect(imap.markedSeenUids).toEqual([1, 2, 3]);
    expect(intake.queued).toHaveLength(3);
    expect(intake.decoded.every((entry) => entry.result.reports[0]?.error === null)).toBe(true);

    // HTTP 429 from /intake also defers without advancing the checkpoint, then succeeds on retry.
    imap.addMessage({ uid: 4, raw: buildDmarcAggregateEmail({ reportId: "imap-http-429" }) });
    let return429Once = true;
    const rateLimitedFetch = (url, init) => {
      if (return429Once) {
        return429Once = false;
        return Promise.resolve(
          new Response(JSON.stringify({ status: "rate-limited" }), {
            status: 429,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return globalThis.fetch(url, init);
    };

    const poll3 = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
      fetchImpl: rateLimitedFetch,
    });
    expect(poll3).toMatchObject({ examined: 1, accepted: 0, rejected: 0, retried: 1 });
    expect(store2.getCheckpoint(mailboxKey)).toEqual({ uidvalidity: 9501, lastUid: 3 });

    const poll4 = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
      fetchImpl: rateLimitedFetch,
    });
    expect(poll4).toMatchObject({ examined: 1, accepted: 1, rejected: 0, retried: 0 });
    expect(store2.getCheckpoint(mailboxKey)).toEqual({ uidvalidity: 9501, lastUid: 4 });
    expect(intake.queued).toHaveLength(4);

    // Permanent 422 rejections (e.g. out-of-scope recipient) still checkpoint and do not wedge later UIDs.
    imap.addMessage({
      uid: 5,
      raw: buildDmarcAggregateEmail({
        reportId: "imap-permanent-reject",
        to: "nobody@unrelated.example.org",
      }),
    });
    imap.addMessage({
      uid: 6,
      raw: buildDmarcAggregateEmail({ reportId: "imap-after-permanent" }),
    });
    const poll5 = await pollMailboxOnce({
      host: imap.host,
      port: imap.port,
      tlsMode: "none",
      user: "dmarc@example.org",
      password: "synthetic-password",
      reportingDomain: TEST_REPORTING_DOMAIN,
      intakeUrl: intake.url,
      intakeToken: TEST_INTAKE_TOKEN,
      checkpointStore: store2,
    });
    expect(poll5).toMatchObject({ examined: 2, accepted: 1, rejected: 1, retried: 0 });
    expect(store2.getCheckpoint(mailboxKey)).toEqual({ uidvalidity: 9501, lastUid: 6 });
    expect(intake.queued).toHaveLength(5);
  });
});
