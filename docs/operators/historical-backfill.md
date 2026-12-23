---
kind: guide
reader: operator
---

# Historical report backfill

Historical imports use the same immutable archive and processor as live mail.
They do not call a parser or writer directly.

Choose one adapter from `src/ingest/backfill.ts`:

- `adaptMbox(bytes)` splits an mbox into its contained messages. Standard
  escaped `>From ` body lines remain part of the message.
- `adaptMaildir(files)` imports files under `new/` and `cur/` and ignores
  incomplete files under `tmp/`.
- `adaptDirectory(files)` accepts `eml`, `xml`, `json`, `gz`, and `zip` files.
  Raw attachments are placed unchanged inside a deterministic MIME envelope
  so the normal message decoder handles them. Unsupported extensions become
  item failures rather than disappearing silently.

The host-side wrapper enumerates files and supplies their bytes and modification
times. Pass the resulting items to `runBackfill` with the production archive
binding and the same `createArchivedReportProcessor(...)` instance used for live
ingest. Supply the tenant and fallback envelope addresses explicitly. Never put
credentials, account identifiers, or monitored-domain data in a tracked wrapper.

Use `onProgress` to print or persist each completed item. The final summary
contains processed and failed counts plus every item-level error. A malformed
item is retained in the archive when possible and does not abort later items.

Re-running an input is supported. Each item passes through the production
parser and the database's tenant-scoped report dedupe key, so replay does not
create duplicate report or detail rows. A replay can create another immutable
raw archive object; raw objects are intentionally never deleted or overwritten.
