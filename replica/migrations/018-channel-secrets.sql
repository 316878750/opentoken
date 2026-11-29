CREATE TABLE gateway.channel_secrets (
  ref text PRIMARY KEY,
  adapter text NOT NULL CHECK (adapter IN ('official','compatible')),
  endpoint text NOT NULL,
  ciphertext bytea NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE gateway.channel_secrets ENABLE ROW LEVEL SECURITY;
CREATE POLICY channel_secret_runtime ON gateway.channel_secrets TO opentoken_app USING (true) WITH CHECK (true);
REVOKE ALL ON gateway.channel_secrets FROM PUBLIC;
GRANT SELECT,INSERT ON gateway.channel_secrets TO opentoken_app;
