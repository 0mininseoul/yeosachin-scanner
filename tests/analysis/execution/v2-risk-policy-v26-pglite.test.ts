import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    assignRelativeRiskTiersV26,
    type RelativeRiskCandidate,
} from '@/lib/domain/analysis/relative-risk-policy';

const migration = readFileSync(
    new URL(
        '../../../supabase/migrations/20261207000000_add_risk_policy_v26.sql',
        import.meta.url
    ),
    'utf8'
);
const boundMigration = readFileSync(
    new URL(
        '../../../supabase/migrations/20261207050000_preliminary_upper_bound_accepts_risk_v26.sql',
        import.meta.url
    ),
    'utf8'
);
const v25Migration = readFileSync(
    new URL(
        '../../../supabase/migrations/20260728180000_add_risk_policy_v25.sql',
        import.meta.url
    ),
    'utf8'
);

function functionDefinitionFrom(source: string, name: string): string {
    const marker = `CREATE OR REPLACE FUNCTION public.${name}(`;
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`Missing function ${name}`);
    const end = source.indexOf('\n$$;', start);
    if (end < 0) throw new Error(`Unbounded function ${name}`);
    return source.slice(start, end + 4);
}

function patchBlock(): string {
    const start = migration.indexOf('DO $migration$');
    const end = migration.indexOf('\n$migration$;', start);
    if (start < 0 || end < 0) throw new Error('Missing patch block');
    return migration.slice(start, end + '\n$migration$;'.length);
}

let db: PGlite;

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(functionDefinitionFrom(v25Migration, 'analysis_v2_expected_relative_risk_rows_v25'));
    await db.exec(functionDefinitionFrom(migration, 'analysis_v2_expected_relative_risk_rows_v26'));
});

afterAll(async () => {
    await db.close();
});

type SourceRow = {
    candidateId: string;
    publicScore: number;
    accountContext?: string;
    components: Record<string, number>;
};

async function sqlRows(rows: readonly SourceRow[], strongIds: string[] = []) {
    return (await db.query<{
        candidate_id: string;
        display_score: number;
        risk_band: string;
        relative_tier_applied: boolean;
    }>(
        `SELECT candidate_id, display_score::FLOAT8 AS display_score,
                risk_band, relative_tier_applied
         FROM public.analysis_v2_expected_relative_risk_rows_v26($1::JSONB, $2::TEXT[])
         ORDER BY candidate_id`,
        [JSON.stringify(rows), strongIds]
    )).rows;
}

function tsRows(rows: readonly SourceRow[], strongIds: string[] = []) {
    const strong = new Set(strongIds);
    return assignRelativeRiskTiersV26(rows.map((row): RelativeRiskCandidate => ({
        candidateId: row.candidateId,
        naturalPublicScore: row.publicScore,
        naturalDisplayScore: Math.round((row.publicScore + Number.EPSILON) * 10) / 10,
        naturalRiskBand: row.publicScore < 4.2
            ? 'normal'
            : row.publicScore < 6.8 ? 'caution' : 'high_risk',
        partnerCapApplied: strong.has(row.candidateId),
        isInbound: (row.components.candidateToTargetLikes ?? 0) > 0
            || (row.components.candidateToTargetComments ?? 0) > 0
            || (row.components.candidateToTargetTagOrCaptionMention ?? 0) > 0,
        personalRiskEligible: row.accountContext !== 'official_group_or_brand',
    })))
        .slice()
        .sort((left, right) => left.candidateId.localeCompare(right.candidateId))
        .map(row => ({
            candidate_id: row.candidateId,
            display_score: row.displayScore,
            risk_band: row.riskBand,
            relative_tier_applied: row.relativeTierApplied,
        }));
}

function cohort(scores: readonly number[], prefix: string): SourceRow[] {
    return scores.map((publicScore, index) => ({
        candidateId: `${prefix}-${String(index).padStart(2, '0')}`,
        publicScore,
        accountContext: 'personal',
        components: index % 3 === 2
            ? {} as Record<string, number>
            : { candidateToTargetLikes: 6 },
    }));
}

// Deterministic LCG so the random cohorts are reproducible.
function seeded(seed: number) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

describe('risk-policy v2.6 database mirror', () => {
    it('shows rank slots for promoted rows', async () => {
        const rows = await sqlRows(cohort(
            [6.6, 6.4, 6.2, 6.0, 5.8, 5.6, 5.4, 5.2, 5.0, 4.8, 4.6, 4.4, 4.2, 4.0]
                .map(score => score),
            'c'
        ).map(row => ({ ...row, components: { candidateToTargetLikes: 6 } })));

        expect(rows.filter(row => row.risk_band === 'high_risk').map(row => row.display_score))
            .toEqual([9.1, 8.2, 7.3]);
        expect(rows.filter(row => row.risk_band === 'caution').map(row => row.display_score))
            .toEqual([6.5, 6.3, 6.0, 5.8, 5.5, 5.3, 5.0, 4.8, 4.5, 4.3]);
    });

    it('matches TypeScript on boundary, tie, exclusion, and small cohorts', async () => {
        const cases: Array<[SourceRow[], string[]]> = [
            [cohort([4.2, 4.1, 3, 2, 1], 'a'), []],
            [cohort([7, 6.8, 6.7, 4.2, 4.1, 1], 'b'), []],
            [cohort([7.5, 7.5, 7.0, 5.0, 5.0, 4.5, 1.0], 'c'), []],
            [cohort([9.64, 9.6, 8.0, 6.85, 6.75, 4.25, 4.15], 'd'), []],
            [cohort([8.1, 5.5], 'e'), []],
            [cohort([6.9], 'f'), []],
            [cohort(Array.from({ length: 16 }, (_, index) => Math.max(1, 8 - index * 0.4)), 'g'), []],
            [[
                ...cohort([9.0, 6.0, 5.0, 3.0, 2.0], 'h'),
                { candidateId: 'h-official', publicScore: 9.5, accountContext: 'official_group_or_brand', components: { candidateToTargetLikes: 24 } },
                { candidateId: 'h-partner', publicScore: 3.4, accountContext: 'personal', components: { candidateToTargetLikes: 24 } },
            ], ['h-partner']],
        ];
        for (const [rows, strong] of cases) {
            expect(await sqlRows(rows, strong), rows[0]!.candidateId).toEqual(tsRows(rows, strong));
        }
    });

    it('matches TypeScript on seeded random cohorts with unrounded scores', async () => {
        const random = seeded(20261207);
        for (let cohortIndex = 0; cohortIndex < 60; cohortIndex += 1) {
            const size = 1 + Math.floor(random() * 40);
            const rows: SourceRow[] = Array.from({ length: size }, (_, index) => {
                const tie = index > 0 && random() < 0.15;
                return {
                    candidateId: `r${cohortIndex}-${String(index).padStart(2, '0')}`,
                    publicScore: tie ? Number.NaN : 1 + 9 * random(),
                    accountContext: random() < 0.08 ? 'official_group_or_brand' : 'personal',
                    components: random() < 0.6
                        ? { candidateToTargetComments: 2.5 }
                        : {} as Record<string, number>,
                };
            });
            for (let index = 1; index < rows.length; index += 1) {
                if (Number.isNaN(rows[index]!.publicScore)) {
                    rows[index]!.publicScore = rows[index - 1]!.publicScore;
                }
            }
            expect(await sqlRows(rows), `cohort ${cohortIndex}`).toEqual(tsRows(rows));
        }
    });
});

describe('risk-policy v2.6 migration', () => {
    it('declares the forward-only fences without rewriting stored requests', () => {
        for (const target of [
            'lock_analysis_v2_profile_plan_job',
            'checkpoint_analysis_v2_preliminary_scores_v24',
            'checkpoint_analysis_v2_candidate_scores',
            'capture_analysis_v2_score_audit_source',
            'claim_analysis_v2_score_audit',
            'materialize_analysis_v2_score_audit',
            'refresh_analysis_v2_score_audit_scan_locator',
            'analysis_v2_score_audit_valid_candidate',
            'acquire_analysis_v2_scheduler_gemini_lease_v1',
            'claim_analysis_v2_scheduler_operation',
            'analysis_v2_complete_result_and_purge_internal',
            'analysis_v2_result_valid_score_components',
        ]) {
            expect(migration).toContain(`'public.${target}(`);
        }
        expect(migration).toContain("WHERE p_risk_policy_version = 'risk-policy-v2.6'");
        expect(migration).not.toMatch(/UPDATE public\.analysis_requests/);
        // Raw score = clamp(preliminary clamp + reverse like), as the worker computes it.
        expect(migration).toMatch(
            /component_sum\.preliminary_component_total\s+\+ \(item\.value->>'weakPartnerAdjustment'\)::NUMERIC,\s+CASE WHEN p_risk_policy_version = 'risk-policy-v2\.3'\s+THEN 97 ELSE 95 END\s+\)\)\s+\+ \(item\.value->'components'->>'targetToCandidateLike'\)::NUMERIC,\s+100\s+\)\) AS expected_raw_score\$patch\$/
        );
    });

    it('patches each anchor exactly once and refuses a second apply', async () => {
        const patchDb = await PGlite.create();
        try {
            await patchDb.exec(`
                CREATE FUNCTION public.fixture_gate(p_version TEXT)
                RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
                    SELECT p_version IN ('risk-policy-v2.4', 'risk-policy-v2.5')
                $$;
                CREATE FUNCTION public.fixture_duplicate()
                RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT 'x' || 'x' $$;
                CREATE TEMPORARY TABLE risk_policy_v26_patches (
                    target REGPROCEDURE NOT NULL,
                    ordinal INTEGER NOT NULL,
                    old_text TEXT NOT NULL,
                    new_text TEXT NOT NULL,
                    PRIMARY KEY (target, ordinal)
                );
                INSERT INTO risk_policy_v26_patches VALUES (
                    'public.fixture_gate(text)'::REGPROCEDURE, 1,
                    $p$('risk-policy-v2.4', 'risk-policy-v2.5')$p$,
                    $p$('risk-policy-v2.4', 'risk-policy-v2.5', 'risk-policy-v2.6')$p$
                );
            `);
            await patchDb.exec(patchBlock());
            const patched = await patchDb.query<{ ok: boolean }>(
                `SELECT public.fixture_gate('risk-policy-v2.6') AS ok`
            );
            expect(patched.rows[0]?.ok).toBe(true);
            await expect(patchDb.exec(patchBlock())).rejects.toThrow('RISK_POLICY_V26_ALREADY_PATCHED');

            await patchDb.exec(`
                DELETE FROM risk_policy_v26_patches;
                INSERT INTO risk_policy_v26_patches VALUES (
                    'public.fixture_duplicate()'::REGPROCEDURE, 1, $p$'x'$p$, $p$'y'$p$
                );
            `);
            await expect(patchDb.exec(patchBlock())).rejects.toThrow('RISK_POLICY_V26_ANCHOR_MISMATCH');
        } finally {
            await patchDb.close();
        }
    });

    it('widens the preliminary table bound to the ten-point reverse like', async () => {
        const boundDb = await PGlite.create();
        try {
            await boundDb.exec(`
                CREATE TABLE public.analysis_v2_preliminary_score_rows (
                    candidate_id TEXT PRIMARY KEY,
                    pre_score NUMERIC NOT NULL,
                    possible_upper_bound NUMERIC NOT NULL
                );
                ALTER TABLE public.analysis_v2_preliminary_score_rows
                    ADD CONSTRAINT analysis_v2_preliminary_score_rows_possible_upper_bound_check
                    CHECK (possible_upper_bound BETWEEN pre_score AND pre_score + 5
                        AND possible_upper_bound <= 100) NOT VALID;
                INSERT INTO public.analysis_v2_preliminary_score_rows VALUES ('v25', 40, 45);
            `);
            await expect(boundDb.exec(
                `INSERT INTO public.analysis_v2_preliminary_score_rows VALUES ('early', 40, 50)`
            )).rejects.toThrow('possible_upper_bound_check');

            await boundDb.exec(boundMigration);
            await boundDb.exec(`
                INSERT INTO public.analysis_v2_preliminary_score_rows VALUES
                    ('v26', 40, 50), ('capped', 95, 100);
            `);
            for (const [id, pre, upper] of [['over', 40, 51], ['below', 40, 39], ['high', 95, 105]] as const) {
                await expect(boundDb.exec(
                    `INSERT INTO public.analysis_v2_preliminary_score_rows VALUES ('${id}', ${pre}, ${upper})`
                ), id).rejects.toThrow('possible_upper_bound_check');
            }
            await expect(boundDb.exec(boundMigration))
                .rejects.toThrow('ANALYSIS_V2_PRELIMINARY_V26_BOUND_SCHEMA_DRIFT');
        } finally {
            await boundDb.close();
        }
    });
});
