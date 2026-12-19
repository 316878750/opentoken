import type {PoolClient} from 'pg';

export type QuotaRule = {
  scope: 'global'|'account'|'group'|'model';
  target: string|null;
  rpm: number|null;
  tpm: number|null;
  concurrent: number|null;
  keys: number|null;
};

async function readQuotaRules(tx:PoolClient):Promise<QuotaRule[]> {
  // A settings publish waits for admissions using the current version.
  await tx.query('SELECT pg_advisory_xact_lock_shared(961020040)');
  const {rows:[{rules}]}=await tx.query<{rules:QuotaRule[]}>('SELECT gateway.quota_rules() AS rules');
  return rules;
}

function applies(rule:QuotaRule,user:string,group:string,model?:string) {
  switch(rule.scope){
    case 'global': return true;
    case 'account': return rule.target===user;
    case 'group': return rule.target===group;
    case 'model': return rule.target===model;
  }
}

export async function quotaDenial(tx:PoolClient,user:string,group:string,model:string,tokens:number) {
  const rules = (await readQuotaRules(tx)).filter(r=>applies(r,user,group,model) && (r.rpm!==null||r.tpm!==null||r.concurrent!==null));
  if(!rules.length)return;
  // Only admissions with relevant limits need to serialize their counters.
  await tx.query('SELECT pg_advisory_xact_lock(961020041)');
  const {rows:[denied]}=await tx.query<{scope:QuotaRule['scope'];metric:'rpm'|'tpm'|'concurrent'}>(`
    WITH cutoff AS (SELECT statement_timestamp()-interval '60 seconds' AS since)
    SELECT rule.scope, CASE
      WHEN total.requests>=rule.rpm THEN 'rpm'
      WHEN total.tokens+$2>rule.tpm THEN 'tpm'
      ELSE 'concurrent' END AS metric
    FROM jsonb_to_recordset($1::jsonb) rule(scope text,target uuid,rpm integer,tpm integer,concurrent integer)
    CROSS JOIN cutoff
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER(WHERE u.created_at>=cutoff.since) requests,
        coalesce(sum(CASE WHEN u.created_at<cutoff.since OR u.status='released' THEN 0
          WHEN u.status='settled' THEN u.input_tokens+u.output_tokens
          ELSE coalesce(u.reserved_tokens,m.max_context_tokens+m.max_output_tokens) END),0) tokens,
        count(*) FILTER(WHERE u.status IN ('reserved','dispatched')) active
      FROM gateway.usage_requests u JOIN gateway.models m ON m.id=u.model_id
      WHERE (u.created_at>=cutoff.since OR (rule.concurrent IS NOT NULL AND u.status IN ('reserved','dispatched')))
        AND CASE rule.scope WHEN 'global' THEN true WHEN 'account' THEN u.user_id=rule.target
          WHEN 'group' THEN u.group_id=rule.target WHEN 'model' THEN u.model_id=rule.target ELSE false END
    ) total
    WHERE total.requests>=rule.rpm OR total.tokens+$2>rule.tpm OR total.active>=rule.concurrent
    ORDER BY rule.scope LIMIT 1`,[JSON.stringify(rules),tokens]);
  return denied;
}

export async function quotaKeyDenial(tx:PoolClient,user:string,group:string) {
  const rules = (await readQuotaRules(tx)).filter(r=>r.keys!==null && applies(r,user,group));
  if(!rules.length)return;
  // Only admissions with relevant limits need to serialize their counters.
  await tx.query('SELECT pg_advisory_xact_lock(961020041)');
  const {rows:[denied]}=await tx.query<{scope:QuotaRule['scope']}>(`
    SELECT rule.scope FROM jsonb_to_recordset($1::jsonb) rule(scope text,target uuid,keys integer)
    WHERE (SELECT count(*) FROM gateway.api_keys k WHERE k.status='active'
      AND CASE rule.scope WHEN 'global' THEN true WHEN 'account' THEN k.user_id=rule.target
        WHEN 'group' THEN k.group_id=rule.target ELSE false END)>=rule.keys
    ORDER BY rule.scope LIMIT 1`,[JSON.stringify(rules)]);
  return denied;
}
