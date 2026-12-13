-- Public model presentation is separate from gateway routes and prices.
CREATE TABLE gateway.directory_entries (
  kind text NOT NULL CHECK(kind IN ('model','vendor','preset','profile')),
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 128),
  body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'),
  revision uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(kind,name)
);
CREATE UNIQUE INDEX directory_username ON gateway.directory_entries(lower(body->>'username'))
  WHERE kind='profile' AND body->>'username'<>'';
CREATE TABLE gateway.personal_discounts (
  user_id uuid NOT NULL, model_id uuid NOT NULL REFERENCES gateway.models(id),
  percent smallint NOT NULL CHECK(percent BETWEEN 1 AND 100), revision uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,model_id)
);
ALTER TABLE gateway.usage_requests ADD COLUMN effective_multiplier_bps integer CHECK (effective_multiplier_bps > 0);
REVOKE ALL ON gateway.directory_entries,gateway.personal_discounts FROM PUBLIC,opentoken_app;
GRANT SELECT ON gateway.personal_discounts TO opentoken_app;
CREATE VIEW gateway.display_entries AS SELECT * FROM gateway.directory_entries WHERE kind<>'profile';
GRANT SELECT ON gateway.display_entries TO opentoken_app;

CREATE FUNCTION gateway.directory_write(actor uuid,event_id uuid,kind_in text,name_in text,target uuid,
  payload jsonb,expected uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  current_revision uuid;
  mid uuid;
  previous_percent integer;
  mutation text;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(961020034);
  IF gateway.admin_role_for(actor) IS DISTINCT FROM 'system_admin' THEN RETURN 'forbidden'; END IF;
  IF target IS NOT NULL THEN PERFORM pg_advisory_xact_lock(961020037,hashtext(target::text)); END IF;
  PERFORM pg_advisory_xact_lock(961020119);
  IF kind_in IN ('discount','profile') AND NOT EXISTS(
    SELECT 1 FROM auth.users u LEFT JOIN gateway.account_states s ON s.user_id=u.id
    WHERE u.id=target AND (payload IS NULL OR (u.deleted_at IS NULL AND s.deleted_at IS NULL))
  ) THEN RETURN 'missing'; END IF;
  IF kind_in='discount' THEN
    SELECT id INTO mid FROM gateway.models WHERE code=name_in;
    IF mid IS NULL THEN RETURN 'missing'; END IF;
    SELECT revision,percent INTO current_revision,previous_percent FROM gateway.personal_discounts WHERE user_id=target AND model_id=mid;
  ELSE
    IF kind_in='profile' AND name_in IS DISTINCT FROM target::text THEN RETURN 'missing'; END IF;
    SELECT revision INTO current_revision FROM gateway.directory_entries WHERE kind=kind_in AND name=name_in;
    IF kind_in='vendor' AND payload IS NULL AND EXISTS(SELECT 1 FROM gateway.directory_entries
      WHERE kind IN ('model','preset') AND body->>'vendor'=name_in) THEN RETURN 'in_use'; END IF;
    IF kind_in IN ('model','preset') AND coalesce(payload->>'vendor','')<>'' AND NOT EXISTS(
      SELECT 1 FROM gateway.directory_entries WHERE kind='vendor' AND name=payload->>'vendor') THEN RETURN 'missing'; END IF;
  END IF;
  IF expected IS DISTINCT FROM current_revision OR (payload IS NULL AND expected IS NULL) THEN RETURN 'conflict'; END IF;
  mutation:=CASE WHEN payload IS NULL THEN 'delete' WHEN expected IS NULL THEN 'create' ELSE 'edit' END;
  IF kind_in='discount' THEN
    IF payload IS NULL THEN DELETE FROM gateway.personal_discounts WHERE user_id=target AND model_id=mid;
    ELSE
      INSERT INTO gateway.personal_discounts(user_id,model_id,percent,revision) VALUES(target,mid,(payload->>'percent')::integer,event_id)
        ON CONFLICT(user_id,model_id) DO UPDATE SET percent=excluded.percent,revision=event_id,updated_at=clock_timestamp();
    END IF;
  ELSIF payload IS NULL THEN DELETE FROM gateway.directory_entries WHERE kind=kind_in AND name=name_in;
  ELSE
    INSERT INTO gateway.directory_entries(kind,name,body,revision) VALUES(kind_in,name_in,payload,event_id)
      ON CONFLICT(kind,name) DO UPDATE SET body=excluded.body,revision=event_id,updated_at=clock_timestamp();
  END IF;
  INSERT INTO gateway.admin_audit_events(request_id,action,outcome,reason,actor_user_id,target_user_id,details)
    VALUES(event_id,CASE kind_in WHEN 'profile' THEN 'user.profile' WHEN 'discount' THEN 'model.discount' ELSE 'model.display' END,
      'success',mutation,actor,target,jsonb_strip_nulls(jsonb_build_object('kind',kind_in,
      'model',CASE WHEN kind_in IN ('model','discount') THEN name_in END,'beforePercent',previous_percent,
      'afterPercent',(payload->>'percent')::int)));
  RETURN NULL;
EXCEPTION WHEN unique_violation THEN RETURN 'duplicate';
END $$;

CREATE FUNCTION gateway.directory_discounts(actor uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN gateway.admin_role_for(actor) IN ('system_admin','operator') THEN
    coalesce((SELECT jsonb_agg(jsonb_build_object('userId',d.user_id,'username',
      CASE WHEN gateway.admin_role_for(actor)='system_admin' THEN coalesce(nullif(p.body->>'username',''),u.email,d.user_id::text)
        ELSE left(d.user_id::text,8) END,'model',m.code,'percent',percent,'revision',d.revision,
      'createdAt',d.created_at,'updatedAt',d.updated_at) ORDER BY d.updated_at DESC,d.user_id,m.code)
      FROM gateway.personal_discounts d JOIN gateway.models m ON m.id=d.model_id
      LEFT JOIN auth.users u ON u.id=d.user_id
      LEFT JOIN gateway.directory_entries p ON p.kind='profile' AND p.name=d.user_id::text),'[]'::jsonb) END
$$;

CREATE FUNCTION gateway.admin_user_directory(actor uuid,keyword text,status_filter text,after_id uuid,page_size integer, group_filter text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  actor_role text := gateway.admin_role_for(actor);
BEGIN
  IF actor_role IS NULL OR actor_role NOT IN ('system_admin','operator') THEN RETURN NULL; END IF;
  IF page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 OR length(keyword)>254 THEN
    RAISE EXCEPTION 'Invalid user list filter';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(item ORDER BY item.id) FROM (
      SELECT u.id,
        CASE WHEN actor_role='system_admin' THEN p.body END AS profile,
        CASE WHEN actor_role='system_admin' THEN p.revision END AS "profileRevision",
        to_jsonb(u)->>'created_at' AS "createdAt",
        CASE WHEN actor_role='system_admin' THEN ARRAY(SELECT DISTINCT g.code FROM gateway.api_keys k
          JOIN gateway.pricing_groups g ON g.id=k.group_id WHERE k.user_id=u.id AND k.status='active' ORDER BY g.code) END AS groups,
        CASE WHEN actor_role='system_admin' THEN (SELECT coalesce(sum(charged_micros),0)::text FROM gateway.usage_requests WHERE user_id=u.id) END AS "spentMicros",
        CASE WHEN actor_role='system_admin' THEN u.email
          WHEN position('@' IN u.email)>1 THEN left(u.email,1)||'***@'||split_part(u.email,'@',2) END AS email,
        u.email_confirmed_at IS NOT NULL AS "emailConfirmed",account.status,a.role,
        coalesce(s.revision,0)::text AS revision,
        coalesce(s.suspended,false) AS suspended,s.deleted_at AS "deletedAt",
        CASE WHEN actor_role='system_admin' AND w.user_id IS NOT NULL THEN jsonb_build_object(
          'balanceMicros',w.balance_micros::text,'heldMicros',w.held_micros::text,
          'refundHeldMicros',w.refund_held_micros::text) END AS wallet
      FROM auth.users u
      LEFT JOIN gateway.directory_entries p ON p.kind='profile' AND p.name=u.id::text
      LEFT JOIN gateway.account_states s ON s.user_id=u.id
      LEFT JOIN gateway.admin_roles a ON a.user_id=u.id
      LEFT JOIN gateway.wallets w ON actor_role='system_admin' AND w.user_id=u.id
      CROSS JOIN LATERAL (SELECT CASE
        WHEN s.deleted_at IS NOT NULL THEN 'deleted'
        WHEN s.suspended THEN 'suspended'
        WHEN u.deleted_at IS NOT NULL OR u.banned_until>statement_timestamp() THEN 'auth_blocked'
        WHEN u.email_confirmed_at IS NULL THEN 'pending'
        ELSE 'active' END AS status) account
      WHERE (after_id IS NULL OR u.id>after_id)
        AND CASE WHEN account.status='deleted' THEN coalesce(status_filter='deleted' AND actor_role='system_admin',false)
          ELSE status_filter IS NULL OR status_filter=account.status END
        AND (group_filter IS NULL OR (actor_role='system_admin' AND EXISTS(SELECT 1 FROM gateway.api_keys k
          JOIN gateway.pricing_groups g ON k.group_id=g.id WHERE k.user_id=u.id AND k.status='active' AND g.code=group_filter)))
        AND (keyword IS NULL OR (actor_role='system_admin' AND
          (strpos(lower(p.body->>'username'),lower(keyword))>0 OR strpos(lower(p.body->>'displayName'),lower(keyword))>0)) OR u.id::text=lower(keyword)
          OR (actor_role='system_admin' AND starts_with(lower(u.email),lower(keyword))))
      ORDER BY u.id LIMIT page_size+1
    ) item
  ),'[]'::jsonb);
END $$;


REVOKE ALL ON FUNCTION gateway.directory_write(uuid,uuid,text,text,uuid,jsonb,uuid),gateway.directory_discounts(uuid),
  gateway.admin_user_directory(uuid,text,text,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gateway.directory_write(uuid,uuid,text,text,uuid,jsonb,uuid),gateway.directory_discounts(uuid),
  gateway.admin_user_directory(uuid,text,text,uuid,integer,text) TO opentoken_app;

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
            'user.invite_reconciled','settings.publish','settings.rollback') THEN e.action ELSE 'other' END AS action,
          e.outcome,CASE WHEN (CASE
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

CREATE OR REPLACE FUNCTION gateway.resolve_billing_request(
    request_uuid uuid, decision text, operator_name text, evidence text,
    input_count integer, cache_count integer, output_count integer
) RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    target gateway.usage_requests%ROWTYPE;
    recorded gateway.billing_resolutions%ROWTYPE;
    rate gateway.model_rates%ROWTYPE;
    weighted numeric;
    standard_fee bigint;
    charge bigint;
    wallet_held bigint;
    key_held bigint;
    has_debit boolean;
    has_audit boolean;
BEGIN
    IF decision IS NULL OR decision NOT IN ('settle', 'release', 'expire') THEN
        RAISE EXCEPTION 'Invalid billing decision';
    END IF;
    IF operator_name IS NULL OR char_length(btrim(operator_name)) NOT BETWEEN 1 AND 80
        OR operator_name ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'An operator identifier is required';
    END IF;
    IF evidence IS NULL OR char_length(btrim(evidence)) NOT BETWEEN 1 AND 300
        OR evidence ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'An evidence reference is required';
    END IF;
    IF decision = 'settle' THEN
        IF input_count IS NULL OR cache_count IS NULL OR output_count IS NULL
            OR input_count < 0 OR cache_count NOT BETWEEN 0 AND input_count OR output_count < 0 THEN
            RAISE EXCEPTION 'Supply valid input, cached and output token counts';
        END IF;
    ELSIF num_nonnulls(input_count, cache_count, output_count) <> 0 THEN
        RAISE EXCEPTION 'Release and expiry do not accept token counts';
    END IF;

    SELECT * INTO target FROM gateway.usage_requests WHERE id = request_uuid;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Billing request not found';
    END IF;
    -- Match the gateway's wallet → key → request lock order.
    SELECT held_micros INTO STRICT wallet_held FROM gateway.wallets WHERE user_id = target.user_id FOR UPDATE;
    SELECT held_micros INTO STRICT key_held FROM gateway.api_keys WHERE id = target.key_id FOR UPDATE;
    SELECT * INTO STRICT target FROM gateway.usage_requests WHERE id = request_uuid FOR UPDATE;

    IF decision = 'expire' AND (target.status <> 'reserved'
        OR target.updated_at >= clock_timestamp() - interval '2 minutes') THEN
        RETURN NULL;
    ELSIF target.status IN ('settled', 'released') THEN
        SELECT * INTO recorded FROM gateway.billing_resolutions WHERE request_id = request_uuid;
        IF FOUND AND recorded.action = decision AND recorded.operator_id = btrim(operator_name)
            AND recorded.evidence_reference = btrim(evidence)
            AND target.input_tokens IS NOT DISTINCT FROM input_count
            AND target.cached_input_tokens IS NOT DISTINCT FROM cache_count
            AND target.output_tokens IS NOT DISTINCT FROM output_count THEN
            RETURN jsonb_build_object('status', target.status, 'replayed', true,
                'chargedMicros', coalesce(target.charged_micros, 0)::text,
                'releasedMicros', (target.reserved_micros - coalesce(target.charged_micros, 0))::text);
        END IF;
        RAISE EXCEPTION 'Billing request already resolved with a different decision';
    ELSIF decision <> 'expire' AND target.status <> 'review' THEN
        RAISE EXCEPTION 'Billing request is not awaiting review';
    END IF;

    SELECT EXISTS (SELECT 1 FROM gateway.wallet_entries WHERE request_id = request_uuid),
        EXISTS (SELECT 1 FROM gateway.billing_resolutions WHERE request_id = request_uuid)
    INTO has_debit, has_audit;
    IF has_debit OR has_audit OR wallet_held <> (
        SELECT coalesce(sum(reserved_micros), 0) FROM gateway.usage_requests
        WHERE user_id = target.user_id AND status IN ('reserved', 'dispatched', 'review')
    ) OR key_held <> (
        SELECT coalesce(sum(reserved_micros), 0) FROM gateway.usage_requests
        WHERE key_id = target.key_id AND status IN ('reserved', 'dispatched', 'review')
    ) THEN
        IF decision = 'expire' THEN
            UPDATE gateway.usage_requests SET status = 'review', terminal_reason = 'reservation_inconsistent',
                updated_at = clock_timestamp() WHERE id = target.id;
            RETURN jsonb_build_object('status', 'review');
        END IF;
        RAISE EXCEPTION 'Existing ledger, audit or hold data conflicts with this request; investigate before resolving';
    END IF;

    IF decision = 'settle' THEN
        SELECT * INTO STRICT rate FROM gateway.model_rates WHERE id = target.rate_id;
        -- Pre-019 requests have no snapshot and retain their original group rate.
        rate.multiplier_bps := coalesce(target.effective_multiplier_bps, rate.multiplier_bps);
        weighted := (input_count - cache_count)::numeric * rate.input_micros_per_mtok
            + cache_count::numeric * rate.cached_input_micros_per_mtok
            + output_count::numeric * rate.output_micros_per_mtok;
        IF div(weighted * rate.multiplier_bps + 9999999999, 10000000000) > target.reserved_micros THEN
            RAISE EXCEPTION 'Verified fee exceeds the original reservation';
        END IF;
        standard_fee := div(weighted + 999999, 1000000);
        charge := div(weighted * rate.multiplier_bps + 9999999999, 10000000000);
        INSERT INTO gateway.wallet_entries (user_id, request_id, kind, delta_micros)
        VALUES (target.user_id, target.id, 'usage', -charge);
    END IF;

    UPDATE gateway.usage_requests SET
        status = CASE WHEN decision = 'settle' THEN 'settled' ELSE 'released' END,
        input_tokens = input_count, cached_input_tokens = cache_count, output_tokens = output_count,
        standard_micros = standard_fee, charged_micros = charge,
        terminal_reason = CASE decision WHEN 'settle' THEN 'operator_settled'
            WHEN 'release' THEN 'operator_released' ELSE 'reservation_expired' END,
        finalized_at = now(), updated_at = now()
    WHERE id = target.id;
    UPDATE gateway.wallets SET balance_micros = balance_micros - coalesce(charge, 0),
        held_micros = held_micros - target.reserved_micros, updated_at = now()
    WHERE user_id = target.user_id;
    UPDATE gateway.api_keys SET spent_micros = spent_micros + coalesce(charge, 0),
        held_micros = held_micros - target.reserved_micros, updated_at = now()
    WHERE id = target.key_id;
    INSERT INTO gateway.billing_resolutions (request_id, action, operator_id, evidence_reference, previous_reason)
    VALUES (target.id, decision, btrim(operator_name), btrim(evidence), target.terminal_reason);
    RETURN jsonb_build_object('status', CASE WHEN decision = 'settle' THEN 'settled' ELSE 'released' END,
        'replayed', false, 'chargedMicros', coalesce(charge, 0)::text,
        'releasedMicros', (target.reserved_micros - coalesce(charge, 0))::text);
END;
$$;
