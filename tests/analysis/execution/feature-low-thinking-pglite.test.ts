import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const liveFunctions = readFileSync(new URL(
    './fixtures/feature-low-thinking-live-functions.sql',
    import.meta.url,
), 'utf8');
const migration = readFileSync(new URL(
    '../../../supabase/migrations/20261207030000_pin_feature_low_thinking.sql',
    import.meta.url,
), 'utf8');
const subjectMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261208000500_pin_feature_subject_screen.sql',
    import.meta.url,
), 'utf8');
const successorGenderMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261208040000_inherit_successor_gender_pins.sql',
    import.meta.url,
), 'utf8');
const feedMediaMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261208165000_pin_feature_feed_media_low.sql',
    import.meta.url,
), 'utf8');
const profileTextMigration = readFileSync(new URL(
    '../../../supabase/migrations/20261214190000_pin_profile_text_gender_rule.sql',
    import.meta.url,
), 'utf8');

const V211 = '{"pipeline":"v2","risk":"risk-policy-v2.6","aiStage":"ai-stage-policy-v2.11","scheduler":"ai-scheduler-v1"}';
const V212 = '{"pipeline":"v2","risk":"risk-policy-v2.6","aiStage":"ai-stage-policy-v2.12","scheduler":"ai-scheduler-v1"}';

let sequence = 0;
function uuid(): string {
    sequence += 1;
    return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
}

describe('per-order paid analysis pins (LOW thinking, subject screen, feed media, profile text, successor gender pins)', () => {
    let db: PGlite;

    async function order(paidAgo: string, options: { refunded?: boolean } = {}) {
        const id = uuid();
        const user = uuid();
        const preflight = uuid();
        const payment = `payment-${id}`;
        await db.query(`
            INSERT INTO public.earlybird_orders (id, user_id, preflight_id, plan_id, paid_at, status,
                actual_amount_krw, expected_amount_krw, payment_id, expected_groble_product_id)
            VALUES ($1, $2, $3, 'basic', statement_timestamp() - $4::interval, 'paid', 9900, 9900, $5, 'product')
        `, [id, user, preflight, paidAgo, payment]);
        await db.query(`
            INSERT INTO public.earlybird_webhook_events (order_id, payment_id, product_id, amount_krw, event_type, disposition)
            VALUES ($1, $2, 'product', 9900, 'payment.completed', 'accepted')
        `, [id, payment]);
        if (options.refunded) {
            await db.query(`
                INSERT INTO public.earlybird_webhook_events (order_id, payment_id, event_type, disposition, refund_amount_krw)
                VALUES ($1, $2, 'payment.refunded', 'accepted', 9900)
            `, [id, payment]);
        }
        return { id, user, preflight };
    }

    async function request(
        paid: { id: string; user: string; preflight: string },
        suffix = '',
        policy = V211,
    ): Promise<{ id: string; low: boolean; subject: boolean; feed: boolean; profileText: boolean }> {
        const id = uuid();
        const rows = await db.query<{
            feature_thinking_low: boolean; feature_subject_screen: boolean; feature_feed_media_low: boolean;
            profile_text_gender_rule: boolean;
        }>(`
            INSERT INTO public.analysis_requests (id, user_id, preflight_id, idempotency_key, pipeline_version,
                plan_access_mode_snapshot, selected_plan_id_snapshot, policy_versions_snapshot)
            VALUES ($1, $2, $3, $4, 'v2', 'production', 'basic', $5::jsonb)
            RETURNING feature_thinking_low, feature_subject_screen, feature_feed_media_low, profile_text_gender_rule
        `, [id, paid.user, paid.preflight, `earlybird:${paid.id}${suffix}`, policy]);
        const row = rows.rows[0]!;
        return {
            id, low: row.feature_thinking_low, subject: row.feature_subject_screen, feed: row.feature_feed_media_low,
            profileText: row.profile_text_gender_rule,
        };
    }

    async function setWindow(starts: string | null, ends: string | null) {
        await db.query(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET feature_low_thinking_starts_at = statement_timestamp() - $1::interval,
                feature_low_thinking_ends_at = statement_timestamp() - $2::interval
            WHERE singleton
        `, [starts, ends]);
    }

    async function setSubjectWindow(starts: string | null, ends: string | null) {
        await db.query(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET feature_subject_screen_starts_at = statement_timestamp() - $1::interval,
                feature_subject_screen_ends_at = statement_timestamp() - $2::interval
            WHERE singleton
        `, [starts, ends]);
    }

    async function setFeedWindow(starts: string | null, ends: string | null) {
        await db.query(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET feature_feed_media_low_starts_at = statement_timestamp() - $1::interval,
                feature_feed_media_low_ends_at = statement_timestamp() - $2::interval
            WHERE singleton
        `, [starts, ends]);
    }

    async function setProfileTextWindow(starts: string | null, ends: string | null) {
        await db.query(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET profile_text_gender_rule_starts_at = statement_timestamp() - $1::interval,
                profile_text_gender_rule_ends_at = statement_timestamp() - $2::interval
            WHERE singleton
        `, [starts, ends]);
    }

    async function setGenderWindows(starts: {
        triage: string | null; advisory: string | null; ruleV2: string | null; profileText: string | null;
    }) {
        await db.query(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET starts_at = statement_timestamp() - $1::interval,
                advisory_starts_at = statement_timestamp() - $2::interval,
                gender_rule_v2_starts_at = statement_timestamp() - $3::interval,
                profile_text_triage_starts_at = statement_timestamp() - $4::interval
            WHERE singleton
        `, [starts.triage, starts.advisory, starts.ruleV2, starts.profileText]);
    }

    async function genderPins(id: string): Promise<[boolean, boolean, boolean, boolean]> {
        const rows = await db.query<{
            public_display_name_triage: boolean; public_display_name_advisory: boolean;
            paid_gender_rule_v2: boolean; public_profile_text_triage: boolean;
        }>(`
            SELECT public_display_name_triage, public_display_name_advisory, paid_gender_rule_v2,
                public_profile_text_triage
            FROM public.analysis_requests WHERE id = $1
        `, [id]);
        const row = rows.rows[0]!;
        return [row.public_display_name_triage, row.public_display_name_advisory,
            row.paid_gender_rule_v2, row.public_profile_text_triage];
    }

    async function loadPolicy(id: string): Promise<Record<string, unknown>> {
        const rows = await db.query<{ policy: Record<string, unknown> }>(
            'SELECT public.load_analysis_v2_ai_runtime_policy_v1($1) AS policy', [id],
        );
        return rows.rows[0]!.policy;
    }

    beforeAll(async () => {
        db = new PGlite();
        await db.exec(`
            CREATE ROLE anon NOLOGIN;
            CREATE ROLE authenticated NOLOGIN;
            CREATE ROLE service_role NOLOGIN;
            CREATE TABLE public.analysis_v2_display_name_triage_rollout (
                singleton boolean PRIMARY KEY CHECK (singleton),
                starts_at timestamptz, advisory_starts_at timestamptz,
                gender_rule_v2_starts_at timestamptz, profile_text_triage_starts_at timestamptz
            );
            INSERT INTO public.analysis_v2_display_name_triage_rollout (singleton) VALUES (true);
            CREATE TABLE public.earlybird_orders (
                id uuid PRIMARY KEY, user_id uuid, preflight_id uuid, plan_id text, paid_at timestamptz,
                status text, result_request_id uuid, operator_paid_checkout_pilot boolean NOT NULL DEFAULT false,
                actual_amount_krw integer, expected_amount_krw integer, payment_id text,
                expected_groble_product_id text, followup_output_headroom boolean NOT NULL DEFAULT false
            );
            CREATE TABLE public.earlybird_webhook_events (
                order_id uuid, payment_id text, product_id text, amount_krw integer, event_type text,
                disposition text, refunded_at timestamptz, refund_amount_krw integer
            );
            CREATE TABLE public.earlybird_fulfillments (order_id uuid, request_id uuid);
            CREATE TABLE public.analysis_requests (
                id uuid PRIMARY KEY, user_id uuid, preflight_id uuid, idempotency_key text,
                pipeline_version text, plan_access_mode_snapshot text, selected_plan_id_snapshot text,
                policy_versions_snapshot jsonb, status text NOT NULL DEFAULT 'pending',
                public_display_name_triage boolean NOT NULL DEFAULT false,
                public_display_name_advisory boolean NOT NULL DEFAULT false,
                paid_gender_rule_v2 boolean NOT NULL DEFAULT false,
                public_profile_text_triage boolean NOT NULL DEFAULT false
            );
            CREATE TABLE public.paid_basic_profile_2047_recoveries (request_id uuid);
            CREATE TABLE public.paid_basic_profile_0454_recoveries (request_id uuid);
            CREATE TABLE public.paid_basic_profile_0152_recoveries (request_id uuid);
            CREATE TABLE public.paid_basic_profile_142023_recoveries (request_id uuid);
            CREATE TABLE public.paid_analysis_resumes (request_id uuid, gender_rule text);
            CREATE TABLE public.analysis_v2_profile_gender_plans (request_id uuid, job_key text, groups jsonb);
            CREATE TABLE public.analysis_v2_profile_media_inputs (
                request_id uuid, job_key text, stage text, input jsonb
            );
            CREATE TABLE public.analysis_v2_ai_attempts (
                request_id uuid, job_key text, operation_key text, stage text, thinking_level text,
                media_count smallint NOT NULL DEFAULT 0, prompt_version text NOT NULL DEFAULT 'feature-analysis-v5'
            );
            CREATE TABLE public.analysis_v2_scheduler_operations (
                request_id uuid, job_key text, operation_key text, stage text
            );
            CREATE FUNCTION public.analysis_v2_scheduler_reader_valid_policy_snapshot_v1(jsonb)
                RETURNS boolean LANGUAGE sql AS 'SELECT true';
            CREATE FUNCTION public.earlybird_standard_0956_resumed_at(uuid)
                RETURNS timestamptz LANGUAGE sql AS 'SELECT NULL::timestamptz';
            CREATE FUNCTION public.earlybird_standard_0956_unavailable_resolvers(uuid)
                RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';
            CREATE FUNCTION public.paid_plus_010417_archive_was_registered_v1(uuid)
                RETURNS boolean LANGUAGE sql AS 'SELECT false';
            CREATE FUNCTION public.earlybird_vertex_incident_checkpoint_source(uuid)
                RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid';
            CREATE FUNCTION public.paid_basic_204532_archive_was_registered_v1(uuid)
                RETURNS boolean LANGUAGE sql AS 'SELECT false';
            CREATE FUNCTION public.earlybird_basic_010351_scope(uuid)
                RETURNS TABLE(order_id uuid, source_request_id uuid) LANGUAGE sql AS 'SELECT NULL::uuid, NULL::uuid WHERE false';
            CREATE FUNCTION public.earlybird_standard_005408_scope(uuid)
                RETURNS TABLE(order_id uuid, source_request_id uuid) LANGUAGE sql AS 'SELECT NULL::uuid, NULL::uuid WHERE false';
            CREATE FUNCTION public.earlybird_standard_1053_profile_resume_started(uuid)
                RETURNS timestamptz LANGUAGE sql AS 'SELECT NULL::timestamptz';
            CREATE FUNCTION public.earlybird_standard_1053_profile_replay_rows(uuid)
                RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';
            CREATE FUNCTION public.earlybird_plus_1037_profile_marker(uuid)
                RETURNS TABLE(opened_at timestamptz, virgin_groups jsonb) LANGUAGE sql
                AS 'SELECT NULL::timestamptz, NULL::jsonb WHERE false';
            CREATE FUNCTION public.earlybird_plus_1037_profile_replay_rows(uuid, timestamptz, jsonb)
                RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';
            CREATE FUNCTION public.paid_purged_apify_reimport_reopened_v1(uuid)
                RETURNS boolean LANGUAGE sql AS 'SELECT false';
            CREATE TABLE public.analysis_v2_candidate_feature_rows (
                request_id uuid, candidate_id text, classification_source text, terminal_classification text,
                baseline_classification text, feature_operation_key text, gender_resolution_status text
            );
            ALTER TABLE public.analysis_v2_candidate_feature_rows
                ADD CONSTRAINT analysis_v2_candidate_feature_classification_source_check CHECK (
                    classification_source = ANY (ARRAY['triage', 'feature', 'gender_resolution', 'unknown', 'unavailable'])
                    OR classification_source = 'manual_review'
                ) NOT VALID;
            -- Live body of the nonpersonal helper (20261208000500).
            CREATE FUNCTION public.analysis_v2_outcome_nonpersonal_subject(p_outcome jsonb)
                RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO ''
            AS $function$
                SELECT p_outcome->'feature'->'features'->>'subjectKind'
                WHERE p_outcome->'feature'->'features'->>'subjectKind' IN ('business', 'pet')
                  AND pg_catalog.jsonb_typeof(
                        p_outcome->'feature'->'features'->'evidenceSelectionIds'->'subjectKind'
                      ) = 'array'
                  AND (p_outcome->'feature'->'features'->'evidenceSelectionIds'->'subjectKind'->0) IS NOT NULL;
            $function$;
            -- Only the final-reason expression of the live audit bundle, around the patched anchor.
            CREATE FUNCTION public.assemble_analysis_order_audit_bundle(p_request_id uuid)
                RETURNS TABLE(reason text, candidate_id text) LANGUAGE sql
            AS $function$
                SELECT CASE WHEN false THEN 'gender_rule_v2_triage_male'
                        ELSE COALESCE(NULL::text,
                            feature.gender_resolution_status, feature.classification_source) END,
                    feature.candidate_id
                FROM public.analysis_v2_candidate_feature_rows AS feature
                WHERE feature.request_id = p_request_id;
            $function$;
        `);
        await db.exec(liveFunctions);
        await db.exec(`
            CREATE TRIGGER pin_original_paid_public_display_name_triage
                BEFORE INSERT OR UPDATE OF public_display_name_triage, public_display_name_advisory,
                    paid_gender_rule_v2, public_profile_text_triage
                ON public.analysis_requests
                FOR EACH ROW EXECUTE FUNCTION public.pin_original_paid_public_display_name_triage();
            CREATE TRIGGER analysis_v2_enforce_profile_gender_plan
                BEFORE INSERT ON public.analysis_v2_ai_attempts FOR EACH ROW
                WHEN (NEW.stage IN ('genderTriage', 'featureAnalysis'))
                EXECUTE FUNCTION public.analysis_v2_enforce_profile_gender_plan();
            CREATE TRIGGER analysis_v2_enforce_profile_gender_plan
                BEFORE INSERT ON public.analysis_v2_scheduler_operations FOR EACH ROW
                WHEN (NEW.stage IN ('genderTriage', 'featureAnalysis'))
                EXECUTE FUNCTION public.analysis_v2_enforce_profile_gender_plan();
        `);
        await db.exec(migration);
        await db.exec(subjectMigration);
        await db.exec(successorGenderMigration);
        await db.exec(feedMediaMigration);
        await db.exec(profileTextMigration);
    }, 30_000);

    afterAll(async () => {
        await db.close();
    });

    it('patches the live bodies exactly once and refuses a second patch pass', async () => {
        const patchPass = migration.slice(
            migration.indexOf('CREATE TEMPORARY TABLE feature_low_thinking_patches'),
            migration.indexOf('$migration$;') + '$migration$;'.length,
        );
        await expect(db.exec(`BEGIN; ${patchPass}`))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_LOW_THINKING_ALREADY_PATCHED');
        await db.exec('ROLLBACK');
        const trigger = await db.query<{ definition: string }>(`
            SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
            WHERE tgname = 'pin_original_paid_public_display_name_triage'
        `);
        expect(trigger.rows[0]!.definition)
            .toContain('feature_thinking_low, feature_subject_screen, feature_feed_media_low, profile_text_gender_rule ON');
        await expect(db.exec(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET feature_low_thinking_starts_at = now(), feature_low_thinking_ends_at = now() - interval '1 second'
        `)).rejects.toThrow('analysis_v2_feature_low_thinking_window_check');
    });

    it('pins LOW on the first request only for orders paid inside the window', async () => {
        await setWindow(null, null);
        const beforeAnyWindow = await request(await order('5 minutes'));
        expect(beforeAnyWindow.low).toBe(false);

        await setWindow('1 hour', null);
        expect((await request(await order('30 minutes'))).low).toBe(true);
        expect((await request(await order('2 hours'))).low).toBe(false);
        expect((await request(await order('30 minutes'), '', V212)).low).toBe(false);
        expect((await request(await order('30 minutes', { refunded: true }))).low).toBe(false);

        await setWindow('1 hour', '10 minutes');
        expect((await request(await order('20 minutes'))).low).toBe(true);
        expect((await request(await order('5 minutes'))).low).toBe(false);
    });

    it('rejects any change to the pinned marker', async () => {
        await setWindow('1 hour', null);
        const flagged = await request(await order('30 minutes'));
        await expect(db.query(
            'UPDATE public.analysis_requests SET feature_thinking_low = false WHERE id = $1', [flagged.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
        const plain = await request(await order('2 hours'));
        await expect(db.query(
            'UPDATE public.analysis_requests SET feature_thinking_low = true WHERE id = $1', [plain.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
        await db.query("UPDATE public.analysis_requests SET status = 'processing' WHERE id = $1", [flagged.id]);
        const kept = await db.query<{ feature_thinking_low: boolean }>(
            'SELECT feature_thinking_low FROM public.analysis_requests WHERE id = $1', [flagged.id],
        );
        expect(kept.rows[0]!.feature_thinking_low).toBe(true);
    });

    it('lets a successor of the same order copy the first request marker', async () => {
        await setWindow('1 hour', null);
        const lowOrder = await order('30 minutes');
        const highOrder = await order('2 hours');
        expect((await request(lowOrder)).low).toBe(true);
        expect((await request(highOrder)).low).toBe(false);

        // The window closes before the LOW order's replacement and opens over the HIGH order's.
        await setWindow('3 hours', '90 minutes');
        expect((await request(lowOrder, '.r1')).low).toBe(true);
        expect((await request(lowOrder, '.r2')).low).toBe(true);
        expect((await request(highOrder, '.r1')).low).toBe(false);
        // A successor still restates the base conditions.
        expect((await request(lowOrder, '.r3', V212)).low).toBe(false);
        expect((await request({ ...lowOrder, user: uuid() }, '.r4')).low).toBe(false);
    });

    it('adds featureThinkingLevel LOW to the runtime policy only for a flagged request', async () => {
        await setWindow('1 hour', null);
        const flagged = await request(await order('30 minutes'));
        const plain = await request(await order('2 hours'));
        expect(await loadPolicy(flagged.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
        });
        expect(await loadPolicy(plain.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
        });
    });

    it('refuses a featureAnalysis attempt whose thinking level disagrees with the flag', async () => {
        await setWindow('1 hour', null);
        const flagged = await request(await order('30 minutes'));
        const plain = await request(await order('2 hours'));
        const insertAttempt = (requestId: string, stage: string, thinking: string) => db.query(`
            INSERT INTO public.analysis_v2_ai_attempts (request_id, job_key, operation_key, stage, thinking_level)
            VALUES ($1, 'track:profile-ai:batch:0', $2, $3, $4)
        `, [requestId, `op-${uuid()}`, stage, thinking]);
        await expect(insertAttempt(flagged.id, 'featureAnalysis', 'HIGH'))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_THINKING_POLICY_DRIFT');
        await insertAttempt(flagged.id, 'featureAnalysis', 'LOW');
        await insertAttempt(flagged.id, 'genderTriage', 'MEDIUM');
        await insertAttempt(plain.id, 'featureAnalysis', 'HIGH');
        await db.query(`
            INSERT INTO public.analysis_v2_scheduler_operations (request_id, job_key, operation_key, stage)
            VALUES ($1, 'track:profile-ai:batch:0', 'op-scheduler', 'featureAnalysis')
        `, [flagged.id]);
    });

    it('patches the subject screen once and keeps its window ordered', async () => {
        const patchPass = subjectMigration.slice(
            subjectMigration.indexOf('CREATE TEMPORARY TABLE feature_subject_screen_patches'),
            subjectMigration.indexOf('$migration$;') + '$migration$;'.length,
        );
        await expect(db.exec(`BEGIN; ${patchPass}`))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_SUBJECT_SCREEN_ALREADY_PATCHED');
        await db.exec('ROLLBACK');
        await expect(db.exec(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET feature_subject_screen_starts_at = now(), feature_subject_screen_ends_at = now() - interval '1 second'
        `)).rejects.toThrow('analysis_v2_feature_subject_screen_window_check');
    });

    it('pins the subject screen by its own window and copies it to successors', async () => {
        await setWindow(null, null);
        await setSubjectWindow(null, null);
        expect((await request(await order('5 minutes'))).subject).toBe(false);

        await setSubjectWindow('1 hour', null);
        const screened = await request(await order('30 minutes'));
        expect(screened).toMatchObject({ low: false, subject: true });
        expect((await request(await order('2 hours'))).subject).toBe(false);
        expect((await request(await order('30 minutes'), '', V212)).subject).toBe(false);
        expect((await request(await order('30 minutes', { refunded: true }))).subject).toBe(false);

        const screenedOrder = await order('30 minutes');
        const plainOrder = await order('2 hours');
        expect((await request(screenedOrder)).subject).toBe(true);
        expect((await request(plainOrder)).subject).toBe(false);
        await setSubjectWindow('3 hours', '90 minutes');
        expect((await request(screenedOrder, '.r1')).subject).toBe(true);
        expect((await request(plainOrder, '.r1')).subject).toBe(false);
        expect((await request(screenedOrder, '.r2', V212)).subject).toBe(false);

        await expect(db.query(
            'UPDATE public.analysis_requests SET feature_subject_screen = false WHERE id = $1', [screened.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
    });

    it('adds featureSubjectScreen to the runtime policy next to the LOW marker', async () => {
        await setWindow('1 hour', null);
        await setSubjectWindow('1 hour', null);
        const both = await request(await order('30 minutes'));
        await setWindow(null, null);
        const subjectOnly = await request(await order('30 minutes'));
        expect(await loadPolicy(both.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
        });
        expect(await loadPolicy(subjectOnly.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureSubjectScreen: 'nonpersonal-subject-v1',
        });
    });

    it('refuses a featureAnalysis attempt whose prompt version disagrees with the subject flag', async () => {
        await setWindow(null, null);
        await setSubjectWindow('1 hour', null);
        const screened = await request(await order('30 minutes'));
        await setSubjectWindow(null, null);
        const plain = await request(await order('30 minutes'));
        const insertAttempt = (requestId: string, stage: string, promptVersion: string) => db.query(`
            INSERT INTO public.analysis_v2_ai_attempts
                (request_id, job_key, operation_key, stage, thinking_level, prompt_version)
            VALUES ($1, 'track:profile-ai:batch:0', $2, $3, 'HIGH', $4)
        `, [requestId, `op-${uuid()}`, stage, promptVersion]);
        await expect(insertAttempt(screened.id, 'featureAnalysis', 'feature-analysis-v5'))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_SUBJECT_POLICY_DRIFT');
        await expect(insertAttempt(plain.id, 'featureAnalysis', 'feature-analysis-v5-subject-v1'))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_SUBJECT_POLICY_DRIFT');
        await insertAttempt(screened.id, 'featureAnalysis', 'feature-analysis-v5-subject-v1');
        await insertAttempt(plain.id, 'featureAnalysis', 'feature-analysis-v5');
        await insertAttempt(screened.id, 'genderTriage', 'gender-triage-microbatch-v2');
    });
    it('patches successor gender inheritance once', async () => {
        const patchPass = successorGenderMigration.slice(
            successorGenderMigration.indexOf('DO $migration$'),
            successorGenderMigration.indexOf('$migration$;') + '$migration$;'.length,
        );
        await expect(db.exec(`BEGIN; ${patchPass}`))
            .rejects.toThrow('ANALYSIS_V2_SUCCESSOR_GENDER_PINS_ALREADY_PATCHED');
        await db.exec('ROLLBACK');
    });

    it('lets a successor copy the first request gender pins exactly', async () => {
        await setWindow(null, null);
        await setSubjectWindow(null, null);
        const allOn = { triage: '1 hour', advisory: '1 hour', ruleV2: '1 hour', profileText: '1 hour' };
        await setGenderWindows(allOn);
        const pinnedOrder = await order('30 minutes');
        const plainOrder = await order('2 hours');
        const pinned = await request(pinnedOrder);
        expect(await genderPins(pinned.id)).toEqual([true, true, true, true]);
        expect(await genderPins((await request(plainOrder)).id)).toEqual([false, false, false, false]);

        // Name triage and advisory only: rule v2 and profile text triage open after this order was paid.
        await setGenderWindows({ triage: '1 hour', advisory: '1 hour', ruleV2: '10 minutes', profileText: '10 minutes' });
        const partialOrder = await order('30 minutes');
        expect(await genderPins((await request(partialOrder)).id)).toEqual([true, true, false, false]);

        // Close every window: successors still follow their first request, not the current windows.
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        expect(await genderPins((await request(await order('30 minutes'))).id)).toEqual([false, false, false, false]);
        // A replacement runs on a rebound preflight: the order moves to it before the request is inserted.
        const rebound = { ...pinnedOrder, preflight: uuid() };
        await db.query('UPDATE public.earlybird_orders SET preflight_id = $2 WHERE id = $1', [pinnedOrder.id, rebound.preflight]);
        const successor = await request(rebound, '.r1');
        expect(await genderPins(successor.id)).toEqual([true, true, true, true]);
        expect(await genderPins((await request(rebound, '.r12')).id)).toEqual([true, true, true, true]);
        expect(await genderPins((await request(partialOrder, '.r1')).id)).toEqual([true, true, false, false]);
        expect(await genderPins((await request(plainOrder, '.r1')).id)).toEqual([false, false, false, false]);

        // Reopening the windows does not pin a successor whose first request was off.
        await setGenderWindows({ triage: '3 hours', advisory: '3 hours', ruleV2: '3 hours', profileText: '3 hours' });
        expect(await genderPins((await request(plainOrder, '.r2')).id)).toEqual([false, false, false, false]);

        // A successor still restates the base conditions.
        expect(await genderPins((await request(rebound, '.r2', V212)).id)).toEqual([false, false, false, false]);
        expect(await genderPins((await request({ ...rebound, user: uuid() }, '.r3')).id))
            .toEqual([false, false, false, false]);
        // The order's previous preflight no longer matches it.
        expect(await genderPins((await request(pinnedOrder, '.r4')).id)).toEqual([false, false, false, false]);

        expect(await loadPolicy(successor.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            publicDisplayNameTriage: true,
            publicDisplayNameAdvisory: true,
            paidGenderRuleV2: true,
            publicProfileTextTriage: true,
        });
        await expect(db.query(
            'UPDATE public.analysis_requests SET paid_gender_rule_v2 = false WHERE id = $1', [successor.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
    });

    it('stops copying gender pins once the order is refunded', async () => {
        await setGenderWindows({ triage: '1 hour', advisory: '1 hour', ruleV2: '1 hour', profileText: '1 hour' });
        const paid = await order('30 minutes');
        expect(await genderPins((await request(paid)).id)).toEqual([true, true, true, true]);
        await db.query(`
            INSERT INTO public.earlybird_webhook_events (order_id, payment_id, event_type, disposition, refund_amount_krw)
            VALUES ($1, $2, 'payment.refunded', 'accepted', 9900)
        `, [paid.id, `payment-${paid.id}`]);
        expect(await genderPins((await request(paid, '.r1')).id)).toEqual([false, false, false, false]);
    });

    it('patches the feed media marker once and keeps its window ordered', async () => {
        const patchPass = feedMediaMigration.slice(
            feedMediaMigration.indexOf('CREATE TEMPORARY TABLE feature_feed_media_low_patches'),
            feedMediaMigration.indexOf('$migration$;') + '$migration$;'.length,
        );
        await expect(db.exec(`BEGIN; ${patchPass}`))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_FEED_MEDIA_LOW_ALREADY_PATCHED');
        await db.exec('ROLLBACK');
        await expect(db.exec(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET feature_feed_media_low_starts_at = now(), feature_feed_media_low_ends_at = now() - interval '1 second'
        `)).rejects.toThrow('analysis_v2_feature_feed_media_low_window_check');
        const definitions = await db.query<{ name: string; definition: string }>(`
            SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition FROM pg_proc p
            WHERE p.proname IN ('pin_original_paid_public_display_name_triage',
                'load_analysis_v2_ai_runtime_policy_v1', 'analysis_v2_enforce_profile_gender_plan')
        `);
        expect(definitions.rows).toHaveLength(3);
        for (const row of definitions.rows) expect(row.definition).toContain('feature_feed_media_low');
        const pin = definitions.rows.find(row => row.name === 'pin_original_paid_public_display_name_triage')!;
        // The feed block reads the LOW marker, so it must come after the LOW block.
        expect(pin.definition.indexOf('NEW.feature_feed_media_low := false'))
            .toBeGreaterThan(pin.definition.indexOf(') INTO NEW.feature_thinking_low'));
        expect(pin.definition.match(/substring\(NEW\.idempotency_key FROM 11 FOR 36\)/g)?.length).toBe(5);
    });

    it('pins the feed marker on a first request only under LOW thinking and inside its own window', async () => {
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        await setWindow(null, null);
        await setSubjectWindow(null, null);
        await setFeedWindow(null, null);
        expect((await request(await order('5 minutes'))).feed).toBe(false);

        // The feed window alone pins nothing: the order must also be pinned LOW.
        await setFeedWindow('1 hour', null);
        expect(await request(await order('30 minutes'))).toMatchObject({ low: false, feed: false });

        await setWindow('3 hours', null);
        expect(await request(await order('30 minutes'))).toMatchObject({ low: true, subject: false, feed: true });
        // Paid inside the LOW window but before the feed window opened.
        expect(await request(await order('2 hours'))).toMatchObject({ low: true, feed: false });
        expect((await request(await order('30 minutes'), '', V212)).feed).toBe(false);
        expect((await request(await order('30 minutes', { refunded: true }))).feed).toBe(false);

        await setFeedWindow('1 hour', '10 minutes');
        expect(await request(await order('20 minutes'))).toMatchObject({ low: true, feed: true });
        expect(await request(await order('5 minutes'))).toMatchObject({ low: true, feed: false });

        // A window that has not started yet pins nothing.
        await setFeedWindow('-1 hour', null);
        expect(await request(await order('5 minutes'))).toMatchObject({ low: true, feed: false });
        await setFeedWindow(null, null);
        await setWindow(null, null);
    });

    it('lets a successor copy the first request feed marker and keeps it immutable', async () => {
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        await setSubjectWindow(null, null);
        await setWindow('3 hours', null);
        await setFeedWindow('1 hour', null);
        const feedOrder = await order('30 minutes');
        const lowOnlyOrder = await order('2 hours');
        const first = await request(feedOrder);
        expect(first).toMatchObject({ low: true, feed: true });
        expect(await request(lowOnlyOrder)).toMatchObject({ low: true, feed: false });

        // Both windows close before the replacements, and the feed window then opens over the LOW-only order.
        await setWindow(null, null);
        await setFeedWindow('3 hours', '150 minutes');
        expect(await request(feedOrder, '.r1')).toMatchObject({ low: true, feed: true });
        expect(await request(feedOrder, '.r12')).toMatchObject({ low: true, feed: true });
        expect(await request(lowOnlyOrder, '.r1')).toMatchObject({ low: true, feed: false });
        // A successor still restates the base conditions.
        expect(await request(feedOrder, '.r2', V212)).toMatchObject({ low: false, feed: false });
        expect(await request({ ...feedOrder, user: uuid() }, '.r3')).toMatchObject({ low: false, feed: false });

        await expect(db.query(
            'UPDATE public.analysis_requests SET feature_feed_media_low = false WHERE id = $1', [first.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
        const plain = await request(await order('5 minutes'));
        await expect(db.query(
            'UPDATE public.analysis_requests SET feature_feed_media_low = true WHERE id = $1', [plain.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
        await db.query("UPDATE public.analysis_requests SET status = 'processing' WHERE id = $1", [first.id]);
        const kept = await db.query<{ feature_feed_media_low: boolean }>(
            'SELECT feature_feed_media_low FROM public.analysis_requests WHERE id = $1', [first.id],
        );
        expect(kept.rows[0]!.feature_feed_media_low).toBe(true);

        // A refund stops the copy.
        await db.query(`
            INSERT INTO public.earlybird_webhook_events (order_id, payment_id, event_type, disposition, refund_amount_krw)
            VALUES ($1, $2, 'payment.refunded', 'accepted', 9900)
        `, [feedOrder.id, `payment-${feedOrder.id}`]);
        expect(await request(feedOrder, '.r4')).toMatchObject({ low: false, feed: false });
        await setFeedWindow(null, null);
    });

    it('adds featureFeedMediaResolution to the runtime policy next to the other feature markers', async () => {
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        await setWindow('1 hour', null);
        await setSubjectWindow('1 hour', null);
        await setFeedWindow('1 hour', null);
        const all = await request(await order('30 minutes'));
        await setSubjectWindow(null, null);
        const lowFeed = await request(await order('30 minutes'));
        await setFeedWindow(null, null);
        const lowOnly = await request(await order('30 minutes'));
        expect(await loadPolicy(all.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
            featureFeedMediaResolution: 'LOW',
        });
        expect(await loadPolicy(lowFeed.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
            featureFeedMediaResolution: 'LOW',
        });
        expect(await loadPolicy(lowOnly.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
        });
        await setWindow(null, null);
    });

    it('refuses a featureAnalysis attempt whose prompt version disagrees with the feed marker', async () => {
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        await setWindow('1 hour', null);
        await setSubjectWindow(null, null);
        await setFeedWindow('1 hour', null);
        const feed = await request(await order('30 minutes'));
        await setSubjectWindow('1 hour', null);
        const subjectFeed = await request(await order('30 minutes'));
        await setFeedWindow(null, null);
        const subjectLow = await request(await order('30 minutes'));
        await setSubjectWindow(null, null);
        const lowOnly = await request(await order('30 minutes'));
        await setWindow(null, null);
        expect(feed).toMatchObject({ low: true, subject: false, feed: true });
        expect(subjectFeed).toMatchObject({ low: true, subject: true, feed: true });
        expect(subjectLow).toMatchObject({ low: true, subject: true, feed: false });
        expect(lowOnly).toMatchObject({ low: true, subject: false, feed: false });

        const insertAttempt = (requestId: string, promptVersion: string, stage = 'featureAnalysis') => db.query(`
            INSERT INTO public.analysis_v2_ai_attempts
                (request_id, job_key, operation_key, stage, thinking_level, prompt_version)
            VALUES ($1, 'track:profile-ai:batch:0', $2, $3, 'LOW', $4)
        `, [requestId, `op-${uuid()}`, stage, promptVersion]);
        const FEED = 'feature-analysis-v5-feed-low-v1';
        const SUBJECT = 'feature-analysis-v5-subject-v1';
        const SUBJECT_FEED = 'feature-analysis-v5-subject-v1-feed-low-v1';

        // Flagged feed order: only the feed version.
        await expect(insertAttempt(feed.id, 'feature-analysis-v5'))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_FEED_MEDIA_POLICY_DRIFT');
        await expect(insertAttempt(feed.id, SUBJECT_FEED))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_SUBJECT_POLICY_DRIFT');
        await insertAttempt(feed.id, FEED);
        // Screened feed order: only the subject+feed version.
        await expect(insertAttempt(subjectFeed.id, SUBJECT))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_FEED_MEDIA_POLICY_DRIFT');
        await expect(insertAttempt(subjectFeed.id, FEED))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_SUBJECT_POLICY_DRIFT');
        await insertAttempt(subjectFeed.id, SUBJECT_FEED);
        // Unflagged orders refuse both feed versions and keep their existing versions.
        await expect(insertAttempt(subjectLow.id, SUBJECT_FEED))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_FEED_MEDIA_POLICY_DRIFT');
        await insertAttempt(subjectLow.id, SUBJECT);
        await expect(insertAttempt(lowOnly.id, FEED))
            .rejects.toThrow('ANALYSIS_V2_FEATURE_FEED_MEDIA_POLICY_DRIFT');
        await insertAttempt(lowOnly.id, 'feature-analysis-v5');
        // The LOW check still runs first, and other stages are untouched.
        await expect(db.query(`
            INSERT INTO public.analysis_v2_ai_attempts
                (request_id, job_key, operation_key, stage, thinking_level, prompt_version)
            VALUES ($1, 'track:profile-ai:batch:0', $2, 'featureAnalysis', 'HIGH', $3)
        `, [feed.id, `op-${uuid()}`, FEED])).rejects.toThrow('ANALYSIS_V2_FEATURE_THINKING_POLICY_DRIFT');
        await insertAttempt(feed.id, 'gender-triage-microbatch-v2', 'genderTriage');
    });

    it('patches the profile-text gender rule once and keeps its window ordered', async () => {
        const patchPass = profileTextMigration.slice(
            profileTextMigration.indexOf('CREATE TEMPORARY TABLE profile_text_gender_rule_patches'),
            profileTextMigration.indexOf('$migration$;') + '$migration$;'.length,
        );
        await expect(db.exec(`BEGIN; ${patchPass}`))
            .rejects.toThrow('ANALYSIS_V2_PROFILE_TEXT_GENDER_RULE_ALREADY_PATCHED');
        await db.exec('ROLLBACK');
        await expect(db.exec(`
            UPDATE public.analysis_v2_display_name_triage_rollout
            SET profile_text_gender_rule_starts_at = now(),
                profile_text_gender_rule_ends_at = now() - interval '1 second'
        `)).rejects.toThrow('analysis_v2_profile_text_gender_rule_window_check');
        const definitions = await db.query<{ name: string; definition: string }>(`
            SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition FROM pg_proc p
            WHERE p.proname IN ('pin_original_paid_public_display_name_triage',
                'load_analysis_v2_ai_runtime_policy_v1', 'analysis_v2_outcome_nonpersonal_subject',
                'assemble_analysis_order_audit_bundle')
        `);
        expect(definitions.rows).toHaveLength(4);
        expect(definitions.rows.find(row => row.name === 'analysis_v2_outcome_nonpersonal_subject')!.definition)
            .toContain('nonpersonalSubjectOverride');
        expect(definitions.rows.find(row => row.name === 'assemble_analysis_order_audit_bundle')!.definition)
            .toContain("classification_source = 'display_name'");
    });

    it('pins the profile-text gender rule by its own window and copies it to successors', async () => {
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        await setWindow(null, null);
        await setSubjectWindow(null, null);
        await setFeedWindow(null, null);
        await setProfileTextWindow(null, null);
        expect((await request(await order('5 minutes'))).profileText).toBe(false);

        // The rule has its own window: no other marker is needed.
        await setProfileTextWindow('1 hour', null);
        const ruled = await request(await order('30 minutes'));
        expect(ruled).toMatchObject({ low: false, subject: false, feed: false, profileText: true });
        expect((await request(await order('2 hours'))).profileText).toBe(false);
        expect((await request(await order('30 minutes'), '', V212)).profileText).toBe(false);
        expect((await request(await order('30 minutes', { refunded: true }))).profileText).toBe(false);
        await setProfileTextWindow('-1 hour', null);
        expect((await request(await order('5 minutes'))).profileText).toBe(false);

        await setProfileTextWindow('1 hour', null);
        const ruledOrder = await order('30 minutes');
        const plainOrder = await order('2 hours');
        expect((await request(ruledOrder)).profileText).toBe(true);
        expect((await request(plainOrder)).profileText).toBe(false);
        await setProfileTextWindow('3 hours', '150 minutes');
        expect((await request(ruledOrder, '.r1')).profileText).toBe(true);
        expect((await request(plainOrder, '.r1')).profileText).toBe(false);
        expect((await request(ruledOrder, '.r2', V212)).profileText).toBe(false);
        expect((await request({ ...ruledOrder, user: uuid() }, '.r3')).profileText).toBe(false);

        await expect(db.query(
            'UPDATE public.analysis_requests SET profile_text_gender_rule = false WHERE id = $1', [ruled.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
        const plain = await request(await order('5 minutes'));
        await expect(db.query(
            'UPDATE public.analysis_requests SET profile_text_gender_rule = true WHERE id = $1', [plain.id],
        )).rejects.toThrow('ANALYSIS_V2_DISPLAY_NAME_TRIAGE_POLICY_IMMUTABLE');
        await setProfileTextWindow(null, null);
    });

    it('adds profileTextGenderRule to the runtime policy next to the feature markers', async () => {
        await setGenderWindows({ triage: null, advisory: null, ruleV2: null, profileText: null });
        await setWindow('1 hour', null);
        await setSubjectWindow('1 hour', null);
        await setFeedWindow(null, null);
        await setProfileTextWindow('1 hour', null);
        const all = await request(await order('30 minutes'));
        await setWindow(null, null);
        await setSubjectWindow(null, null);
        const ruleOnly = await request(await order('30 minutes'));
        expect(await loadPolicy(all.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            featureThinkingLevel: 'LOW',
            featureSubjectScreen: 'nonpersonal-subject-v1',
            profileTextGenderRule: 'korean-name-pet-text-v1',
        });
        expect(await loadPolicy(ruleOnly.id)).toEqual({
            snapshot: JSON.parse(V211),
            followupOutputHeadroom: false,
            profileTextGenderRule: 'korean-name-pet-text-v1',
        });
        await setProfileTextWindow(null, null);
    });

    it('reads a pet subject without profile text as a person in the nonpersonal helper', async () => {
        const pet = {
            feature: { features: { subjectKind: 'pet', evidenceSelectionIds: { subjectKind: ['post:1'] } } },
        };
        const subject = async (outcome: unknown) => (await db.query<{ subject: string | null }>(
            'SELECT public.analysis_v2_outcome_nonpersonal_subject($1::jsonb) AS subject', [JSON.stringify(outcome)],
        )).rows[0]!.subject;
        expect(await subject(pet)).toBe('pet');
        expect(await subject({ ...pet, nonpersonalSubjectOverride: 'pet_without_profile_text' })).toBeNull();
    });

    it('accepts a display-name woman only as a settled baseline and names it in the audit', async () => {
        const requestId = uuid();
        const row = (candidate: string, values: Partial<Record<
            'classification_source' | 'terminal_classification' | 'baseline_classification'
            | 'feature_operation_key' | 'gender_resolution_status', string | null>>) => db.query(`
            INSERT INTO public.analysis_v2_candidate_feature_rows (request_id, candidate_id, classification_source,
                terminal_classification, baseline_classification, feature_operation_key, gender_resolution_status)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [requestId, candidate, values.classification_source ?? 'display_name',
            values.terminal_classification ?? 'verified_female', values.baseline_classification ?? 'verified_female',
            values.feature_operation_key === undefined ? 'feature-analysis:key' : values.feature_operation_key,
            values.gender_resolution_status ?? 'not_eligible']);
        await row('candidate:named', {});
        await expect(row('candidate:open', { terminal_classification: 'unresolved', baseline_classification: 'unresolved' }))
            .rejects.toThrow('analysis_v2_candidate_feature_classification_source_check');
        await expect(row('candidate:resolved', { baseline_classification: 'unresolved' }))
            .rejects.toThrow('analysis_v2_candidate_feature_classification_source_check');
        await expect(row('candidate:keyless', { feature_operation_key: null }))
            .rejects.toThrow('analysis_v2_candidate_feature_classification_source_check');
        await expect(row('candidate:other', { classification_source: 'profile_text' }))
            .rejects.toThrow('analysis_v2_candidate_feature_classification_source_check');
        await row('candidate:resolver', {
            classification_source: 'gender_resolution', baseline_classification: 'unresolved',
            gender_resolution_status: 'ready_applied',
        });
        const reasons = await db.query<{ candidate_id: string; reason: string }>(
            'SELECT candidate_id, reason FROM public.assemble_analysis_order_audit_bundle($1) ORDER BY candidate_id',
            [requestId],
        );
        expect(reasons.rows).toEqual([
            { candidate_id: 'candidate:named', reason: 'display_name' },
            { candidate_id: 'candidate:resolver', reason: 'ready_applied' },
        ]);
    });
});
