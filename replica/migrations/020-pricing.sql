-- Environment route identity and upstream quote stay pinned when an administrator
-- explicitly publishes a separate retail price. Existing requests retain rate_id.
ALTER TABLE gateway.model_rates ADD COLUMN source_rate_id uuid;
ALTER TABLE gateway.model_rates ADD CONSTRAINT pricing_source_pair
  FOREIGN KEY(source_rate_id,group_id,model_id) REFERENCES gateway.model_rates(id,group_id,model_id);

CREATE TABLE gateway.pricing_versions (
  version integer PRIMARY KEY CHECK(version>0),
  policy jsonb NOT NULL CHECK(jsonb_typeof(policy)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor uuid NOT NULL, reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 160)
);
REVOKE ALL ON gateway.pricing_versions FROM PUBLIC,opentoken_app;

CREATE FUNCTION gateway.pricing_admin(actor_id uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN gateway.admin_role_for(actor_id) IN ('system_admin','operator') THEN
    jsonb_build_object('version',coalesce((SELECT max(version) FROM gateway.pricing_versions),0),
      'policy',(SELECT policy FROM gateway.pricing_versions ORDER BY version DESC LIMIT 1),
      'history',coalesce((SELECT jsonb_agg(jsonb_build_object('version',v.version,'createdAt',v.created_at) ORDER BY version DESC)
        FROM (SELECT version,created_at FROM gateway.pricing_versions ORDER BY version DESC LIMIT 20) v),'[]'::jsonb)) END;
$$;

-- Only the relevant user's overrides enter the request path.
CREATE FUNCTION gateway.group_terms(uid uuid) RETURNS TABLE(group_id uuid,allowed boolean,bps integer,priority integer,description text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH current_policy AS (SELECT (SELECT policy FROM gateway.pricing_versions ORDER BY version DESC LIMIT 1) AS p)
  SELECT g.id,coalesce((r->>'allowed')::boolean,(b->>'selectable')::boolean,true),
    coalesce((r->>'bps')::integer,(b->>'bps')::integer),
    CASE WHEN (p->>'auto')::boolean THEN (b->>'priority')::integer END,b->>'description'
  FROM gateway.pricing_groups g CROSS JOIN current_policy
  LEFT JOIN LATERAL jsonb_array_elements(p->'groups') b ON b->>'group'=g.code
  LEFT JOIN LATERAL jsonb_array_elements(p->'members') u ON u->>'id'=uid::text
  LEFT JOIN LATERAL jsonb_array_elements(p->'rules') r ON r->>'from'=u->>'group' AND r->>'to'=g.code
  WHERE g.enabled;
$$;

CREATE FUNCTION gateway.pricing_publish(actor_id uuid,event_id uuid,expected integer,payload jsonb,why text,recent boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  n integer;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin' THEN RETURN 'forbidden'; END IF;
  IF recent IS NOT TRUE THEN RETURN 'recent'; END IF;
  PERFORM pg_advisory_xact_lock(961020036);
  SELECT coalesce(max(version),0) INTO n FROM gateway.pricing_versions;
  IF n IS DISTINCT FROM expected THEN RETURN 'conflict'; END IF;
  IF EXISTS (SELECT 1 FROM (
    SELECT e->>'group' code FROM jsonb_array_elements(payload->'groups') e UNION
    SELECT e->>'group' FROM jsonb_array_elements(payload->'members') e UNION
    SELECT e->>'from' FROM jsonb_array_elements(payload->'rules') e UNION
    SELECT e->>'to' FROM jsonb_array_elements(payload->'rules') e
  ) x LEFT JOIN gateway.pricing_groups g USING(code) WHERE g.id IS NULL) THEN RETURN 'group'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(payload->'members') m
    LEFT JOIN auth.users u ON u.id=(m->>'id')::uuid LEFT JOIN gateway.account_states s ON s.user_id=u.id
    WHERE u.id IS NULL OR u.deleted_at IS NOT NULL OR s.deleted_at IS NOT NULL) THEN RETURN 'member'; END IF;
  INSERT INTO gateway.pricing_versions(version,policy,actor,reason) VALUES(n+1,payload,actor_id,btrim(why));
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES(event_id,'pricing.publish','success','published',actor_id,jsonb_build_object('version',n+1));
  RETURN 'ok';
END $$;

CREATE FUNCTION gateway.pricing_environment(actor_id uuid,event_id uuid,payload jsonb,recent boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  prev gateway.model_rates%ROWTYPE;
  published uuid;
  at_time timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin' THEN RETURN 'forbidden'; END IF;
  IF recent IS NOT TRUE THEN RETURN 'recent'; END IF;
  PERFORM pg_advisory_xact_lock(961020036);
  SELECT r.* INTO prev FROM gateway.model_rates r JOIN gateway.models m ON m.id=r.model_id
    JOIN gateway.pricing_groups g ON g.id=r.group_id
    WHERE m.code=payload->>'model' AND m.code<>'mock-text' AND NOT m.admin_managed
      AND g.code=payload->>'group' AND r.id=(payload->>'expectedRateId')::uuid AND r.closed_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM gateway.channel_routes c WHERE c.model_id=m.id AND c.group_id=g.id)
    FOR UPDATE OF r;
  IF NOT FOUND THEN RETURN 'conflict'; END IF;
  -- Do not introduce a cache differential without evidence of cache usage.
  IF payload->>'inputMicros'<>payload->>'cacheMicros' AND EXISTS (
    SELECT 1 FROM gateway.model_rates WHERE id=coalesce(prev.source_rate_id,prev.id)
      AND input_micros_per_mtok=cached_input_micros_per_mtok)
    THEN RETURN 'cache'; END IF;
  at_time:=clock_timestamp();
  UPDATE gateway.model_rates SET closed_at=at_time,updated_at=at_time WHERE id=prev.id;
  INSERT INTO gateway.model_rates(group_id,model_id,source_rate_id,input_micros_per_mtok,cached_input_micros_per_mtok,
    output_micros_per_mtok,multiplier_bps,created_at,updated_at)
    VALUES(prev.group_id,prev.model_id,coalesce(prev.source_rate_id,prev.id),(payload->>'inputMicros')::bigint,
      (payload->>'cacheMicros')::bigint,(payload->>'outputMicros')::bigint,(payload->>'multiplierBps')::integer,at_time,at_time)
    RETURNING id INTO published;
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES(event_id,'model.rate_publish','success',payload->>'reason',actor_id,jsonb_build_object(
      'model',payload->>'model','group',payload->>'group','rateId',published,'previousRateId',prev.id));
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION gateway.pricing_admin(uuid),gateway.group_terms(uuid),gateway.pricing_publish(uuid,uuid,integer,jsonb,text,boolean),
  gateway.pricing_environment(uuid,uuid,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gateway.pricing_admin(uuid),gateway.group_terms(uuid),gateway.pricing_publish(uuid,uuid,integer,jsonb,text,boolean),
  gateway.pricing_environment(uuid,uuid,jsonb,boolean) TO opentoken_app;

-- Extend the redacted audit projection, without exposing the policy or member IDs.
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
          || CASE WHEN change.before_value IS NOT NULL THEN jsonb_build_object('before',change.before_value) ELSE '{}'::jsonb END
          || CASE WHEN change.after_value IS NOT NULL THEN jsonb_build_object('after',change.after_value) ELSE '{}'::jsonb END AS details
      FROM (
        SELECT e.request_id AS "requestId",e.occurred_at AS "occurredAt",e.actor_user_id AS "actorId",
          e.target_user_id AS "targetId",CASE WHEN e.actor_user_id IS NULL THEN 'database' ELSE 'account' END AS source,
          CASE WHEN e.action IN ('admin.page','admin.session','admin.role_change','channel.create','channel.edit',
            'channel.probe_started','channel.probe_finished','channel.enable','channel.disable','channel.rollback',
            'model.display','model.discount','user.profile','model.create','model.state','model.group_create','model.group_rename','model.group_state','model.rate_publish',
            'redeem.issue','redeem.void','redeem.credit','user.state','user.role','user.delete','user.invite_started','user.invite_finished',
            'user.invite_reconciled','settings.publish','settings.rollback','pricing.publish') THEN e.action ELSE 'other' END AS action,
          e.outcome,CASE WHEN (CASE
            WHEN e.action='pricing.publish' THEN e.reason='published'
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
            WHEN e.outcome='denied' THEN e.reason IN ('admin_recent_auth_required','channel_probe_required','channel_route_conflict',
              'channel_credential_changed','model_rate_changed','model_route_required','model_cache_probe_required','user_forbidden',
              'user_self_change','user_not_found','user_state_changed','user_role_changed','user_deleted','user_billing_open','user_ineligible')
            ELSE false END)
            THEN e.reason WHEN e.outcome='success' THEN 'recorded' ELSE 'rejected' END AS reason,
          gateway.audit_safe_fields(e.details,CASE
            WHEN e.action='pricing.publish' THEN ARRAY['version']
            WHEN starts_with(e.action,'channel.') THEN ARRAY['channelId','versionId','previousDraft','previousVersion','probeId','elapsedMs','binding','bindings']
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
