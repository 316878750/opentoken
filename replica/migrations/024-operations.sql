CREATE TABLE gateway.operations_versions (
  version integer PRIMARY KEY CHECK(version>0),
  settings jsonb NOT NULL CHECK(jsonb_typeof(settings)='object'),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 160),
  actor uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE gateway.invite_rewards (
  operation_id uuid PRIMARY KEY REFERENCES gateway.admin_user_invites(id),
  recipient uuid UNIQUE NOT NULL,
  referrer uuid NOT NULL CHECK(referrer<>recipient),
  recipient_micros bigint NOT NULL CHECK(recipient_micros BETWEEN 0 AND 100000000),
  referrer_micros bigint NOT NULL CHECK(referrer_micros BETWEEN 0 AND 100000000),
  CHECK(recipient_micros>0 OR referrer_micros>0),
  granted_at timestamptz
);
REVOKE ALL ON gateway.operations_versions,gateway.invite_rewards FROM PUBLIC,opentoken_app;

ALTER TABLE gateway.wallet_entries DROP CONSTRAINT wallet_entries_check;
ALTER TABLE gateway.wallet_entries ADD COLUMN grant_key text UNIQUE;
ALTER TABLE gateway.wallet_entries ADD CONSTRAINT wallet_entries_shape CHECK (
  (grant_key IS NULL AND (
    (kind='usage' AND request_id IS NOT NULL AND redeem_code_id IS NULL AND refund_id IS NULL AND delta_micros<=0)
    OR (kind='redemption' AND request_id IS NULL AND redeem_code_id IS NOT NULL AND refund_id IS NULL AND delta_micros>0)
    OR (request_id IS NULL AND redeem_code_id IS NULL AND refund_id IS NOT NULL AND (
      (kind='stripe_refund' AND delta_micros<0) OR (kind='stripe_refund_reversal' AND delta_micros>0)
    ))
  )) OR (
    kind IN ('welcome_credit','invite_credit','referral_credit') AND grant_key IS NOT NULL
    AND request_id IS NULL AND redeem_code_id IS NULL AND refund_id IS NULL AND delta_micros>0
  )
);

CREATE OR REPLACE FUNCTION gateway.track_wallet_credit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.kind IN ('redemption','welcome_credit','invite_credit','referral_credit') THEN
    INSERT INTO gateway.wallet_credit_lots(entry_id,user_id,credited_at,remaining_micros)
    VALUES (NEW.id,NEW.user_id,NEW.created_at,NEW.delta_micros);
  ELSIF NEW.kind='usage' THEN
    PERFORM gateway.allocate_wallet_usage(NEW.user_id,-NEW.delta_micros);
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION gateway.operations_config() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT coalesce((SELECT settings FROM gateway.operations_versions ORDER BY version DESC LIMIT 1),
    '{"welcome":"0","low":"0","invite":"0","referral":"0","units":null,"retentionDays":null}'::jsonb);
$$;

CREATE FUNCTION gateway.operations_public() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('low',s->>'low','units',s->'units') FROM gateway.operations_config() s;
$$;

CREATE FUNCTION gateway.operations_admin(actor_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN gateway.admin_role_for(actor_id) IN ('system_admin','operator') THEN jsonb_build_object(
    'canWrite',gateway.admin_role_for(actor_id)='system_admin',
    'version',coalesce((SELECT max(version) FROM gateway.operations_versions),0),
    'settings',gateway.operations_config(),
    'eligible',(SELECT count(*) FROM gateway.login_events
      WHERE occurred_at<statement_timestamp()-make_interval(days=>(gateway.operations_config()->>'retentionDays')::int))
  ) END;
$$;

CREATE FUNCTION gateway.operations_change(actor_id uuid,event_id uuid,expected integer,payload jsonb,why text,recent boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n integer; days integer; removed integer;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin' OR recent IS NOT TRUE
    THEN RETURN jsonb_build_object('result','forbidden'); END IF;
  PERFORM pg_advisory_xact_lock(961020042);
  SELECT coalesce(max(version),0) INTO n FROM gateway.operations_versions;
  IF n IS DISTINCT FROM expected THEN RETURN jsonb_build_object('result','conflict'); END IF;
  IF payload IS NOT NULL THEN
    INSERT INTO gateway.operations_versions(version,settings,reason,actor) VALUES (n+1,payload,btrim(why),actor_id);
    INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
      VALUES(event_id,'operations.publish','success','published',actor_id,jsonb_build_object('revision',n+1));
    RETURN jsonb_build_object('result','ok','version',n+1);
  END IF;
  days:=(gateway.operations_config()->>'retentionDays')::int;
  IF days IS NULL THEN RETURN jsonb_build_object('result','retention_disabled'); END IF;
  DELETE FROM gateway.login_events WHERE request_id IN (
    SELECT request_id FROM gateway.login_events
    WHERE occurred_at<statement_timestamp()-make_interval(days=>days) ORDER BY occurred_at,request_id LIMIT 5000
  );
  GET DIAGNOSTICS removed=ROW_COUNT;
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES(event_id,'operations.purge','success','purged',actor_id,jsonb_build_object('revision',n,'removed',removed,'retentionDays',days,'changeReason',btrim(why)));
  RETURN jsonb_build_object('result','ok','version',n,'removed',removed);
END $$;

CREATE FUNCTION gateway.operations_record_invite(actor_id uuid,operation uuid,invited uuid,referrer_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE settings jsonb:=gateway.operations_config(); recipient_amount bigint; referrer_amount bigint;
BEGIN
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin'
    OR NOT EXISTS(SELECT 1 FROM gateway.admin_user_invites WHERE id=operation AND actor_user_id=actor_id AND status='issued')
    OR gateway.account_access(referrer_id) IS NULL OR invited=referrer_id
    THEN RAISE EXCEPTION 'Invitation reward attribution rejected'; END IF;
  recipient_amount:=(settings->>'invite')::bigint;
  referrer_amount:=(settings->>'referral')::bigint;
  IF recipient_amount>0 OR referrer_amount>0 THEN
    INSERT INTO gateway.invite_rewards(operation_id,recipient,referrer,recipient_micros,referrer_micros)
      VALUES(operation,invited,referrer_id,recipient_amount,referrer_amount)
      ON CONFLICT DO NOTHING;
  END IF;
END $$;

CREATE FUNCTION gateway.operations_credit(uid uuid,category text,amount bigint,event_key text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF amount<=0 THEN RETURN; END IF;
  INSERT INTO gateway.wallet_entries(user_id,kind,delta_micros,grant_key) VALUES(uid,category,amount,event_key)
    ON CONFLICT(grant_key) DO NOTHING;
  IF FOUND THEN
    UPDATE gateway.wallets SET balance_micros=balance_micros+amount,updated_at=clock_timestamp() WHERE user_id=uid;
  END IF;
END $$;

CREATE FUNCTION gateway.operations_login(uid uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE reward gateway.invite_rewards%ROWTYPE; welcome_amount bigint; welcome_since timestamptz; created timestamptz; is_new boolean;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020037,hashtext(uid::text));
  IF gateway.account_access(uid) IS NULL THEN RETURN; END IF;
  -- INSERT's unique key serializes concurrent first logins. Only the winner
  -- issues grants in the same transaction that creates the wallet.
  INSERT INTO gateway.wallets(user_id) VALUES(uid) ON CONFLICT DO NOTHING;
  is_new:=FOUND;
  IF NOT is_new THEN RETURN; END IF;
  SELECT created_at INTO created FROM auth.users WHERE id=uid;
  SELECT min(created_at) INTO welcome_since FROM gateway.operations_versions WHERE (settings->>'welcome')::bigint>0;
  welcome_amount:=(gateway.operations_config()->>'welcome')::bigint;
  IF created>=welcome_since THEN PERFORM gateway.operations_credit(uid,'welcome_credit',welcome_amount,'welcome:'||uid); END IF;
  SELECT * INTO reward FROM gateway.invite_rewards WHERE recipient=uid AND granted_at IS NULL FOR UPDATE;
  IF FOUND THEN PERFORM pg_advisory_xact_lock_shared(961020037,hashtext(reward.referrer::text)); END IF;
  IF reward.operation_id IS NOT NULL AND gateway.account_access(reward.referrer) IS NOT NULL
    AND EXISTS(SELECT 1 FROM gateway.wallets WHERE user_id=reward.referrer) THEN
    PERFORM gateway.operations_credit(uid,'invite_credit',reward.recipient_micros,'invite:'||reward.operation_id);
    PERFORM gateway.operations_credit(reward.referrer,'referral_credit',reward.referrer_micros,'referral:'||reward.operation_id);
    UPDATE gateway.invite_rewards SET granted_at=clock_timestamp() WHERE operation_id=reward.operation_id;
  END IF;
END $$;

REVOKE ALL ON FUNCTION gateway.operations_config(),gateway.operations_public(),gateway.operations_admin(uuid),
 gateway.operations_change(uuid,uuid,integer,jsonb,text,boolean),gateway.operations_record_invite(uuid,uuid,uuid,uuid),
 gateway.operations_credit(uuid,text,bigint,text),gateway.operations_login(uuid) FROM PUBLIC,opentoken_app;
GRANT EXECUTE ON FUNCTION gateway.operations_public(),gateway.operations_admin(uuid),
 gateway.operations_change(uuid,uuid,integer,jsonb,text,boolean),gateway.operations_record_invite(uuid,uuid,uuid,uuid),
 gateway.operations_login(uuid) TO opentoken_app;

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
            'user.invite_reconciled','settings.publish','settings.rollback','pricing.publish','quota.publish','operations.publish','operations.purge') THEN e.action ELSE 'other' END AS action,
          e.outcome,CASE WHEN (CASE
            WHEN e.action IN ('pricing.publish','quota.publish','operations.publish') THEN e.reason='published'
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
            WHEN e.action IN ('quota.publish','operations.publish') THEN ARRAY['revision']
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
