import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import ByteCollector from "../src/byte-collector.js";
import PostalMime from "../src/postal-mime.js";

const PostalMimeCjs = createRequire(import.meta.url)("../dist/postal-mime.cjs");

const attachment = (encoding, body) =>
  `Content-Type: application/octet-stream\nContent-Disposition: attachment\nContent-Transfer-Encoding: ${encoding}\n\n${body}`;

for (const [name, Parser] of [
  ["ESM", PostalMime],
  ["CommonJS", PostalMimeCjs],
]) {
  test(`${name}: body bytes survive collection into blocks`, async () => {
    const bytes = Uint8Array.from({ length: 300_000 }, (_, index) => (index * 31) % 251);
    const base64 = Buffer.from(bytes).toString("base64");
    const lines = base64.match(/.{1,76}/gu).join("\r\n");
    const padded = Array.from(bytes.subarray(0, 5_000), (byte) =>
      Buffer.from([byte]).toString("base64"),
    ).join("\n");
    const text = Array.from({ length: 20_000 }, (_, index) => "x".repeat(index % 90)).join("\n");

    const parse = async (raw) =>
      Buffer.from((await Parser.parse(raw)).attachments[0].content);
    assert.deepEqual(await parse(attachment("base64", lines)), Buffer.from(bytes));
    assert.deepEqual(await parse(attachment("base64", padded)), Buffer.from(bytes.subarray(0, 5_000)));
    assert.equal((await parse(attachment("7bit", text))).toString(), `${text}\n`);
  });

  test(`${name}: the allocation guard is charged for each body line`, async () => {
    let lines = 0;
    await Parser.parse(attachment("7bit", "a\nb\nc"), {
      allocationGuard: (dimension) => {
        if (dimension === "mimeBodyLines") lines += 1;
      },
    });
    assert.equal(lines, 3);
  });
}

test("the number of retained blocks follows bytes, not lines", () => {
  const collector = new ByteCollector();
  const empty = new Uint8Array(0);
  for (let index = 0; index < 1_000_000; index += 1) {
    collector.push(empty);
    collector.pushByte(0x0a);
  }
  assert.ok(collector.chunks.length < 20, String(collector.chunks.length));
  assert.equal(collector.toBlob().size, 1_000_000);
});
