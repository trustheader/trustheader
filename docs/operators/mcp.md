---
kind: guide
reader: integrator
---

# Read-only MCP access

The MCP Worker gives an AI assistant a bounded, read-only view of one tenant. It is a separate
deployment from the authenticated application and public mail-infrastructure Worker. It cannot add
or change domains, DNS, configuration, role assignments, alert rules, or stored data.

## What it exposes

The server implements stateless Streamable HTTP at `/mcp` and advertises the tools below. Use
`tools/list` to confirm what your deployment offers and see each tool's input schema.

- `list_domains`
- `list_reports`
- `list_sources`
- `list_assessments`
- `get_assessment_findings`
- `list_alert_history`
- `get_overview`
- `get_domain_posture`
- `get_report_detail`
- `get_source_detail`
- `get_rollout_readiness`
- `list_incidents`
- `get_incident`
- `get_tls_health`
- `get_ingest_diagnostics`
- `list_pending_changes`
- `search_posture`

Every query is bound to the deployment's configured tenant. A caller cannot provide or override a
tenant identifier. Paginated tool results are limited to 50 items per page. Request and response
bodies are limited to 64 KiB, and responses are not cached.

`list_incidents` searches the 200 most recently observed incidents before applying the optional
status filter. When `windowTruncated` is `true`, older incidents were not searched, `totalCount` is
`null`, and `truncated` is `true`. `nextCursor` pages through matching incidents within that window
only; it cannot reach older incidents. When the window is complete, `totalCount` is the number of
matching incidents and `truncated` indicates whether another page remains.

`list_reports` omits reporter identities and archive keys. `list_sources` omits source addresses,
PTR names, ASNs, operator notes and address-derived unresolved names. `get_source_detail` can return
source addresses, PTR names and ASNs. Assessment findings can include bounded diagnostic text, and
alert history can include bounded event detail. Alert history omits delivery channel targets,
delivery-attempt details and actor identities.

## Before connecting

The operator deploys the Worker with these bindings:

- `DB`: the platform D1 database;
- `DEFAULT_TENANT_ID`: the one tenant this deployment may read;
- `MCP_AUTH_TOKEN_STORE`: a Secrets Store binding to a high-entropy token generated for this MCP
  deployment only. A direct `MCP_AUTH_TOKEN` Worker secret remains supported when no Store binding
  is configured.

The endpoint must remain on its dedicated `workers.dev` hostname. The production Worker is named
`prd-trustheader-mcp`, so the endpoint URL has the shape
`https://prd-trustheader-mcp.<account-subdomain>.workers.dev/mcp` using the operator's
Cloudflare `workers.dev` account subdomain. Do not route it through the authenticated application
hostname or the public policy/reporting hostname. Keep the token in a secret manager or
environment variable; do not put it in a repository, client configuration file, shell history, URL,
or query string.

## Codex

Put the token in the environment from which Codex starts:

```sh
export DMARC_REPORTIES_MCP_TOKEN='<token supplied by the operator>'
```

Add the remote server to the active Codex profile's `config.toml`:

```toml
[mcp_servers.dmarc_reporties]
url = "https://prd-trustheader-mcp.<account-subdomain>.workers.dev/mcp"
bearer_token_env_var = "DMARC_REPORTIES_MCP_TOKEN"
```

Restart Codex, list the server's tools, and call `list_domains` with a small limit. Codex documents
remote HTTP MCP servers and `bearer_token_env_var` in its
[MCP configuration guide](https://developers.openai.com/codex/mcp/).

## Other Streamable HTTP clients

For clients with a remote MCP server form, including IDE and desktop MCP clients that support
Streamable HTTP, configure:

- URL: `https://prd-trustheader-mcp.<account-subdomain>.workers.dev/mcp`
- transport: Streamable HTTP;
- request header: `Authorization: Bearer <token supplied by the operator>`;
- secret handling: reference a protected environment variable or the client's secret store rather
  than saving the literal header value in a versioned configuration file.

The client must send `Accept: application/json, text/event-stream`. The Worker supports MCP protocol
versions `2025-03-26` and `2025-11-25`; an absent `MCP-Protocol-Version` header defaults to
`2025-03-26` as required by the transport specification. Clients that only support local stdio
servers need a remote-to-stdio bridge that can add an Authorization header. Review that bridge's
secret handling before use.

## Failure behaviour

Missing or incorrect bearer tokens return `401` before routing or method checks. A missing server
token or an unreadable or blank configured Store binding returns `503`, so a configuration mistake
never opens the surface or falls back to a stale direct token. Unsupported paths,
protocol versions, HTTP methods, JSON-RPC methods, tools, arguments, media types, and oversized
payloads are rejected. Tool and repository failures return a generic error without database or
secret details.

Rotate `MCP_AUTH_TOKEN` if it may have been disclosed, update the client's protected environment,
and restart the client. There is no compatibility need to retain the old token.
