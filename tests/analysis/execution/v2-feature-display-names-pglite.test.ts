import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync(new URL(
    '../../../supabase/migrations/20261203180900_normalize_profile_feature_display_names.sql',
    import.meta.url,
), 'utf8');

it('sanitizes only the persisted display name before the feature checkpoint validation', async () => {
    const db = await PGlite.create();
    try {
        await db.exec(`
            CREATE TABLE public.analysis_v2_candidate_feature_rows (
                request_id UUID, batch INTEGER, candidate_id TEXT, resolver_audit JSONB
            );
            CREATE FUNCTION public.analysis_v2_valid_resolver_audit(JSONB)
            RETURNS BOOLEAN LANGUAGE sql AS $$ SELECT $1 = '{"allowed":true}'::JSONB; $$;

            CREATE FUNCTION public.analysis_v2_checkpoint_candidate_features_complete(
                UUID, TEXT, UUID, TEXT, INTEGER, INTEGER, p_rows JSONB
            ) RETURNS JSONB LANGUAGE plpgsql AS $$
            BEGIN
                IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) AS row
                    WHERE row->>'fullName' ~ '[[:cntrl:]]') THEN
                    RAISE EXCEPTION 'ANALYSIS_V2_RESULT_INVALID';
                END IF;
                RETURN p_rows;
            END;
            $$;
            INSERT INTO public.analysis_v2_candidate_feature_rows
            VALUES ('11111111-1111-4111-8111-111111111111', 1, 'notice', NULL);
        `);
        await db.exec(migration);

        const original = [
            { fullName: 'First\n\tLast', bio: 'line\nbreak' },
            { candidateId: 'notice', fullName: '\t\n', resolverAudit: { allowed: true } },
            { fullName: '손  이름' },
            { fullName: null },
            {},
        ];
        const call = (rows: unknown[]) => db.query(`
            SELECT public.checkpoint_analysis_v2_candidate_features(
                '11111111-1111-4111-8111-111111111111', 'track:profile-ai:batch:1',
                NULL, NULL, 1, 5, $1
            ) AS stored
        `, [JSON.stringify(rows)]);

        await expect(call(original)).resolves.toMatchObject({ rows: [{
            stored: [
                { fullName: 'First Last', bio: 'line\nbreak' },
                { candidateId: 'notice', fullName: null },
                { fullName: '손  이름' },
                { fullName: null },
                {},
            ],
        }] });
        await expect(db.query('SELECT resolver_audit FROM public.analysis_v2_candidate_feature_rows'))
            .resolves.toMatchObject({ rows: [{ resolver_audit: { allowed: true } }] });
        await expect(call([{ fullName: 'A\nB', resolverAudit: { allowed: false } }]))
            .rejects.toThrow('ANALYSIS_V2_RESOLVER_AUDIT_INVALID');
    } finally {
        await db.close();
    }
});
