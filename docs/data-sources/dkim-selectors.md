# DKIM selector catalogue

The selector catalogue is a best-effort fallback for a domain with no stored aggregate-report history. DKIM selectors are deliberately not enumerable from DNS, so the catalogue is incomplete by construction. A miss must never be presented as proof that no selector exists.

The static entries are factual operator attribution, not a feature comparison. Each entry must be supported by the named mail operator's published configuration documentation. The initial sources were checked on 2026-08-18:

- Google Workspace documents `google._domainkey` in its DKIM setup guidance.
- Microsoft 365 documents `selector1._domainkey` and `selector2._domainkey` as the common hostnames for its organisations.
- Fastmail documents `fm1._domainkey`, `fm2._domainkey`, and `fm3._domainkey` in its manual DNS configuration.

The generated entries cover common self-managed date stamps. They are heuristics rather than operator attribution. Their windows are deliberately bounded in the data file, and the loader rejects any convention that would generate more than 62 selectors. Expanding the catalogue therefore cannot silently create an unbounded DNS sweep.

## Contributing

Add static selectors only when an operator's current public documentation identifies an exact selector. Record the operator and the primary source URL alongside the selector. Do not add values copied from customer DNS, private accounts, telemetry, or a list whose redistribution terms are unknown.

Add a rotation convention only when it can be represented with the existing UTC `{YYYYMM}` or `{YYYYMMDD}` placeholders and a bounded look-behind/look-ahead window. Keep the total query budget proportionate to the value of a fallback probe.

Changes must preserve the catalogue metadata: `bestEffort: true`, `complete: false`, the limitation text, and this contribution guide path. API and UI consumers must expose that limitation with the results.
