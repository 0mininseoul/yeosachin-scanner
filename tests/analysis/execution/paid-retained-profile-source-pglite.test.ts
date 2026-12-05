import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

function migration(name: string): string {
    return readFileSync(new URL(`../../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
}

const order = '11111111-1111-4111-8111-111111111111';
const source = '22222222-2222-4222-8222-222222222222';
const owner = '33333333-3333-4333-8333-333333333333';
const preflight = '44444444-4444-4444-8444-444444444444';
const successor = '55555555-5555-4555-8555-555555555555';
const successorPreflight = '66666666-6666-4666-8666-666666666666';
const claim = '77777777-7777-4777-8777-777777777777';
const inputHash = '1'.repeat(64);

describe('retained same-payment profile evidence', () => {
    let db: PGlite;

    beforeAll(async () => {
        db = await PGlite.create({ extensions: { pgcrypto } });
        await db.exec(`
            CREATE ROLE anon;
            CREATE ROLE authenticated;
            CREATE ROLE service_role;
            CREATE SCHEMA extensions;
            CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
            CREATE TABLE public.earlybird_orders (
                id uuid, user_id uuid, paid_at timestamptz, plan_id text, expected_amount_krw int, actual_amount_krw int,
                status text, operator_paid_checkout_pilot bool, seller_reference_confirmed_at timestamptz,
                payment_id text, actual_groble_product_id text, expected_groble_product_id text,
                target_instagram_id text, exclusion_decision text, excluded_instagram_id text,
                result_request_id uuid, preflight_id uuid
            );
            CREATE TABLE public.analysis_requests (
                id uuid PRIMARY KEY, user_id uuid, preflight_id uuid, idempotency_key text, status text, pipeline_version text,
                plan_access_mode_snapshot text, selected_plan_id_snapshot text, policy_versions_snapshot jsonb,
                target_instagram_id text, exclusion_decision_snapshot text, excluded_instagram_id text
            );
            CREATE TABLE public.analysis_preflights (
                id uuid, user_id uuid, status text, access_mode text, consumed_request_id uuid, policy_versions_snapshot jsonb
            );
            CREATE TABLE public.users (id uuid, lifecycle text);
            CREATE TABLE public.analysis_v2_paid_gender_reviews (
                request_id uuid, bundle_version int, revision int, decisions jsonb, operator_hash text,PRIMARY KEY(request_id,revision)
            );
            CREATE TABLE public.analysis_order_audit_bundles (
                request_id uuid, version int, public_total int, target_post_count int,
                target_comments_collected int, target_likes_collected int
            );
            CREATE TABLE public.analysis_order_audit_candidates (
                request_id uuid, version int, candidate_id text, username text, is_private bool,
                final_gender_output text, account_context text, mutual_ordinal int, gender_operation_key text,
                gender_result_hash text, feature_operation_key text, feature_result_hash text, gender_resolution_operation_key text
            );
            CREATE TABLE public.analysis_v2_dag_batch_topology (
                request_id uuid, topology_kind text, item_count int, batch int, input_hash text
            );
            CREATE TABLE public.earlybird_webhook_events (
                order_id uuid, payment_id text, product_id text, amount_krw int, disposition text, event_type text,
                refunded_at timestamptz, refund_amount_krw int
            );
            CREATE TABLE public.analysis_v2_result_summaries (request_id uuid);
            CREATE TABLE public.paid_result_email_outbox (order_id uuid);
            CREATE TABLE public.analysis_v2_scheduler_operations (
                request_id uuid, job_key text, operation_key text, stage text, status text, result_json jsonb, completed_at timestamptz,
                claim_token uuid, lease_expires_at timestamptz, PRIMARY KEY(request_id,operation_key)
            );
            CREATE TABLE public.analysis_v2_ai_attempts (
                request_id uuid, job_key text, operation_key text, stage text, status text, finish_reason text,
                usage_complete bool, terminalized_at timestamptz, attempt int, model_name text, location text,
                metered_estimated_cost_usd numeric
            );
            CREATE TABLE public.vertex_ai_budget_reservations (
                run_id text, order_id text, operation_key text, attempt int, model_name text, model_location text,
                state text, usage_unknown bool, actual_cost_usd numeric
            );
            CREATE TABLE public.earlybird_fulfillments (
                order_id uuid,request_id uuid,status text,capacity_acquired_at timestamptz,lease_token uuid,lease_expires_at timestamptz,
                next_attempt_at timestamptz DEFAULT now()
            );
            CREATE TABLE public.analysis_pipeline_jobs (
                request_id uuid, job_key text, lease_token uuid, input_hash text, lease_expires_at timestamptz,
                claim_workload_role text, claim_contract_version int,status text DEFAULT 'processing',
                dispatch_state text,dispatch_task_name text
            );
            CREATE TABLE public.paid_coupon_ai_result_reuses (
                request_id uuid,operation_key text,source_request_id uuid,source_attempt smallint,PRIMARY KEY(request_id,operation_key)
            );
            CREATE TABLE public.analysis_v2_candidate_feature_rows (
                request_id uuid,candidate_id text,instagram_id text,batch int,terminal_classification text,
                gender_operation_key text,gender_result_hash text,feature_operation_key text,feature_result_hash text,
                pre_feature_admission text,classification_source text,appearance_grade smallint,exposure_score smallint,
                is_business_account bool,feature_partner_evidence_strong bool,one_line_overview text,media_context jsonb
            );
            CREATE TABLE public.analysis_v2_media_artifacts (
                request_id uuid,registration_job_key text,artifact_kind text,artifact_key text,expires_at timestamptz,deleted_at timestamptz
            );
            CREATE TABLE public.analysis_v2_ai_scoring_stage_checkpoints (
                request_id uuid,stage_kind text,batch_key int,payload jsonb
            );
            CREATE TABLE public.analysis_v2_provider_runs (
                request_id uuid,job_key text,operation_key text,input_hash text,actor_id text,logical_provider text,credential_slot text,
                run_id text,max_charge_usd numeric,actual_usage_usd numeric,status text,run_started_at timestamptz,
                terminalized_at timestamptz,usage_reconciled_at timestamptz
            );
            CREATE TABLE public.earlybird_vertex_incident_checkpoint_recoveries (
                order_id uuid PRIMARY KEY,source_request_id uuid UNIQUE,media_manifest jsonb
            );
            CREATE VIEW public.earlybird_paid_checkpoint_recovery_enrollments AS
                SELECT * FROM public.earlybird_vertex_incident_checkpoint_recoveries;
            CREATE TABLE public.maintenance_jobs (
                kind text,target_key_hash text,state text,terminal_at timestamptz,payload jsonb,content_hash text
            );
            CREATE TABLE public.paid_analysis_capacity_policy (singleton bool,max_active int);
            CREATE TABLE public.paid_narrative_recoveries (order_id uuid);
            CREATE TABLE public.analysis_v2_failure_receipts (
                request_id uuid,failed_job_key text,failed_job_input_hash text,failed_claim_token uuid,error_code text
            );
            CREATE TABLE public.analysis_v2_provider_cleanup_intents (
                request_id uuid,failed_job_key text,failed_job_input_hash text,failed_claim_token uuid,error_code text,completed_at timestamptz
            );
            CREATE FUNCTION public.paid_result_email_recipient(uuid,uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'test@example.com' $$;
            CREATE FUNCTION public.recover_earlybird_schema_failed_fulfillment(uuid) RETURNS void LANGUAGE sql AS $$
                UPDATE public.earlybird_orders SET status='paid',result_request_id=NULL WHERE id=$1;
                UPDATE public.earlybird_fulfillments SET status='admission_pending',request_id=NULL,capacity_acquired_at=NULL WHERE order_id=$1;
            $$;
            CREATE FUNCTION public.fixture_false() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
            CREATE FUNCTION public.earlybird_checkpoint_recovery_proven(uuid,uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
                SELECT public.fixture_false();
            $$;
            CREATE FUNCTION public.load_earlybird_vertex_incident_profile_media(p_request_id uuid,p_job_key text,p_claim_token uuid)
            RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
            DECLARE source_id uuid;
            BEGIN
                IF source_id IS NULL OR p_job_key IS NULL THEN RETURN NULL; END IF;
                RETURN NULL;
            END;
            $$;
            CREATE FUNCTION public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id uuid,p_operation_key text)
            RETURNS void LANGUAGE plpgsql STABLE AS $$
            BEGIN
                RETURN;
            END;
            $$;
            CREATE FUNCTION public.reserve_analysis_v2_ai_attempt(p_request_id uuid,p_job_key text,p_claim_token uuid,
                p_operation_key text,p_attempt smallint,p_reservation_token uuid,p_metadata jsonb) RETURNS bool LANGUAGE plpgsql SECURITY DEFINER AS $$
            BEGIN
                PERFORM public.assert_earlybird_vertex_incident_model_not_repeated(p_request_id, p_operation_key);
                RETURN true;
            END;
            $$;
            CREATE FUNCTION public.reserve_vertex_ai_budget(text,p_run_id text,p_order_id text,p_operation_key text,
                p_attempt integer,text,text,text,bigint,p_max_output_tokens integer,numeric,date,numeric,numeric,numeric)
            RETURNS bool LANGUAGE plpgsql SECURITY DEFINER AS $$
            DECLARE v_run_id text:=p_run_id; v_operation_key text:=p_operation_key; v_order_id text:=p_order_id;
            BEGIN
                v_order_id := COALESCE(v_order_id, v_run_id);
                RETURN true;
            END;
            $$;
            CREATE FUNCTION public.analysis_v2_reserve_provider_run_internal(uuid) RETURNS bool LANGUAGE sql AS $$ SELECT true $$;
            CREATE FUNCTION public.reserve_analysis_v2_provider_run(p_request_id uuid,text,uuid,text,text,text,text,text,numeric,uuid)
            RETURNS bool LANGUAGE plpgsql AS $$
            BEGIN
                RETURN public.analysis_v2_reserve_provider_run_internal(p_request_id);
            END;
            $$;
            CREATE FUNCTION public.paid_result_target_matches_v1(uuid,text,text,text)
            RETURNS bool LANGUAGE sql AS $$ SELECT $2=$3 AND $3=$4 $$;
            CREATE FUNCTION public.analysis_v2_result_valid_public_copy(text,int)
            RETURNS bool LANGUAGE sql AS $$ SELECT length($1) BETWEEN 1 AND $2 $$;
            CREATE FUNCTION public.analysis_v2_assert_ai_scoring_stage_consumer(public.analysis_pipeline_jobs,text)
            RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
            CREATE FUNCTION public.analysis_v2_ai_scoring_stage_envelope(public.analysis_v2_ai_scoring_stage_checkpoints)
            RETURNS jsonb LANGUAGE sql AS $$ SELECT to_jsonb($1) $$;
            CREATE FUNCTION public.analysis_v2_paid_gender_review_for_batch(uuid,jsonb)
            RETURNS jsonb LANGUAGE sql AS $$ SELECT $2 $$;
            CREATE FUNCTION public.analysis_v2_assert_result_job_fence(uuid,text,uuid,text)
            RETURNS public.analysis_pipeline_jobs LANGUAGE plpgsql AS $$
            DECLARE result public.analysis_pipeline_jobs;
            BEGIN
                SELECT * INTO STRICT result FROM public.analysis_pipeline_jobs j
                WHERE (j.request_id,j.job_key,j.lease_token,j.input_hash)=($1,$2,$3,$4)
                  AND j.lease_expires_at>clock_timestamp() FOR UPDATE;
                RETURN result;
            END;
            $$;
            CREATE FUNCTION public.authorize_paid_standard_vertex_dispatch_v1(p_request_id uuid,p_job_key text,
                p_claim_token uuid,p_job_input_hash text) RETURNS bool LANGUAGE plpgsql SECURITY DEFINER AS $$
            BEGIN
                RETURN p_job_key='track:narratives:batch:0';
            END;
            $$;
            CREATE FUNCTION public.reserve_paid_standard_ai_attempt_v1(p_request_id uuid,text,uuid,text,smallint,uuid,jsonb,text)
            RETURNS bool LANGUAGE plpgsql SECURITY DEFINER AS $$
            BEGIN
                RETURN true;
            END;
            $$;
        `);
        const dispatchContracts = migration('20261123210000_fence_failed_analysis_v2_vertex_dispatch');
        await db.exec(dispatchContracts.slice(dispatchContracts.indexOf('CREATE FUNCTION'), dispatchContracts.indexOf('DO $migration$')));
        await db.exec(migration('20260731140000_accept_gender_microbatch_candidate_lineage').split('DO $migration$')[0]!);
        const resultContracts = migration('20260713173056_add_analysis_v2_ai_result_checkpoint_cache');
        for (const routine of ['analysis_v2_valid_ai_result_json', 'analysis_v2_valid_ai_result_envelope']) {
            const start = resultContracts.indexOf(`CREATE OR REPLACE FUNCTION public.${routine}(`);
            await db.exec(resultContracts.slice(start, resultContracts.indexOf('\n$$;', start) + 4));
        }
        const candidateContracts = migration('20260713185711_add_analysis_v2_result_finalization');
        const start = candidateContracts.indexOf('CREATE OR REPLACE FUNCTION public.analysis_v2_result_candidate_id(');
        await db.exec(candidateContracts.slice(start, candidateContracts.indexOf('\n$$;', start) + 4));
        await db.exec(migration('20261124035000_accept_deterministic_feature_repair_lineage').split('DO $migration$')[0]!);
        const replayContracts = migration('20261130110800_reuse_verified_paid_coupon_ai_results');
        const matchStart = replayContracts.indexOf('CREATE FUNCTION public.paid_coupon_ai_reuse_matches(');
        await db.exec(replayContracts.slice(matchStart, replayContracts.indexOf('\n$$;', matchStart) + 4)
            .replace('paid_coupon_ai_reuse_matches(', 'analysis_v2_feature_reuse_matches(')
            .replace('p_result_hash TEXT\n)', 'p_result_hash TEXT, p_verified_sources uuid[]\n)')
            .replace('= public.paid_coupon_profile_replay_source(p_request_id)', '= ANY(p_verified_sources)'));
        await db.exec(migration('20261205165600_verify_paid_basic_1939_retained_profile_source'));
        const scoringContracts = migration('20260713202201_add_analysis_v2_ai_scoring_stage_state');
        const readerStart = scoringContracts.indexOf('CREATE OR REPLACE FUNCTION public.load_analysis_v2_profile_ai_stage_batches(');
        await db.exec(scoringContracts.slice(readerStart, scoringContracts.indexOf('\n$$;', readerStart) + 4).replace(
            'public.analysis_v2_ai_scoring_stage_envelope(checkpoint)',
            'public.analysis_v2_paid_gender_review_for_batch(p_request_id,public.analysis_v2_ai_scoring_stage_envelope(checkpoint))',
        ));
        await db.exec(migration('20261205165700_apply_paid_basic_1939_successor_review'));
        await db.exec(migration('20261205165800_gate_paid_basic_1939_archive_successor'));
        await db.exec(`
            INSERT INTO public.earlybird_orders VALUES ('${order}','${owner}','2026-12-02 19:39:51+09','basic',3900,3900,
                'analysis_in_progress',false,now(),'test-payment','test-product','test-product','example.target','none',NULL,
                '${source}','${preflight}');
            INSERT INTO public.analysis_requests VALUES ('${source}','${owner}','${preflight}','earlybird:${order}',
                'failed','v2','production','basic','{"aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}',
                'example.target','none',NULL);
            INSERT INTO public.analysis_preflights
                SELECT '${preflight}','${owner}','consumed','production','${source}',policy_versions_snapshot FROM public.analysis_requests;
            INSERT INTO public.users VALUES ('${owner}','active');
            INSERT INTO public.analysis_v2_paid_gender_reviews VALUES ('${source}',2,1,
                jsonb_build_object(public.analysis_v2_result_candidate_id('example_11'),'female'), repeat('1',64));
            INSERT INTO public.analysis_order_audit_bundles VALUES ('${source}',2,37,0,0,0);
            INSERT INTO public.analysis_v2_dag_batch_topology VALUES
                ('${source}','profile',18,0,repeat('2',64)),('${source}','profile',19,1,repeat('3',64));
            INSERT INTO public.earlybird_webhook_events VALUES
                ('${order}','test-payment','test-product',3900,'accepted','payment.completed',NULL,0);

            CREATE TEMP VIEW synthetic_roster AS
            SELECT n, 'example_'||n AS username,
                'track:profile-ai:batch:'||CASE WHEN n<=18 THEN '0' ELSE '1' END AS job_key,
                'gender-triage:'||lpad(to_hex(n),64,'0') AS triage_key,
                'feature-analysis:'||lpad(to_hex(n),64,'0') AS feature_key,
                jsonb_build_object('inferredGender',CASE WHEN n<=10 OR n BETWEEN 23 AND 32 THEN 'male'
                    WHEN n=11 OR n>32 THEN 'unknown' ELSE 'female' END,'evidenceSelectionIds',jsonb_build_array('selection_'||n)) AS assessment,
                jsonb_build_object('oneLineOverview','synthetic result','profileOrdinal',n,'appearanceGrade',2,'exposureScore',1) AS features,
                CASE WHEN n BETWEEN 11 AND 26 THEN jsonb_build_array('selection_'||n,'remainder_'||n)
                     ELSE jsonb_build_array('selection_'||n) END AS feature_selections
            FROM generate_series(1,37) n;
            CREATE FUNCTION fixture_content_hash(body jsonb) RETURNS text LANGUAGE sql AS $$
                SELECT encode(extensions.digest(convert_to('analysis-v2-ai-result-content:v1','UTF8')||decode('00','hex')||
                    convert_to(public.analysis_v2_ai_canonical_json_text(body),'UTF8'),'sha256'),'hex');
            $$;
            INSERT INTO public.analysis_order_audit_candidates
            SELECT '${source}',2,public.analysis_v2_result_candidate_id(username),username,false,assessment->>'inferredGender',
                'personal',n,triage_key,fixture_content_hash(assessment),
                CASE WHEN n>10 THEN feature_key END,CASE WHEN n>10 THEN fixture_content_hash(features) END,NULL
            FROM synthetic_roster;
            INSERT INTO public.analysis_v2_scheduler_operations (request_id,job_key,operation_key,stage,status,result_json,completed_at)
            SELECT '${source}'::uuid,job_key,triage_key,'genderTriage','ready',jsonb_build_object('operationKey',triage_key,
                'results',jsonb_build_array(jsonb_build_object('source','checkpoint','accountId','account:'||lpad(to_hex(n),64,'0'),
                'result',jsonb_build_object('assessment',assessment,'analyzedSelectionIds',jsonb_build_array('selection_'||n))))),now()
            FROM synthetic_roster UNION ALL
            SELECT '${source}',job_key,feature_key,'featureAnalysis','ready',jsonb_build_object('operationKey',feature_key,
                'source','checkpoint','resultHash',fixture_content_hash(features),
                'result',jsonb_build_object('features',features,'analyzedSelectionIds',feature_selections)),now()
            FROM synthetic_roster WHERE n>10;
            INSERT INTO public.analysis_v2_ai_attempts
            SELECT request_id,job_key,operation_key,stage,
                CASE WHEN stage='featureAnalysis' AND operation_key=(SELECT feature_key FROM synthetic_roster WHERE n=37)
                     THEN 'response_rejected' ELSE 'success' END,'STOP',true,completed_at,1,'synthetic','global',.001
            FROM public.analysis_v2_scheduler_operations;
            INSERT INTO public.vertex_ai_budget_reservations
            SELECT request_id::text,'${order}',operation_key,attempt,model_name,location,'settled',false,metered_estimated_cost_usd
            FROM public.analysis_v2_ai_attempts;

            INSERT INTO public.analysis_requests SELECT '${successor}',user_id,'${successorPreflight}',idempotency_key||'.r1',
                'processing',pipeline_version,plan_access_mode_snapshot,selected_plan_id_snapshot,policy_versions_snapshot,
                target_instagram_id,exclusion_decision_snapshot,excluded_instagram_id
            FROM public.analysis_requests WHERE id='${source}';
            UPDATE public.earlybird_orders SET result_request_id='${successor}',preflight_id='${successorPreflight}';
            INSERT INTO public.earlybird_fulfillments (order_id,request_id,status,capacity_acquired_at)
                VALUES ('${order}','${successor}','analysis_in_progress',now());
            INSERT INTO public.analysis_pipeline_jobs (request_id,job_key,lease_token,input_hash,lease_expires_at,claim_workload_role,claim_contract_version,status) VALUES
                ('${successor}','track:profile-ai:batch:0','${claim}','${inputHash}',now()+interval '10 minute','paid',2,'processing'),
                ('${successor}','track:profile-ai:batch:1','${claim}','${inputHash}',now()+interval '10 minute','paid',2,'processing');
            INSERT INTO public.analysis_v2_dag_batch_topology
            SELECT '${successor}',topology_kind,item_count,batch,input_hash FROM public.analysis_v2_dag_batch_topology WHERE request_id='${source}';
        `);
    }, 30_000);

    afterAll(async () => {
        await db.close();
    });

    async function load() {
        const { rows } = await db.query<{ evidence: { revision: number; sourceDigest: string; people: unknown[] } | null }>(
            'SELECT public.load_paid_basic_1939_retained_profile_source_v1($1,$2) AS evidence', [order, source],
        );
        return rows[0]!.evidence;
    }

    it('requires the exact owner, signed revision, receipt and body for the entire retained roster', async () => {
        const original = await load();
        expect(original?.revision).toBe(1);
        expect(original?.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(original?.people).toHaveLength(37);
        expect(await load()).toEqual(original);
        for (const mutation of [
            'UPDATE public.analysis_requests SET user_id=gen_random_uuid()',
            `INSERT INTO public.earlybird_webhook_events VALUES ('${order}','test-payment','test-product',3900,'accepted','payment.refunded',now(),3900)`,
            'UPDATE public.analysis_v2_paid_gender_reviews SET revision=2',
            `UPDATE public.vertex_ai_budget_reservations SET usage_unknown=true WHERE operation_key=(SELECT feature_key FROM synthetic_roster WHERE n=37)`,
            `UPDATE public.analysis_v2_scheduler_operations SET result_json=jsonb_set(result_json,'{result,features,profileOrdinal}','99')
                WHERE operation_key=(SELECT feature_key FROM synthetic_roster WHERE n=14)`,
            `UPDATE public.analysis_v2_scheduler_operations SET result_json=jsonb_set(result_json,'{results,0,result,assessment,inferredGender}','"unknown"')
                WHERE operation_key=(SELECT triage_key FROM synthetic_roster WHERE n=14)`,
        ]) {
            await db.exec('BEGIN');
            try {
                await db.exec(mutation);
                expect(await load()).toBeNull();
            } finally {
                await db.exec('ROLLBACK');
            }
        }
        expect(await load()).toEqual(original);
    });

    it('copies only one claimed successor batch and records original attempts once', async () => {
        const evidence = (await load())!;
        const restore = (digest = evidence.sourceDigest, token = claim) => db.query<{ restored: number }>(
            'SELECT public.rehydrate_paid_basic_1939_profile_batch_v1($1,$2,$3,$4,$5,$6,$7) AS restored',
            [order, source, successor, 'track:profile-ai:batch:0', token, inputHash, digest],
        );
        await expect(restore('9'.repeat(64))).rejects.toThrow('PAID_BASIC_1939_SOURCE_DIGEST_DRIFT');
        await expect(restore(evidence.sourceDigest, owner)).rejects.toThrow();
        await db.exec(`UPDATE public.analysis_v2_dag_batch_topology SET input_hash=repeat('a',64) WHERE request_id='${successor}' AND batch=0`);
        await expect(restore()).rejects.toThrow('PAID_BASIC_1939_PROFILE_TOPOLOGY_DRIFT');
        await db.exec(`UPDATE public.analysis_v2_dag_batch_topology SET input_hash=repeat('2',64) WHERE request_id='${successor}' AND batch=0`);
        await db.exec('UPDATE public.earlybird_fulfillments SET capacity_acquired_at=NULL');
        await expect(restore()).rejects.toThrow('PAID_BASIC_1939_SUCCESSOR_FENCE_INVALID');
        await db.exec('UPDATE public.earlybird_fulfillments SET capacity_acquired_at=now()');

        expect((await restore()).rows).toEqual([{ restored: 26 }]);
        expect((await restore()).rows).toEqual([{ restored: 26 }]);
        const { rows } = await db.query(`SELECT
            (SELECT count(*)::int FROM public.analysis_v2_scheduler_operations WHERE request_id=$1) AS successor_operations,
            (SELECT count(*)::int FROM public.paid_coupon_ai_result_reuses WHERE source_request_id=$2) AS provenance_links,
            (SELECT count(*)::int FROM public.analysis_v2_ai_attempts WHERE request_id=$1) AS successor_attempts,
            (SELECT count(*)::int FROM public.vertex_ai_budget_reservations WHERE run_id=$1::text) AS successor_reservations`,
        [successor, source]);
        expect(rows).toEqual([{ successor_operations: 26, provenance_links: 26, successor_attempts: 0, successor_reservations: 0 }]);
        const accepted = await db.query(`SELECT count(*)::int AS matches
            FROM public.analysis_order_audit_candidates c
            WHERE c.request_id=$2 AND public.analysis_v2_feature_reuse_matches(
                $1,'track:profile-ai:batch:0',c.feature_operation_key,'featureAnalysis',c.feature_result_hash,'{}'::uuid[])`, [successor, source]);
        expect(accepted.rows).toEqual([{ matches: 8 }]);
    });

    it('applies the original signed decision only after the normal join reader verifies all successor rows', async () => {
        const evidence = (await load())!;
        for (const batch of [0, 1]) {
            await db.query('SELECT public.rehydrate_paid_basic_1939_profile_batch_v1($1,$2,$3,$4,$5,$6,$7)',
                [order, source, successor, `track:profile-ai:batch:${batch}`, claim, inputHash, evidence.sourceDigest]);
        }
        await db.exec(`
            UPDATE public.analysis_pipeline_jobs SET status='completed' WHERE job_key LIKE 'track:profile-ai:batch:%';
            INSERT INTO public.analysis_pipeline_jobs (request_id,job_key,lease_token,input_hash,lease_expires_at,claim_workload_role,claim_contract_version,status) VALUES
                ('${successor}','coordinator:join:primary-evidence','${claim}','${inputHash}',now()+interval '10 minute','paid',2,'processing');
            INSERT INTO public.analysis_v2_candidate_feature_rows (request_id,candidate_id,instagram_id,batch,terminal_classification,
                gender_operation_key,gender_result_hash,feature_operation_key,feature_result_hash,classification_source,media_context)
            SELECT '${successor}',c.candidate_id,c.username,split_part(p.job_key,':',4)::integer,
                CASE c.final_gender_output WHEN 'female' THEN 'verified_female' WHEN 'male' THEN 'verified_non_female' ELSE 'unresolved' END,
                c.gender_operation_key,c.gender_result_hash,c.feature_operation_key,c.feature_result_hash,'feature',
                jsonb_build_object('bundleId','bundle:'||encode(sha256(convert_to(c.candidate_id,'UTF8')),'hex'))
            FROM synthetic_roster p JOIN public.analysis_order_audit_candidates c USING (username);
            INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints
            SELECT '${successor}','profile_ai_batch',f.batch,jsonb_build_object('outcomes',jsonb_agg(jsonb_build_object(
                'candidateId',f.candidate_id,'instagramId',f.instagram_id,'status',f.terminal_classification,
                'genderOperationKey',f.gender_operation_key,'genderResultHash',f.gender_result_hash,
                'featureOperationKey',f.feature_operation_key,'featureResultHash',f.feature_result_hash,
                'feature',CASE WHEN f.feature_operation_key IS NOT NULL
                    THEN jsonb_build_object('features',p.features,'analyzedSelectionIds',p.feature_selections) END
            ) ORDER BY f.candidate_id))
            FROM public.analysis_v2_candidate_feature_rows f JOIN synthetic_roster p ON p.username=f.instagram_id
            WHERE f.request_id='${successor}' GROUP BY f.batch;
        `);
        const loadNormalJoin = () => db.query<{ batches: Array<{ paidGenderReview: { decisions: Record<string, string> } }> }>(
            'SELECT public.load_analysis_v2_profile_ai_stage_batches($1,$2,$3,$4) AS batches',
            [successor, 'coordinator:join:primary-evidence', claim, inputHash],
        );
        await db.exec(`UPDATE public.analysis_v2_candidate_feature_rows SET feature_result_hash=repeat('a',64) WHERE instagram_id='example_11'`);
        await expect(loadNormalJoin()).rejects.toThrow('PAID_BASIC_1939_REVIEW_EVIDENCE_INCOMPLETE');
        await db.exec(`UPDATE public.analysis_v2_candidate_feature_rows f SET feature_result_hash=c.feature_result_hash
            FROM public.analysis_order_audit_candidates c WHERE f.candidate_id=c.candidate_id AND f.instagram_id='example_11'`);
        await expect(loadNormalJoin()).rejects.toThrow('PAID_BASIC_1939_REVIEW_EVIDENCE_INCOMPLETE');
        await db.exec(`INSERT INTO public.analysis_v2_media_artifacts
            SELECT request_id,'track:profile-ai:batch:'||batch,'media_bundle',
                encode(sha256(convert_to('analysis-v2-media-bundle-key:v1'||chr(10)||(media_context->>'bundleId'),'UTF8')),'hex'),
                now()+interval '10 minute',NULL
            FROM public.analysis_v2_candidate_feature_rows WHERE instagram_id='example_11'`);
        const { rows } = await loadNormalJoin();
        expect(rows[0]!.batches.flatMap(batch => Object.values(batch.paidGenderReview.decisions))).toEqual(['female']);
        expect((await loadNormalJoin()).rows).toEqual(rows);
        expect((await db.query(`SELECT terminal_classification,classification_source,appearance_grade::int
            FROM public.analysis_v2_candidate_feature_rows WHERE instagram_id='example_11'`)).rows).toEqual([
            { terminal_classification: 'verified_female', classification_source: 'manual_review', appearance_grade: 2 },
        ]);
        expect((await db.query('SELECT count(*)::int AS original_signatures FROM public.analysis_v2_paid_gender_reviews')).rows)
            .toEqual([{ original_signatures: 1 }]);
    });

    it('uses existing paid admission only for an exact media and fee-approved narrative package', async () => {
        const evidence = (await load())!;
        await db.exec(`
            INSERT INTO public.paid_analysis_capacity_policy VALUES (true,2);
            UPDATE public.earlybird_orders SET result_request_id='${source}',preflight_id='${preflight}';
            UPDATE public.earlybird_fulfillments SET request_id='${source}',status='manual_review',capacity_acquired_at=NULL;
            INSERT INTO public.analysis_v2_provider_runs
            SELECT '${source}','synthetic:'||entry.position,entry.family||':'||repeat('0',64),repeat('9',64),
                'synthetic/actor','apify','secondary','test-run-'||entry.position,1,.1,'succeeded',now(),now(),now()
            FROM unnest(ARRAY['candidate-likers','profile-fallback','profile-fallback','relationship-followers','relationship-following','target-profile'])
            WITH ORDINALITY entry(family,position);
            INSERT INTO public.analysis_v2_failure_receipts VALUES
                ('${source}','track:narratives:batch:0','${inputHash}','${claim}','JOB_ATTEMPTS_EXHAUSTED');
            INSERT INTO public.analysis_v2_provider_cleanup_intents
                SELECT failure.*,now() FROM public.analysis_v2_failure_receipts failure;
            INSERT INTO public.analysis_pipeline_jobs (request_id,job_key,input_hash,status,dispatch_state,dispatch_task_name)
                VALUES ('${source}','track:narratives:batch:0','${inputHash}','failed','delivered','synthetic-task');
        `);
        const readiness = await db.query<{ provider: string; task: string; media: unknown[] }>(`WITH people AS (
            SELECT c.candidate_id,p.n FROM synthetic_roster p JOIN public.analysis_order_audit_candidates c USING (username)
        ),media AS (
            SELECT candidate_id,'triage' AS stage,'selection_'||n AS selection_id FROM people UNION ALL
            SELECT candidate_id,'feature_remainder','remainder_'||n FROM people WHERE n BETWEEN 11 AND 26
        ) SELECT public.paid_basic_1939_provider_digest_v1($1) AS provider,
                encode(sha256(convert_to('synthetic-task','UTF8')),'hex') AS task,
                jsonb_agg(jsonb_build_object('candidateId',candidate_id,'stage',stage,'contentSha256',repeat('a',64),
                  'artifactKeys',jsonb_build_array(encode(sha256(convert_to(
                    'analysis-v2-media-artifact-key:v1'||chr(10)||selection_id,'UTF8')),'hex')))) AS media
            FROM media`, [source]);
        const { provider, task, media } = readiness.rows[0]!;
        expect(media).toHaveLength(53);
        const keys = [`high-risk-narrative:${'a'.repeat(64)}`, `high-risk-narrative:${'b'.repeat(64)}`];
        const admit = (pendingMedia: unknown[], taskDigest = task) => db.query<{ queued: boolean }>(
            'SELECT public.enqueue_paid_basic_1939_archive_successor_v1($1,$2,$3,$4,$5,$6::jsonb,$7) AS queued',
            [order, source, evidence.sourceDigest, provider, taskDigest, JSON.stringify(pendingMedia), keys],
        );
        await expect(admit(media.slice(1))).rejects.toThrow('PAID_BASIC_1939_ADMISSION_PROOF_INCOMPLETE');
        await expect(admit(media, 'a'.repeat(64))).rejects.toThrow('PAID_BASIC_1939_ADMISSION_PROOF_INCOMPLETE');
        expect((await admit(media)).rows).toEqual([{ queued: true }]);
        expect((await db.query('SELECT status,result_request_id FROM public.earlybird_orders')).rows)
            .toEqual([{ status: 'paid', result_request_id: null }]);
        expect((await db.query('SELECT status,request_id,capacity_acquired_at FROM public.earlybird_fulfillments')).rows)
            .toEqual([{ status: 'admission_pending', request_id: null, capacity_acquired_at: null }]);

        // Simulate the normal paid dispatcher granting and attaching a claim.
        await db.exec(`UPDATE public.earlybird_orders SET result_request_id='${successor}',preflight_id='${successorPreflight}',status='analysis_in_progress';
            UPDATE public.earlybird_fulfillments SET status='analysis_in_progress',request_id='${successor}',capacity_acquired_at=now();
            INSERT INTO public.analysis_pipeline_jobs(request_id,job_key,lease_token,input_hash,lease_expires_at)
                VALUES ('${successor}','track:narratives:batch:0','${claim}','${inputHash}',now()+interval '10 minutes');`);
        const reserveModel = (key: string) => db.query('SELECT public.assert_earlybird_vertex_incident_model_not_repeated($1,$2)', [successor, key]);
        await expect(reserveModel(keys[0]!)).resolves.toBeDefined();
        await expect(reserveModel(`high-risk-narrative:${'d'.repeat(64)}`)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        const reserveAttempt = (attempt: number, job = 'track:narratives:batch:0', tokens = 12288) => db.query(`
            SELECT public.reserve_analysis_v2_ai_attempt($1,$2,$3,$4,$5,$3,$6::jsonb)`,
            [successor, job, claim, keys[0]!, attempt, JSON.stringify({ stage: 'highRiskNarrative', max_output_tokens: tokens })]);
        const reserveBudget = (attempt: number, budgetOrder = order, tokens = 12288) => db.query(`
            SELECT public.reserve_vertex_ai_budget(NULL,$1,$2,$3,$4,NULL,NULL,NULL,NULL,$5,NULL,NULL,NULL,NULL,NULL)`,
            [successor, budgetOrder, keys[0]!, attempt, tokens]);
        await expect(reserveAttempt(1)).resolves.toBeDefined();
        await expect(reserveBudget(1)).resolves.toBeDefined();
        await expect(reserveAttempt(2)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await expect(reserveAttempt(1, 'track:profile-ai:batch:0')).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await expect(reserveAttempt(1, 'track:narratives:batch:0', 8192)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await expect(reserveBudget(2)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await expect(reserveBudget(1, successor)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await db.transaction(async tx => {
            await tx.exec("SET LOCAL TimeZone='UTC'; SET LOCAL ROLE service_role;");
            const { rows } = await tx.query(`SELECT
                public.authorize_analysis_v2_vertex_dispatch_v1($1,'track:narratives:batch:0',$2,$3) AS allowed,
                public.authorize_analysis_v2_vertex_dispatch_v1($1,'track:narratives:batch:0',$2,repeat('2',64)) AS wrong_claim_input,
                public.authorize_analysis_v2_vertex_dispatch_v1($1,'track:profile-ai:batch:0',$2,$3) AS wrong_stage,
                public.authorize_paid_standard_vertex_dispatch_v1($1,'track:narratives:batch:0',$2,$3) AS wrong_capacity,
                public.authorize_paid_standard_vertex_dispatch_v1($4,'track:narratives:batch:0',$2,$3) AS untouched_standard`,
            [successor, claim, inputHash, source]);
            expect(rows).toEqual([{ allowed: true, wrong_claim_input: false, wrong_stage: false, wrong_capacity: false, untouched_standard: true }]);
            await tx.exec(`DO $$ BEGIN
                BEGIN
                    PERFORM public.reserve_analysis_v2_ai_attempt('${successor}','track:narratives:batch:0','${claim}',
                        'high-risk-narrative:'||repeat('d',64),1::smallint,'${claim}','{"stage":"highRiskNarrative","max_output_tokens":12288}');
                    RAISE EXCEPTION 'unmatched operation escaped';
                EXCEPTION WHEN raise_exception THEN
                    IF SQLERRM<>'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN' THEN RAISE; END IF;
                END;
                BEGIN
                    PERFORM public.reserve_analysis_v2_ai_attempt('${successor}','track:narratives:batch:0','${claim}',
                        '${keys[0]}',2::smallint,'${claim}','{"stage":"highRiskNarrative","max_output_tokens":12288}');
                    RAISE EXCEPTION 'second attempt escaped';
                EXCEPTION WHEN raise_exception THEN
                    IF SQLERRM<>'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN' THEN RAISE; END IF;
                END;
                BEGIN
                    PERFORM public.reserve_paid_standard_ai_attempt_v1('${successor}','track:narratives:batch:0','${claim}',
                        '${keys[0]}',1::smallint,'${claim}','{"stage":"highRiskNarrative","max_output_tokens":12288}','${inputHash}');
                    RAISE EXCEPTION 'alternate capacity escaped';
                EXCEPTION WHEN raise_exception THEN
                    IF SQLERRM<>'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN' THEN RAISE; END IF;
                END;
            END $$;`);
        });
        await expect(db.query(`SELECT public.reserve_analysis_v2_provider_run($1,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)`, [successor]))
            .rejects.toThrow('PAID_BASIC_1939_PROVIDER_RESERVATION_FORBIDDEN');
        const loader = await db.query<{ evidence: { freshProfileResolverCandidates: unknown[]; triage: unknown[] } }>(
            'SELECT public.load_earlybird_vertex_incident_profile_media($1,$2,$3) AS evidence', [successor, 'track:profile-ai:batch:0', claim],
        );
        expect(loader.rows[0]!.evidence.freshProfileResolverCandidates).toEqual([]);
        expect(loader.rows[0]!.evidence.triage).toHaveLength(18);

        for (const change of [
            "UPDATE public.maintenance_jobs SET content_hash=repeat('c',64)",
            `INSERT INTO public.earlybird_webhook_events VALUES ('${order}','test-payment','test-product',3900,'accepted','payment.refunded',now(),3900)`,
            'INSERT INTO public.analysis_v2_paid_gender_reviews SELECT request_id,bundle_version,2,decisions,operator_hash FROM public.analysis_v2_paid_gender_reviews',
            'INSERT INTO public.analysis_order_audit_bundles SELECT request_id,3,public_total,target_post_count,target_comments_collected,target_likes_collected FROM public.analysis_order_audit_bundles',
        ]) {
            await db.transaction(async tx => {
                await tx.exec(change);
                const { rows } = await tx.query<{ blocked: boolean }>(`SELECT public.paid_basic_1939_replay_was_registered_v1($1)
                    AND NOT EXISTS (SELECT FROM public.paid_basic_1939_replay_scope_v1($1)) AS blocked`, [successor]);
                expect(rows).toEqual([{ blocked: true }]);
                await tx.exec(`DO $$ BEGIN
                    BEGIN
                        PERFORM public.reserve_analysis_v2_ai_attempt('${successor}','track:narratives:batch:0',
                            '${claim}','${keys[0]}',1::smallint,'${claim}','{"stage":"highRiskNarrative","max_output_tokens":12288}');
                        RAISE EXCEPTION 'reservation escaped';
                    EXCEPTION WHEN raise_exception THEN
                        IF SQLERRM<>'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN' THEN RAISE; END IF;
                    END;
                    BEGIN
                        PERFORM public.reserve_vertex_ai_budget(NULL,'${successor}','${order}','${keys[0]}',1,NULL,NULL,NULL,NULL,12288,NULL,NULL,NULL,NULL,NULL);
                        RAISE EXCEPTION 'budget escaped';
                    EXCEPTION WHEN raise_exception THEN
                        IF SQLERRM<>'PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN' THEN RAISE; END IF;
                    END;
                    BEGIN
                        PERFORM public.reserve_analysis_v2_provider_run('${successor}',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
                        RAISE EXCEPTION 'provider escaped';
                    EXCEPTION WHEN raise_exception THEN
                        IF SQLERRM<>'PAID_BASIC_1939_PROVIDER_RESERVATION_FORBIDDEN' THEN RAISE; END IF;
                    END;
                END $$;`);
                await tx.rollback();
            });
        }
        await db.exec("UPDATE public.maintenance_jobs SET content_hash=repeat('c',64)");
        await expect(reserveAttempt(1)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await expect(reserveBudget(1)).rejects.toThrow('PAID_BASIC_1939_MODEL_RESERVATION_FORBIDDEN');
        await expect(db.query(`SELECT public.reserve_analysis_v2_provider_run($1,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)`, [successor]))
            .rejects.toThrow('PAID_BASIC_1939_PROVIDER_RESERVATION_FORBIDDEN');
        await expect(db.query('SELECT public.load_earlybird_vertex_incident_profile_media($1,$2,$3)',
            [successor, 'track:profile-ai:batch:0', claim])).rejects.toThrow('PAID_BASIC_1939_ARCHIVE_SCOPE_INVALID');
    });

    it('looks up the exact manual-review order before checking the occupied shared slot', async () => {
        const routine = 'CREATE FUNCTION public.resume_paid_standard_2040_target_v1(';
        const definition = migration('20261205213000_resume_paid_standard_target_evidence');
        const start = definition.indexOf(routine);
        const end = definition.indexOf('\nDO $patch$', start);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);

        await db.transaction(async tx => {
            await tx.exec(`
                CREATE TABLE public.analysis_progress_state (request_id uuid);
                CREATE FUNCTION public.paid_standard_2040_target_marker_key(uuid) RETURNS text
                    LANGUAGE sql AS $$ SELECT $1::text $$;
                CREATE FUNCTION public.paid_standard_2040_target_order(uuid) RETURNS uuid
                    LANGUAGE sql AS $$ SELECT f.order_id FROM public.earlybird_fulfillments f WHERE f.request_id=$1 $$;
                CREATE FUNCTION public.paid_analysis_capacity_has_room_v1(uuid,timestamptz,integer) RETURNS boolean
                    LANGUAGE sql AS $$ SELECT false $$;
                INSERT INTO public.paid_analysis_capacity_policy VALUES (true,2);
            `);
            const fixtureOrder = '11111111-0000-4111-8111-000000000101';
            const fixtureRequest = '22222222-0000-4222-8222-000000000102';
            await tx.query('INSERT INTO public.earlybird_orders(id,paid_at) VALUES ($1,now())', [fixtureOrder]);
            await tx.query(
                `INSERT INTO public.earlybird_fulfillments(order_id,request_id,status)
                 VALUES ($1,$2,'manual_review')`, [fixtureOrder, fixtureRequest],
            );
            await tx.exec(definition.slice(start, end));
            const run = (request: string) => tx.query<{ outcome: string }>(
                `SELECT public.resume_paid_standard_2040_target_v1($1,'repair',$2,$2,$2,$2) AS outcome`,
                [request, inputHash],
            );
            expect((await run(fixtureRequest)).rows).toEqual([{ outcome: 'waiting' }]);
            expect((await run('22222222-0000-4222-8222-000000000103')).rows).toEqual([{ outcome: 'blocked' }]);
            await tx.rollback();
        });
    });

    it('adopts only the exact neutral private-name archive with an explicit JSON null result hash', async () => {
        const privateJob = 'track:private-names:batch:0';
        const privateOperation = `private-account-name:${'b'.repeat(64)}`;
        await db.transaction(async tx => {
            await tx.exec(`
                SET LOCAL TimeZone='UTC';
                UPDATE public.maintenance_jobs SET content_hash=encode(sha256(convert_to(payload::text,'UTF8')),'hex')
                WHERE kind='replay';
                CREATE TABLE public.analysis_v2_mutual_rows (request_id uuid,username text,is_private bool);
                CREATE TABLE public.analysis_progress_state (request_id uuid);
                CREATE FUNCTION public.checkpoint_analysis_v2_private_names(p_request_id uuid,p_job_key text,p_claim_token uuid,
                    p_job_input_hash text,p_batch integer,p_source text,p_operation_key text,p_ai_result_hash text,p_rows jsonb)
                RETURNS jsonb LANGUAGE plpgsql AS $$
                DECLARE v_verified_recovery_fallback boolean:=false; v_expected_count integer;
                BEGIN
                    SELECT topology.item_count INTO v_expected_count FROM public.analysis_v2_dag_batch_topology topology
                    WHERE (topology.request_id,topology.topology_kind,topology.batch)=(p_request_id,'private_name',p_batch);
                    IF p_source='safe_fallback' AND NOT v_verified_recovery_fallback THEN RAISE EXCEPTION 'FALLBACK_NOT_PROVEN'; END IF;
                    RETURN jsonb_build_object('rowCount',v_expected_count);
                END;
                $$;
                INSERT INTO public.analysis_v2_mutual_rows SELECT '${successor}','private_example_'||n,true FROM generate_series(1,68) n;
                INSERT INTO public.analysis_v2_dag_batch_topology VALUES ('${successor}','private_name',68,0,repeat('a',64));
                INSERT INTO public.analysis_v2_scheduler_operations (request_id,job_key,operation_key,stage,status,result_json,completed_at)
                SELECT '${source}','${privateJob}','${privateOperation}','privateAccountName','ready',
                    jsonb_build_object('operationKey','${privateOperation}','resultHash',NULL,'source','safe_fallback',
                        'results',jsonb_agg(jsonb_build_object('id',public.analysis_v2_result_candidate_id(username),
                            'femaleScore',0.5,'isName',false,'confidence',0) ORDER BY username)),now()
                FROM public.analysis_v2_mutual_rows;
                INSERT INTO public.analysis_v2_ai_attempts VALUES ('${source}','${privateJob}','${privateOperation}',
                    'privateAccountName','response_rejected','STOP',true,now(),1,'synthetic','global',.001);
                INSERT INTO public.vertex_ai_budget_reservations VALUES ('${source}','${order}','${privateOperation}',
                    1,'synthetic','global','settled',false,.001);
            `);
            const { rows: [digests] } = await tx.query<{ operation: string; payload: string; bill: string }>(`SELECT
                encode(sha256(convert_to(s.operation_key,'UTF8')),'hex') AS operation,
                encode(sha256(convert_to(public.analysis_v2_ai_canonical_json_text(s.result_json),'UTF8')),'hex') AS payload,
                encode(sha256(convert_to(jsonb_build_array(to_jsonb(a),to_jsonb(b))::text,'UTF8')),'hex') AS bill
                FROM public.analysis_v2_scheduler_operations s
                JOIN public.analysis_v2_ai_attempts a USING(request_id,job_key,operation_key,stage)
                JOIN public.vertex_ai_budget_reservations b ON (b.run_id,b.operation_key,b.attempt)=(a.request_id::text,a.operation_key,a.attempt)
                WHERE s.request_id=$1 AND s.operation_key=$2`, [source, privateOperation]);
            const contract = migration('20261205175800_resume_paid_basic_1939_private_archive')
                .replace(/^BEGIN;\s*/, '').replace(/\s*COMMIT;\s*$/, '')
                .replaceAll('b32966069093df25cc60b4118af6797c2b91b1f1833852f0edfc8724683082be', digests!.operation)
                .replaceAll('56f37cb4df1716baf8595ae12c7941789bd0e193c1cdc0739d7bce0e0c946f3e', digests!.payload)
                .replaceAll('a777765a6381cc9319f44630ccd80c15faa8bf40b6726ea917725931fd0f5c5d', digests!.bill);
            await tx.exec(contract);
            const loadArchive = () => tx.query(`SELECT
                (public.paid_basic_1939_private_archive_v1($1,$2)->'resultHash')='null'::jsonb AS neutral,
                jsonb_array_length(public.paid_basic_1939_private_archive_v1($1,$2)->'results') AS candidate_count`,
            [successor, privateOperation]);
            expect((await loadArchive()).rows).toEqual([{ neutral: true, candidate_count: 68 }]);
            await tx.exec(`DELETE FROM public.analysis_v2_mutual_rows WHERE username='private_example_1'`);
            expect((await loadArchive()).rows).toEqual([{ neutral: null, candidate_count: null }]);
            await tx.rollback();
        });
    });
});
