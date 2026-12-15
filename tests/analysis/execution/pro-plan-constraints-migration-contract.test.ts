import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(
    new URL(
        '../../../supabase/migrations/20261215090000_pro_plan_constraints.sql',
        import.meta.url
    ),
    'utf8'
);

interface Pair {
    old_text: string;
    new_text: string;
    expected: number;
}
interface Spec {
    name: string;
    tbl: string;
    md5: string;
    pairs: Pair[];
}

const specMatch = migration.match(/\$pro_spec\$([\s\S]*?)\$pro_spec\$/);
const specs: Spec[] = specMatch ? JSON.parse(specMatch[1]) : [];
const specByName = new Map(specs.map((spec) => [spec.name, spec]));

const GROUP_A_PLAN_LISTS = [
    'analysis_requests_plan_type_check',
    'analysis_requests_v2_plan_ids_check',
    'analysis_preflights_plan_ids_check',
    'analysis_preflights_admission_plan_check',
    'analysis_preflights_admission_required_plan_check',
    'analysis_lifecycle_plan_check',
    'analysis_order_audit_bundle_plan_check',
    'analysis_v2_cost_snapshot_plan_check',
    'analysis_v2_dag_scopes_plan_id_check',
    'analysis_v2_result_coverage_telemetry_plan_id_check',
    'analysis_v2_result_summaries_plan_id_check',
    'earlybird_orders_plan_check',
];
const GROUP_A_CARDS = ['analysis_preflights_admission_cards_check'];
const GROUP_B_POLICY = [
    'analysis_requests_relationship_coverage_policy_check',
    'analysis_v2_relationship_sides_policy_check',
    'analysis_v2_result_summaries_relationship_policy_check',
];
const GROUP_C_RELATIONSHIP = [
    'analysis_v2_relationship_sides_count_check',
    'analysis_v2_relationship_rows_ordinal_check',
    'analysis_v2_relationship_manifests_count_check',
    'analysis_v2_mutual_rows_ordinal_check',
    'analysis_v2_dag_stage_shape_check',
    'analysis_v2_result_summary_count_check',
    'analysis_v2_result_summary_coverage_check',
    'analysis_v2_result_coverage_telemetry_counts_check',
    'analysis_v2_private_results_sort_ordinal_check',
    'analysis_v2_ai_scoring_stage_checkpoints_item_count_check',
    'analysis_order_audit_candidate_score_check',
];
const GROUP_D_DETAILED = [
    'analysis_v2_relationship_manifests_limit_check',
    'analysis_v2_mutual_rows_ordinal_check',
    'analysis_v2_dag_stage_shape_check',
    'analysis_v2_candidate_score_manifests_item_count_check',
    'analysis_v2_female_results_sort_ordinal_check',
    'analysis_v2_paid_gender_applications_roster_size_check',
    'analysis_v2_partner_safety_manifests_item_count_check',
    'analysis_v2_preliminary_score_manifests_item_count_check',
    'analysis_v2_result_revision_female_rows_sort_ordinal_check',
    'analysis_v2_result_revisions_gender_total_check',
    'analysis_v2_reverse_like_manifests_item_count_check',
    'analysis_v2_score_audit_intents_checkpoint_item_count_check',
    'analysis_v2_score_audit_rows_actual_rank_check',
    'analysis_v2_score_audit_sources_captured_count_check',
    'paid_gender_review_floor_exceptions_minimum_determined_check',
];
const EXPECTED_NAMES = [
    ...new Set([
        ...GROUP_A_PLAN_LISTS,
        ...GROUP_A_CARDS,
        ...GROUP_B_POLICY,
        ...GROUP_C_RELATIONSHIP,
        ...GROUP_D_DETAILED,
    ]),
].sort();

const NOT_VALID = new Set([
    'analysis_requests_relationship_coverage_policy_check',
    'analysis_v2_relationship_sides_count_check',
    'analysis_v2_relationship_sides_policy_check',
    'analysis_v2_result_summaries_relationship_policy_check',
    'analysis_v2_result_summary_coverage_check',
]);

const LEFT_ALONE = [
    'earlybird_plan_inventory_plan_check',
    'earlybird_orders_check',
    'earlybird_waitlist_plan_check',
    'analysis_beta_pool_allocations_state_check',
    'analysis_v2_test_entitlement_consumption_selected_plan_id_check',
    'analysis_v2_gender_routing_candidates_mutual_ordinal_check',
];

// md5(pg_get_constraintdef(oid)) read from production before this migration.
const PINNED_MD5: Record<string, string> = {
    analysis_lifecycle_plan_check: '1a09797184b7fd0882a34c2192db3c76',
    analysis_order_audit_bundle_plan_check: '5310536513b8a84135c0cd2370a33234',
    analysis_order_audit_candidate_score_check: '2592f6f788ec64f250395fc07cc00c33',
    analysis_preflights_admission_cards_check: '8f819dbf890c8677fe38a09931d4320c',
    analysis_preflights_admission_plan_check: 'ae8f4435dccf67c579d23689e360ab26',
    analysis_preflights_admission_required_plan_check: 'f3088cf23e2b021facf9b2fdbd2bf2c2',
    analysis_preflights_plan_ids_check: 'f3ae76000b153387363a1e52d4d44f12',
    analysis_requests_plan_type_check: 'a94bb9fde8601a10231e54ecbfea2cdf',
    analysis_requests_relationship_coverage_policy_check: 'ee0c278a61b8069144b8eec01a5d34c3',
    analysis_requests_v2_plan_ids_check: 'dbe505218d99c6ffe2eea6b95487275e',
    analysis_v2_ai_scoring_stage_checkpoints_item_count_check: 'e5b90171ab3aa0e900f2572fda816862',
    analysis_v2_candidate_score_manifests_item_count_check: 'e2e5884b5657f8ed12e3696a16e9f264',
    analysis_v2_cost_snapshot_plan_check: 'db98453aec1d84bb05fa5c3d089b4d7f',
    analysis_v2_dag_scopes_plan_id_check: 'db98453aec1d84bb05fa5c3d089b4d7f',
    analysis_v2_dag_stage_shape_check: '63aab430b72cf8560d8cba731000230b',
    analysis_v2_female_results_sort_ordinal_check: '43d954538bb3e349ea220e4dfcbdbb7d',
    analysis_v2_mutual_rows_ordinal_check: '39c461ecfc09ad0e51541b1b168f607a',
    analysis_v2_paid_gender_applications_roster_size_check: '37723f97b8127aa90fd15e0c0b01310c',
    analysis_v2_partner_safety_manifests_item_count_check: 'e2e5884b5657f8ed12e3696a16e9f264',
    analysis_v2_preliminary_score_manifests_item_count_check: 'e2e5884b5657f8ed12e3696a16e9f264',
    analysis_v2_private_results_sort_ordinal_check: '6eab7b0d3bd0d36496637d342e955765',
    analysis_v2_relationship_manifests_count_check: '2c7b8fb497b08f8dd28da541e8e8aab4',
    analysis_v2_relationship_manifests_limit_check: '165c243402109548e38bdb0929d85797',
    analysis_v2_relationship_rows_ordinal_check: 'dce68d348c3f368bbb73f79bad9cfc1b',
    analysis_v2_relationship_sides_count_check: '62ef075acfabd73e653ce436e1e85a53',
    analysis_v2_relationship_sides_policy_check: 'ee0c278a61b8069144b8eec01a5d34c3',
    analysis_v2_result_coverage_telemetry_counts_check: 'd1edfcbfc51184a0c0156adf611f0d08',
    analysis_v2_result_coverage_telemetry_plan_id_check: '5310536513b8a84135c0cd2370a33234',
    analysis_v2_result_revision_female_rows_sort_ordinal_check: '43d954538bb3e349ea220e4dfcbdbb7d',
    analysis_v2_result_revisions_gender_total_check: '4409d1e9f7936da3d057d674b11baa1a',
    analysis_v2_result_summaries_plan_id_check: '5310536513b8a84135c0cd2370a33234',
    analysis_v2_result_summaries_relationship_policy_check: 'ee0c278a61b8069144b8eec01a5d34c3',
    analysis_v2_result_summary_count_check: '549a76a6ddbe298c9938ebc63336c413',
    analysis_v2_result_summary_coverage_check: 'e9dac470735ddaa55226e2b05ac7e924',
    analysis_v2_reverse_like_manifests_item_count_check: 'e2e5884b5657f8ed12e3696a16e9f264',
    analysis_v2_score_audit_intents_checkpoint_item_count_check: 'bb53941a146c1dc9714393dcbccd7ea7',
    analysis_v2_score_audit_rows_actual_rank_check: '7caf39343466b52c458e45d0e5ca0aad',
    analysis_v2_score_audit_sources_captured_count_check: 'bc1adb22056d428e07b70f061a102e7f',
    earlybird_orders_plan_check: 'db98453aec1d84bb05fa5c3d089b4d7f',
    paid_gender_review_floor_exceptions_minimum_determined_check: 'f65690306490b2df76bec7d3a352e71c',
};

function countOccurrences(text: string, needle: string): number {
    return text.split(needle).length - 1;
}

function applyPairs(definition: string, pairs: Pair[]): string {
    let next = definition;
    for (const pair of pairs) next = next.split(pair.old_text).join(pair.new_text);
    return next;
}

// Postgres prints "x BETWEEN a AND b" as "((x >= a) AND (x <= b))".
function printForm(definition: string): string {
    return definition.replace(
        /\((\w+) BETWEEN (\d+) AND (\d+)\)/g,
        '(($1 >= $2) AND ($1 <= $3))'
    );
}

const BETWEEN_FIRST_PAIR = [
    'analysis_v2_mutual_rows_ordinal_check',
    'analysis_v2_relationship_manifests_count_check',
    'analysis_v2_result_coverage_telemetry_counts_check',
    'analysis_v2_result_summary_count_check',
];

describe('Pro plan constraints migration (static)', () => {
    it('starts with BEGIN and ends with COMMIT under the agreed timeouts', () => {
        expect(migration.startsWith('BEGIN;')).toBe(true);
        expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
        expect(migration).toContain("SET LOCAL lock_timeout = '5s';");
        expect(migration).toContain("SET LOCAL statement_timeout = '120s';");
    });

    it('patches exactly the 40 agreed constraints', () => {
        expect(EXPECTED_NAMES).toHaveLength(40);
        expect(specs.map((spec) => spec.name).sort()).toEqual(EXPECTED_NAMES);
        expect(new Set(specs.map((spec) => spec.name)).size).toBe(specs.length);
    });

    it('leaves the left-alone constraints and the Pro inventory out of the file', () => {
        for (const name of LEFT_ALONE) expect(migration).not.toContain(name);
        expect(migration).not.toContain('earlybird_plan_inventory');
        expect(migration).not.toMatch(/INSERT\s+INTO/i);
    });

    it('pins the production md5 of every definition', () => {
        expect(Object.keys(PINNED_MD5).sort()).toEqual(EXPECTED_NAMES);
        for (const spec of specs) expect(spec.md5, spec.name).toBe(PINNED_MD5[spec.name]);
    });

    it('guards drift and reruns', () => {
        expect(migration).toContain("'PRO_PLAN_CONSTRAINT_DRIFT: %'");
        expect(migration).toContain("'PRO_PLAN_ALREADY_PATCHED'");
        expect(migration).toContain('md5(v_definition) IS DISTINCT FROM spec.md5');
        expect(migration).toContain('v_matches IS DISTINCT FROM pair.expected');
    });

    it('swaps each constraint in one ALTER statement and keeps validity as it was', () => {
        expect(migration).toContain(
            'ALTER TABLE public.%I DROP CONSTRAINT %I, ADD CONSTRAINT %I %s'
        );
        expect(migration).not.toMatch(/VALIDATE\s+CONSTRAINT/i);
        expect(migration).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION/i);
    });

    it('uses dollar-quote tags that nest inside a $dryrun$ wrapper', () => {
        const tags = new Set(migration.match(/\$[a-z_]*\$/g));
        expect(tags.has('$dryrun$')).toBe(false);
        expect([...tags].sort()).toEqual(['$pro_constraints$', '$pro_spec$']);
    });

    it('adds the Pro queue estimate column like the Plus column and sets it to 40', () => {
        expect(migration).toContain(
            'ADD COLUMN expected_pro_max_minutes integer CHECK (expected_pro_max_minutes > 0)'
        );
        expect(migration).toContain(
            'UPDATE public.paid_analysis_capacity_policy SET expected_pro_max_minutes = 40;'
        );
    });

    it('never writes a bare number as a replacement and keeps the Pro plan in every group A pair', () => {
        for (const spec of specs) {
            expect(spec.pairs.length, spec.name).toBeGreaterThan(0);
            for (const pair of spec.pairs) {
                expect(pair.old_text, spec.name).not.toMatch(/^\s*\d+\s*$/);
                expect(pair.old_text, spec.name).toMatch(/[a-z_]{4,}|ARRAY\[/);
                expect(pair.expected, spec.name).toBeGreaterThan(0);
                expect(pair.old_text).not.toBe(pair.new_text);
            }
        }
        for (const name of [...GROUP_A_PLAN_LISTS, ...GROUP_A_CARDS]) {
            const spec = specByName.get(name)!;
            // The plan list pair adds 'pro'; the rank CASE pair adds the plus rank before ELSE.
            const listPairs = spec.pairs.filter((pair) => pair.old_text.includes('ARRAY['));
            expect(listPairs.length, name).toBeGreaterThan(0);
            for (const pair of listPairs) {
                expect(pair.new_text, name).toMatch(/'pro'::(text|character varying)\]/);
            }
            for (const pair of spec.pairs.filter((candidate) => candidate.old_text.includes('ELSE'))) {
                expect(pair.new_text, name).toContain("WHEN 'plus'::text THEN 3");
                expect(pair.new_text, name).toContain('ELSE 4');
            }
        }
        for (const name of GROUP_B_POLICY) {
            const spec = specByName.get(name)!;
            expect(spec.pairs, name).toHaveLength(1);
            expect(spec.pairs[0].new_text, name).toContain("'allow_missing_10_or_5pct_v1'::text");
            expect(spec.pairs[0].new_text, name).toContain("'allow_missing_10_v1'::text");
        }
    });

    it('writes the leading pair of the four BETWEEN-shaped checks as BETWEEN so Postgres keeps its shape', () => {
        for (const spec of specs) {
            const usesBetween = spec.pairs.some((pair) => pair.new_text.includes(' BETWEEN '));
            expect(usesBetween, spec.name).toBe(BETWEEN_FIRST_PAIR.includes(spec.name));
        }
    });

    it('applies the rank CASE and cards subtraction with exact text', () => {
        const rank = specByName
            .get('analysis_preflights_plan_ids_check')!
            .pairs.find((pair) => pair.old_text.includes('ELSE 3'))!;
        expect(rank.new_text).toBe(
            "WHEN 'standard'::text THEN 2\n    WHEN 'plus'::text THEN 3\n    ELSE 4\nEND"
        );
        const cards = specByName.get('analysis_preflights_admission_cards_check')!;
        expect(cards.pairs).toHaveLength(1);
        expect(cards.pairs[0].old_text.startsWith('(admission_plan_cards_snapshot - ARRAY[')).toBe(true);
    });
});

const liveDirectory = fileURLToPath(
    new URL('../../../.superpowers/sdd/2026-12-15-pro-plan/live/constraints/', import.meta.url)
);
const hasLive = existsSync(liveDirectory);

describe.skipIf(!hasLive)('Pro plan constraints migration against the live definitions', () => {
    const live = (name: string): string => {
        const text = readFileSync(`${liveDirectory}${name}.sql`, 'utf8');
        return text.endsWith('\n') ? text.slice(0, -1) : text;
    };

    it('matches INDEX.tsv for every constraint', () => {
        const rows = readFileSync(`${liveDirectory}INDEX.tsv`, 'utf8').trim().split('\n');
        expect(rows).toHaveLength(40);
        for (const row of rows) {
            const [name, tbl, validated, md5] = row.split('\t');
            const spec = specByName.get(name)!;
            expect(spec, name).toBeDefined();
            expect(spec.tbl, name).toBe(tbl);
            expect(`md5=${spec.md5}`, name).toBe(md5);
            expect(validated === 'validated=False', name).toBe(NOT_VALID.has(name));
        }
    });

    it('each pair matches the live text exactly its expected number of times', async () => {
        const { createHash } = await import('node:crypto');
        for (const spec of specs) {
            const definition = live(spec.name);
            expect(createHash('md5').update(definition).digest('hex'), spec.name).toBe(spec.md5);
            for (const pair of spec.pairs) {
                expect(countOccurrences(definition, pair.old_text), `${spec.name}: ${pair.old_text}`)
                    .toBe(pair.expected);
            }
        }
    });

    it('gives the same result in any pair order and keeps NOT VALID as it was', () => {
        for (const spec of specs) {
            const definition = live(spec.name);
            const forward = applyPairs(definition, spec.pairs);
            const reversed = applyPairs(definition, [...spec.pairs].reverse());
            expect(reversed, spec.name).toBe(forward);
            expect(forward, spec.name).not.toBe(definition);
            expect(forward.endsWith(' NOT VALID'), spec.name).toBe(NOT_VALID.has(spec.name));
            expect(forward.startsWith('CHECK ('), spec.name).toBe(true);
        }
    });

    it('inverting the replacements gives the live text back byte for byte', () => {
        for (const spec of specs) {
            const definition = live(spec.name);
            let patched = applyPairs(definition, spec.pairs);
            for (const pair of [...spec.pairs].reverse()) {
                patched = patched.split(pair.new_text).join(pair.old_text);
            }
            expect(patched, spec.name).toBe(definition);
        }
    });

    it('moves every 1,200 side bound to 1,500 and every 900 detailed bound to 1,200', () => {
        for (const spec of specs) {
            const definition = live(spec.name);
            const patched = printForm(applyPairs(definition, spec.pairs));
            expect(countOccurrences(patched, '<= 900'), spec.name).toBe(0);
            expect(countOccurrences(patched, '<= 1500'), spec.name)
                .toBe(countOccurrences(definition, '<= 1200'));
            expect(countOccurrences(patched, '<= 1200'), spec.name)
                .toBe(countOccurrences(definition, '<= 900'));
        }
        const limit = applyPairs(
            live('analysis_v2_relationship_manifests_limit_check'),
            specByName.get('analysis_v2_relationship_manifests_limit_check')!.pairs
        );
        expect(limit).toBe('CHECK ((detailed_mutual_limit = ANY (ARRAY[300, 600, 900, 1200])))');
    });

    it('does not touch the order-specific branches or the other numeric bounds', () => {
        const sides = printForm(applyPairs(
            live('analysis_v2_relationship_sides_count_check'),
            specByName.get('analysis_v2_relationship_sides_count_check')!.pairs
        ));
        expect(sides).toContain('(declared_count <= 1500)');
        for (const fn of [
            'paid_basic_1719_shortfall_side(',
            'analysis_v2_basic_0251_coverage_exception(',
            'analysis_v2_basic_1850_coverage_exception(',
            'analysis_v2_standard_1053_union_side(',
            'analysis_v2_plus_1037_union_side(',
            'analysis_v2_basic_1843_shortfall_side(',
        ]) {
            expect(countOccurrences(sides, fn), fn).toBe(
                countOccurrences(live('analysis_v2_relationship_sides_count_check'), fn)
            );
        }
        expect(sides).toContain("(relationship_coverage_policy = 'allow_missing_10_v1'::text)");
        const summary = applyPairs(
            live('analysis_v2_result_summary_coverage_check'),
            specByName.get('analysis_v2_result_summary_coverage_check')!.pairs
        );
        expect(summary).toContain('(followers_declared <= 1500)');
        expect(summary).toContain('(following_declared <= 1500)');
        expect(summary).toContain('(following_declared = 357)');
        const shape = applyPairs(
            live('analysis_v2_dag_stage_shape_check'),
            specByName.get('analysis_v2_dag_stage_shape_check')!.pairs
        );
        expect(shape).toContain('(detected_mutual_count <= 1500)');
        expect(shape).toContain('(detailed_selected_public_count <= 1200)');
        expect(countOccurrences(shape, '(verified_female_count <= 1200)')).toBe(2);
        expect(shape).toContain('(interactor_count <= 690)');
        const mutual = printForm(applyPairs(
            live('analysis_v2_mutual_rows_ordinal_check'),
            specByName.get('analysis_v2_mutual_rows_ordinal_check')!.pairs
        ));
        expect(mutual).toBe(
            'CHECK ((((mutual_ordinal >= 1) AND (mutual_ordinal <= 1500)) AND ((following_ordinal >= 1) AND (following_ordinal <= 1500)) AND ((detailed_ordinal IS NULL) OR ((detailed_ordinal >= 1) AND (detailed_ordinal <= 1200)))))'
        );
    });

    it('keeps the cards check accepting basic/standard/plus with an optional pro', () => {
        const cards = applyPairs(
            live('analysis_preflights_admission_cards_check'),
            specByName.get('analysis_preflights_admission_cards_check')!.pairs
        );
        expect(cards).toContain("?& ARRAY['basic'::text, 'standard'::text, 'plus'::text])");
        expect(cards).toContain(
            "(admission_plan_cards_snapshot - ARRAY['basic'::text, 'standard'::text, 'plus'::text, 'pro'::text])"
        );
    });
});
