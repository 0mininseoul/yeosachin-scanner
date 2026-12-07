import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';

// 20261208030000 patches seven live functions in one block. A PGlite suite builds only the
// tables and functions its own feature reads, so this helper first creates any other patch
// target from the migration that introduced it (bodies unchecked, since those tables are
// absent) and then applies the real migration file.
const MIGRATIONS = new URL('../../../../supabase/migrations/', import.meta.url);

function migration(file: string): string {
    return readFileSync(new URL(file, MIGRATIONS), 'utf8');
}

const TARGETS = [
    {
        signature: 'public.analysis_order_audit_nonpersonal_evidence(uuid)',
        file: '20261204052000_preserve_verified_nonpersonal_order_audit.sql',
        declaration: 'CREATE FUNCTION public.analysis_order_audit_nonpersonal_evidence(',
    },
    {
        signature: 'public.analysis_v2_paid_gender_rule_v2_triage_male(uuid)',
        file: '20261206120000_show_rule_v2_triage_male_as_male.sql',
        declaration: 'CREATE FUNCTION public.analysis_v2_paid_gender_rule_v2_triage_male(',
    },
    {
        signature: 'public.apply_analysis_v2_paid_gender_review(uuid,integer,integer,integer)',
        file: '20261205150000_apply_saved_paid_gender_review.sql',
        declaration: 'CREATE FUNCTION public.apply_analysis_v2_paid_gender_review(',
    },
    ...[
        ['analysis_v2_score_audit_valid_candidate(jsonb)', 'analysis_v2_score_audit_valid_candidate('],
        ['capture_analysis_v2_score_audit_source(uuid)', 'capture_analysis_v2_score_audit_source('],
        ['prepare_analysis_v2_score_audit_source(uuid,text,integer)', 'prepare_analysis_v2_score_audit_source('],
        ['materialize_analysis_v2_score_audit(uuid,uuid)', 'materialize_analysis_v2_score_audit('],
    ].map(([signature, name]) => ({
        signature: `public.${signature}`,
        file: '20260727032000_add_analysis_v2_score_audit.sql',
        declaration: `CREATE OR REPLACE FUNCTION public.${name}`,
    })),
] as const;

function definition(file: string, declaration: string): string {
    const sql = migration(file);
    const start = sql.indexOf(declaration);
    const end = sql.indexOf('\n$$;', start);
    if (start < 0 || end < 0) throw new Error(`Missing ${declaration} in ${file}`);
    return sql.slice(start, end + '\n$$;'.length);
}

export const nonpersonalSubjectMigration = migration(
    '20261208030000_count_screened_nonpersonal_subjects.sql',
);

export async function applyNonpersonalSubjectMigration(db: PGlite): Promise<void> {
    await db.exec(`
        ALTER TABLE public.analysis_requests
            ADD COLUMN IF NOT EXISTS feature_subject_screen boolean NOT NULL DEFAULT false;
        CREATE TABLE IF NOT EXISTS public.analysis_order_audit_candidates (is_private boolean);
        ALTER TABLE public.analysis_order_audit_candidates
            ADD COLUMN IF NOT EXISTS is_private boolean,
            ADD COLUMN IF NOT EXISTS final_gender_output varchar(16),
            ADD COLUMN IF NOT EXISTS nonpersonal_evidence text;
        DO $$ BEGIN
            IF NOT EXISTS (
                SELECT FROM pg_constraint WHERE conname = 'analysis_order_audit_nonpersonal_evidence_check'
            ) THEN
                ALTER TABLE public.analysis_order_audit_candidates
                    ADD CONSTRAINT analysis_order_audit_nonpersonal_evidence_check
                    CHECK (nonpersonal_evidence IS NULL);
            END IF;
        END $$;
        CREATE TABLE IF NOT EXISTS public.analysis_v2_score_audit_source_rows (account_context varchar(32));
        ALTER TABLE public.analysis_v2_score_audit_source_rows
            ADD COLUMN IF NOT EXISTS account_context varchar(32);
        SET check_function_bodies = off;
    `);
    try {
        for (const target of TARGETS) {
            const present = await db.query<{ present: boolean }>(
                'SELECT to_regprocedure($1) IS NOT NULL AS present',
                [target.signature],
            );
            if (!present.rows[0]?.present) await db.exec(definition(target.file, target.declaration));
        }
        await db.exec(nonpersonalSubjectMigration);
    } finally {
        await db.exec('RESET check_function_bodies');
    }
}
