-- Bound the final monitored-domain DELETE by the rows it owns, including recursive
-- foreign-key actions. The active-record index cannot cover terminal pending changes.
CREATE INDEX pending_change_by_tenant_domain
  ON pending_change (tenant_id, policy_domain);

-- As in 0093, the WITHOUT ROWID child lookups can choose a tenant-wide primary-key
-- scan without planner statistics even when a narrower secondary index starts with
-- the complete foreign key. Cover the whole row for the cascading DELETE, keeping
-- the order of existing index prefixes for application reads. The WITHOUT ROWID
-- primary-key columns are already carried implicitly by every secondary index.
CREATE INDEX inbound_receiving_route_v2_by_tenant_domain
  ON inbound_receiving_route_v2 (tenant_id, receiving_domain, updated_at,
    expected_mailbox_domains_json, approved_gateway_domains_json);

DROP INDEX dmarc_aggregate_arrival_by_domain_received;
CREATE INDEX dmarc_aggregate_arrival_by_domain_received
  ON dmarc_aggregate_arrival (tenant_id, policy_domain, received_at DESC, parsed_at);

DROP INDEX relay_credential_by_tenant_domain;
CREATE INDEX relay_credential_by_tenant_domain
  ON relay_credential (tenant_id, from_domain, state, rotated_from_credential_id,
    issued_at, revoked_at, rate_limit_per_minute, envelope_allowlist_json, secret_hash);

DROP INDEX relay_send_by_tenant_domain;
CREATE INDEX relay_send_by_tenant_domain
  ON relay_send (tenant_id, from_domain, created_at DESC, credential_id,
    destination_hash, outcome, reason, delivered_at, provider_message_id);

DROP INDEX probe_result_by_tenant_domain_received;
CREATE INDEX probe_result_by_tenant_domain_received
  ON probe_result (tenant_id, domain, received_at DESC, verdicts_json, explanation_json);

CREATE INDEX hosted_spf_revision_by_target
  ON hosted_spf_revision (tenant_id, target_id, source_cidrs_json, txt_value, txt_sha256,
    ttl, parent_spf_before, parent_spf_after, graph_proof_sha256, graph_lookup_count_before,
    graph_lookup_count_after, graph_void_lookup_count, previous_active_revision_id,
    requested_at, requested_by, activated_at, authoritative_verified_at, recursive_verified_at,
    provider_version, failure_code, failure_detail);

CREATE INDEX hosted_spf_change_by_target
  ON hosted_spf_change (tenant_id, target_id);

-- Two other lookups run when a domain's credentials are removed. The rotated
-- reference is checked without changing rows, but the self-FK probe still needs
-- a covering index to choose the full key. The send reference sets its column to
-- NULL and is keyed by credential ID alone, not by tenant.
CREATE INDEX relay_credential_by_rotated_from
  ON relay_credential (tenant_id, rotated_from_credential_id, from_domain, state,
    issued_at, revoked_at, rate_limit_per_minute, envelope_allowlist_json, secret_hash)
  WHERE rotated_from_credential_id IS NOT NULL;

CREATE INDEX relay_send_by_credential
  ON relay_send (credential_id)
  WHERE credential_id IS NOT NULL;
