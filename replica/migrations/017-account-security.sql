CREATE TABLE gateway.account_security (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch>=0),
  changed_at timestamptz NOT NULL DEFAULT '-infinity',
  enabled boolean NOT NULL DEFAULT false,
  encrypted_seed bytea,
  recovery_digest bytea,
  pending_session bytea,
  pending_until timestamptz,
  last_step bigint NOT NULL DEFAULT -1,
  failures integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  CHECK (NOT enabled OR (epoch>0 AND encrypted_seed IS NOT NULL AND recovery_digest IS NOT NULL AND pending_until IS NULL))
);
CREATE TABLE gateway.security_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL CHECK (action IN ('password','prepare','enable','disable','challenge','recover')),
  outcome text NOT NULL CHECK (outcome IN ('success','denied','limited'))
);
GRANT SELECT,INSERT,UPDATE ON gateway.account_security TO opentoken_app;
GRANT INSERT (user_id,action,outcome) ON gateway.security_events TO opentoken_app;

-- Also revoke console sessions when the identity provider changes the password outside the console.
CREATE FUNCTION gateway.password_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO gateway.account_security AS s (user_id,epoch,changed_at) VALUES (NEW.id,1,clock_timestamp())
    ON CONFLICT (user_id) DO UPDATE SET epoch=s.epoch+1,changed_at=clock_timestamp(),
      pending_session=NULL,pending_until=NULL;
  INSERT INTO gateway.security_events(user_id,action,outcome) VALUES (NEW.id,'password','success');
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION gateway.password_changed() FROM PUBLIC;
CREATE TRIGGER opentoken_password_changed AFTER UPDATE ON auth.users FOR EACH ROW
  WHEN ((to_jsonb(OLD)->>'encrypted_password') IS DISTINCT FROM (to_jsonb(NEW)->>'encrypted_password'))
  EXECUTE FUNCTION gateway.password_changed();
