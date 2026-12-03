import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';

function migration(name: string): string {
    return readFileSync(new URL(`../../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
}

const preceding = migration('20260720140000_read_analysis_v2_profile_repair_terminal_outcome');
const triggerAndWrapper = preceding.slice(
    preceding.indexOf('CREATE OR REPLACE FUNCTION public.analysis_v2_profile_terminal_attempt'),
    preceding.indexOf('CREATE OR REPLACE FUNCTION public.analysis_v2_complete_result_and_purge_internal')
);
const patch = migration('20261203152500_finalize_verified_private_profile_skips');
const request = '11111111-1111-4111-8111-111111111111';
const claim = '22222222-2222-4222-8222-222222222222';

let db: PGlite;

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE ROLE anon NOLOGIN;
        CREATE ROLE authenticated NOLOGIN;
        CREATE ROLE service_role NOLOGIN;
        CREATE TABLE public.analysis_preflights (consumed_request_id UUID);
        CREATE TABLE public.analysis_requests (id UUID);
        CREATE TABLE public.analysis_pipeline_jobs (request_id UUID, job_key TEXT);
        CREATE TABLE public.analysis_v2_provider_cleanup_intents (request_id UUID, completed_at TIMESTAMPTZ);
        CREATE TABLE public.analysis_v2_provider_runs (request_id UUID, status TEXT);
        CREATE TABLE public.analysis_v2_candidate_feature_rows (
            request_id UUID, batch INTEGER, candidate_id TEXT, instagram_id TEXT,
            terminal_classification TEXT, unavailable_reason TEXT, baseline_classification TEXT
        );
        CREATE TABLE public.analysis_v2_profile_fetch_batches (
            request_id UUID, job_key TEXT, frozen_unresolved_usernames TEXT[]
        );
        CREATE TABLE public.analysis_v2_profile_fetch_outcomes (
            request_id UUID, job_key TEXT, username TEXT, attempt TEXT, status TEXT,
            profile_snapshot JSONB
        );
        CREATE TABLE public.analysis_v2_ai_scoring_stage_checkpoints (
            request_id UUID, stage_kind TEXT, batch_key INTEGER, payload JSONB
        );
        CREATE TABLE public.analysis_v2_result_summaries (
            request_id UUID, fetch_unavailable_count INTEGER, media_unavailable_count INTEGER,
            analysis_unavailable_count INTEGER
        );

        CREATE FUNCTION public.analysis_v2_result_summary_json(public.analysis_v2_result_summaries)
        RETURNS JSONB LANGUAGE sql AS $$ SELECT pg_catalog.to_jsonb($1); $$;

        CREATE FUNCTION public.analysis_v2_complete_result_and_purge_internal(
            p_request_id UUID, TEXT, UUID, TEXT, TEXT
        ) RETURNS JSONB LANGUAGE plpgsql AS $$
        BEGIN
            IF EXISTS (
                SELECT 1 FROM public.analysis_v2_candidate_feature_rows AS feature
                JOIN public.analysis_v2_profile_fetch_outcomes AS outcome
                    ON outcome.request_id = feature.request_id AND outcome.username = feature.instagram_id
                    AND outcome.attempt = 'repair'
                WHERE feature.request_id = p_request_id
                  AND feature.terminal_classification = 'unavailable'
                  AND NOT (
                    outcome.request_id = feature.request_id
                    AND outcome.status <> 'success'
                  )
            ) THEN
                RAISE EXCEPTION 'ANALYSIS_V2_RESULT_NOT_READY';
            END IF;
            INSERT INTO public.analysis_v2_result_summaries
            SELECT p_request_id,
                count(*) FILTER (WHERE terminal_classification = 'unavailable'),
                count(*) FILTER (WHERE terminal_classification = 'media_unavailable'),
                0
            FROM public.analysis_v2_candidate_feature_rows WHERE request_id = p_request_id;
            RETURN '{"summary":{}}'::JSONB;
        END;
        $$;

        CREATE FUNCTION public.load_analysis_v2_finalizer_readiness(p_request_id UUID)
        RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
            SELECT EXISTS (
                SELECT 1 FROM public.analysis_v2_candidate_feature_rows AS feature
                JOIN public.analysis_v2_profile_fetch_outcomes AS outcome
                    ON outcome.request_id = feature.request_id AND outcome.username = feature.instagram_id
                WHERE feature.request_id = p_request_id
                                AND feature.unavailable_reason = 'profile_fetch'
                                AND outcome.status <> 'success'
            );
        $$;

        ${triggerAndWrapper}

        ALTER FUNCTION public.complete_analysis_v2_result_and_purge(UUID, TEXT, UUID, TEXT, TEXT)
        RENAME TO analysis_v2_complete_result_and_purge_before_v28_tone;

        CREATE TRIGGER analysis_v2_candidate_feature_unavailable_reason
        BEFORE INSERT ON public.analysis_v2_candidate_feature_rows
        FOR EACH ROW EXECUTE FUNCTION public.analysis_v2_set_feature_unavailable_reason();

        INSERT INTO public.analysis_requests VALUES ('${request}');
        INSERT INTO public.analysis_v2_profile_fetch_batches
        VALUES ('${request}', 'track:profiles:batch:8', ARRAY['went_private']);
        INSERT INTO public.analysis_v2_profile_fetch_outcomes VALUES
            ('${request}', 'track:profiles:batch:8', 'went_private', 'fallback', 'success', '{"isPrivate":false}'),
            ('${request}', 'track:profiles:batch:8', 'went_private', 'repair', 'success', '{"isPrivate":true}'),
            ('${request}', 'track:profiles:batch:8', 'still_public', 'primary', 'success', '{"isPrivate":false}'),
            ('${request}', 'track:profiles:batch:8', 'wrong_type', 'primary', 'success', '{"isPrivate":"true"}');
        INSERT INTO public.analysis_v2_candidate_feature_rows VALUES
            ('${request}', 8, 'candidate:private', 'went_private', 'unavailable', NULL, 'fetch_unavailable'),
            ('${request}', 8, 'candidate:public', 'still_public', 'unavailable', NULL, 'analysis_unavailable');

        INSERT INTO public.analysis_v2_ai_scoring_stage_checkpoints VALUES (
            '${request}', 'profile_ai_batch', 8, '{"outcomes":[
                {"candidateId":"candidate:private","instagramId":"went_private",
                 "status":"fetch_unavailable","unavailableReason":"profile_fetch"},
                {"candidateId":"candidate:public","instagramId":"still_public",
                 "status":"analysis_unavailable","unavailableReason":"ai_response"},
                {"candidateId":"candidate:wrong","instagramId":"wrong_type",
                 "status":"fetch_unavailable","unavailableReason":"profile_fetch"}
            ]}'
        );
    `);
});

afterAll(async () => db.close());

async function finalize() {
    return db.query(`
        SELECT public.analysis_v2_complete_result_and_purge_before_v28_tone(
            $1, 'coordinator:finalize', $2, repeat('a', 64), NULL
        )
    `, [request, claim]);
}

it('finalizes an already-saved private fetch skip and preserves genuine AI-unavailable accounting', async () => {
    await expect(finalize()).rejects.toThrow('ANALYSIS_V2_RESULT_NOT_READY');

    await db.exec(patch);
    await expect(db.query(`
        SELECT public.load_analysis_v2_finalizer_readiness($1) AS ready
    `, [request])).resolves.toMatchObject({ rows: [{ ready: true }] });

    await db.exec(`
        UPDATE public.analysis_v2_candidate_feature_rows
        SET candidate_id = 'candidate:wrong'
        WHERE instagram_id = 'went_private'
    `);
    await expect(finalize()).rejects.toThrow('ANALYSIS_V2_RESULT_NOT_READY');
    await db.exec(`
        UPDATE public.analysis_v2_candidate_feature_rows
        SET candidate_id = 'candidate:private'
        WHERE instagram_id = 'went_private'
    `);

    await finalize();
    await expect(db.query(`
        SELECT fetch_unavailable_count, media_unavailable_count, analysis_unavailable_count
        FROM public.analysis_v2_result_summaries
    `)).resolves.toMatchObject({
        rows: [{ fetch_unavailable_count: 1, media_unavailable_count: 0, analysis_unavailable_count: 1 }],
    });
    await expect(db.query(`
        INSERT INTO public.analysis_v2_candidate_feature_rows VALUES
            ($1, 8, 'candidate:private', 'went_private', 'unavailable', NULL, 'fetch_unavailable'),
            ($1, 8, 'candidate:wrong', 'wrong_type', 'unavailable', NULL, 'fetch_unavailable'),
            ($1, 8, 'candidate:genuine-ai', 'went_private', 'unavailable', NULL, 'analysis_unavailable')
        RETURNING unavailable_reason
    `, [request])).resolves.toMatchObject({
        rows: [
            { unavailable_reason: 'profile_fetch' },
            { unavailable_reason: 'ai_response' },
            { unavailable_reason: 'ai_response' },
        ],
    });
    await expect(finalize()).rejects.toThrow('ANALYSIS_V2_RESULT_NOT_READY');
});
