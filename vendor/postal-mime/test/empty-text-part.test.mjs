import assert from "node:assert/strict";
import test from "node:test";

import PostalMime from "../src/postal-mime.js";

test("preserves empty text/plain Part 1 as an empty string instead of undefined", async () => {
  const arfWithEmptyHumanPart = [
    "MIME-Version: 1.0",
    'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
    "",
    "--arf",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "--arf",
    "Content-Type: message/feedback-report",
    "",
    "Feedback-Type: auth-failure",
    "User-Agent: report-generator/1.0",
    "Version: 1",
    "Auth-Failure: dmarc",
    "--arf",
    "Content-Type: text/rfc822-headers",
    "",
    "From: sender@example.invalid",
    "To: recipient@example.invalid",
    "--arf--",
    "",
  ].join("\r\n");

  const parsed = await PostalMime.parse(arfWithEmptyHumanPart, {
    attachmentEncoding: "arraybuffer",
    forceRfc822Attachments: true,
  });

  assert.equal(parsed.text, "");
});

test("keeps email.text undefined when no text/plain node is present", async () => {
  const attachmentOnly = [
    "MIME-Version: 1.0",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="payload.bin"',
    "",
    "opaque",
  ].join("\r\n");

  const parsed = await PostalMime.parse(attachmentOnly);
  assert.equal(parsed.text, undefined);
});
