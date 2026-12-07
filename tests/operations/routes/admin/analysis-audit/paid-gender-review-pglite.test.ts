import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';
import { genderReviewSchema } from '@/lib/contracts/admin-gender-review';
import { applyNonpersonalSubjectMigration } from '../../../../analysis/execution/fixtures/nonpersonal-subject-migration';

const migration = readFileSync(new URL(
    '../../../../../supabase/migrations/20261205142000_add_paid_gender_reviews.sql', import.meta.url,
), 'utf8');
const requestId = '00000000-0000-4000-8000-000000000001';
const buyerId = '00000000-0000-4000-8000-000000000002';
const orderId = '00000000-0000-4000-8000-000000000003';
const reviewer = '00000000-0000-4000-8000-000000000004';

const schema = `
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.users (id uuid PRIMARY KEY, lifecycle text);
CREATE TABLE public.analysis_requests (
    id uuid PRIMARY KEY, user_id uuid, status text, pipeline_version text, plan_access_mode_snapshot text
);
CREATE TABLE public.earlybird_orders (
    id uuid PRIMARY KEY, user_id uuid, result_request_id uuid, status text, payment_id text,
    seller_reference_confirmed_at timestamptz, operator_paid_checkout_pilot boolean,
    actual_amount_krw int, expected_amount_krw int, actual_groble_product_id text, expected_groble_product_id text
);
CREATE TABLE public.earlybird_fulfillments (order_id uuid PRIMARY KEY, request_id uuid, status text);
CREATE TABLE public.earlybird_webhook_events (
    order_id uuid, payment_id text, product_id text, amount_krw int, event_type text,
    disposition text, refunded_at timestamptz, refund_amount_krw int
);
CREATE TABLE public.analysis_v2_result_summaries (request_id uuid PRIMARY KEY);
CREATE TABLE public.paid_result_email_outbox (order_id uuid PRIMARY KEY);
CREATE TABLE public.analysis_order_audit_bundles (request_id uuid, version int);
CREATE TABLE public.analysis_order_audit_candidates (request_id uuid, version int, candidate_id text, is_private bool, username text);
CREATE TABLE public.analysis_v2_mutual_rows (request_id uuid, username text, is_private bool, detailed_ordinal int);
CREATE FUNCTION public.analysis_v2_result_candidate_id(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT 'candidate:' || $1
$$;
INSERT INTO public.users VALUES ('${buyerId}', 'active');
INSERT INTO public.analysis_requests VALUES ('${requestId}', '${buyerId}', 'failed', 'v2', 'production');
INSERT INTO public.earlybird_orders VALUES (
    '${orderId}', '${buyerId}', '${requestId}', 'analysis_in_progress', 'payment1', now(),
    false, 3900, 3900, 'product1', 'product1'
);
INSERT INTO public.earlybird_fulfillments VALUES ('${orderId}', '${requestId}', 'manual_review');
INSERT INTO public.earlybird_webhook_events VALUES ('${orderId}', 'payment1', 'product1', 3900, 'payment.completed', 'accepted', NULL, NULL);
INSERT INTO public.analysis_order_audit_bundles VALUES ('${requestId}', 1);
INSERT INTO public.analysis_order_audit_candidates VALUES
  ('${requestId}',1,'candidate:a',false,'a'),
  ('${requestId}',1,'candidate:b',false,'b'),
  ('${requestId}',1,'candidate:private',true,'private'),
  ('${requestId}',1,'candidate:unselected',false,'unselected');
INSERT INTO public.analysis_v2_mutual_rows VALUES
  ('${requestId}','a',false,1), ('${requestId}','b',false,2),
  ('${requestId}','unselected',false,NULL), ('${requestId}','private',true,3);
`;

it('keeps revisioned decisions scoped to the current unpublished paid review, without rewriting audit evidence', async () => {
    const db = new PGlite();
    try {
        await db.exec(schema);
        await db.exec(migration);
        const load = async () => {
            const result = await db.query<{ view: unknown }>(
                'SELECT public.load_admin_paid_gender_review_v1($1) AS view', [requestId],
            );
            return genderReviewSchema.parse(result.rows[0].view);
        };
        const save = async (revision: number, changes: ReadonlyArray<{ candidateId: string; decision: string }>, version = 1) => {
            const result = await db.query<{ view: unknown }>(
                'SELECT public.save_admin_paid_gender_review_v1($1,$2,$3,$4,$5) AS view',
                [requestId, version, revision, reviewer, JSON.stringify(changes)],
            );
            return genderReviewSchema.parse(result.rows[0].view);
        };

        await db.exec('SET ROLE service_role');
        expect(await load()).toMatchObject({ editable: true, bundleVersion: 1, revision: 0, decisions: [], editableCandidateIds: ['candidate:a', 'candidate:b'] });
        const first = await save(0, [{ candidateId: 'candidate:a', decision: 'male' }]);
        expect(first).toMatchObject({ editable: true, revision: 1, decisions: [{ candidateId: 'candidate:a', decision: 'male' }] });
        expect(await load()).toEqual(first);
        await expect(save(0, [{ candidateId: 'candidate:b', decision: 'female' }])).rejects.toMatchObject({ code: '40001' });
        await expect(save(1, [{ candidateId: 'candidate:private', decision: 'female' }])).rejects.toMatchObject({ code: '22023' });
        await expect(save(1, [{ candidateId: 'candidate:unselected', decision: 'male' }])).rejects.toMatchObject({ code: '22023' });
        await expect(save(1, [{ candidateId: 'candidate:other-order', decision: 'male' }])).rejects.toMatchObject({ code: '22023' });
        await expect(save(1, [{ candidateId: 'candidate:a', decision: 'female' }, { candidateId: 'candidate:a', decision: 'unknown' }]))
            .rejects.toMatchObject({ code: '22023' });
        const second = await save(1, [{ candidateId: 'candidate:b', decision: 'unknown' }]);
        expect(second).toMatchObject({ revision: 2, decisions: [
            { candidateId: 'candidate:a', decision: 'male' },
            { candidateId: 'candidate:b', decision: 'unknown' },
        ] });
        await expect(db.query('SELECT * FROM public.analysis_v2_paid_gender_reviews')).rejects.toMatchObject({ code: '42501' });

        await db.exec('RESET ROLE');
        expect((await db.query('SELECT count(*)::int AS count FROM public.analysis_order_audit_candidates')).rows).toEqual([{ count: 4 }]);
        await db.exec(`
            INSERT INTO public.analysis_order_audit_bundles VALUES ('${requestId}',2);
            INSERT INTO public.analysis_order_audit_candidates VALUES ('${requestId}',2,'candidate:a',false,'a');
        `);
        await db.exec('SET ROLE service_role');
        expect(await load()).toMatchObject({ bundleVersion: 2, revision: 2, decisions: [{ candidateId: 'candidate:a', decision: 'male' }] });
        await expect(save(2, [{ candidateId: 'candidate:a', decision: 'female' }])).rejects.toMatchObject({ code: '40001' });

        await db.exec('RESET ROLE');
        await db.exec(`INSERT INTO public.earlybird_webhook_events VALUES (
            '${orderId}', 'payment1', 'product1', 3900, 'payment.refunded', 'refunded', now(), 3900
        )`);
        await db.exec('SET ROLE service_role');
        expect(await load()).toMatchObject({ editable: false, revision: 2 });
        await expect(save(2, [{ candidateId: 'candidate:a', decision: 'female' }], 2)).rejects.toMatchObject({ code: '55000' });
        await db.exec('RESET ROLE; SET ROLE authenticated');
        await expect(load()).rejects.toMatchObject({ code: '42501' });
    } finally {
        await db.close();
    }
});

it('materializes only a qualifying saved revision and keeps the original AI batch unchanged', async () => {
    const db = new PGlite();
    try {
        await db.exec(schema + `
            ALTER TABLE public.earlybird_orders ADD COLUMN plan_id text, ADD COLUMN paid_at timestamptz;
            UPDATE public.earlybird_orders SET plan_id='basic',paid_at='2026-12-05 13:36:49+09';
            CREATE TABLE public.analysis_v2_dag_batch_topology (request_id uuid, topology_kind text, item_count int);
            CREATE TABLE public.analysis_pipeline_jobs (request_id uuid, job_key text, status text);
            CREATE TABLE public.analysis_v2_ai_scoring_stage_checkpoints (
                request_id uuid, stage_kind text, batch_key int, payload jsonb
            );
            CREATE TABLE public.analysis_v2_candidate_feature_rows (
                request_id uuid, candidate_id text, instagram_id text, batch int, terminal_classification text,
                classification_source text, feature_operation_key text, feature_result_hash text, pre_feature_admission text,
                appearance_grade smallint, exposure_score smallint, is_business_account boolean,
                feature_partner_evidence_strong boolean, one_line_overview text,
                baseline_classification text, media_context jsonb, gender_operation_key text,
                gender_result_hash text, pre_feature_policy_version text,
                CONSTRAINT analysis_v2_candidate_feature_classification_check CHECK (terminal_classification IN ('verified_female','verified_non_female','unresolved','unavailable')
                    AND (terminal_classification<>'verified_non_female' OR feature_operation_key IS NOT NULL)),
                CONSTRAINT analysis_v2_candidate_feature_classification_source_check CHECK (classification_source='feature'),
                CONSTRAINT analysis_v2_candidate_feature_resolution_change_check CHECK (classification_source='feature')
            );
            ALTER TABLE public.analysis_v2_result_summaries ADD COLUMN male_count int;
            CREATE FUNCTION public.analysis_v2_populate_result_gender_stats() RETURNS trigger
            LANGUAGE plpgsql AS $$
            BEGIN
                SELECT count(*) FILTER (WHERE feature.terminal_classification='verified_non_female')
                INTO NEW.male_count FROM public.analysis_v2_candidate_feature_rows AS feature
                WHERE feature.request_id=NEW.request_id;
                RETURN NEW;
            END $$;
            CREATE TRIGGER populate_test_gender_stats BEFORE INSERT ON public.analysis_v2_result_summaries
                FOR EACH ROW EXECUTE FUNCTION public.analysis_v2_populate_result_gender_stats();
            CREATE FUNCTION public.analysis_v2_result_valid_public_copy(p_text text,p_max integer)
            RETURNS boolean LANGUAGE sql AS $$ SELECT length(p_text) BETWEEN 1 AND p_max $$;
            CREATE FUNCTION public.analysis_v2_assert_result_job_fence() RETURNS boolean
            LANGUAGE sql AS $$ SELECT true $$;
            CREATE FUNCTION public.analysis_v2_assert_ai_scoring_stage_consumer() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
            CREATE FUNCTION public.analysis_v2_ai_scoring_stage_envelope(c public.analysis_v2_ai_scoring_stage_checkpoints)
            RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('payload',c.payload) $$;
            CREATE FUNCTION public.load_analysis_v2_profile_ai_stage_batches(p_request_id uuid,text,uuid,text) RETURNS jsonb
            LANGUAGE sql AS $$
                SELECT public.analysis_v2_ai_scoring_stage_envelope(checkpoint)
                FROM public.analysis_v2_ai_scoring_stage_checkpoints checkpoint
                WHERE public.analysis_v2_assert_result_job_fence() AND public.analysis_v2_assert_ai_scoring_stage_consumer()
            $$;
            DELETE FROM public.analysis_order_audit_candidates;
            DELETE FROM public.analysis_v2_mutual_rows;
            INSERT INTO public.analysis_order_audit_candidates
              SELECT '${requestId}',1,'candidate:x'||g,false,'x'||g FROM generate_series(1,89) g;
            INSERT INTO public.analysis_v2_mutual_rows
              SELECT '${requestId}','x'||g,false,g FROM generate_series(1,89) g;
            INSERT INTO public.analysis_v2_dag_batch_topology VALUES ('${requestId}','profile',89);
            INSERT INTO public.analysis_pipeline_jobs VALUES ('${requestId}','track:profile-ai:batch:0','completed');
            INSERT INTO public.analysis_v2_candidate_feature_rows
              SELECT '${requestId}','candidate:x'||g,'x'||g,0,
                CASE WHEN g<=48 THEN 'verified_non_female' ELSE 'unresolved' END,'feature',
                'feature-'||g,'result-'||g,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL
              FROM generate_series(1,89) g;
            UPDATE public.analysis_v2_candidate_feature_rows SET terminal_classification='unavailable',
                baseline_classification='fetch_unavailable',feature_operation_key=NULL,feature_result_hash=NULL
                WHERE candidate_id='candidate:x50';
            INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints
              SELECT '${requestId}','profile_ai_batch',0,jsonb_build_object('outcomes', jsonb_agg(jsonb_build_object(
                'candidateId','candidate:x'||g,'instagramId','x'||g,'status',
                    CASE WHEN g<=48 THEN 'verified_non_female' ELSE 'unresolved' END,
                'featureOperationKey','feature-'||g,'featureResultHash','result-'||g,'feature',
                    jsonb_build_object('features',jsonb_build_object('appearanceGrade',3,'exposureScore',1,
                       'oneLineOverview','신뢰 가능한 합성 입력','partnerExclusionContext','none','marriageEvidence','strong')))))
              FROM generate_series(1,89) g;
        `);
        await db.exec(migration);
        await db.exec(readFileSync(new URL(
            '../../../../../supabase/migrations/20261205150000_apply_saved_paid_gender_review.sql', import.meta.url,
        ), 'utf8'));
        await applyNonpersonalSubjectMigration(db);
        // x51 stays unresolved; its feature analysis names an evidenced pet subject.
        await db.exec(`
            UPDATE public.analysis_v2_ai_scoring_stage_checkpoints SET payload = jsonb_set(payload, '{outcomes}', (
                SELECT jsonb_agg(CASE WHEN item->>'candidateId' = 'candidate:x51'
                    THEN jsonb_set(item, '{feature,features}', item->'feature'->'features'
                        || '{"subjectKind":"pet","evidenceSelectionIds":{"subjectKind":["post:1"]}}'::jsonb)
                    ELSE item END ORDER BY ordinal)
                FROM jsonb_array_elements(payload->'outcomes') WITH ORDINALITY AS entry(item, ordinal)
            ));
        `);
        const save = (revision: number, decision: string, candidateId = 'candidate:x49') => db.query(
            'SELECT public.save_admin_paid_gender_review_v1($1,1,$2,$3,$4)',
            [requestId, revision, reviewer, JSON.stringify([{ candidateId, decision }])],
        );
        const apply = (revision: number) => db.query<{ n: number }>(
            'SELECT public.apply_analysis_v2_paid_gender_review($1,$2,1,49) AS n', [requestId, revision],
        );
        await save(0, 'unknown');
        // The screened pet counts as determined only when the request is pinned to the subject screen.
        await db.exec('BEGIN');
        try {
            await db.query('UPDATE public.analysis_requests SET feature_subject_screen = true WHERE id = $1', [requestId]);
            expect((await apply(1)).rows).toEqual([{ n: 49 }]);
        } finally {
            await db.exec('ROLLBACK');
        }
        await expect(apply(1)).rejects.toThrow('PAID_GENDER_REVIEW_EVIDENCE_INCOMPLETE');
        await save(1, 'female');
        await expect(apply(1)).rejects.toThrow('PAID_GENDER_REVIEW_STALE');
        await save(2, 'male', 'candidate:x50');
        expect((await apply(3)).rows).toEqual([{ n: 50 }]);
        const feature = await db.query(`
            SELECT terminal_classification,classification_source,appearance_grade,feature_partner_evidence_strong
            FROM public.analysis_v2_candidate_feature_rows WHERE candidate_id='candidate:x49'
        `);
        expect(feature.rows[0]).toMatchObject({
            terminal_classification: 'verified_female', classification_source: 'manual_review',
            appearance_grade: 3, feature_partner_evidence_strong: true,
        });
        expect((await db.query(`
            SELECT terminal_classification,classification_source,feature_operation_key
            FROM public.analysis_v2_candidate_feature_rows WHERE candidate_id='candidate:x50'
        `)).rows).toEqual([{
            terminal_classification: 'unavailable', classification_source: 'feature', feature_operation_key: null,
        }]);
        await db.exec("UPDATE public.earlybird_fulfillments SET status='analysis_in_progress'");
        const envelope = await db.query<{ batch: unknown }>(
            "SELECT public.load_analysis_v2_profile_ai_stage_batches($1,'',$1,'') AS batch", [requestId],
        );
        expect(envelope.rows[0].batch).toMatchObject({
            paidGenderReview: { rosterSize: 89, minimumDetermined: 49, decisions: { 'candidate:x49': 'female', 'candidate:x50': 'male' } },
        });
        const source = await db.query(`
            SELECT item->>'status' AS status FROM public.analysis_v2_ai_scoring_stage_checkpoints c,
                jsonb_array_elements(c.payload->'outcomes') item WHERE item->>'candidateId'='candidate:x49'
        `);
        expect(source.rows).toEqual([{ status: 'unresolved' }]);
        expect((await db.query(`
            INSERT INTO public.analysis_v2_result_summaries(request_id) VALUES ($1) RETURNING male_count
        `, [requestId])).rows).toEqual([{ male_count: 49 }]);
        await expect(apply(3)).rejects.toThrow('PAID_GENDER_REVIEW_NOT_APPLICABLE');
    } finally {
        await db.close();
    }
});
