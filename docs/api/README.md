# Application API

The authenticated application API uses the `/api/v1` prefix. Its checked OpenAPI description is [openapi-v1.json](openapi-v1.json). The specification contains only routes present in the frozen application router; adding a route to the router without adding it to the artifact fails the contract test.

Every concrete handler verifies the Cloudflare Access JWT in code before validation or storage access. The OpenAPI security scheme describes that assertion boundary. Whether a deployment admits human SSO, service tokens, or both is an Access application policy decision and is not implied by the source artifact.

V1 makes incompatible request or response changes under a new versioned prefix. Additive changes must remain optional for existing callers. List endpoints currently have a bounded `limit`; they do not claim cursor pagination or rate limiting.

The mounted bulk data-exit route and its exact filtering and streaming semantics are documented in [data-export.md](data-export.md).
