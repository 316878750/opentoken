ALTER TABLE gateway.api_keys
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN allowed_ips inet[] NOT NULL DEFAULT '{}' CHECK (cardinality(allowed_ips) <= 64);
