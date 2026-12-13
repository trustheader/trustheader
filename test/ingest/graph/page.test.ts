import { expect, it } from "vitest";
import { readGraphPage } from "../../../src/ingest/graph/page";
import { retryAt } from "../../../src/ingest/graph";

const endpoint = "https://graph.invalid/v1.0/users/selected/mailFolders/inbox/messages/delta";
const link = endpoint + "?$deltatoken=opaque";
const now = Date.parse("2026-01-01T12:00:00Z");
function read(value: unknown) {
  return readGraphPage(Response.json(value), endpoint, now);
}

it.each([{ body: null }, { extra: [{ bodyPreview: "" }] }, { Attachments: [] }])(
  "rejects prohibited fields anywhere in a page",
  async (extra) => {
    await expect(read({ value: [], "@odata.deltaLink": link, ...extra })).rejects.toThrow();
  },
);

it.each([
  link.replace("selected", "foreign"),
  link.replace("inbox", "archive"),
  link.replace("graph.invalid", "example.invalid"),
  link + "&$select=body",
  link + "&$expand=attachments",
])("refuses out-of-scope state %s", async (url) => {
  await expect(read({ value: [], "@odata.deltaLink": url })).rejects.toThrow();
});

it.each(["<!ENTITY rejected>", "author@example.invalid\r\nFrom: forged", "a".repeat(17000)])(
  "rejects hostile header input",
  async (value) => {
    await expect(
      read({
        value: [
          {
            id: "item",
            receivedDateTime: new Date(now).toISOString(),
            internetMessageHeaders: [{ name: "From", value }],
          },
        ],
        "@odata.deltaLink": link,
      }),
    ).rejects.toThrow();
  },
);

it("honours both retry formats without reducing the polling interval", () => {
  expect(retryAt("7200", now)).toBe(now + 7200000);
  expect(retryAt("Thu, 01 Jan 2026 13:00:00 GMT", now)).toBe(now + 3600000);
  expect(retryAt("invalid", now)).toBe(now + 300000);
});
