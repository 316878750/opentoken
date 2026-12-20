CREATE TABLE gateway.model_runtime_versions (
  model_id uuid NOT NULL REFERENCES gateway.models(id),
  version integer NOT NULL CHECK(version>0),
  settings jsonb NOT NULL CHECK(jsonb_typeof(settings)='object'),
  actor uuid NOT NULL,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 160),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(model_id,version)
);
ALTER TABLE gateway.usage_requests
  ADD COLUMN model_runtime_version integer CHECK(model_runtime_version>0),
  ADD COLUMN output_limit_snapshot integer CHECK(output_limit_snapshot BETWEEN 1 AND 128);

REVOKE ALL ON gateway.model_runtime_versions FROM PUBLIC,opentoken_app;

CREATE FUNCTION gateway.model_runtime(model uuid) RETURNS TABLE(version integer,settings jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.version,r.settings FROM gateway.model_runtime_versions r
  WHERE r.model_id=$1 ORDER BY r.version DESC LIMIT 1;
$$;

CREATE FUNCTION gateway.model_runtime_admin(actor_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN gateway.admin_role_for(actor_id) IN ('system_admin','operator') THEN jsonb_build_object(
    'canWrite',gateway.admin_role_for(actor_id)='system_admin',
    'items',coalesce((SELECT jsonb_agg(jsonb_build_object('id',m.id,'code',m.code,
      'maxOutput',m.max_output_tokens,'version',coalesce(r.version,0),'settings',r.settings) ORDER BY m.code)
      FROM gateway.models m LEFT JOIN LATERAL gateway.model_runtime(m.id) r ON true),'[]'::jsonb)
  ) END;
$$;

CREATE FUNCTION gateway.model_runtime_publish(actor_id uuid,event_id uuid,target uuid,expected integer,payload jsonb,why text,recent boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE revision integer; entry gateway.models%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin' OR recent IS NOT TRUE THEN RETURN 'forbidden'; END IF;
  SELECT * INTO entry FROM gateway.models WHERE id=target FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  SELECT coalesce(max(r.version),0) INTO revision FROM gateway.model_runtime_versions r WHERE r.model_id=target;
  IF revision IS DISTINCT FROM expected THEN RETURN 'conflict'; END IF;
  IF (payload->>'defaultOutput')::int>entry.max_output_tokens THEN RETURN 'limit'; END IF;
  IF entry.code='mock-text' AND (payload->>'adapter'<>'inherit' OR payload->>'reasoning'<>'inherit'
    OR payload->>'tokenField'<>'inherit' OR payload->'parameters'<>'{}'::jsonb) THEN RETURN 'mock'; END IF;
  INSERT INTO gateway.model_runtime_versions(model_id,version,settings,actor,reason)
    VALUES(target,revision+1,payload,actor_id,btrim(why));
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES(event_id,'model.runtime_publish','success','published',actor_id,
      jsonb_build_object('revision',revision+1,'model',entry.code));
  RETURN 'ok';
END $$;

REVOKE ALL ON FUNCTION gateway.model_runtime(uuid),gateway.model_runtime_admin(uuid),
  gateway.model_runtime_publish(uuid,uuid,uuid,integer,jsonb,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gateway.model_runtime(uuid),gateway.model_runtime_admin(uuid),
  gateway.model_runtime_publish(uuid,uuid,uuid,integer,jsonb,text,boolean) TO opentoken_app;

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
            'model.display','model.discount','user.profile','model.create','model.state','model.group_create','model.group_rename','model.group_state','model.rate_publish','model.runtime_publish',
            'redeem.issue','redeem.void','redeem.credit','user.state','user.role','user.delete','user.invite_started','user.invite_finished',
            'user.invite_reconciled','settings.publish','settings.rollback','pricing.publish','quota.publish','operations.publish','operations.purge','registration.publish') THEN e.action ELSE 'other' END AS action,
          e.outcome,CASE WHEN (CASE
            WHEN e.action IN ('pricing.publish','quota.publish','operations.publish','registration.publish','model.runtime_publish') THEN e.reason='published'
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
            WHEN e.action IN ('quota.publish','operations.publish','registration.publish','model.runtime_publish') THEN ARRAY['revision']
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
