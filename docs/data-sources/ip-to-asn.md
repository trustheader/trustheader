---
kind: reference
reader: operator
---

# IP-to-ASN reference data

The IP-to-ASN index is built from the combined IPv4 and IPv6 feed published by
[iptoasn.com](https://iptoasn.com/). The source data is dedicated to the public
domain under the [PDDL 1.0](https://opendatacommons.org/licenses/pddl/1-0/).
Attribution is not required, but the project credits the source here.

The processor refreshes the dataset once per day. It stream-decompresses and
validates the sorted TSV ranges, writes a compact binary index to the dedicated
reference-data R2 bucket, and promotes it only after a complete decode succeeds.
The live and immediately previous objects are retained as `current.v1.bin` and
`previous.v1.bin`; a failed refresh leaves the current version serving.

Warm Worker isolates decode the binary index into typed arrays once and use an
in-memory binary search. A lookup that misses the index remains unenriched; it
does not fall back to an unlicensed service or stale cache entry. No source
dataset is bundled into the Worker or redistributed with the repository.

Team Cymru was removed because no explicit downstream-redistribution licence was
established for this use. Reintroducing it requires documented permission that
covers both service consumption and the product's downstream use before any code
or cache compatibility is restored.
