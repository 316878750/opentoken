-- Weighted routing and automatic failover for managed channels.
-- A channel owns at most one route row per (model, group); several enabled
-- channels can serve the same pair and are selected by priority and weight.

ALTER TABLE gateway.channel_routes DROP CONSTRAINT channel_routes_pkey;
ALTER TABLE gateway.channel_routes ADD PRIMARY KEY (channel_id,model_id,group_id);
CREATE INDEX channel_routes_pair ON gateway.channel_routes(model_id,group_id);

-- Per-route failover counters. Written only by the application role during
-- request dispatch and settlement; never used for billing.
CREATE TABLE gateway.channel_failover (
  channel_id uuid NOT NULL,
  model_id uuid NOT NULL REFERENCES gateway.models(id) ON DELETE RESTRICT,
  group_id uuid NOT NULL REFERENCES gateway.pricing_groups(id) ON DELETE RESTRICT,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures>=0),
  cooldown_until timestamptz,
  last_failure_at timestamptz,
  last_success_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (channel_id,model_id,group_id),
  FOREIGN KEY (channel_id,model_id,group_id) REFERENCES gateway.channel_routes(channel_id,model_id,group_id) ON DELETE RESTRICT
);
REVOKE ALL ON gateway.channel_failover FROM PUBLIC,opentoken_app;
GRANT SELECT,INSERT,UPDATE ON gateway.channel_failover TO opentoken_app;

-- Expose routing policy and live failover state next to each runtime route.
CREATE OR REPLACE VIEW gateway.channel_runtime_routes AS
  SELECT r.*,v.credential_ref,v.credential_fingerprint,v.adapter,
    (c.enabled AND c.active_version_id=r.version_id AND r.current_binding) AS effective,
    coalesce((v.config->'policy'->>'priority')::integer,0) AS priority,
    coalesce((v.config->'policy'->>'weight')::integer,100) AS weight,
    coalesce((v.config->'policy'->>'automaticFailover')::boolean,false) AS automatic_failover,
    (v.config->'policy'->>'standbyChannelId')::uuid AS standby_channel_id,
    coalesce((v.config->'policy'->>'failoverThreshold')::integer,3) AS failover_threshold,
    coalesce((v.config->'policy'->>'failoverCooldownSeconds')::integer,60) AS failover_cooldown_seconds,
    CASE WHEN r.current_binding AND c.enabled AND c.active_version_id=r.version_id THEN
      (SELECT f.consecutive_failures FROM gateway.channel_failover f
        WHERE f.channel_id=r.channel_id AND f.model_id=r.model_id AND f.group_id=r.group_id)
    END AS consecutive_failures,
    CASE WHEN r.current_binding AND c.enabled AND c.active_version_id=r.version_id THEN
      (SELECT f.cooldown_until FROM gateway.channel_failover f
        WHERE f.channel_id=r.channel_id AND f.model_id=r.model_id AND f.group_id=r.group_id)
    END AS cooldown_until
  FROM gateway.channel_routes r JOIN gateway.channels c ON c.id=r.channel_id
    JOIN gateway.channel_versions v ON v.id=r.version_id;
REVOKE ALL ON gateway.channel_runtime_routes FROM PUBLIC,opentoken_app;
GRANT SELECT ON gateway.channel_runtime_routes TO opentoken_app;

-- Allow the application to record when a managed route was taken out of
-- rotation by automatic failover without exposing arbitrary other actions.
CREATE OR REPLACE FUNCTION gateway.audit_channel(actor uuid,event_id uuid,event_action text,event_outcome text,event_reason text,event_payload jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF event_action NOT IN ('channel.create','channel.edit','channel.probe_started','channel.probe_finished','channel.enable','channel.disable','channel.rollback','channel.failover') OR
    (gateway.admin_role_for(actor) IS DISTINCT FROM 'system_admin' AND NOT (
      event_action='channel.failover' AND event_outcome='success' AND event_reason IN ('failover_opened','failover_cleared') OR
      (event_outcome='denied' AND event_reason='channel_forbidden' AND event_action IN ('channel.enable','channel.disable','channel.rollback')) OR
      (event_action='channel.probe_finished' AND EXISTS (SELECT 1 FROM gateway.admin_audit_events a
        WHERE a.action='channel.probe_started' AND a.actor_user_id=actor AND a.request_id::text=event_payload->>'probeId')
    ))) THEN
    RAISE EXCEPTION 'Channel audit is restricted';
  END IF;
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES (event_id,event_action,event_outcome,event_reason,actor,event_payload);
END $$;
REVOKE ALL ON FUNCTION gateway.audit_channel(uuid,uuid,text,text,text,jsonb) FROM PUBLIC,opentoken_app;
GRANT EXECUTE ON FUNCTION gateway.audit_channel(uuid,uuid,text,text,text,jsonb) TO opentoken_app;

-- admin_write_model: tolerate several effective runtime routes per pair
-- (one per enabled channel) when checking cache probes and legacy ownership.
CREATE OR REPLACE FUNCTION gateway.admin_write_model(actor uuid,event_id uuid,operation text,payload jsonb,recent boolean,credentials jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  model_row gateway.models%ROWTYPE;
  group_row gateway.pricing_groups%ROWTYPE;
  old_rate gateway.model_rates%ROWTYPE;
  route_managed boolean;
  route_compatible boolean;
  cache_verified boolean;
  result_id uuid;
  effective_at timestamptz;
  model_code text := CASE operation WHEN 'rate-publish' THEN payload->>'model' ELSE payload->>'code' END;
  group_code text := CASE operation WHEN 'rate-publish' THEN payload->>'group' ELSE payload->>'code' END;
  enabled_state boolean := (payload->>'enabled')::boolean;
  model_context integer := (payload->>'maxContextTokens')::integer;
  model_output integer := (payload->>'maxOutputTokens')::integer;
  group_name text := payload->>'name';
  input_price bigint := (payload->>'inputMicros')::bigint;
  cache_price bigint := (payload->>'cacheMicros')::bigint;
  output_price bigint := (payload->>'outputMicros')::bigint;
  multiplier integer := (payload->>'multiplierBps')::integer;
  event_details jsonb := '{}'::jsonb;
  denied text;
BEGIN
  IF operation IS NULL OR operation NOT IN ('create','state','group-create','group-rename','group-state','rate-publish') THEN
    RAISE EXCEPTION 'Invalid model operation';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(961020034);
  <<change_model>>
  BEGIN
    IF gateway.admin_role_for(actor) IS DISTINCT FROM 'system_admin' THEN
      denied := 'model_forbidden'; EXIT change_model;
    END IF;
    IF (operation='rate-publish' OR (operation IN ('state','group-state') AND enabled_state)) AND recent IS DISTINCT FROM true THEN
      denied := 'admin_recent_auth_required'; EXIT change_model;
    END IF;
    IF operation='state' AND enabled_state THEN
      PERFORM pg_advisory_xact_lock_shared(961020032);
    END IF;
    PERFORM pg_advisory_xact_lock(961020036);

    IF operation LIKE 'group-%' THEN
      IF group_code IS NULL OR group_code !~ '^[a-z0-9][a-z0-9-]{0,39}$' THEN
        denied := 'invalid_request'; EXIT change_model;
      END IF;
      event_details := jsonb_build_object('group',group_code);
      SELECT * INTO group_row FROM gateway.pricing_groups WHERE code=group_code;
    ELSE
      IF model_code IS NULL OR model_code !~ '^[a-z0-9][a-z0-9-]{0,63}$' THEN
        denied := 'invalid_request'; EXIT change_model;
      END IF;
      event_details := jsonb_build_object('model',model_code);
      SELECT * INTO model_row FROM gateway.models WHERE code=model_code;
    END IF;
    IF operation IN ('state','group-state','rate-publish') AND
      (payload->>'reason' IS NULL OR length(btrim(payload->>'reason')) NOT BETWEEN 3 AND 160) THEN
      denied := 'invalid_request'; EXIT change_model;
    END IF;

    CASE operation
      WHEN 'create' THEN
        IF model_row.id IS NOT NULL OR model_code IN ('mock-text','openai-mini','compatible-chat') OR payload->>'reserved'='true' THEN
          denied := 'model_duplicate'; EXIT change_model;
        END IF;
        IF model_context IS NULL OR model_context NOT BETWEEN 128 AND 5000000 OR
          model_output IS NULL OR model_output NOT BETWEEN 1 AND 128 THEN
          denied := 'invalid_request'; EXIT change_model;
        END IF;
        INSERT INTO gateway.models(code,upstream_model,max_context_tokens,max_output_tokens,enabled,admin_managed)
          VALUES (model_code,model_code,model_context,model_output,false,true) RETURNING id INTO result_id;
        event_details := event_details || jsonb_build_object('maxContextTokens',model_context,'maxOutputTokens',model_output,'enabled',false);
      WHEN 'state' THEN
        IF model_row.id IS NULL THEN denied := 'model_not_found'; EXIT change_model; END IF;
        IF enabled_state IS NULL THEN denied := 'invalid_request'; EXIT change_model; END IF;
        IF NOT gateway.can_manage_model(model_row.id) THEN
          denied := 'legacy_model_managed'; EXIT change_model;
        END IF;
        IF enabled_state AND (EXISTS (SELECT 1 FROM gateway.stripe_sandbox WHERE enabled) OR NOT EXISTS (
          SELECT 1 FROM gateway.channel_runtime_routes cr
            JOIN gateway.pricing_groups g ON g.id=cr.group_id AND g.enabled
            JOIN gateway.model_rates r ON r.model_id=cr.model_id AND r.group_id=cr.group_id AND r.closed_at IS NULL
          WHERE cr.model_id=model_row.id AND cr.effective AND credentials->>cr.credential_ref=cr.credential_fingerprint
        )) THEN
          denied := 'model_route_required'; EXIT change_model;
        END IF;
        UPDATE gateway.models SET enabled=enabled_state,updated_at=clock_timestamp() WHERE id=model_row.id RETURNING id INTO result_id;
        event_details := event_details || jsonb_build_object('before',model_row.enabled,'after',enabled_state);
      WHEN 'group-create', 'group-rename' THEN
        IF group_name IS NULL OR length(btrim(group_name)) NOT BETWEEN 1 AND 80 THEN
          denied := 'invalid_request'; EXIT change_model;
        END IF;
        IF operation='group-create' THEN
          IF group_row.id IS NOT NULL THEN denied := 'model_group_duplicate'; EXIT change_model; END IF;
          INSERT INTO gateway.pricing_groups(code,name,enabled,admin_managed) VALUES (group_code,group_name,false,true)
            RETURNING id INTO result_id;
        ELSE
          IF group_row.id IS NULL THEN denied := 'model_group_not_found'; EXIT change_model; END IF;
          UPDATE gateway.pricing_groups SET name=group_name,admin_managed=true,updated_at=clock_timestamp()
            WHERE id=group_row.id RETURNING id INTO result_id;
        END IF;
        event_details := event_details || jsonb_build_object('before',group_row.name,'after',group_name);
      WHEN 'group-state' THEN
        IF group_row.id IS NULL THEN denied := 'model_group_not_found'; EXIT change_model; END IF;
        IF enabled_state IS NULL THEN denied := 'invalid_request'; EXIT change_model; END IF;
        UPDATE gateway.pricing_groups SET enabled=enabled_state,updated_at=clock_timestamp()
          WHERE id=group_row.id RETURNING id INTO result_id;
        event_details := event_details || jsonb_build_object('before',group_row.enabled,'after',enabled_state);
      WHEN 'rate-publish' THEN
        IF model_row.id IS NULL THEN denied := 'model_not_found'; EXIT change_model; END IF;
        SELECT * INTO group_row FROM gateway.pricing_groups WHERE code=group_code;
        IF group_row.id IS NULL THEN denied := 'model_group_not_found'; EXIT change_model; END IF;
        event_details := event_details || jsonb_build_object('group',group_code);
        -- Several enabled channels may serve this pair; the pair is managed
        -- when at least one route row claims it, and cache probes must cover
        -- every effective compatible route's latest binding.
        SELECT EXISTS (SELECT 1 FROM gateway.channel_routes cr WHERE cr.model_id=model_row.id AND cr.group_id=group_row.id)
          INTO route_managed;
        SELECT EXISTS (
          SELECT 1 FROM gateway.channel_runtime_routes cr
          WHERE cr.model_id=model_row.id AND cr.group_id=group_row.id AND cr.effective AND cr.adapter='compatible'
        ) INTO route_compatible;
        IF model_code='mock-text' OR (NOT route_managed AND NOT gateway.can_manage_model(model_row.id)) THEN
          denied := 'legacy_rate_managed'; EXIT change_model;
        END IF;
        IF input_price IS NULL OR input_price NOT BETWEEN 0 AND 999999999999999 OR
          cache_price IS NULL OR cache_price NOT BETWEEN 0 AND 999999999999999 OR
          output_price IS NULL OR output_price NOT BETWEEN 0 AND 999999999999999 OR
          (input_price=0 AND output_price=0) OR multiplier IS NULL OR multiplier NOT BETWEEN 1 AND 100000 OR
          NOT (payload ? 'expectedRateId') THEN
          denied := 'invalid_request'; EXIT change_model;
        END IF;
        SELECT * INTO old_rate FROM gateway.model_rates WHERE model_id=model_row.id AND group_id=group_row.id AND closed_at IS NULL;
        IF old_rate.id IS DISTINCT FROM (payload->>'expectedRateId')::uuid THEN
          denied := 'model_rate_changed'; EXIT change_model;
        END IF;
        IF input_price<>cache_price AND route_compatible THEN
          SELECT bool_and(coalesce((
            SELECT p.status='passed' AND p.cache_usage_verified
            FROM gateway.channel_versions v
            CROSS JOIN LATERAL jsonb_array_elements(v.config->'bindings') WITH ORDINALITY AS b(value,position)
            JOIN gateway.channel_probes p ON p.version_id=v.id AND p.binding=b.position-1
            WHERE v.id=cr.version_id AND b.value->>'model'=model_code AND b.value->>'group'=group_code
            ORDER BY p.started_at DESC,p.id DESC LIMIT 1
          ),false))
          INTO cache_verified
          FROM gateway.channel_runtime_routes cr
          WHERE cr.model_id=model_row.id AND cr.group_id=group_row.id AND cr.effective AND cr.adapter='compatible';
          IF NOT coalesce(cache_verified,false) THEN
            denied := 'model_cache_probe_required'; EXIT change_model;
          END IF;
        END IF;
        -- Extending a fully migrated model claims its new pair before a future environment seed can.
        IF NOT route_managed AND NOT model_row.admin_managed THEN
          UPDATE gateway.models SET admin_managed=true,updated_at=clock_timestamp() WHERE id=model_row.id;
          event_details := event_details || jsonb_build_object('adoptedModel',true);
        END IF;
        effective_at := clock_timestamp();
        UPDATE gateway.model_rates SET closed_at=effective_at,updated_at=effective_at WHERE id=old_rate.id;
        INSERT INTO gateway.model_rates(model_id,group_id,input_micros_per_mtok,cached_input_micros_per_mtok,
          output_micros_per_mtok,multiplier_bps,created_at,updated_at)
          VALUES (model_row.id,group_row.id,input_price,cache_price,output_price,multiplier,effective_at,effective_at)
          RETURNING id INTO result_id;
        event_details := event_details || jsonb_build_object('rateId',result_id,'previousRateId',old_rate.id,
          'before',CASE WHEN old_rate.id IS NOT NULL THEN jsonb_build_object('inputMicros',old_rate.input_micros_per_mtok::text,
            'cacheMicros',old_rate.cached_input_micros_per_mtok::text,'outputMicros',old_rate.output_micros_per_mtok::text,
            'multiplierBps',old_rate.multiplier_bps) END,
          'after',jsonb_build_object('inputMicros',input_price::text,'cacheMicros',cache_price::text,
            'outputMicros',output_price::text,'multiplierBps',multiplier));
    END CASE;
  END change_model;

  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES (event_id,'model.'||replace(operation,'-','_'),CASE WHEN denied IS NULL THEN 'success' ELSE 'denied' END,
      coalesce(denied,payload->>'reason',operation),actor,event_details);
  RETURN jsonb_build_object('id',result_id,'denied',denied);
END $$;
REVOKE ALL ON FUNCTION gateway.admin_write_model(uuid,uuid,text,jsonb,boolean,jsonb) FROM PUBLIC,opentoken_app;
GRANT EXECUTE ON FUNCTION gateway.admin_write_model(uuid,uuid,text,jsonb,boolean,jsonb) TO opentoken_app;

-- Allow a few more numeric operational fields for failover audit records.
CREATE OR REPLACE FUNCTION gateway.audit_safe_fields(fields jsonb,allowed_keys text[])
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb)
  FROM jsonb_each(CASE WHEN jsonb_typeof(fields)='object' THEN fields ELSE '{}'::jsonb END) AS f(key,value)
  WHERE key=ANY(allowed_keys) AND ((
    key IN ('codeId','operationId','receiptId','channelId','versionId','previousDraft','previousVersion','probeId','rateId','previousRateId')
    AND jsonb_typeof(value)='string' AND value#>>'{}' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  ) OR (
    key IN ('inputMicros','cacheMicros','outputMicros','amountMicros','multiplierBps','revision','revokedKeys','elapsedMs',
      'binding','bindings','maxContextTokens','maxOutputTokens','threshold','cooldownSeconds','failures')
    AND jsonb_typeof(value) IN ('string','number') AND value#>>'{}' ~ '^-?[0-9]{1,16}$'
  ) OR (
    key IN ('suspended','enabled','adoptedModel') AND jsonb_typeof(value)='boolean'
  ) OR (
    key IN ('role','requestedRole') AND (value='null'::jsonb OR value#>>'{}' IN ('system_admin','operator','auditor'))
  ));
$$;
REVOKE ALL ON FUNCTION gateway.audit_safe_fields(jsonb,text[]) FROM PUBLIC,opentoken_app;

-- Extend the redacted operation-log projection with the new failover events
-- while keeping the same safe-field whitelist for channel.* actions.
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
            'channel.probe_started','channel.probe_finished','channel.enable','channel.disable','channel.rollback','channel.failover',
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
            WHEN e.action='channel.failover' THEN e.reason IN ('failover_opened','failover_cleared')
            WHEN e.outcome='denied' THEN e.reason IN ('admin_recent_auth_required','channel_probe_required','channel_route_conflict',
              'channel_credential_changed','model_rate_changed','model_route_required','model_cache_probe_required','user_forbidden',
              'user_self_change','user_not_found','user_state_changed','user_role_changed','user_deleted','user_billing_open','user_ineligible')
            ELSE false END)
            THEN e.reason WHEN e.outcome='success' THEN 'recorded' ELSE 'rejected' END AS reason,
          gateway.audit_safe_fields(e.details,CASE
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
