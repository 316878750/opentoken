ALTER TABLE gateway.usage_requests
  ADD COLUMN execution_outcome text CHECK(execution_outcome IN ('success','error'));

-- Preserve the disposition returned by the gateway even if accounting is later resolved by an operator.
CREATE FUNCTION gateway.request_outcome(recorded text, billing_state text, terminal text, duration integer)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(recorded, CASE
    WHEN billing_state='settled' AND duration IS NOT NULL THEN 'success'
    WHEN terminal IN ('upstream_rejected','upstream_uncertain','release_uncertain','usage_outside_quote','settlement_uncertain') THEN 'error'
  END);
$$;
REVOKE ALL ON FUNCTION gateway.request_outcome(text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gateway.request_outcome(text,text,text,integer) TO opentoken_app;

-- Caller holds the same lock as billing maintenance. This scan only writes alert observations.
CREATE FUNCTION gateway.refresh_billing_alerts(scan_time timestamptz) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE alert_count integer;
BEGIN
    WITH ledger AS (
        SELECT user_id, sum(delta_micros) AS balance FROM gateway.wallet_entries GROUP BY user_id
    ), wallet_holds AS (
        SELECT user_id, sum(reserved_micros) AS held FROM gateway.usage_requests
        WHERE status IN ('reserved', 'dispatched', 'review') GROUP BY user_id
    ), key_totals AS (
        SELECT key_id,
            sum(reserved_micros) FILTER (WHERE status IN ('reserved', 'dispatched', 'review')) AS held,
            sum(charged_micros) FILTER (WHERE status = 'settled') AS spent
        FROM gateway.usage_requests GROUP BY key_id
    ), issues(kind, entity_id, expected, actual) AS MATERIALIZED (
        SELECT 'wallet_balance', w.user_id, coalesce(l.balance, 0), w.balance_micros
        FROM gateway.wallets w LEFT JOIN ledger l USING (user_id) WHERE w.balance_micros <> coalesce(l.balance, 0)
        UNION ALL
        SELECT 'wallet_hold', w.user_id, coalesce(h.held, 0), w.held_micros
        FROM gateway.wallets w LEFT JOIN wallet_holds h USING (user_id) WHERE w.held_micros <> coalesce(h.held, 0)
        UNION ALL
        SELECT 'key_hold', k.id, coalesce(t.held, 0), k.held_micros
        FROM gateway.api_keys k LEFT JOIN key_totals t ON t.key_id = k.id WHERE k.held_micros <> coalesce(t.held, 0)
        UNION ALL
        SELECT 'key_spent', k.id, coalesce(t.spent, 0), k.spent_micros
        FROM gateway.api_keys k LEFT JOIN key_totals t ON t.key_id = k.id WHERE k.spent_micros <> coalesce(t.spent, 0)
        UNION ALL
        SELECT 'request_ledger', u.id, -u.charged_micros, e.delta_micros
        FROM gateway.usage_requests u LEFT JOIN gateway.wallet_entries e ON e.request_id = u.id
        WHERE (u.status = 'settled' AND (e.id IS NULL OR e.delta_micros <> -u.charged_micros))
            OR (u.status <> 'settled' AND e.id IS NOT NULL)
        UNION ALL
        SELECT 'reservation_inconsistent', id, NULL, NULL
        FROM gateway.usage_requests WHERE status = 'review' AND terminal_reason = 'reservation_inconsistent'
        UNION ALL
        SELECT 'review_stale', id, 900, floor(extract(epoch FROM scan_time - updated_at))
        FROM gateway.usage_requests WHERE status = 'review' AND updated_at < scan_time - interval '15 minutes'
    ), opened AS (
        INSERT INTO gateway.billing_alerts AS a (kind, entity_id, expected, actual, opened_at, last_seen_at)
        SELECT kind, entity_id, expected, actual, scan_time, scan_time FROM issues
        ON CONFLICT (kind, entity_id) DO UPDATE SET expected = EXCLUDED.expected, actual = EXCLUDED.actual,
            opened_at = CASE WHEN a.resolved_at IS NULL THEN a.opened_at ELSE EXCLUDED.opened_at END,
            last_seen_at = EXCLUDED.last_seen_at, resolved_at = NULL
        RETURNING kind
    ), closed AS (
        UPDATE gateway.billing_alerts a SET resolved_at = scan_time
        WHERE a.resolved_at IS NULL AND NOT EXISTS
            (SELECT 1 FROM issues i WHERE i.kind = a.kind AND i.entity_id = a.entity_id)
    )
    SELECT count(*)::integer INTO alert_count FROM opened;
    RETURN alert_count;
END;
$$;
REVOKE ALL ON FUNCTION gateway.refresh_billing_alerts(timestamptz) FROM PUBLIC,opentoken_app;

CREATE OR REPLACE FUNCTION gateway.run_billing_maintenance()
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    scan_time timestamptz := clock_timestamp();
    request_uuid uuid;
    expiry_result jsonb;
    expired_count integer := 0;
    inconsistent_count integer := 0;
    dispatched_count integer;
    alert_count integer;
BEGIN
    IF NOT pg_try_advisory_xact_lock(961020032) THEN
        RETURN jsonb_build_object('skipped', 'maintenance_in_progress');
    END IF;
    FOR request_uuid IN
        SELECT id FROM gateway.usage_requests
        WHERE status = 'reserved' AND updated_at < scan_time - interval '2 minutes'
        ORDER BY updated_at, id LIMIT 50
    LOOP
        expiry_result := gateway.resolve_billing_request(request_uuid, 'expire', 'billing-maintenance',
            'reservation expired before dispatch', NULL, NULL, NULL);
        CASE expiry_result->>'status'
            WHEN 'released' THEN expired_count := expired_count + 1;
            WHEN 'review' THEN inconsistent_count := inconsistent_count + 1;
            ELSE NULL;
        END CASE;
    END LOOP;

    WITH stale AS (
        SELECT id FROM gateway.usage_requests
        WHERE status = 'dispatched' AND updated_at < scan_time - interval '2 minutes'
        ORDER BY updated_at, id LIMIT 500 FOR UPDATE SKIP LOCKED
    )
    UPDATE gateway.usage_requests u SET status = 'review', terminal_reason = 'dispatch_interrupted', updated_at = scan_time
    FROM stale WHERE u.id = stale.id;
    GET DIAGNOSTICS dispatched_count = ROW_COUNT;

    alert_count := gateway.refresh_billing_alerts(scan_time);
    IF alert_count > 0 THEN
        RAISE WARNING 'OpenToken billing has % open alert(s); inspect gateway.billing_alerts', alert_count;
    END IF;
    RETURN jsonb_build_object('expired', expired_count, 'movedToReview', dispatched_count + inconsistent_count,
        'openAlerts', alert_count);
END;
$$;


CREATE FUNCTION gateway.monitor_billing_alerts(actor_id uuid, resolved boolean, entity uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN gateway.admin_role_for(actor_id)='system_admin' THEN jsonb_build_object(
    'openCount',(SELECT count(*) FROM gateway.billing_alerts WHERE resolved_at IS NULL),
    'lastScanAt',(SELECT max(occurred_at) FROM gateway.admin_audit_events WHERE action='billing.alert_scan' AND outcome='success'),
    'items',coalesce((SELECT jsonb_agg(to_jsonb(item) ORDER BY item."lastSeenAt" DESC,item.kind,item."entityId") FROM (
      SELECT a.kind,a.entity_id AS "entityId",a.expected::text,a.actual::text,a.opened_at AS "openedAt",
        a.last_seen_at AS "lastSeenAt",a.resolved_at AS "resolvedAt",
        CASE WHEN u.id IS NOT NULL THEN jsonb_build_object(
          'id',u.id,'status',u.status,'createdAt',u.created_at,'chargedMicros',u.charged_micros::text,
          'ledgerDeltaMicros',e.delta_micros::text,'resolution',b.action,'resolvedAt',b.created_at
        ) END AS request
      FROM gateway.billing_alerts a
      LEFT JOIN gateway.usage_requests u ON a.kind IN ('request_ledger','reservation_inconsistent','review_stale') AND u.id=a.entity_id
      LEFT JOIN gateway.wallet_entries e ON e.request_id=u.id
      LEFT JOIN gateway.billing_resolutions b ON b.request_id=u.id
      WHERE (a.resolved_at IS NOT NULL)=resolved AND (entity IS NULL OR a.entity_id=entity)
      ORDER BY a.last_seen_at DESC,a.kind,a.entity_id LIMIT 50
    ) item),'[]'::jsonb)
  ) END;
$$;

CREATE FUNCTION gateway.monitor_billing_scan(actor_id uuid,event_id uuid,recent boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE observed timestamptz; found_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor_id) IS DISTINCT FROM 'system_admin' OR recent IS NOT TRUE THEN
    RETURN jsonb_build_object('result','forbidden');
  END IF;
  IF NOT pg_try_advisory_xact_lock(961020032) THEN RETURN jsonb_build_object('result','busy'); END IF;
  observed:=clock_timestamp();
  found_count:=gateway.refresh_billing_alerts(observed);
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,details)
    VALUES(event_id,'billing.alert_scan','success','scanned',actor_id,jsonb_build_object('openAlerts',found_count));
  RETURN jsonb_build_object('result','ok','openAlerts',found_count,'scannedAt',observed);
END $$;

REVOKE ALL ON FUNCTION gateway.monitor_billing_alerts(uuid,boolean,uuid),gateway.monitor_billing_scan(uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gateway.monitor_billing_alerts(uuid,boolean,uuid),gateway.monitor_billing_scan(uuid,uuid,boolean) TO opentoken_app;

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
          || CASE WHEN visible.action='billing.alert_scan'
            AND jsonb_typeof(visible.details->'openAlerts')='number'
            AND visible.details->>'openAlerts' ~ '^[0-9]{1,10}$'
            THEN jsonb_build_object('openAlerts',visible.details->'openAlerts') ELSE '{}'::jsonb END
          || CASE WHEN change.before_value IS NOT NULL THEN jsonb_build_object('before',change.before_value) ELSE '{}'::jsonb END
          || CASE WHEN change.after_value IS NOT NULL THEN jsonb_build_object('after',change.after_value) ELSE '{}'::jsonb END AS details
      FROM (
        SELECT e.request_id AS "requestId",e.occurred_at AS "occurredAt",e.actor_user_id AS "actorId",
          e.target_user_id AS "targetId",CASE WHEN e.actor_user_id IS NULL THEN 'database' ELSE 'account' END AS source,
          CASE WHEN e.action IN ('admin.page','admin.session','admin.role_change','channel.create','channel.edit',
            'channel.probe_started','channel.probe_finished','channel.enable','channel.disable','channel.rollback','channel.failover',
            'model.display','model.discount','user.profile','model.create','model.state','model.group_create','model.group_rename','model.group_state','model.rate_publish','model.runtime_publish',
            'redeem.issue','redeem.void','redeem.credit','user.state','user.role','user.delete','user.invite_started','user.invite_finished',
            'user.invite_reconciled','settings.publish','settings.rollback','pricing.publish','quota.publish','operations.publish','operations.purge','registration.publish','console.publish','brand.publish','billing.alert_scan') THEN e.action ELSE 'other' END AS action,
          e.outcome,CASE WHEN (CASE
            WHEN e.action IN ('pricing.publish','quota.publish','operations.publish','registration.publish','model.runtime_publish','console.publish','brand.publish') THEN e.reason='published'
            WHEN e.action='operations.purge' THEN e.reason='purged'
            WHEN e.action='billing.alert_scan' THEN e.reason='scanned'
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
            WHEN e.action IN ('quota.publish','operations.publish','registration.publish','model.runtime_publish','console.publish','brand.publish') THEN ARRAY['revision']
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
