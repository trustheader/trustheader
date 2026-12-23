-- Reads the newest signals of one kind, for one correspondent domain or for all of them, without
-- reading the tenant's other signals. The alert rules do this on every evaluation.
CREATE INDEX inbound_signal_by_kind_observed
  ON inbound_signal (tenant_id, kind, observed_at DESC, signal_id DESC);
CREATE INDEX inbound_signal_by_kind_subject_observed
  ON inbound_signal (tenant_id, kind, subject_correspondent_domain, observed_at DESC, signal_id DESC);
