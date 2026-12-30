import net from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntakeCheckpointStore } from "../../deploy/compose/intake/checkpoint.mjs";
import {
  buildMailboxKey,
  ImapClient,
  ImapLimitError,
  pollMailboxOnce,
} from "../../deploy/compose/intake/imap.mjs";

class MemoryImapSocket extends Readable {
  commands = [];

  constructor(replies) {
    super({ highWaterMark: 64, read() {} });
    this.replies = replies;
  }

  setTimeout() {
    queueMicrotask(() => this.push(Buffer.from("* PREAUTH ready\r\n")));
  }

  write(line, callback) {
    const separator = line.indexOf(" ");
    const tag = line.slice(0, separator);
    const command = line.slice(separator + 1, -2);
    this.commands.push(command);
    const reply = this.replies[command];
    if (reply === undefined && command !== "LOGOUT") {
      callback(new Error("Unexpected fixture command"));
      return;
    }
    const bytes = Buffer.from(`${reply ?? ""}${tag} OK done\r\n`);
    callback();
    const split = command.includes("BODY.PEEK") ? bytes.indexOf("\r\n") + 3 : bytes.length - 1;
    this.push(bytes.subarray(0, split));
    setImmediate(() => {
      if (!this.destroyed) this.push(bytes.subarray(split));
    });
  }
}

function useMemorySocket(replies) {
  const socket = new MemoryImapSocket(replies);
  vi.spyOn(net, "connect").mockImplementation(() => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  return socket;
}

const connection = { host: "imap.example.org", port: 143, tlsMode: "none" };
const account = { user: "reports@example.org", password: "fixture-password" };
const raw = Buffer.from("From: sender@example.net\r\nTo: reports@example.org\r\n\r\nfixture body");
const fetchStart = `* 1 FETCH (UID 7 BODY[] {${String(raw.byteLength)}}\r\n${raw.toString("ascii")}`;
const bodyReply = `${fetchStart})\r\n`;

function useMailbox(body) {
  return useMemorySocket({
    'EXAMINE "INBOX"': "* 1 EXISTS\r\n* OK [UIDVALIDITY 42] valid\r\n",
    "UID SEARCH UID 1:*": "* SEARCH 7\r\n",
    "UID FETCH 7 (UID RFC822.SIZE)": `* 1 FETCH (UID 7 RFC822.SIZE ${String(raw.byteLength)})\r\n`,
    "UID FETCH 7 (UID BODY.PEEK[])": body,
  });
}

async function withPoll(run) {
  const checkpointStore = new IntakeCheckpointStore(":memory:");
  const mailboxKey = buildMailboxKey({ ...connection, ...account, mailbox: "INBOX" });
  const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }));
  try {
    await run({
      checkpointStore,
      mailboxKey,
      fetchImpl,
      poll: (responseLimits) =>
        pollMailboxOnce({
          ...connection,
          ...account,
          reportingDomain: "example.org",
          intakeUrl: "http://intake.example.org/",
          intakeToken: "fixture-token",
          maxBytes: raw.byteLength,
          responseLimits,
          checkpointStore,
          fetchImpl,
        }),
    });
  } finally {
    checkpointStore.close();
  }
}

const continuedFetch = `${fetchStart}${` BODY[TEXT] {24}\r\n${"x".repeat(24)}`.repeat(5)}`;

afterEach(() => vi.restoreAllMocks());

describe("IMAP response limits", () => {
  it.each([
    {
      kind: "byte",
      body: `${continuedFetch})\r\n`,
      limits: { bytes: Buffer.byteLength(continuedFetch) - 1, entries: 16 },
      code: "response-too-large",
    },
    {
      kind: "entry",
      body: `${"* 1 EXISTS\r\n".repeat(5)}${bodyReply}`,
      limits: { bytes: 512, entries: 4 },
      code: "too-many-response-entries",
    },
  ])("honours the $kind budget before checkpointing", async ({ body, limits, code }) => {
    const socket = useMailbox(body);
    await withPoll(async ({ poll, checkpointStore, mailboxKey, fetchImpl }) => {
      const pending = poll(limits);
      await expect(pending).rejects.toThrow(ImapLimitError);
      await expect(pending).rejects.toMatchObject({ code });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(checkpointStore.getCheckpoint(mailboxKey)).toBeNull();
      expect(checkpointStore.isUidProcessed(mailboxKey, 42, 7)).toBe(false);
      expect(socket.destroyed).toBe(true);
      expect(socket.commands).not.toContain("LOGOUT");
    });
  });

  it("applies stream backpressure during delivery and leaves a retry pending", async () => {
    const socket = useMailbox(bodyReply);
    await withPoll(async ({ poll, checkpointStore, mailboxKey, fetchImpl }) => {
      const started = Promise.withResolvers();
      const delivery = Promise.withResolvers();
      fetchImpl.mockImplementationOnce(() => {
        started.resolve();
        return delivery.promise;
      });
      const pending = poll();
      await started.promise;
      const update = Buffer.from("* 1 EXISTS\r\n");
      let writable = true;
      for (let i = 0; i < 16 && writable; i += 1) writable = socket.push(update);
      delivery.resolve(new Response(null, { status: 503 }));
      await expect(pending).resolves.toMatchObject({ accepted: 0, retried: 1 });
      expect(writable).toBe(false);
      expect(checkpointStore.getCheckpoint(mailboxKey)).toBeNull();
      expect(socket.commands.at(-1)).toBe("LOGOUT");
    });
  });

  it("accepts and checkpoints a message at the configured size ceiling", async () => {
    useMailbox(bodyReply);
    await withPoll(async ({ poll, checkpointStore, mailboxKey, fetchImpl }) => {
      await expect(poll({ bytes: 256, entries: 3 })).resolves.toMatchObject({ accepted: 1 });
      expect(fetchImpl.mock.calls[0]?.[1].body).toEqual(raw);
      expect(checkpointStore.getCheckpoint(mailboxKey)).toEqual({ uidvalidity: 42, lastUid: 7 });
      expect(checkpointStore.isUidProcessed(mailboxKey, 42, 7)).toBe(true);
    });
  });

  it("accepts a full search reply with large UID values", async () => {
    const uids = Array.from({ length: 1000 }, (_, index) => 4_000_000_001 + index);
    useMemorySocket({ "UID SEARCH ALL": `* SEARCH ${uids.join(" ")}\r\n` });
    const client = new ImapClient({ ...connection, responseLimits: { bytes: 12_000, entries: 2 } });
    try {
      await client.connect(account);
      await expect(client.searchUids("ALL")).resolves.toEqual(uids);
    } finally {
      client.destroy();
    }
  });
});
