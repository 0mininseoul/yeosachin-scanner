import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';
import { analysisV2MediaBundleArtifactKeyV2 } from '@/lib/services/analysis/v2-media-artifact-store';

const migration = readFileSync(new URL('../../../../../supabase/migrations/20261205164000_bind_approved_basic_2047_feature_replays.sql', import.meta.url), 'utf8');
const originalCapacitySql = readFileSync(new URL('../../../../../supabase/migrations/20261126100000_add_paid_analysis_capacity_queue.sql', import.meta.url), 'utf8');
const holdCapacitySql = readFileSync(new URL('../../../../../supabase/migrations/20261129163000_hold_shared_paid_seat_until_publication.sql', import.meta.url), 'utf8');
const capacityFunctionSql = originalCapacitySql.match(/CREATE FUNCTION public\.paid_analysis_capacity_available_v1\([\s\S]+?\$\$;/)?.[0]
    ?.replace("('basic', 'standard')", "('basic', 'standard', 'plus')");
if (!capacityFunctionSql) throw new Error('Shared capacity fixture source unavailable');
function routine(file: string, name: string) {
    const source = readFileSync(new URL(`../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8');
    const prefix = ['CREATE OR REPLACE FUNCTION', 'CREATE FUNCTION'].map(start => `${start} public.${name}(`);
    const start = prefix.map(text => source.indexOf(text)).find(index => index >= 0);
    if (start === undefined) throw new Error(`Fixture routine missing: ${name}`);
    const end = source.indexOf('$$;', start);
    if (end < 0) throw new Error(`Fixture routine end missing: ${name}`);
    return source.slice(start, end + 3);
}
const dispatchSql = [
    routine('20260713155145_add_analysis_v2_job_foundation.sql', 'reserve_analysis_v2_job_dispatch')
        .replace('FUNCTION public.reserve_analysis_v2_job_dispatch(', 'FUNCTION public.reserve_analysis_v2_job_dispatch_unfenced_20260811('),
    routine('20260811090000_harden_fresh_provenance.sql', 'assert_analysis_revenue_dispatch_guard_v1'),
    routine('20260811090000_harden_fresh_provenance.sql', 'reserve_analysis_v2_job_dispatch'),
    routine('20260831100000_add_analysis_provider_admission_leases.sql', 'reserve_analysis_v2_job_dispatch_v2'),
    routine('20261123171000_share_analysis_v2_active_job_claim_locks.sql', 'claim_analysis_v2_job_v2'),
    routine('20261123210000_fence_failed_analysis_v2_vertex_dispatch.sql', 'analysis_v2_vertex_request_admission_open'),
    routine('20261123210000_fence_failed_analysis_v2_vertex_dispatch.sql', 'authorize_analysis_v2_vertex_dispatch_v1'),
].join('\n');
const requestId = '00000000-0000-4000-8000-000000000001';
const buyerId = '00000000-0000-4000-8000-000000000002';
const orderId = '00000000-0000-4000-8000-000000000003';
const lease = '00000000-0000-4000-8000-000000000004';
const job = 'track:approved-feature-recovery:2047';
const error = 'ANALYSIS_V2_PAID_GENDER_COVERAGE_INCOMPLETE';
const sha = (i: number) => i.toString(16).padStart(64, '0');
const feature = (i: number) => `feature-analysis:${sha(i)}`;
const triage = (i: number) => `gender-triage:${sha(i)}`;
const account = (i: number) => `account:${sha(i)}`;
const candidate = (i: number) => `candidate:${i.toString(16).padStart(40, '0')}`;
const identity = (i: number) => ({ stage:'featureAnalysis', model_name:'fixture-model', thinking_level:'LOW', media_resolution:'LOW',
    prompt_version:'fixture-v1', schema_version:1, max_output_tokens:4000, input_hash:sha(i), media_snapshot_hash:sha(i+10), cache_scope:'request' });
const proof = Array.from({ length: 4 }, (_, index) => {
    const i = index + 1;
    return {candidateId:candidate(i),sourceRequestId:requestId,sourceOperationKey:feature(i),sourceIdentity:identity(i),
        triageRequestId:requestId,triageOperationKey:triage(i),triageAccountId:account(i)};
});

const schema = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE SCHEMA extensions;
CREATE FUNCTION extensions.digest(text,text) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$ SELECT sha256(convert_to($1,'UTF8')) $$;
CREATE TABLE public.analysis_preflights (id uuid, admission_status text,admission_entitlement_jti_hash text,consumed_request_id uuid,status text);
CREATE TABLE public.analysis_v2_provider_execution_policies(request_id uuid,mode text,policy_version text);
CREATE TABLE public.analysis_revenue_run_ledgers(request_id uuid);
CREATE TABLE public.analysis_revenue_dispatch_guards(request_id uuid);
CREATE TABLE public.analysis_requests (id uuid PRIMARY KEY,user_id uuid,preflight_id uuid,status text,error_message text,
    idempotency_key text,pipeline_version text,plan_access_mode_snapshot text,policy_versions_snapshot jsonb,
    completed_at timestamptz,background_processing bool,selected_plan_id_snapshot text);
CREATE TABLE public.earlybird_orders (id uuid PRIMARY KEY,user_id uuid,result_request_id uuid,preflight_id uuid,paid_at timestamptz,
    plan_id text,expected_amount_krw int,actual_amount_krw int,target_followers_count int,target_following_count int,status text,payment_id text);
CREATE TABLE public.earlybird_fulfillments (order_id uuid, request_id uuid,status text, lease_token uuid,lease_expires_at timestamptz,capacity_queued_at timestamptz,capacity_acquired_at timestamptz);
CREATE TABLE public.earlybird_webhook_events (payment_id text,event_type text,refunded_at timestamptz,refund_amount_krw int);
CREATE TABLE public.paid_basic_profile_2047_recoveries (request_id uuid,order_id uuid,batches jsonb);
CREATE TABLE public.analysis_results(request_id uuid);
CREATE TABLE public.analysis_v2_paid_gender_reviews (request_id uuid,revision int,bundle_version int,decisions jsonb);
CREATE TABLE public.analysis_order_audit_bundles (request_id uuid,version int);
CREATE TABLE public.analysis_v2_candidate_feature_rows(request_id uuid,candidate_id text,instagram_id text,batch int,
    terminal_classification text,feature_operation_key text,feature_result_hash text,pre_feature_admission text);
CREATE TABLE public.analysis_v2_ai_attempts (request_id uuid,job_key text,operation_key text,stage text,status text,finish_reason text,
    attempt smallint,usage_complete bool,model_name text,thinking_level text,media_resolution text,prompt_version text,schema_version int,max_output_tokens int);
CREATE TABLE public.vertex_ai_budget_reservations(run_id text,operation_key text,attempt int,order_id text,state text,usage_unknown bool,actual_cost_usd numeric);
CREATE TABLE public.analysis_v2_scheduler_operations(request_id uuid,job_key text,operation_key text,stage text,status text,result_json jsonb);
CREATE TABLE public.analysis_v2_ai_result_checkpoints(request_id uuid,job_key text,operation_key text,stage text,result_hash text,result_json jsonb,input_hash text,media_snapshot_hash text,source text,attempt int);
CREATE TABLE public.analysis_v2_profile_fetch_outcomes(request_id uuid,username text,job_key text,status text,profile_snapshot jsonb,captured_at timestamptz);
CREATE TABLE public.paid_analysis_capacity_policy (singleton bool,max_active int);
CREATE TABLE public.analysis_pipeline_jobs (request_id uuid,job_key text,input_hash text,status text DEFAULT 'pending',track text,kind text,
    lease_token uuid,lease_expires_at timestamptz,claim_workload_role text,claim_contract_version int,completed_at timestamptz,
    updated_at timestamptz,completion_token uuid,completion_fanout_hash text,created_at timestamptz DEFAULT now(),
    attempt_count int DEFAULT 0,dispatch_state text DEFAULT 'pending',dispatch_generation int DEFAULT 0,
    dispatch_reservation_token uuid,dispatch_reserved_at timestamptz,dispatch_task_name text,
    dispatch_workload_role text,dispatch_contract_version smallint,delivered_at timestamptz,first_started_at timestamptz,
    scheduler_not_before_at timestamptz,batch int,PRIMARY KEY(request_id,job_key));
CREATE TABLE public.analysis_v2_failure_receipts(request_id uuid,failed_job_key text,failed_job_input_hash text,failed_claim_token uuid,error_code text);
CREATE TABLE public.analysis_v2_provider_cleanup_intents(request_id uuid,failed_job_key text,failed_job_input_hash text,
    failed_claim_token uuid,error_code text,completed_at timestamptz);
CREATE TABLE public.analysis_v2_gemini_leases(request_id uuid,state text,expires_at timestamptz);
CREATE FUNCTION public.analysis_v2_valid_ai_result_identity(jsonb) RETURNS bool LANGUAGE sql IMMUTABLE AS $$ SELECT ($1->>'stage')='featureAnalysis' $$;
CREATE FUNCTION public.analysis_v2_ai_result_operation_key(jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT 'feature-analysis:'||CASE WHEN $1->>'prompt_version'='fixture-v1' THEN $1->>'input_hash' ELSE $1->>'media_snapshot_hash' END $$;
CREATE FUNCTION public.admin_paid_gender_review_eligible_v1(uuid) RETURNS bool LANGUAGE sql STABLE AS $$ SELECT true $$;
CREATE FUNCTION public.paid_result_email_recipient(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'fixture@example.invalid' $$;
CREATE FUNCTION public.paid_analysis_capacity_has_room_v1(uuid,timestamptz,int) RETURNS bool LANGUAGE sql AS $$ SELECT $3>=2 $$;
CREATE FUNCTION public.analysis_v2_result_valid_public_copy(text,int) RETURNS bool LANGUAGE sql AS $$ SELECT $1 IS NOT NULL AND length($1)<=$2 $$;
CREATE FUNCTION public.assert_paid_basic_profile_2047_model_not_repeated(uuid,text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
CREATE FUNCTION public.reserve_analysis_v2_ai_attempt(p_request_id uuid,p_job_key text,p_claim_token uuid,p_operation_key text,p_attempt smallint,uuid,jsonb)
RETURNS void LANGUAGE plpgsql AS $$ BEGIN
    PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key);
END $$;
CREATE FUNCTION public.reserve_vertex_ai_budget(text,text,text,text,p_attempt int,text,text,text,bigint,int,numeric,date,numeric,numeric,numeric)
RETURNS void LANGUAGE plpgsql AS $$ DECLARE v_run_id text:=$2; v_order_id text:=$3; v_operation_key text:=$4; BEGIN
        PERFORM public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key);
END $$;
INSERT INTO public.analysis_requests VALUES ('${requestId}','${buyerId}',NULL,'failed','${error}',
    'earlybird:${orderId}.r1','v2','production','{"aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}',now(),false,'basic');
INSERT INTO public.analysis_preflights(id,consumed_request_id,status) VALUES ('${lease}','${requestId}','consumed');
INSERT INTO public.earlybird_orders VALUES ('${orderId}','${buyerId}','${requestId}','${lease}','2026-12-02 20:47:48.572369+09','basic',3900,3900,249,299,'analysis_in_progress','fixture-payment');
UPDATE public.analysis_requests SET preflight_id='${lease}';
INSERT INTO public.earlybird_fulfillments VALUES ('${orderId}','${requestId}','manual_review',NULL,NULL,now(),now());
INSERT INTO public.paid_basic_profile_2047_recoveries VALUES ('${requestId}','${orderId}','${JSON.stringify([{revisions:proof.flatMap(row=>[
    {candidateId:row.candidateId,stage:'triage',contentSha256:sha(30),artifactKeys:[sha(40)]},
    {candidateId:row.candidateId,stage:'feature_remainder',contentSha256:sha(31),artifactKeys:[sha(41)]},
])}])}');
INSERT INTO public.analysis_v2_paid_gender_reviews VALUES ('${requestId}',1,4,'${JSON.stringify(Object.fromEntries(proof.map(row=>[row.candidateId,'female'])))}');
INSERT INTO public.analysis_order_audit_bundles VALUES ('${requestId}',4);
INSERT INTO public.paid_analysis_capacity_policy VALUES (true,1);
INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,input_hash,status) VALUES ('${requestId}','coordinator:join:primary-evidence','${sha(100)}','failed');
INSERT INTO public.analysis_v2_failure_receipts VALUES ('${requestId}','coordinator:join:primary-evidence','${sha(100)}','${lease}','${error}');
INSERT INTO public.analysis_v2_provider_cleanup_intents VALUES ('${requestId}','coordinator:join:primary-evidence','${sha(100)}','${lease}','${error}',now());
` + proof.map((row,index)=>{
    const i=index+1;
    return `
    INSERT INTO public.analysis_v2_candidate_feature_rows VALUES ('${requestId}','${row.candidateId}','fixture${i}',0,'unavailable',NULL,NULL,NULL);
    INSERT INTO public.analysis_v2_ai_attempts VALUES
      ('${requestId}','track:profile-ai:batch:0','${feature(i)}','featureAnalysis','success','STOP',1,true,'fixture-model','LOW','LOW','fixture-v1',1,4000),
      ('${requestId}','track:profile-ai:batch:0','${triage(i)}','genderTriage','success','STOP',1,true,'fixture-model','LOW','LOW','fixture-v1',1,100);
    INSERT INTO public.vertex_ai_budget_reservations VALUES
      ('${requestId}','${feature(i)}',1,'${orderId}','settled',false,0.01),
      ('${requestId}','${triage(i)}',1,'${orderId}','settled',false,0.01);
    INSERT INTO public.analysis_v2_scheduler_operations VALUES ('${requestId}','track:profile-ai:batch:0','${triage(i)}','genderTriage','ready',
      '{"results":[{"accountId":"${row.triageAccountId}","source":"checkpoint","result":{}}]}');
    INSERT INTO public.analysis_v2_profile_fetch_outcomes VALUES ('${requestId}','fixture${i}','track:profiles:batch:0','success','{"isPrivate":false}',now());`;
}).join('\n');

it('admits only four exact settled replays, consumes the shared slot, and keeps prior receipts when storing new results', async () => {
    const db=new PGlite();
    const rpc = async <T>(call:string,args: unknown[]) => (await db.query<{value:T}>(`SELECT ${call} AS value`,args)).rows[0].value;
    try {
        await db.exec(schema);
        await db.exec(capacityFunctionSql);
        await db.exec(holdCapacitySql);
        await db.exec(dispatchSql);
        await db.exec(migration);
        await db.exec('SET ROLE service_role');
        const bind = (rows:unknown) => rpc<number>('bind_paid_basic_2047_feature_replays($1,$2)',[requestId,JSON.stringify(rows)]);
        const start = () => rpc<string>('start_paid_basic_2047_feature_replays($1)',[requestId]);
        await expect(bind(proof.slice(0,3))).rejects.toThrow('SCOPE_MISMATCH');
        await expect(bind([...proof.slice(0,3),{ ...proof[3], sourceOperationKey:feature(99) }])).rejects.toThrow('INPUT_DRIFT');
        expect(await bind(proof)).toBe(4);
        await expect(bind(proof)).rejects.toThrow('SCOPE_MISMATCH');
        expect(await start()).toBe('waiting');
        await db.exec('RESET ROLE; UPDATE public.paid_analysis_capacity_policy SET max_active=2; SET ROLE service_role');
        expect(await start()).toBe('started');
        expect(await start()).toBe('already_started');
        const reserved=await db.query<{ reserved:boolean; dispatch_generation:number }>(
            "SELECT reserved,dispatch_generation FROM reserve_analysis_v2_job_dispatch_v2($1,$2,$3,'paid',2::smallint)",[requestId,job,lease]);
        expect(reserved.rows).toEqual([{ reserved:true,dispatch_generation:1 }]);
        await db.exec(`RESET ROLE; UPDATE analysis_pipeline_jobs SET dispatch_state='enqueued' WHERE job_key='${job}';`);
        const claimed=await db.query<{ claimed:boolean; job_kind:string; track:string; input_hash:string }>(
            "SELECT claimed,job_kind,track,input_hash FROM claim_analysis_v2_job_v2($1,$2,1,$3,$3,120,7,'paid',2::smallint)",[requestId,job,lease]);
        const inputHash=claimed.rows[0].input_hash;
        expect(claimed.rows).toEqual([{ claimed:true,job_kind:'approved_feature_recovery',track:'relationship_ai',input_hash:inputHash }]);
        expect(await rpc<boolean>('authorize_analysis_v2_vertex_dispatch_v1($1,$2,$3,$4)',[requestId,job,lease,inputHash])).toBe(true);
        expect(await rpc<boolean>('authorize_analysis_v2_vertex_dispatch_v1($1,$2,$3,$4)',[requestId,job,lease,sha(200)])).toBe(false);
        const capacity = () => rpc<number>('paid_analysis_capacity_available_v1($1)',[2]);
        expect(await capacity()).toBe(1);
        expect(await rpc<string>('(SELECT status FROM earlybird_fulfillments WHERE request_id=$1)',[requestId])).toBe('manual_review');
        expect(await rpc<boolean>('reap_stale_paid_basic_2047_feature_replays($1)',[requestId])).toBe(false);
        const reserve = (key:string,attempt:number) => rpc("reserve_analysis_v2_ai_attempt($1,$2,$3,$4,$5::smallint,$3,'{}'::jsonb)",[requestId,job,lease,key,attempt]);
        await expect(reserve(feature(11),1)).resolves.toBe('');
        await expect(reserve(feature(11),2)).rejects.toThrow('NOT_APPROVED');
        await expect(reserve(feature(1),1)).rejects.toThrow('NOT_APPROVED');
        await expect(reserve(feature(99),1)).rejects.toThrow('NOT_APPROVED');
        const reserveBudget = (payOrder: string) => rpc("reserve_vertex_ai_budget('fixture',$1,$2,$3,1,'default','fixture-model','global',1,1,0.01,current_date,1,1,1)",
            [requestId,payOrder,feature(11)]);
        await expect(reserveBudget(orderId)).resolves.toBe('');
        await expect(reserveBudget(buyerId)).rejects.toThrow('NOT_APPROVED');
        await db.exec('SET ROLE service_role');
        expect(await rpc<unknown[]>('load_paid_basic_2047_feature_replay_inputs($1,$2,$3,$4)',[requestId,job,lease,inputHash])).toHaveLength(4);
        await db.exec(`RESET ROLE;
            INSERT INTO public.analysis_v2_ai_attempts VALUES ('${requestId}','${job}','${feature(11)}','featureAnalysis','success','STOP',1,true,'fixture-model','LOW','LOW','paid-basic-2047-feature-replay-v1',1,4000);
            INSERT INTO public.vertex_ai_budget_reservations VALUES ('${requestId}','${feature(11)}',1,'${orderId}','settled',false,0.01);
            INSERT INTO public.analysis_v2_ai_result_checkpoints VALUES ('${requestId}','${job}','${feature(11)}','featureAnalysis','${sha(50)}','{"oneLineOverview":"fixture"}','${sha(1)}','${sha(11)}','generated',1);
            SET ROLE service_role;`);
        await db.exec(`RESET ROLE;
            INSERT INTO public.analysis_v2_ai_attempts VALUES ('${requestId}','${job}','${feature(13)}','featureAnalysis','reserved',NULL,1,false,'fixture-model','LOW','LOW','paid-basic-2047-feature-replay-v1',1,4000);
            INSERT INTO public.vertex_ai_budget_reservations VALUES ('${requestId}','${feature(12)}',1,'${orderId}','cancelled',false,NULL);
            SET ROLE service_role;`);
        expect(await rpc<string[]>('list_unsent_paid_basic_2047_feature_replays($1,$2,$3,$4,$5)',[
            requestId,job,lease,inputHash,[feature(11),feature(12),feature(13),feature(14)],
        ])).toEqual([feature(14)]);
        expect(await rpc<number>('finish_paid_basic_2047_feature_replays($1,$2,$3,$4)',[requestId,job,lease,inputHash])).toBe(1);
        await expect(rpc('finish_paid_basic_2047_feature_replays($1,$2,$3,$4)',[requestId,job,lease,inputHash])).rejects.toThrow('FENCE_MISMATCH');
        await db.exec('RESET ROLE');
        expect(await rpc<string>('(SELECT status FROM analysis_requests WHERE id=$1)',[requestId])).toBe('failed');
        expect(await rpc<number>('(SELECT count(*)::int FROM analysis_v2_failure_receipts WHERE request_id=$1)',[requestId])).toBe(1);
        expect(await rpc<number>('(SELECT count(*)::int FROM analysis_v2_candidate_feature_rows WHERE request_id=$1 AND feature_operation_key IS NULL)',[requestId])).toBe(4);
        expect(await rpc<number>('(SELECT count(*)::int FROM analysis_v2_ai_attempts WHERE request_id=$1 AND job_key<>$2)',[requestId,job])).toBe(8);
        await expect(reserve(feature(11),1)).rejects.toThrow('NOT_APPROVED');
        expect(await capacity()).toBe(2);
    } finally {
        await db.close();
    }
});


it.each(['unreachable dispatch','exhausted claim'] as const)('releases one shared slot once after %s and leaves the primary failure intact', async state => {
    const db = new PGlite();
    try {
        await db.exec(schema);
        await db.exec(capacityFunctionSql);
        await db.exec(holdCapacitySql);
        await db.exec(migration);
        await db.exec('UPDATE public.paid_analysis_capacity_policy SET max_active=2');
        await db.query('SELECT bind_paid_basic_2047_feature_replays($1,$2)',[requestId,JSON.stringify(proof)]);
        await db.query('SELECT start_paid_basic_2047_feature_replays($1)',[requestId]);
        const available = async () => (await db.query<{ slots:number }>('SELECT paid_analysis_capacity_available_v1(2) AS slots')).rows[0].slots;
        const reap = async () => (await db.query<{ reaped:boolean }>('SELECT reap_stale_paid_basic_2047_feature_replays($1) AS reaped',[requestId])).rows[0].reaped;
        expect(await available()).toBe(1);
        expect(await reap()).toBe(false);
        if(state==='exhausted claim') await db.query(`UPDATE analysis_pipeline_jobs SET attempt_count=7,status='processing',
            lease_token=$2,lease_expires_at=now()+interval '1 minute' WHERE job_key=$1`,[job,lease]);
        else await db.query(`UPDATE analysis_pipeline_jobs SET created_at=now()-interval '21 minutes' WHERE job_key=$1`,[job]);
        if(state==='exhausted claim') {
            expect(await reap()).toBe(false);
            await db.query(`UPDATE analysis_pipeline_jobs SET lease_expires_at=now()-interval '1 second' WHERE job_key=$1`,[job]);
            await db.query(`INSERT INTO analysis_v2_gemini_leases VALUES ($1,'quarantined',now()+interval '1 minute')`,[requestId]);
            expect(await reap()).toBe(false);
            await db.query(`UPDATE analysis_v2_gemini_leases SET expires_at=now()-interval '1 second' WHERE request_id=$1`,[requestId]);
        }
        expect(await reap()).toBe(true);
        expect(await reap()).toBe(false);
        expect(await available()).toBe(2);
        expect((await db.query(`SELECT request.status,receipt.error_code FROM analysis_requests request
            JOIN analysis_v2_failure_receipts receipt ON receipt.request_id=request.id WHERE request.id=$1`,[requestId])).rows)
            .toEqual([{status:'failed',error_code:error}]);
    } finally {
        await db.close();
    }
});

it('approves only the signed 16:01 candidate with an exact settled STOP rejection and pinned four-image input', async () => {
    const db = new PGlite();
    const original = {
        candidateId:candidate(1),sourceOperationKey:feature(1),
        sourceIdentity:{ ...identity(1), model_name:'gemini-3.7-flash',thinking_level:'HIGH',media_resolution:'MEDIUM',max_output_tokens:8192 },
        triageOperationKey:triage(1),triageAccountId:account(1),archiveSha256:sha(31),
    };
    const goMigration = readFileSync(new URL('../../../../../supabase/migrations/20261205165200_bind_paid_basic_1601_rejected_feature.sql', import.meta.url), 'utf8');
    try {
        await db.exec(schema);
        await db.exec(`
            UPDATE earlybird_orders SET paid_at='2026-12-05 16:01:10.5+09';
            UPDATE analysis_requests SET idempotency_key='earlybird:${orderId}';
            UPDATE analysis_v2_paid_gender_reviews SET bundle_version=2,decisions='{"${candidate(1)}":"female"}';
            UPDATE analysis_order_audit_bundles SET version=2;
            UPDATE analysis_v2_ai_attempts SET status='response_rejected',model_name='gemini-3.7-flash',thinking_level='HIGH',media_resolution='MEDIUM',max_output_tokens=8192
                WHERE operation_key='${feature(1)}';
            UPDATE analysis_v2_scheduler_operations SET result_json=jsonb_set(result_json,'{results,0,result,evidenceBasis}','"display_name_only"')
                WHERE operation_key='${triage(1)}';
            CREATE TABLE public.analysis_v2_mutual_rows(request_id uuid,username text,is_private bool,detailed_ordinal int);
            INSERT INTO public.analysis_v2_mutual_rows SELECT '${requestId}','fixture'||x,false,x FROM generate_series(1,107) x;
            CREATE TABLE public.analysis_v2_profile_media_inputs(request_id uuid,job_key text,ordinal int,stage text,input jsonb);
            INSERT INTO public.analysis_v2_profile_media_inputs VALUES
                ('${requestId}','track:profile-ai:batch:0',0,'triage','{"selectedCount":0,"archiveSha256":null}'),
                ('${requestId}','track:profile-ai:batch:0',0,'feature_remainder',
                 '{"selectedCount":4,"failures":[],"archiveSha256":"${original.archiveSha256}","operationKey":"${original.sourceOperationKey}"}');
        `);
        await db.exec(goMigration);
        const bind=(value:unknown)=>db.query('SELECT bind_paid_basic_1601_feature_replay($1,$2) AS accepted', [requestId,JSON.stringify(value)]);
        await db.exec('SET ROLE service_role');
        await expect(bind({...original,archiveSha256:sha(32)})).rejects.toThrow('PAID_BASIC_1601_FEATURE_HISTORY_DRIFT');
        await db.exec(`RESET ROLE; UPDATE analysis_v2_ai_attempts SET finish_reason='MAX_TOKENS' WHERE operation_key='${feature(1)}'; SET ROLE service_role;`);
        await expect(bind(original)).rejects.toThrow('PAID_BASIC_1601_FEATURE_HISTORY_DRIFT');
        await db.exec(`RESET ROLE; UPDATE analysis_v2_ai_attempts SET finish_reason='STOP' WHERE operation_key='${feature(1)}'; SET ROLE service_role;`);
        await db.exec(`RESET ROLE; INSERT INTO analysis_v2_ai_attempts
            SELECT request_id,job_key,operation_key,stage,'success','STOP',2,true,model_name,thinking_level,media_resolution,prompt_version,schema_version,max_output_tokens
            FROM analysis_v2_ai_attempts WHERE operation_key='${feature(1)}'; SET ROLE service_role;`);
        await expect(bind(original)).rejects.toThrow('PAID_BASIC_1601_FEATURE_HISTORY_DRIFT');
        await db.exec(`RESET ROLE; DELETE FROM analysis_v2_ai_attempts WHERE attempt=2; SET ROLE service_role;`);
        expect((await bind(original)).rows).toEqual([{accepted:true}]);
        await expect(bind(original)).rejects.toMatchObject({code:'23505'});
        await db.exec('RESET ROLE');
        expect((await db.query('SELECT source_operation_key,recovery_operation_key FROM paid_basic_1601_feature_replay_approval')).rows).toEqual([
            {source_operation_key:feature(1),recovery_operation_key:feature(11)},
        ]);
        expect((await db.query('SELECT status FROM analysis_v2_ai_attempts WHERE operation_key=$1',[feature(1)])).rows)
            .toEqual([{status:'response_rejected'}]);
        expect((await db.query('SELECT count(*)::int AS count FROM analysis_pipeline_jobs')).rows).toEqual([{count:1}]);
    } finally {
        await db.close();
    }
});

it('resumes the 16:01, 13:32 and 19:20 signed scopes with their exact evidence and batch counts', async () => {
    const db = new PGlite();
    const go = (file: string) => readFileSync(new URL(`../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8');
    const jobKey = 'track:approved-feature-recovery:1601';
    const original = {
        candidateId:candidate(1), sourceOperationKey:feature(1),
        sourceIdentity:{ ...identity(1), model_name:'gemini-3.7-flash', thinking_level:'HIGH', media_resolution:'MEDIUM', max_output_tokens:8192 },
        triageOperationKey:triage(1), triageAccountId:account(1), archiveSha256:sha(31),
    };
    const selectedIds=['profile:fixture1','post:fixture1-1:thumbnail','post:fixture1-2:thumbnail','post:fixture1-3:thumbnail'];
    const originalTriage={ evidenceBasis:'display_name_only' };
    const features={ oneLineOverview:'저장된 공개 여행 기록과 사진의 구성이 이어져요',appearanceGrade:4,exposureScore:2,
        partnerExclusionContext:'none',marriageEvidence:'none',partnerEvidence:'none',evidenceSelectionIds:{marriagePartner:[]} };
    const rpc = async <T>(call:string,args:unknown[]) => (await db.query<{value:T}>(`SELECT ${call} AS value`,args)).rows[0].value;
    try {
        await db.exec(schema);
        await db.exec(capacityFunctionSql);
        await db.exec(holdCapacitySql);
        await db.exec(dispatchSql);
        await db.exec(migration);
        await db.exec(go('20261205165200_bind_paid_basic_1601_rejected_feature.sql'));
        await db.exec(`
            CREATE TABLE public.earlybird_vertex_incident_checkpoint_recoveries(order_id uuid);
            CREATE TABLE public.analysis_v2_mutual_rows(request_id uuid,username text,is_private bool,detailed_ordinal int);
            CREATE TABLE public.analysis_v2_profile_media_inputs(request_id uuid,job_key text,ordinal int,stage text,input jsonb);
            CREATE TABLE public.analysis_v2_ai_scoring_stage_checkpoints(request_id uuid,stage_kind text,batch_key int,payload jsonb,item_count int);
            CREATE TABLE public.analysis_v2_media_artifacts(request_id uuid,registration_job_key text,artifact_key text,artifact_kind text,
                content_sha256 text,deleted_at timestamptz,expires_at timestamptz);
            CREATE TABLE public.analysis_v2_candidate_feature_manifests(request_id uuid,batch int,producer_job_key text);
            CREATE TABLE public.analysis_v2_dag_batch_topology(request_id uuid,topology_kind text,item_count int);
            CREATE TABLE public.analysis_v2_paid_gender_applications(request_id uuid,revision int,bundle_version int,roster_size int,minimum_determined int,determined int);
            CREATE TABLE public.analysis_order_audit_candidates(request_id uuid,version int,candidate_id text,username text,created_at timestamptz);
            CREATE TABLE public.analysis_progress_state(request_id uuid,status text,tracks jsonb,background_processing bool,
                revision int,progress_bp int,active_profile jsonb,eta_range jsonb,snapshot_fingerprint text,updated_at timestamptz);
            CREATE TABLE public.maintenance_jobs(kind text,target_key_hash text,state text,terminal_at timestamptz,payload jsonb,content_hash text);
            CREATE TABLE public.analysis_provider_admission_leases(request_id uuid,state text);
            CREATE TABLE public.analysis_v2_provider_runs(request_id uuid,status text);
            CREATE TABLE public.analysis_order_audit_assembly_queue(request_id uuid,purged_at timestamptz);
            ALTER TABLE public.analysis_requests ADD COLUMN current_step text,ADD COLUMN progress_step text;
            ALTER TABLE public.earlybird_orders ADD COLUMN updated_at timestamptz;
            ALTER TABLE public.earlybird_fulfillments ADD COLUMN capacity_first_started_at timestamptz,
                ADD COLUMN capacity_waited bool,ADD COLUMN manual_review_at timestamptz,ADD COLUMN last_error_code text,
                ADD COLUMN last_error_at timestamptz,ADD COLUMN next_attempt_at timestamptz,ADD COLUMN updated_at timestamptz;
            ALTER TABLE public.analysis_preflights ADD COLUMN user_id uuid,ADD COLUMN pii_scrubbed_at timestamptz;
            ALTER TABLE public.analysis_pipeline_jobs ADD COLUMN last_error_code text,ADD COLUMN last_error_at timestamptz;
            ALTER TABLE public.analysis_v2_failure_receipts ADD COLUMN created_at timestamptz DEFAULT now();
            ALTER TABLE public.analysis_v2_scheduler_operations ADD COLUMN lease_expires_at timestamptz;
            ALTER TABLE public.analysis_v2_ai_attempts ADD COLUMN created_at timestamptz DEFAULT '2026-12-05 07:15:51+00';
            ALTER TABLE public.vertex_ai_budget_reservations ADD COLUMN created_at timestamptz DEFAULT '2026-12-05 07:15:52+00';
            CREATE FUNCTION public.analysis_v2_calculate_progress_bp(jsonb,text) RETURNS int LANGUAGE sql AS $$SELECT 6300$$;
            CREATE FUNCTION public.analysis_v2_progress_snapshot_fingerprint(text,bool,jsonb,jsonb,jsonb) RETURNS text LANGUAGE sql AS $$SELECT 'fixture'$$;
            CREATE FUNCTION public.rearm_analysis_v2_job_dispatch_v2(uuid,text,int,uuid,uuid,text,smallint)
            RETURNS TABLE(rearmed bool,dispatch_generation int,dispatch_state text) LANGUAGE sql AS $$
                UPDATE public.analysis_pipeline_jobs SET dispatch_generation=$3+1,dispatch_state='reserved',
                    dispatch_reservation_token=$5 WHERE (request_id,job_key,dispatch_generation,dispatch_reservation_token)=($1,$2,$3,$4)
                RETURNING true,dispatch_generation,dispatch_state
            $$;
            ALTER TABLE public.analysis_v2_candidate_feature_rows ADD COLUMN unavailable_reason varchar(16),
                ADD CONSTRAINT analysis_v2_candidate_feature_unavailable_reason_check CHECK (
                    (terminal_classification='unavailable' AND unavailable_reason IN ('profile_fetch','ai_response'))
                    OR (terminal_classification<>'unavailable' AND unavailable_reason IS NULL));
            ALTER TABLE public.analysis_v2_candidate_feature_rows ADD COLUMN classification_source text,
                ADD COLUMN media_context jsonb,ADD COLUMN gender_operation_key text,ADD COLUMN gender_result_hash text,
                ADD COLUMN appearance_grade smallint,ADD COLUMN exposure_score smallint,ADD COLUMN is_business_account boolean,
                ADD COLUMN feature_partner_evidence_strong boolean,ADD COLUMN one_line_overview text;
            CREATE OR REPLACE FUNCTION public.admin_paid_gender_review_eligible_v1(p_request_id uuid) RETURNS bool LANGUAGE sql STABLE AS $$
                SELECT (r.status,f.status)=('failed','manual_review') FROM public.analysis_requests r
                    JOIN public.earlybird_fulfillments f ON f.request_id=r.id WHERE r.id=p_request_id
            $$;
            CREATE FUNCTION public.admin_paid_gender_review_candidates_v1(p_request_id uuid,int) RETURNS TABLE(candidate_id text) LANGUAGE sql STABLE AS $$
                SELECT f.candidate_id FROM public.analysis_v2_candidate_feature_rows f WHERE f.request_id=p_request_id
            $$;
            CREATE FUNCTION public.analysis_v2_result_valid_media_context(jsonb) RETURNS bool LANGUAGE sql IMMUTABLE AS $$
                SELECT jsonb_array_length($1->'selectionIds')=4
            $$;
            CREATE FUNCTION public.analysis_v2_ai_scoring_stage_envelope(c public.analysis_v2_ai_scoring_stage_checkpoints)
            RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('payload',c.payload) $$;
            UPDATE public.earlybird_fulfillments SET capacity_first_started_at=now();
            UPDATE public.analysis_preflights SET user_id='${buyerId}',admission_status='ready' WHERE id='${lease}';
            UPDATE public.analysis_pipeline_jobs SET last_error_code='${error}',dispatch_state='delivered',dispatch_generation=4,
                dispatch_reservation_token='${lease}',dispatch_workload_role='paid',dispatch_contract_version=2,dispatch_task_name='old-task'
                WHERE job_key='coordinator:join:primary-evidence';
            INSERT INTO public.analysis_order_audit_assembly_queue VALUES ('${requestId}',NULL);
            INSERT INTO public.analysis_progress_state(request_id,status,tracks,revision)
              VALUES ('${requestId}','failed','{"relationshipAi":{"stageCode":"EVIDENCE_JOINING"},"interactions":{"done":0},"finalization":{"done":0}}',9);
            UPDATE earlybird_orders SET paid_at='2026-12-05 16:01:10.5+09';
            UPDATE analysis_requests SET idempotency_key='earlybird:${orderId}';
            UPDATE analysis_v2_paid_gender_reviews SET bundle_version=2,decisions='{"${candidate(1)}":"female"}';
            UPDATE analysis_order_audit_bundles SET version=2;
            UPDATE analysis_v2_ai_attempts SET status='response_rejected',model_name='gemini-3.7-flash',thinking_level='HIGH',media_resolution='MEDIUM',max_output_tokens=8192
                WHERE operation_key='${feature(1)}';
            UPDATE analysis_v2_scheduler_operations SET result_json=jsonb_set(result_json,'{results,0,result}','${JSON.stringify(originalTriage)}')
                WHERE operation_key='${triage(1)}';
            INSERT INTO public.analysis_v2_mutual_rows SELECT '${requestId}','fixture'||x,false,x FROM generate_series(1,107) x;
            INSERT INTO public.analysis_v2_profile_media_inputs VALUES
                ('${requestId}','track:profile-ai:batch:0',0,'triage','{"selectedCount":0,"archiveSha256":null}'),
                ('${requestId}','track:profile-ai:batch:0',0,'feature_remainder',
                 '{"selectedCount":4,"failures":[],"archiveSha256":"${original.archiveSha256}","operationKey":"${original.sourceOperationKey}"}');
            DELETE FROM public.analysis_v2_candidate_feature_rows;
            INSERT INTO public.analysis_v2_candidate_feature_rows(request_id,candidate_id,instagram_id,batch,terminal_classification,unavailable_reason)
            SELECT '${requestId}','candidate:'||lpad(to_hex(i),40,'0'),'fixture'||i,(i-1)/30,
                CASE WHEN i=1 THEN 'unavailable' WHEN i<=100 THEN 'verified_non_female' ELSE 'unresolved' END, CASE WHEN i=1 THEN 'ai_response' END
            FROM generate_series(1,107) i;
            INSERT INTO public.analysis_v2_dag_batch_topology VALUES ('${requestId}','profile',107);
            INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,input_hash,status)
                SELECT '${requestId}','track:profile-ai:batch:'||i,'${sha(7)}','completed' FROM generate_series(0,3) i;
            INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints
                SELECT request_id,'profile_ai_batch',batch,jsonb_build_object('outcomes',jsonb_agg(jsonb_build_object(
                    'candidateId',candidate_id,'instagramId',instagram_id,'status',CASE WHEN terminal_classification='unavailable'
                        THEN 'analysis_unavailable' ELSE terminal_classification END))),count(*)::int
                FROM public.analysis_v2_candidate_feature_rows GROUP BY request_id,batch;
            INSERT INTO public.analysis_order_audit_candidates SELECT request_id,2,candidate_id,instagram_id,now() FROM public.analysis_v2_candidate_feature_rows;
        `);
        const reviewFile='20261205150000_apply_saved_paid_gender_review.sql';
        await db.exec(routine(reviewFile,'apply_analysis_v2_paid_gender_review'));
        await db.exec(routine('20261205150100_resume_saved_paid_gender_review.sql','resume_saved_paid_gender_review'));
        await db.exec(go('20261205160700_resume_saved_basic_1515_gender_review.sql'));
        await db.exec(go('20261205165100_resume_saved_basic_1601_gender_review.sql'));
        await db.exec(routine(reviewFile,'analysis_v2_paid_gender_review_for_batch'));
        await db.exec(`CREATE FUNCTION public.load_analysis_v2_profile_ai_stage_batches(p_request_id uuid,text,uuid,text) RETURNS jsonb
            LANGUAGE sql AS $$ SELECT public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))
            FROM public.analysis_v2_ai_scoring_stage_checkpoints checkpoint WHERE batch_key=0 $$;`);
        // Production's 20:47 patch adds a separate call inside a legacy incident branch.
        for (const [signature, legacyGuard, priorGuard] of [
            ['reserve_analysis_v2_ai_attempt(uuid,text,uuid,text,smallint,uuid,jsonb)', 'public.assert_paid_basic_profile_2047_model_not_repeated(p_request_id, p_operation_key)',
                'public.assert_paid_basic_2047_feature_replay_reservation(p_request_id,p_operation_key,p_attempt,p_job_key,p_claim_token)'],
            ['reserve_vertex_ai_budget(text,text,text,text,integer,text,text,text,bigint,integer,numeric,date,numeric,numeric,numeric)', 'public.assert_paid_basic_profile_2047_model_not_repeated(v_run_id::UUID, v_operation_key)',
                'public.assert_paid_basic_2047_feature_replay_reservation(v_run_id::UUID,v_operation_key,p_attempt,NULL,NULL,v_order_id)'],
        ]) {
            const definition=await rpc<string>('pg_get_functiondef($1::regprocedure)',[signature]);
            await db.exec(definition.replace('BEGIN',`BEGIN
    IF false THEN PERFORM ${priorGuard}; END IF;`));
            expect(definition).toContain(legacyGuard);
        }
        await db.exec(`CREATE SCHEMA paid_standard_capacity;
            CREATE FUNCTION public.paid_standard_capacity_lineage_v1(uuid) RETURNS bool LANGUAGE sql AS $$SELECT true$$;
            CREATE FUNCTION paid_standard_capacity.lock_approved(uuid,text,uuid) RETURNS bool LANGUAGE sql AS $$SELECT false$$;`);
        const authorize=await rpc<string>('pg_get_functiondef($1::regprocedure)', ['authorize_analysis_v2_vertex_dispatch_v1(uuid,text,uuid,text)']);
        await db.exec(authorize.replace(`    RETURN FOUND AND v_expires_at IS NOT NULL
        AND v_expires_at > pg_catalog.clock_timestamp();`, `    IF NOT FOUND OR v_expires_at IS NULL OR v_expires_at <= pg_catalog.clock_timestamp() THEN
        RETURN false;
    END IF;
    IF p_job_key='track:approved-feature-recovery:2047' THEN
        RETURN public.paid_basic_2047_feature_replay_open(p_request_id,p_job_key,p_claim_token);
    END IF;
    IF public.paid_standard_capacity_lineage_v1(p_request_id) THEN
        RETURN paid_standard_capacity.lock_approved(p_request_id,p_job_key,p_claim_token);
    END IF;
    RETURN true;`));
        await db.exec(go('20261205165300_run_and_apply_paid_basic_1601_feature.sql'));
        await db.exec(go('20261205173000_resume_saved_basic_1332_gender_review.sql'));
        await db.exec('UPDATE public.paid_analysis_capacity_policy SET max_active=2');
        const receipts = () => rpc<unknown>('(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.operation_key) FROM analysis_v2_ai_attempts a WHERE a.job_key<>$1)',[jobKey]);
        await db.exec("SET timezone='Asia/Seoul'");
        const before=await receipts();
        await db.exec("SET ROLE service_role");
        expect(await rpc('bind_paid_basic_1601_feature_replay($1,$2)',[requestId,JSON.stringify(original)])).toBe(true);
        await db.exec("RESET ROLE; SET timezone='UTC'");
        await expect(rpc('apply_analysis_v2_paid_gender_review($1,1,2,59)',[requestId])).rejects.toThrow('PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE');
        await db.query(`INSERT INTO public.earlybird_vertex_incident_checkpoint_recoveries VALUES ($1)`,[orderId]);
        expect(await rpc('start_paid_basic_1601_feature_replay($1)',[requestId])).toBe('blocked');
        await db.exec('DELETE FROM public.earlybird_vertex_incident_checkpoint_recoveries');
        expect(await rpc('start_paid_basic_1601_feature_replay($1)',[requestId])).toBe('started');
        expect(await rpc('paid_analysis_capacity_available_v1(2)',[])).toBe(1);
        await db.query("SELECT reserve_analysis_v2_job_dispatch_v2($1,$2,$3,'paid',2::smallint)",[requestId,jobKey,lease]);
        await db.query("UPDATE public.analysis_pipeline_jobs SET dispatch_state='enqueued' WHERE job_key=$1",[jobKey]);
        const claimed=await db.query<{input_hash:string;claimed:boolean}>("SELECT input_hash,claimed FROM claim_analysis_v2_job_v2($1,$2,1,$3,$3,120,7,'paid',2::smallint)",[requestId,jobKey,lease]);
        expect(claimed.rows[0].claimed).toBe(true);
        const args=[requestId,jobKey,lease,claimed.rows[0].input_hash];
        expect(await rpc('authorize_analysis_v2_vertex_dispatch_v1($1,$2,$3,$4)',args)).toBe(true);
        expect(await rpc('authorize_analysis_v2_vertex_dispatch_v1($1,$2,$3,$4)',[...args.slice(0,3),sha(900)])).toBe(false);
        const load = () => rpc<Record<string,unknown>>('load_paid_basic_1601_feature_replay_input($1,$2,$3,$4)',args);
        expect(await load()).toMatchObject({action:'generate',candidateId:original.candidateId});
        const reserve=(op:string,attempt:number)=>rpc("reserve_analysis_v2_ai_attempt($1,$2,$3,$4,$5::smallint,$3,'{}'::jsonb)",[requestId,jobKey,lease,op,attempt]);
        await expect(reserve(feature(1),1)).rejects.toThrow('NOT_APPROVED');
        await expect(reserve(feature(11),2)).rejects.toThrow('NOT_APPROVED');
        const budget=(attempt:number)=>rpc("reserve_vertex_ai_budget('fixture',$1,$2,$3,$4,'default','fixture-model','global',1,1,0.01,current_date,1,1,1)",
            [requestId,orderId,feature(11),attempt]);
        await expect(budget(2)).rejects.toThrow('NOT_APPROVED');
        await db.query(`INSERT INTO analysis_v2_ai_attempts
            SELECT request_id,job_key,operation_key,stage,'success','STOP',2,true,model_name,thinking_level,media_resolution,prompt_version,schema_version,max_output_tokens
            FROM analysis_v2_ai_attempts WHERE operation_key=$1`,[feature(1)]);
        await expect(reserve(feature(11),1)).rejects.toThrow('NOT_APPROVED');
        await expect(budget(1)).rejects.toThrow('NOT_APPROVED');
        await db.query('DELETE FROM analysis_v2_ai_attempts WHERE attempt=2');
        expect(await reserve(feature(11),1)).toBe('');
        expect(await rpc("reserve_vertex_ai_budget('fixture',$1,$2,$3,1,'default','fixture-model','global',1,1,0.01,current_date,1,1,1)",[requestId,orderId,feature(11)])).toBe('');
        await expect(rpc('apply_analysis_v2_paid_gender_review($1,1,2,59)',[requestId])).rejects.toThrow('PAID_GENDER_REVIEW_NOT_APPLICABLE');
        await db.query("INSERT INTO public.vertex_ai_budget_reservations VALUES ($1,$2,1,$3,'reserved',false,NULL)",[requestId,feature(11),orderId]);
        expect(await load()).toMatchObject({action:'done',checkpoint:null});
        await expect(rpc("reserve_vertex_ai_budget('fixture',$1,$2,$3,1,'default','fixture-model','global',1,1,0.01,current_date,1,1,1)",[requestId,orderId,feature(11)])).rejects.toThrow('NOT_APPROVED');
        await db.query("UPDATE public.vertex_ai_budget_reservations SET state='settled',actual_cost_usd=0.01 WHERE operation_key=$1",[feature(11)]);
        await db.query("INSERT INTO public.analysis_v2_ai_attempts VALUES ($1,$2,$3,'featureAnalysis','success','STOP',1,true,'fixture-model','LOW','LOW','fixture-v1',1,4000)",[requestId,jobKey,feature(11)]);
        await expect(reserve(feature(11),1)).rejects.toThrow('NOT_APPROVED');
        await db.query("INSERT INTO public.analysis_v2_ai_result_checkpoints VALUES ($1,$2,$3,'featureAnalysis',$4,$5,$6,$7,'generated',1)",
            [requestId,jobKey,feature(11),sha(60),JSON.stringify(features),sha(1),sha(11)]);
        expect(await load()).toMatchObject({action:'restore',checkpoint:features});
        const bundleId=await rpc<string>("'bundle:'||encode(sha256(convert_to('analysis-v2-candidate-bundle-v1'||chr(10)||$1::text,'UTF8')),'hex')",[original.candidateId]);
        const bundleArtifactKey=analysisV2MediaBundleArtifactKeyV2(bundleId,selectedIds);
        const evidence={scope:'paid-basic-1601-feature-replay-v1',candidateId:original.candidateId, sourceOperationKey:feature(1), operationKey:feature(11),
            resultHash:sha(60),triageOperationKey:triage(1),triageResultHash:sha(62),bundleArtifactKey,
            triage:originalTriage,feature:{features,analyzedSelectionIds:selectedIds}};
        const media={bundleId,selectionIds:selectedIds,featureAnalyzedSelectionIds:selectedIds,triageAnalyzedSelectionIds:[],triageEvidenceBasis:'display_name_only'};
        const seal=()=>rpc('seal_paid_basic_1601_feature_replay($1,$2,$3,$4,$5,$6,false)',[...args,JSON.stringify(evidence),JSON.stringify(media)]);
        expect(await seal()).toBe(false);
        await db.query("INSERT INTO public.analysis_v2_media_artifacts VALUES ($1,$2,$3,'media_bundle',$4,NULL,now()+interval '1 hour')",
            [requestId,jobKey,bundleArtifactKey,original.archiveSha256]);
        expect(await seal()).toBe(true);
        expect(await seal()).toBe(true);
        expect(await load()).toMatchObject({action:'done'});
        expect(await rpc('finish_paid_basic_1601_feature_replay($1,$2,$3,$4)',args)).toBe(true);
        expect(await rpc('start_paid_basic_1601_feature_replay($1)',[requestId])).toBe('already_started');
        expect(await rpc('paid_analysis_capacity_available_v1(2)',[])).toBe(2);
        await db.query('INSERT INTO public.analysis_order_audit_bundles VALUES ($1,3)',[requestId]);
        await db.query('INSERT INTO public.analysis_order_audit_candidates SELECT request_id,3,candidate_id,username,now() FROM public.analysis_order_audit_candidates WHERE version=2');
        const resume=()=>rpc("resume_saved_paid_gender_review($1,1,2,encode(sha256(convert_to('old-task','UTF8')),'hex'))",[requestId]);
        await db.query("UPDATE public.analysis_order_audit_candidates SET username='changed' WHERE version=3 AND candidate_id=$1",[candidate(2)]);
        expect(await resume()).toBe('blocked');
        await db.query("UPDATE public.analysis_order_audit_candidates SET username='fixture2' WHERE version=3 AND candidate_id=$1",[candidate(2)]);
        await expect(resume()).rejects.toMatchObject({
            code:'23514', constraint:'analysis_v2_candidate_feature_unavailable_reason_check',
        });
        await db.exec(go('20261205165900_clear_paid_basic_1601_materialized_unavailable_reason.sql'));
        await db.query("UPDATE public.analysis_v2_candidate_feature_rows SET unavailable_reason='profile_fetch' WHERE candidate_id=$1",[candidate(1)]);
        expect(await resume()).toBe('blocked');
        await db.query("UPDATE public.analysis_v2_candidate_feature_rows SET unavailable_reason='ai_response' WHERE candidate_id=$1",[candidate(1)]);
        expect(await resume()).toBe('resumed');
        expect(await resume()).toBe('already_resumed');
        expect(await rpc('(SELECT unavailable_reason FROM public.analysis_v2_candidate_feature_rows WHERE candidate_id=$1)',[candidate(1)])).toBeNull();
        const nativePartnerMatcher=routine('20260723013000_fix_partner_safety_checkpoint_contract.sql','analysis_v2_result_partner_safety_row_matches');
        await db.exec(nativePartnerMatcher);
        const capturedMatcher=await rpc<string>('pg_get_functiondef($1::regprocedure)',
            ['analysis_v2_result_partner_safety_row_matches(uuid,text,jsonb)']);
        await db.exec(capturedMatcher.replace('p_value jsonb)','p_value jsonb,p_verified_sources uuid[])'));
        await db.exec(routine('20260713185711_add_analysis_v2_result_finalization.sql','analysis_v2_result_valid_ref_list'));
        const partnerRow=(candidateId:string) => ({
            candidateId,source:'not_collected',hasStrongPartnerEvidence:false,hasWeakPartnerEvidence:false,strongEvidenceBasis:'none',
            evidenceSelectionIds:[],bundleId:null,operationKey:null,aiResultHash:null,
        });
        const partnerProof=(candidateId:string, production=true)=>rpc<boolean>(
            production ? "analysis_v2_result_partner_safety_row_matches($1,'track:partner-safety',$2,'{}'::uuid[])"
                : "analysis_v2_result_partner_safety_row_matches($1,'track:partner-safety',$2)",
            [requestId,JSON.stringify(partnerRow(candidateId))]);
        await db.query("INSERT INTO public.analysis_v2_candidate_feature_manifests VALUES ($1,0,'track:profile-ai:batch:0')",[requestId]);
        await db.query("INSERT INTO public.analysis_v2_ai_result_checkpoints VALUES ($1,'track:profile-ai:batch:0',$2,'featureAnalysis',$3,$4,$5,$6,'generated',1)",
            [requestId,feature(12),sha(61),JSON.stringify(features),sha(2),sha(12)]);
        const setOther=(operation:string,hash:string)=>db.query(`UPDATE public.analysis_v2_candidate_feature_rows SET classification_source='manual_review',
            terminal_classification='verified_female',media_context=$1,feature_operation_key=$2,feature_result_hash=$3 WHERE candidate_id=$4`,
            [JSON.stringify(media),operation,hash,candidate(2)]);
        await setOther(feature(12),sha(61));
        expect(await partnerProof(candidate(2))).toBe(true);
        expect(await partnerProof(candidate(1))).toBe(false);
        await db.exec(go('20261205170000_allow_sealed_paid_basic_1601_partner_feature_lineage.sql'));
        await db.exec(`CREATE TABLE IF NOT EXISTS paid_result_email_outbox(order_id uuid);
            CREATE TABLE test_2047_followup_sources(request_id uuid,candidate_id text,value jsonb);
            CREATE FUNCTION paid_basic_2047_followup_feature_source_v1(uuid,text) RETURNS jsonb LANGUAGE sql STABLE AS $$
                SELECT value FROM public.test_2047_followup_sources WHERE (request_id,candidate_id)=($1,$2) $$;`);
        await db.exec(go('20261205201500_adopt_settled_basic_2047_features.sql'));
        expect(await rpc('load_paid_basic_2047_feature_materialization($1,$2,$3,$4)',[requestId,job,lease,sha(1)])).toBeNull();
        await expect(rpc('seal_paid_basic_2047_feature_materialization($1,$2,$3,$4,$5)',[requestId,job,lease,sha(1),'[]']))
            .rejects.toThrow('PAID_BASIC_2047_MATERIALIZATION_INCOMPLETE');
        expect(await partnerProof(candidate(1))).toBe(true);
        expect(await partnerProof(candidate(1),false)).toBe(true);
        expect(await partnerProof(candidate(2))).toBe(true);
        await setOther(feature(11),sha(60));
        expect(await partnerProof(candidate(2))).toBe(false);
        await db.query('UPDATE public.analysis_v2_candidate_feature_rows SET feature_result_hash=$1 WHERE candidate_id=$2',[sha(999),candidate(1)]);
        expect(await partnerProof(candidate(1))).toBe(false);
        await db.query('UPDATE public.analysis_v2_candidate_feature_rows SET feature_result_hash=$1 WHERE candidate_id=$2',[sha(60),candidate(1)]);

        expect(await rpc('(SELECT determined FROM public.analysis_v2_paid_gender_applications WHERE request_id=$1)',[requestId])).toBe(100);
        expect(await rpc("load_analysis_v2_profile_ai_stage_batches($1,'',$2,'')",[requestId,lease])).toMatchObject({
            paidGenderReview:{rosterSize:107,minimumDetermined:59,decisions:{[original.candidateId]:'female'},recoveredFeature:evidence},
        });
        expect(await rpc<unknown>('(SELECT item FROM analysis_v2_ai_scoring_stage_checkpoints c,jsonb_array_elements(c.payload->\'outcomes\') item WHERE item->>\'candidateId\'=$1)',[original.candidateId]))
            .toMatchObject({status:'analysis_unavailable'});
        await db.exec("SET timezone='Asia/Seoul'");
        expect(await receipts()).toEqual(before);

        // Simulate seven independently proved supplements. The normal working
        // checkpoint and both old/new ledgers are unchanged if one is missing.
        await db.exec('BEGIN');
        try {
            await db.exec(`
                UPDATE earlybird_orders SET paid_at='2026-12-02 20:47:48.572369+09';
                UPDATE analysis_requests SET status='failed',idempotency_key='earlybird:'||'${orderId}'||'.r1';
                UPDATE earlybird_fulfillments SET status='manual_review',lease_token=NULL,lease_expires_at=NULL;
                DELETE FROM paid_basic_1601_feature_replay_approval;
                DELETE FROM analysis_v2_paid_gender_applications;
                DELETE FROM analysis_v2_paid_gender_reviews;
                DELETE FROM analysis_v2_ai_attempts;
                DELETE FROM vertex_ai_budget_reservations;
                DELETE FROM analysis_v2_ai_result_checkpoints;
                DELETE FROM analysis_v2_scheduler_operations;
                DELETE FROM analysis_v2_media_artifacts;
                DELETE FROM analysis_order_audit_bundles;
                DELETE FROM analysis_order_audit_candidates;
                DELETE FROM analysis_v2_candidate_feature_rows;
                DELETE FROM analysis_pipeline_jobs WHERE job_key='${job}';
                INSERT INTO analysis_pipeline_jobs(request_id,job_key,status) VALUES('${requestId}','${job}','completed');
                INSERT INTO analysis_v2_candidate_feature_rows(request_id,candidate_id,instagram_id,batch,terminal_classification,unavailable_reason)
                    SELECT '${requestId}','candidate:'||lpad(to_hex(i),40,'0'),'fixture'||i,(i-1)/30,'unavailable','ai_response'
                    FROM generate_series(1,88) AS i;
                INSERT INTO analysis_order_audit_bundles VALUES('${requestId}',4),('${requestId}',6);
                INSERT INTO analysis_order_audit_candidates(request_id,version,candidate_id,username,created_at)
                    SELECT request_id,v,candidate_id,instagram_id,now() FROM analysis_v2_candidate_feature_rows CROSS JOIN (VALUES(4),(6)) versions(v);
                INSERT INTO analysis_v2_paid_gender_reviews SELECT '${requestId}',1,4,jsonb_object_agg(candidate_id,'female'::text)
                    FROM analysis_v2_candidate_feature_rows;
            `);
            expect(await rpc('paid_basic_2047_signed_review_matches($1,4)',[requestId])).toBe(true);
            for (let i = 101; i <= 107; i++) {
                const id = candidate(i - 100);
                const replay = { ...identity(i), prompt_version:'paid-basic-2047-feature-replay-v1' };
                const operation = feature(i + 10);
                const raw = {...features,oneLineOverview:`확인된 기록을 차례로 살펴봤어요. ${i}`};
                const batch = i===101 ? 0 : i===107 ? 2 : 1;
                const triageOrigin = batch===0 ? 'safe_fallback' : 'checkpoint';
                const sourceTriage = { routingDecision:'route_to_feature_analysis',analyzedSelectionIds:[],
                    assessment:{inferredGender:'unknown',confidence:'low',ownerConsistency:'not_visible',evidenceSelectionIds:[]} };
                const saved = { candidateId:id,operationKey:operation,resultHash:sha(i+20),feature:{features:raw},
                    triage:sourceTriage,triageOrigin,triageResultHash:sha(i+30),bundleArtifactKey:sha(i+40) };
                await db.query('UPDATE analysis_v2_candidate_feature_rows SET batch=$1 WHERE candidate_id=$2',[batch,id]);
                if (batch!==1) {
                    await db.query('INSERT INTO test_2047_followup_sources VALUES($1,$2,$3)',[requestId,id,JSON.stringify({
                        orderId,candidateId:id,sourceOperationKey:feature(i),recoveryOperationKey:operation,
                        triageOperationKey:triage(i),triageAccountId:account(i),triage:sourceTriage,triageSource:triageOrigin,
                    })]);
                }
                await db.query(`INSERT INTO paid_basic_2047_feature_replays(request_id,order_id,candidate_id,source_request_id,source_operation_key,
                    source_attempt,source_receipt_sha256,recovery_identity,triage_request_id,triage_operation_key,triage_account_id,
                    result_hash,result_json,signed_feature_evidence,signed_feature_media_context,signed_feature_business,signed_feature_bundle_sha)
                    VALUES($1,$2,$3,$1,$4,1,$5,$6,$1,$7,$8,$9,$10,$11,'{}',false,$12)`,[
                    requestId,orderId,id,feature(i),sha(i),JSON.stringify(replay),triage(i),account(i),sha(i+20),
                    JSON.stringify(raw),JSON.stringify(saved),sha(i+50)]);
                for (const [key,stage,producer] of [[operation,'featureAnalysis',job],[triage(i),'genderTriage',`track:profile-ai:batch:${batch}`]]) {
                    await db.query(`INSERT INTO analysis_v2_ai_attempts(request_id,job_key,operation_key,stage,status,finish_reason,attempt,usage_complete)
                        VALUES($1,$2,$3,$4,'success','STOP',1,true)`,[requestId,producer,key,stage]);
                    await db.query(`INSERT INTO vertex_ai_budget_reservations(run_id,operation_key,attempt,order_id,state,usage_unknown,actual_cost_usd)
                        VALUES($1,$2,1,$3,'settled',false,0.01)`,[requestId,key,orderId]);
                }
                await db.query(`INSERT INTO analysis_v2_scheduler_operations(request_id,job_key,operation_key,stage,status,result_json)
                    VALUES($1,$4,$2,'genderTriage','ready',$3)`,[requestId,triage(i),
                        JSON.stringify({results:[{accountId:account(i),source:triageOrigin,result:sourceTriage}]}),`track:profile-ai:batch:${batch}`]);
                await db.query(`INSERT INTO analysis_v2_ai_result_checkpoints VALUES($1,$2,$3,'featureAnalysis',$4,$5,$6,$7,'generated',1)`,
                    [requestId,job,operation,sha(i+20),JSON.stringify(raw),sha(i),sha(i+10)]);
                await db.query(`INSERT INTO analysis_v2_media_artifacts VALUES($1,$2,$3,'media_bundle',$4,NULL,now()+interval '2 days')`,
                    [requestId,job,saved.bundleArtifactKey,sha(i+50)]);
            }
            const originalBytes=await rpc(`(SELECT jsonb_agg(to_jsonb(c)) FROM analysis_v2_ai_result_checkpoints c)`,[]);
            const originalBudget=await rpc(`(SELECT jsonb_agg(to_jsonb(b)) FROM vertex_ai_budget_reservations b)`,[]);
            await db.exec("SAVEPOINT missing; UPDATE analysis_v2_media_artifacts SET expires_at=now()-interval '1 hour' WHERE artifact_key=(SELECT min(artifact_key) FROM analysis_v2_media_artifacts)");
            await expect(rpc('materialize_paid_basic_2047_signed_features($1,1,4)',[requestId])).rejects.toThrow('PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE');
            await db.exec('ROLLBACK TO SAVEPOINT missing');
            expect(await rpc("(SELECT count(*)::int FROM analysis_v2_candidate_feature_rows WHERE feature_operation_key IS NOT NULL)",[])).toBe(0);
            await db.exec("SAVEPOINT uncertain; UPDATE vertex_ai_budget_reservations SET usage_unknown=true WHERE operation_key=(SELECT min(operation_key) FROM vertex_ai_budget_reservations)");
            await expect(rpc('materialize_paid_basic_2047_signed_features($1,1,4)',[requestId])).rejects.toThrow('PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE');
            await db.exec('ROLLBACK TO SAVEPOINT uncertain');
            await db.exec("SAVEPOINT fallback; UPDATE test_2047_followup_sources SET value=jsonb_set(value,'{triageSource}',to_jsonb('checkpoint'::text)) WHERE value->>'triageSource'='safe_fallback'");
            await expect(rpc('materialize_paid_basic_2047_signed_features($1,1,4)',[requestId])).rejects.toThrow('PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE');
            await db.exec('ROLLBACK TO SAVEPOINT fallback');
            await rpc('materialize_paid_basic_2047_signed_features($1,1,4)',[requestId]);
            expect(await rpc("(SELECT count(*)::int FROM analysis_v2_candidate_feature_rows WHERE terminal_classification='verified_female' AND unavailable_reason IS NULL)",[])).toBe(7);
            expect(await rpc("(SELECT jsonb_agg(to_jsonb(c)) FROM analysis_v2_ai_result_checkpoints c)",[])).toEqual(originalBytes);
            expect(await rpc("(SELECT jsonb_agg(to_jsonb(b)) FROM vertex_ai_budget_reservations b)",[])).toEqual(originalBudget);
        } finally {
            await db.exec('ROLLBACK');
        }

        // Reset the same synthetic records for the independent 13:32 recovery.
        await db.exec(`
            DELETE FROM public.paid_basic_1601_feature_replay_approval;
            DELETE FROM public.analysis_v2_paid_gender_applications;
            DELETE FROM public.maintenance_jobs;
            DELETE FROM public.analysis_v2_ai_scoring_stage_checkpoints;
            DELETE FROM public.analysis_pipeline_jobs WHERE job_key<>'coordinator:join:primary-evidence';
            DELETE FROM public.analysis_v2_mutual_rows WHERE detailed_ordinal>53;
            DELETE FROM public.analysis_v2_candidate_feature_rows;
            UPDATE public.earlybird_orders SET paid_at='2026-12-03 13:32:33+09';
            UPDATE public.earlybird_fulfillments SET status='manual_review';
            UPDATE public.analysis_requests SET status='failed',error_message='${error}',completed_at=now(),background_processing=false;
            UPDATE public.analysis_progress_state SET status='failed';
            UPDATE public.analysis_pipeline_jobs SET status='failed',last_error_code='${error}',dispatch_state='delivered',
                dispatch_task_name='old-task' WHERE job_key='coordinator:join:primary-evidence';
            INSERT INTO public.analysis_v2_failure_receipts(request_id,failed_job_key,failed_job_input_hash,failed_claim_token,error_code)
                SELECT request_id,job_key,input_hash,'${lease}','${error}' FROM public.analysis_pipeline_jobs;
            INSERT INTO public.analysis_v2_provider_cleanup_intents
                SELECT request_id,job_key,input_hash,'${lease}','${error}',now() FROM public.analysis_pipeline_jobs;
            UPDATE public.analysis_v2_dag_batch_topology SET item_count=53;
            INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,input_hash,status)
                SELECT '${requestId}','track:profile-ai:batch:'||i,'${sha(7)}','completed' FROM generate_series(0,1) i;
            INSERT INTO public.analysis_v2_candidate_feature_rows(request_id,candidate_id,instagram_id,batch,terminal_classification,
                unavailable_reason,feature_operation_key,feature_result_hash)
            SELECT '${requestId}','candidate:'||lpad(to_hex(i),40,'0'),'fixture'||i,(i-1)/30,
                CASE WHEN i<=40 THEN 'verified_non_female' WHEN i IN (47,48) THEN 'unavailable' ELSE 'unresolved' END,
                CASE WHEN i IN (47,48) THEN 'ai_response' END, CASE WHEN i BETWEEN 41 AND 46 THEN '${feature(71)}' END,
                CASE WHEN i BETWEEN 41 AND 46 THEN '${sha(72)}' END FROM generate_series(1,53) i;
            UPDATE public.analysis_v2_paid_gender_reviews SET bundle_version=3,decisions=(
                SELECT jsonb_object_agg(candidate_id,CASE WHEN substring(instagram_id FROM 8)::int BETWEEN 41 AND 46
                    THEN 'female' ELSE 'male' END)
                FROM public.analysis_v2_candidate_feature_rows WHERE substring(instagram_id FROM 8)::int BETWEEN 41 AND 48
                   OR substring(instagram_id FROM 8)::int BETWEEN 1 AND 19
            );
            INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints
            SELECT request_id,'profile_ai_batch',batch,jsonb_build_object('outcomes',jsonb_agg(jsonb_build_object(
                'candidateId',candidate_id,'instagramId',instagram_id,'status',terminal_classification,
                'featureOperationKey',feature_operation_key,'featureResultHash',feature_result_hash,
                'feature',CASE WHEN feature_operation_key IS NOT NULL THEN jsonb_build_object('features','${JSON.stringify(features)}'::jsonb) END
            ))),count(*)::int FROM public.analysis_v2_candidate_feature_rows GROUP BY request_id,batch;
        `);
        const resume1332=(bundleVersion=3)=>rpc("resume_saved_paid_gender_review($1,1,$2,encode(sha256(convert_to('old-task','UTF8')),'hex'))",
            [requestId,bundleVersion]);
        expect(await resume1332()).toBe('blocked');
        await db.exec("UPDATE earlybird_orders SET paid_at='2026-12-03 13:32:32.5+09'");
        expect(await resume1332(2)).toBe('blocked');
        await db.query("INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints VALUES ($1,'profile_ai_batch',2,'{\"outcomes\":[]}',0)",[requestId]);
        expect(await resume1332()).toBe('blocked');
        await db.exec("DELETE FROM public.analysis_v2_ai_scoring_stage_checkpoints WHERE batch_key=2");
        await db.exec('BEGIN');
        expect(await resume1332()).toBe('resumed');
        expect(await resume1332()).toBe('already_resumed');
        expect(await rpc(`(SELECT jsonb_build_array(roster_size,minimum_determined,determined)
            FROM public.analysis_v2_paid_gender_applications WHERE request_id=$1)`,[requestId])).toEqual([53,30,48]);
        expect(await rpc(`(SELECT count(*)::int FROM public.analysis_v2_candidate_feature_rows
            WHERE request_id=$1 AND terminal_classification='unavailable' AND unavailable_reason='ai_response')`,[requestId])).toBe(2);
        expect(await receipts()).toEqual(before);
        await db.exec('ROLLBACK');

        // Use synthetic fingerprints for the same production functions and row types.
        await db.exec(`
            UPDATE public.earlybird_orders SET paid_at='2026-12-02 19:20:50.5+09',
                target_followers_count=267,target_following_count=267;
            UPDATE public.analysis_requests SET idempotency_key='earlybird:'||'${orderId}'||'.r2';
            UPDATE public.analysis_pipeline_jobs SET dispatch_generation=1,attempt_count=1
                WHERE job_key='coordinator:join:primary-evidence';
            DELETE FROM public.analysis_order_audit_bundles WHERE version>2;
            UPDATE public.analysis_v2_dag_batch_topology SET item_count=121;
            INSERT INTO public.analysis_v2_mutual_rows
                SELECT '${requestId}','fixture'||i,false,i FROM generate_series(54,121) i;
            INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,input_hash,status)
                SELECT '${requestId}','track:profile-ai:batch:'||i,'${sha(7)}','completed' FROM generate_series(2,4) i;
            UPDATE public.analysis_v2_candidate_feature_rows SET terminal_classification='verified_non_female',unavailable_reason=NULL;
            INSERT INTO public.analysis_v2_candidate_feature_rows(request_id,candidate_id,instagram_id,batch,
                terminal_classification,feature_operation_key,feature_result_hash)
                SELECT '${requestId}','candidate:'||lpad(to_hex(i),40,'0'),'fixture'||i,(i-1)/30,'unresolved',
                    CASE WHEN i<=61 THEN 'feature-analysis:'||lpad(to_hex(i),64,'0') END,
                    CASE WHEN i<=61 THEN lpad(to_hex(i),64,'0') END FROM generate_series(54,121) i;
            UPDATE public.analysis_v2_paid_gender_reviews SET bundle_version=2,decisions=(
                SELECT jsonb_object_agg(candidate_id,CASE WHEN i<=61 THEN 'female' ELSE 'male' END)
                FROM public.analysis_v2_candidate_feature_rows f
                CROSS JOIN LATERAL (SELECT substring(f.instagram_id FROM 8)::int AS i) n WHERE i BETWEEN 54 AND 116
            );
            DELETE FROM public.analysis_v2_ai_scoring_stage_checkpoints WHERE stage_kind='profile_ai_batch';
            INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints
                SELECT request_id,'profile_ai_batch',batch,jsonb_build_object('outcomes',jsonb_agg(jsonb_build_object(
                    'candidateId',candidate_id,'instagramId',instagram_id,'status',terminal_classification,
                    'featureOperationKey',feature_operation_key,'featureResultHash',feature_result_hash,
                    'feature',CASE WHEN feature_operation_key IS NOT NULL THEN jsonb_build_object('features','${JSON.stringify(features)}'::jsonb) END
                ))),count(*)::int FROM public.analysis_v2_candidate_feature_rows GROUP BY request_id,batch;
            SET TimeZone='UTC';
        `);
        const shaOf = (value: string) => rpc<string>("encode(sha256(convert_to($1,'UTF8')),'hex')", [value]);
        await db.exec(routine('20261205015000_recover_one_basic_1920_with_coderx_following.sql','earlybird_basic_1920_following_order')
            .replace('344f4c045d50da5e80ded5d548a1851ac2bd8784a7ef0044da7ebb1f86b31eea', await shaOf(requestId)));
        const fixtureReceipts = await rpc<string[]>(`(SELECT jsonb_build_array(
            encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex'),
            encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex'))
            FROM analysis_v2_failure_receipts f JOIN analysis_v2_provider_cleanup_intents c USING (request_id))`, []);
        await db.exec(go('20261205193000_resume_saved_basic_1920_gender_review.sql')
            .replace('6a5bfae08c5483fc65d674c7c675268d34e2ec2d882e51c20e28c9a6f1f07d72',fixtureReceipts[0])
            .replace('6d5ca59ffb2b20d2b07342142c7928d6f01908530882f859afe8bd766e7739ff',fixtureReceipts[1])
            .replace('bd6cc43d5c5ca5e85c31a6c0b37bf494e18ecf35d9613380cd3034a5d76dee89', await shaOf('old-task')));
        await db.exec("SET TimeZone='Asia/Seoul'");
        const resume1920 = (task = 'old-task') => rpc("resume_saved_paid_gender_review($1,1,2,encode(sha256(convert_to($2,'UTF8')),'hex'))", [requestId,task]);
        expect(await resume1920('wrong-task')).toBe('blocked');
        await db.exec("BEGIN; UPDATE earlybird_orders SET paid_at=paid_at+interval '1 second'");
        expect(await resume1920()).toBe('blocked');
        await db.exec("ROLLBACK; BEGIN; UPDATE analysis_requests SET idempotency_key=replace(idempotency_key,'.r2','.r1')");
        expect(await resume1920()).toBe('blocked');
        await db.exec("ROLLBACK; BEGIN; UPDATE analysis_v2_provider_cleanup_intents SET completed_at=completed_at+interval '1 second'");
        expect(await resume1920()).toBe('blocked');
        await db.exec("ROLLBACK; BEGIN; UPDATE analysis_pipeline_jobs SET dispatch_generation=2 WHERE job_key='coordinator:join:primary-evidence'");
        expect(await resume1920()).toBe('blocked');
        await db.exec("ROLLBACK; BEGIN; DELETE FROM analysis_v2_ai_scoring_stage_checkpoints WHERE stage_kind='profile_ai_batch' AND batch_key=4");
        expect(await resume1920()).toBe('blocked');
        await db.exec("ROLLBACK; BEGIN; UPDATE analysis_v2_candidate_feature_rows SET feature_result_hash=NULL WHERE instagram_id='fixture54'");
        expect(await resume1920()).toBe('blocked');
        await db.exec('ROLLBACK');
        expect(await resume1920()).toBe('resumed');
        expect(await resume1920()).toBe('already_resumed');
        expect(await rpc(`(SELECT jsonb_build_array(roster_size,minimum_determined,determined)
            FROM analysis_v2_paid_gender_applications WHERE request_id=$1)`,[requestId])).toEqual([121,67,116]);
        expect(await receipts()).toEqual(before);

    } finally {
        await db.close();
    }
});
