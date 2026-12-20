CREATE TABLE gateway.registration_versions (
  version integer PRIMARY KEY CHECK(version>0),
  settings jsonb NOT NULL CHECK(jsonb_typeof(settings)='object'),
  actor uuid NOT NULL,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 160),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE gateway.registration_attempts (
  email_digest bytea NOT NULL CHECK(octet_length(email_digest)=32),
  eligible boolean NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX registration_attempts_time ON gateway.registration_attempts(occurred_at);
REVOKE ALL ON gateway.registration_versions,gateway.registration_attempts FROM PUBLIC,opentoken_app;

CREATE FUNCTION gateway.registration_config() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT coalesce((SELECT settings FROM gateway.registration_versions ORDER BY version DESC LIMIT 1),
    '{"mode":"invite","domains":[],"inviteEmail":false}'::jsonb);
$$;

CREATE FUNCTION gateway.registration_email_allowed(email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_array_length(settings->'domains')=0 OR settings->'domains' ? lower(split_part(email,'@',2))
  FROM gateway.registration_config() settings;
$$;

CREATE FUNCTION gateway.registration_admin(actor_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN gateway.admin_role_for(actor_id) IN ('system_admin','operator') THEN jsonb_build_object(
    'canWrite',gateway.admin_role_for(actor_id)='system_admin',
    'version',coalesce((SELECT max(version) FROM gateway.registration_versions),0),
    'settings',gateway.registration_config()
  ) END;
$$;

CREATE FUNCTION gateway.registration_publish(actor_id uuid,event_id uuid,expected integer,payload jsonb,why text,recent boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n integer;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin' OR recent IS NOT TRUE THEN RETURN 'forbidden'; END IF;
  PERFORM pg_advisory_xact_lock(961020043);
  SELECT coalesce(max(version),0) INTO n FROM gateway.registration_versions;
  IF n IS DISTINCT FROM expected THEN RETURN 'conflict'; END IF;
  INSERT INTO gateway.registration_versions(version,settings,actor,reason) VALUES(n+1,payload,actor_id,btrim(why));
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES(event_id,'registration.publish','success','published',actor_id,jsonb_build_object('revision',n+1));
  RETURN 'ok';
END $$;

CREATE FUNCTION gateway.registration_begin(email_address text,digest bytea,invite_digest bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE now_at timestamptz:=clock_timestamp(); attempts integer; recent integer; known boolean; eligible_request boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(961020043);
  IF gateway.registration_config()->>'mode'<>'public' THEN RETURN 'closed'; END IF;
  IF gateway.registration_email_allowed(email_address) IS NOT TRUE THEN RETURN 'domain'; END IF;
  DELETE FROM gateway.registration_attempts WHERE occurred_at<now_at-interval '1 day';
  SELECT count(*),count(*) FILTER(WHERE email_digest=digest AND occurred_at>=now_at-interval '1 minute')
    INTO attempts,recent FROM gateway.registration_attempts WHERE occurred_at>=now_at-interval '1 hour';
  IF attempts>=60 OR recent>0 OR (SELECT count(*) FROM gateway.registration_attempts
    WHERE email_digest=digest AND occurred_at>=now_at-interval '1 hour')>=3 THEN RETURN 'limited'; END IF;
  SELECT EXISTS(SELECT 1 FROM gateway.registration_attempts WHERE email_digest=digest AND eligible) INTO known;
  eligible_request := NOT EXISTS(SELECT 1 FROM gateway.admin_user_invites WHERE email_digest=invite_digest AND status<>'failed')
    AND NOT EXISTS(SELECT 1 FROM auth.users a WHERE lower(a.email)=email_address
      AND (NOT known OR a.email_confirmed_at IS NOT NULL OR a.deleted_at IS NOT NULL OR a.banned_until>now_at));
  INSERT INTO gateway.registration_attempts(email_digest,eligible) VALUES(digest,eligible_request);
  RETURN CASE WHEN eligible_request THEN 'ok' ELSE 'existing' END;
END $$;

REVOKE ALL ON FUNCTION gateway.registration_config(),gateway.registration_email_allowed(text),
  gateway.registration_admin(uuid),gateway.registration_publish(uuid,uuid,integer,jsonb,text,boolean),
  gateway.registration_begin(text,bytea,bytea) FROM PUBLIC,opentoken_app;
GRANT EXECUTE ON FUNCTION gateway.registration_config(),gateway.registration_admin(uuid),
  gateway.registration_publish(uuid,uuid,integer,jsonb,text,boolean),gateway.registration_begin(text,bytea,bytea) TO opentoken_app;

CREATE OR REPLACE FUNCTION gateway.admin_begin_user_invite(actor uuid,event_id uuid,operation_id uuid,recipient text,recipient_digest bytea)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  entry gateway.admin_user_invites%ROWTYPE;
  denied text;
  actor_role text;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  actor_role := gateway.admin_role_for(actor);
  <<authorize_invite>>
  BEGIN
    IF actor_role IS NULL OR actor_role NOT IN ('system_admin','operator') THEN denied := 'user_forbidden'; EXIT authorize_invite; END IF;
    IF recipient IS NULL OR length(recipient)>254 OR position('@' IN recipient)<2 OR octet_length(recipient_digest) IS DISTINCT FROM 32 THEN
      denied := 'invalid_request'; EXIT authorize_invite;
    END IF;
    SELECT * INTO entry FROM gateway.admin_user_invites WHERE id=operation_id;
    IF entry.id IS NOT NULL AND (entry.actor_user_id<>actor OR entry.email_digest<>recipient_digest) THEN
      denied := 'invite_conflict'; EXIT authorize_invite;
    END IF;
    IF entry.id IS NULL THEN
      SELECT * INTO entry FROM gateway.admin_user_invites WHERE email_digest=recipient_digest AND status<>'failed';
    END IF;
    IF entry.id IS NULL THEN
      PERFORM pg_advisory_xact_lock_shared(961020043);
      IF gateway.registration_email_allowed(recipient) IS NOT TRUE THEN denied := 'invite_domain'; EXIT authorize_invite; END IF;
      IF EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email)=recipient) THEN denied := 'invite_account_exists'; EXIT authorize_invite; END IF;
      INSERT INTO gateway.admin_user_invites(id,actor_user_id,email_digest,status) VALUES (operation_id,actor,recipient_digest,'pending')
        ON CONFLICT DO NOTHING;
      IF FOUND THEN EXIT authorize_invite; END IF;
      SELECT * INTO entry FROM gateway.admin_user_invites WHERE id=operation_id OR (email_digest=recipient_digest AND status<>'failed')
        ORDER BY (id=operation_id) DESC LIMIT 1;
    END IF;
    denied := CASE
      WHEN entry.id IS NULL OR entry.email_digest<>recipient_digest OR (entry.id=operation_id AND entry.actor_user_id<>actor) THEN 'invite_conflict'
      WHEN entry.status='issued' THEN 'invite_already_issued'
      WHEN entry.status='failed' THEN 'invite_failed'
      WHEN entry.status='pending' AND entry.started_at>clock_timestamp()-interval '30 seconds' THEN 'invite_pending'
      ELSE 'invite_unknown' END;
  END authorize_invite;

  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES (event_id,'user.invite_started',CASE WHEN denied IS NULL THEN 'success' ELSE 'denied' END,
      coalesce(denied,'started'),actor,jsonb_build_object('operationId',operation_id));
  IF actor_role='operator' AND (denied='invite_account_exists' OR
    (entry.actor_user_id<>actor AND denied IN ('invite_already_issued','invite_pending','invite_unknown'))) THEN
    RETURN 'invite_recipient_unavailable';
  END IF;
  RETURN denied;
END $$;

CREATE OR REPLACE FUNCTION gateway.admin_list_operation_events(actor uuid,filters jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  actor_role text := gateway.admin_role_for(actor);
  cursor_id uuid := (filters->>'cursor')::uuid;
  from_at timestamptz := (filters->>'from')::timestamptz;
  to_at timestamptz := (filters->>'to')::timestamptz;
  actor_filter uuid := (filters->>'actorId')::uuid;
  event_filter uuid := (filters->>'requestId')::uuid;
  object_filter text := filters->>'object';
  page_size int := (filters->>'limit')::int;
BEGIN
  IF actor_role IS NULL THEN RETURN NULL; END IF;
  IF page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'Invalid log page size'; END IF;
  RETURN coalesce((
    SELECT jsonb_agg(item ORDER BY item."occurredAt" DESC,item."requestId" DESC) FROM (
      SELECT visible."requestId",visible."occurredAt",visible."actorId",visible."targetId",visible.source,
        visible.action,visible.outcome,visible.reason,visible.fields
          || CASE WHEN visible.action='operations.purge' THEN jsonb_build_object(
            'removed',visible.details->'removed','retentionDays',visible.details->'retentionDays') ELSE '{}'::jsonb END
          || CASE WHEN change.before_value IS NOT NULL THEN jsonb_build_object('before',change.before_value) ELSE '{}'::jsonb END
          || CASE WHEN change.after_value IS NOT NULL THEN jsonb_build_object('after',change.after_value) ELSE '{}'::jsonb END AS details
      FROM (
        SELECT e.request_id AS "requestId",e.occurred_at AS "occurredAt",e.actor_user_id AS "actorId",
          e.target_user_id AS "targetId",CASE WHEN e.actor_user_id IS NULL THEN 'database' ELSE 'account' END AS source,
          CASE WHEN e.action IN ('admin.page','admin.session','admin.role_change','channel.create','channel.edit',
            'channel.probe_started','channel.probe_finished','channel.enable','channel.disable','channel.rollback','channel.failover',
            'model.display','model.discount','user.profile','model.create','model.state','model.group_create','model.group_rename','model.group_state','model.rate_publish',
            'redeem.issue','redeem.void','redeem.credit','user.state','user.role','user.delete','user.invite_started','user.invite_finished',
            'user.invite_reconciled','settings.publish','settings.rollback','pricing.publish','quota.publish','operations.publish','operations.purge','registration.publish') THEN e.action ELSE 'other' END AS action,
          e.outcome,CASE WHEN (CASE
            WHEN e.action IN ('pricing.publish','quota.publish','operations.publish','registration.publish') THEN e.reason='published'
            WHEN e.action='operations.purge' THEN e.reason='purged'
            WHEN e.action IN ('admin.page','admin.session') THEN e.reason IN ('granted','role_required')
            WHEN e.action IN ('model.display','model.discount','user.profile') THEN e.reason IN ('create','edit','delete')
            WHEN e.action='admin.role_change' THEN e.reason IN ('revoked','bootstrap','assigned','account_ineligible','last_admin','first_admin_required')
            WHEN e.action IN ('redeem.issue','redeem.void','redeem.credit') THEN e.reason IN ('issued','voided','credited',
              'invalid_expiry','issue_conflict','forbidden','operator_daily_limit','operator_single_limit','code_not_found','code_redeemed','code_expired')
            WHEN e.action='user.invite_started' THEN e.reason='started'
            WHEN e.action='user.invite_finished' THEN e.reason IN ('issued','failed','unknown')
            WHEN e.action='user.invite_reconciled' THEN e.reason IN ('auth_account_found','auth_account_absent')
            WHEN e.action IN ('channel.create','channel.edit','channel.probe_started') THEN e.reason IN ('draft_saved','test_started')
            WHEN e.action='channel.probe_finished' THEN e.reason IN ('passed','timeout','auth_failed','model_unavailable','upstream_unavailable','unverified')
            WHEN e.action='channel.failover' THEN e.reason IN ('failover_opened','failover_cleared','runtime_auth_failed','probe_auth_failed','probe_recovered')
            WHEN e.outcome='denied' THEN e.reason IN ('admin_recent_auth_required','channel_probe_required','channel_route_conflict',
              'channel_credential_changed','model_rate_changed','model_route_required','model_cache_probe_required','user_forbidden',
              'user_self_change','user_not_found','user_state_changed','user_role_changed','user_deleted','user_billing_open','user_ineligible')
            ELSE false END)
            THEN e.reason WHEN e.outcome='success' THEN 'recorded' ELSE 'rejected' END AS reason,
          gateway.audit_safe_fields(e.details,CASE
            WHEN e.action IN ('quota.publish','operations.publish','registration.publish') THEN ARRAY['revision']
            WHEN e.action='operations.purge' THEN ARRAY['revision']
            WHEN e.action='pricing.publish' THEN ARRAY['version']
            WHEN starts_with(e.action,'channel.') THEN ARRAY['channelId','versionId','previousDraft','previousVersion','probeId','elapsedMs','binding','bindings','threshold','cooldownSeconds','failures']
            WHEN starts_with(e.action,'redeem.') THEN ARRAY['codeId','receiptId','operationId','amountMicros']
            WHEN starts_with(e.action,'model.') THEN ARRAY['rateId','previousRateId','maxContextTokens','maxOutputTokens','enabled','adoptedModel']
            WHEN starts_with(e.action,'user.') THEN ARRAY['operationId','revision','revokedKeys']
            WHEN e.action='admin.role_change' THEN ARRAY['requestedRole']
            ELSE ARRAY[]::text[] END)
            || jsonb_strip_nulls(jsonb_build_object('modelId',m.id,'groupId',g.id)) AS fields,e.details,
          m.code AS model_code,g.code AS group_code
        FROM gateway.admin_audit_events e
        LEFT JOIN gateway.models m ON starts_with(e.action,'model.') AND m.code=e.details->>'model'
        LEFT JOIN gateway.pricing_groups g ON starts_with(e.action,'model.') AND g.code=e.details->>'group'
        WHERE (actor_role<>'operator' OR e.actor_user_id=actor)
          AND (actor_filter IS NULL OR e.actor_user_id=actor_filter)
          AND (event_filter IS NULL OR e.request_id=event_filter)
          AND (from_at IS NULL OR e.occurred_at>=from_at) AND (to_at IS NULL OR e.occurred_at<to_at)
          AND (filters->>'outcome' IS NULL OR e.outcome=filters->>'outcome')
          AND (cursor_id IS NULL OR (e.occurred_at,e.request_id)<(
            SELECT c.occurred_at,c.request_id FROM gateway.admin_audit_events c
            WHERE c.request_id=cursor_id AND (actor_role<>'operator' OR c.actor_user_id=actor)))
      ) visible
      CROSS JOIN LATERAL (SELECT gateway.settings_audit_change(visible.details->'before',visible.action) AS before_value,
        gateway.settings_audit_change(visible.details->'after',visible.action) AS after_value) change
      WHERE (filters->>'action' IS NULL OR visible.action=filters->>'action')
        AND (object_filter IS NULL OR visible."targetId"::text=object_filter OR object_filter IN
          (visible.fields->>'channelId',visible.fields->>'codeId',visible.fields->>'operationId',
            visible.fields->>'receiptId',visible.fields->>'rateId',visible.fields->>'modelId',visible.fields->>'groupId',
            visible.model_code,visible.group_code))
      ORDER BY visible."occurredAt" DESC,visible."requestId" DESC LIMIT page_size+1
    ) item
  ),'[]'::jsonb);
END $$;
