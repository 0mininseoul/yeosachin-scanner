import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import {
    ANALYSIS_PLAN_CATALOG,
    LEGACY_PLAN_IDS,
    PLAN_IDS,
    PLAN_PRICING_VERSION,
} from '@/lib/domain/analysis/plan-catalog';
import {
    buildReadyPreflightSnapshot,
    launchStatusSnapshot,
    planCardsSnapshot,
    planCatalogSnapshot,
    pricingSnapshot,
} from '@/lib/services/analysis/preflight';

// Task 9 (Pro plan DB functions) was built in three rounds that share this file and the
// migration. Round a: groups 1, 2, 3, 7 and 8. Round b: group 4. Round c: groups 5 and 6
// (worker, result and console), which completes the 44 functions.

const migration = readFileSync(
    new URL('../../../supabase/migrations/20261215091000_pro_plan_functions.sql', import.meta.url),
    'utf8'
);
// Pro is offered, so the default writers now emit four plans; these stay the three-plan snapshots
// that requests created before Pro hold.
const LEGACY_CATALOG = Object.fromEntries(
    LEGACY_PLAN_IDS.map((planId) => [planId, ANALYSIS_PLAN_CATALOG[planId]])
);
const LEGACY_CATALOG_SNAPSHOT = {
    plans: planCatalogSnapshot(LEGACY_CATALOG),
    pricingVersion: PLAN_PRICING_VERSION,
    prices: pricingSnapshot(LEGACY_CATALOG),
};

const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/pro-plan-snapshots.json', import.meta.url), 'utf8')
) as Record<'launch' | 'catalog' | 'cards' | 'pricing', Record<string, unknown>>;

interface Pair {
    old_text: string;
    new_text: string;
    expected: number;
}
interface Spec {
    name: string;
    sig: string;
    md5: string;
    pairs: Pair[];
}

const specMatch = migration.match(/\$pro_fn_spec\$([\s\S]*?)\$pro_fn_spec\$/);
const specs: Spec[] = specMatch ? JSON.parse(specMatch[1]) : [];
const specByName = new Map(specs.map((spec) => [spec.name, spec]));

// Live pins read from production before this migration: regprocedure signature and
// md5(pg_get_functiondef(oid)). Round c asserts the spec covers all 44.
const LIVE_PINS: Record<string, { signature: string; md5: string }> = {
    // group 1
    analysis_v2_valid_launch_snapshot: {
        signature: 'public.analysis_v2_valid_launch_snapshot(jsonb)',
        md5: '0635246337fe6c256079cb3a5e4cac19',
    },
    analysis_v2_valid_plan_catalog_snapshot: {
        signature: 'public.analysis_v2_valid_plan_catalog_snapshot(jsonb)',
        md5: 'd063f3d8d9aedeccdc26689c640fc22c',
    },
    analysis_v2_valid_plan_cards_snapshot: {
        signature: 'public.analysis_v2_valid_plan_cards_snapshot(jsonb)',
        md5: 'a8a5a3fa0d54ad2882299e63f70b29d2',
    },
    analysis_v2_valid_pricing_snapshot: {
        signature: 'public.analysis_v2_valid_pricing_snapshot(jsonb)',
        md5: '0d933dee2fa0c8e86f3df75a99c07864',
    },
    // group 2
    create_or_replay_analysis_v2_preflight: {
        signature: 'public.create_or_replay_analysis_v2_preflight(uuid,text,text,text,text,text,jsonb,jsonb,text,jsonb,jsonb)',
        md5: '58670a9ad2b354d3d099d2e5131a7bcb',
    },
    complete_analysis_v2_preflight: {
        signature: 'public.complete_analysis_v2_preflight(uuid,uuid,uuid,text,text,text,integer,integer,boolean,text,text,jsonb)',
        md5: 'eff3f2c379cfcc5119fdd5de640c0beb',
    },
    complete_anonymous_analysis_v2_preflight: {
        signature: 'public.complete_anonymous_analysis_v2_preflight(uuid,uuid,text,text,text,integer,integer,boolean,text,text,jsonb)',
        md5: 'babe5ce645eac1c0c431065cf3abd1a8',
    },
    // group 3
    create_earlybird_checkout: {
        signature: 'public.create_earlybird_checkout(uuid,uuid,text,text,integer,text,text,text,timestamp with time zone)',
        md5: '1025684389cf716dc49304ee0f4aef8a',
    },
    // group 4
    register_paid_analysis_capacity_v1: {
        signature: 'public.register_paid_analysis_capacity_v1()',
        md5: 'ed402974e09abaa0799068d80f814e74',
    },
    paid_analysis_capacity_available_v1: {
        signature: 'public.paid_analysis_capacity_available_v1(integer)',
        md5: '241c2de88c99c7b8bd9a186ccf7ff82c',
    },
    claim_paid_analysis_capacity_v1: {
        signature: 'public.claim_paid_analysis_capacity_v1(uuid)',
        md5: 'cf285f413362940d39266ddb4b5ff666',
    },
    admit_earlybird_fulfillment_core_20260730140000: {
        signature: 'public.admit_earlybird_fulfillment_core_20260730140000(uuid)',
        md5: 'a5e237d18363cf664ccafebcb61f9ba3',
    },
    rebind_expired_paid_earlybird_preflight: {
        signature: 'public.rebind_expired_paid_earlybird_preflight(uuid)',
        md5: '177cb6e14af9587c116252a357c54351',
    },
    analysis_v2_reserve_preflight_admission_after_settlement_intern: {
        signature: 'public.analysis_v2_reserve_preflight_admission_after_settlement_intern(uuid,uuid,text,text,uuid,uuid)',
        md5: 'dc2f273dc1e394edd3a84792a2901214',
    },
    complete_analysis_v2_preflight_admission_core_20260730140000: {
        signature: 'public.complete_analysis_v2_preflight_admission_core_20260730140000(uuid,integer,uuid,text,integer,integer,boolean)',
        md5: '504283adccbb235d04ccaa2031e35577',
    },
    handoff_ready_signed_paid_fulfillment_v1: {
        signature: 'public.handoff_ready_signed_paid_fulfillment_v1(uuid,integer,integer,uuid)',
        md5: 'a69256fd70e6643a54058f22c4c7a65c',
    },
    create_or_replay_earlybird_fulfillment_request: {
        signature: 'public.create_or_replay_earlybird_fulfillment_request(uuid,uuid,bigint)',
        md5: '74aabb5fbcb3c9025a9f29c152a8923a',
    },
    analysis_v2_parallel_paid_order: {
        signature: 'public.analysis_v2_parallel_paid_order(uuid,uuid,text,text,uuid,boolean)',
        md5: '0b885855db809a7b79b14cba032d687b',
    },
    recover_earlybird_schema_failed_fulfillment: {
        signature: 'public.recover_earlybird_schema_failed_fulfillment(uuid)',
        md5: 'a7faafb03df853dec1f3f56e9b992468',
    },
    // group 5
    initialize_analysis_v2_dag_scope: {
        signature: 'public.initialize_analysis_v2_dag_scope(uuid,text,text,uuid)',
        md5: '6204fbe150c1d78f1aa58c1fc6c44afb',
    },
    load_analysis_v2_collection_context_with_policy_v2: {
        signature: 'public.load_analysis_v2_collection_context_with_policy_v2(uuid,text,uuid,text)',
        md5: '2f5a017d9b55ca4b0a9b032fb854727e',
    },
    analysis_v2_valid_relationship_rows: {
        signature: 'public.analysis_v2_valid_relationship_rows(jsonb)',
        md5: '7a6da38d7e54ba66d2ac54b3f44bb56f',
    },
    checkpoint_analysis_v2_relationship_side: {
        signature: 'public.checkpoint_analysis_v2_relationship_side(uuid,text,uuid,text,text,integer,text,text,text,text,text,jsonb)',
        md5: '5584db6f5b476dbcd7e6a7e0a469719c',
    },
    freeze_analysis_v2_relationships: {
        signature: 'public.freeze_analysis_v2_relationships(uuid,text,uuid,text,integer)',
        md5: '232dfa40063971cc478906ead7e5925c',
    },
    checkpoint_analysis_v2_dag_manifest_legacy: {
        signature: 'public.checkpoint_analysis_v2_dag_manifest_legacy(uuid,text,text,uuid,text,jsonb)',
        md5: '7fd2ca312fd2e1d26914b7c6a05ab979',
    },
    lock_analysis_v2_profile_plan_job: {
        signature: 'public.lock_analysis_v2_profile_plan_job(uuid,text,uuid,text)',
        md5: '3a1d86d6f78ee5dfaebb491a82510a04',
    },
    checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1: {
        signature: 'public.checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1(uuid,text,uuid,text,text[],jsonb,text,text)',
        md5: '6e49972f9dbdd65daa5ec4e0dda4396e',
    },
    paid_standard_capacity_approved_v1: {
        signature: 'public.paid_standard_capacity_approved_v1(uuid,text,uuid)',
        md5: 'd5527f7980c99a440ff06217489129cd',
    },
    paid_standard_capacity_lineage_v1: {
        signature: 'public.paid_standard_capacity_lineage_v1(uuid)',
        md5: '5f35649defd5e5084d1436b989e52b07',
    },
    checkpoint_analysis_v2_ai_scoring_stage: {
        signature: 'public.checkpoint_analysis_v2_ai_scoring_stage(uuid,text,uuid,text,text,integer,integer,jsonb)',
        md5: 'ad3f9749aed6f1528119cf8e256357a4',
    },
    mark_analysis_v2_job_dispatched_v2: {
        signature: 'public.mark_analysis_v2_job_dispatched_v2(uuid,text,integer,uuid,text,text,smallint)',
        md5: '3ce5e70c6869841530e31ffe947063fc',
    },
    checkpoint_analysis_v2_candidate_scores: {
        signature: 'public.checkpoint_analysis_v2_candidate_scores(uuid,text,uuid,text,jsonb,text)',
        md5: '87de066e9b450cf84b316872bd65d9e6',
    },
    checkpoint_analysis_v2_partner_safety: {
        signature: 'public.checkpoint_analysis_v2_partner_safety(uuid,text,uuid,text,jsonb)',
        md5: '2df738a74df9e3b02c2251e636f560a6',
    },
    checkpoint_analysis_v2_preliminary_scores_v24: {
        signature: 'public.checkpoint_analysis_v2_preliminary_scores_v24(uuid,text,uuid,text,jsonb,text)',
        md5: 'fb8da74779918db944ac4ac67422411f',
    },
    checkpoint_analysis_v2_reverse_likes: {
        signature: 'public.checkpoint_analysis_v2_reverse_likes(uuid,text,uuid,text,jsonb)',
        md5: '63f3d773c698ccfc8ca1436210136e90',
    },
    capture_analysis_v2_score_audit_source: {
        signature: 'public.capture_analysis_v2_score_audit_source(uuid)',
        md5: 'd1124f62c2697b3949e2c1af380afd46',
    },
    analysis_v2_relative_overview_fallback: {
        signature: 'public.analysis_v2_relative_overview_fallback(integer)',
        md5: 'baeb4257b22496ae64b9f6e4816e8ef6',
    },
    // group 6
    analysis_v2_complete_result_and_purge_internal: {
        signature: 'public.analysis_v2_complete_result_and_purge_internal(uuid,text,uuid,text,text)',
        md5: 'a298942d28d8e71d0b872ce06eca4dee',
    },
    complete_published_capacity_order_v1: {
        signature: 'public.complete_published_capacity_order_v1(uuid)',
        md5: 'd6d1d724ce81fd6461b74ffa89b59695',
    },
    load_analysis_v2_result_page: {
        signature: 'public.load_analysis_v2_result_page(uuid,uuid,integer,text,integer,text,integer)',
        md5: '67bc658077a1081b273f2bb347813cb4',
    },
    save_admin_paid_gender_review_v1: {
        signature: 'public.save_admin_paid_gender_review_v1(uuid,integer,integer,uuid,jsonb)',
        md5: '239f5d56b7ec0e1992f8c511afe93097',
    },
    load_admin_console_overview: {
        signature: 'public.load_admin_console_overview(timestamp with time zone,timestamp with time zone)',
        md5: '82b44e4068a31d540f5fc8bc07065034',
    },
    // group 7
    analysis_v2_relationship_coverage_met: {
        signature: 'public.analysis_v2_relationship_coverage_met(text,integer,integer)',
        md5: '4e6b67f34d61eee36582af3af3c1bf8c',
    },
    // group 8
    analysis_v2_ordinary_paid_coregent_followers_allowed: {
        signature: 'public.analysis_v2_ordinary_paid_coregent_followers_allowed(uuid,text,uuid,text,numeric)',
        md5: '3106f8542f7c5d9d44378da7f1eb22de',
    },
};

const GROUPS: Record<number, string[]> = {
    1: [
        'analysis_v2_valid_launch_snapshot',
        'analysis_v2_valid_plan_catalog_snapshot',
        'analysis_v2_valid_plan_cards_snapshot',
        'analysis_v2_valid_pricing_snapshot',
    ],
    2: [
        'create_or_replay_analysis_v2_preflight',
        'complete_analysis_v2_preflight',
        'complete_anonymous_analysis_v2_preflight',
    ],
    3: [
        'create_earlybird_checkout',
    ],
    4: [
        'register_paid_analysis_capacity_v1',
        'paid_analysis_capacity_available_v1',
        'claim_paid_analysis_capacity_v1',
        'admit_earlybird_fulfillment_core_20260730140000',
        'rebind_expired_paid_earlybird_preflight',
        'analysis_v2_reserve_preflight_admission_after_settlement_intern',
        'complete_analysis_v2_preflight_admission_core_20260730140000',
        'handoff_ready_signed_paid_fulfillment_v1',
        'create_or_replay_earlybird_fulfillment_request',
        'analysis_v2_parallel_paid_order',
        'recover_earlybird_schema_failed_fulfillment',
    ],
    5: [
        'initialize_analysis_v2_dag_scope',
        'load_analysis_v2_collection_context_with_policy_v2',
        'analysis_v2_valid_relationship_rows',
        'checkpoint_analysis_v2_relationship_side',
        'freeze_analysis_v2_relationships',
        'checkpoint_analysis_v2_dag_manifest_legacy',
        'lock_analysis_v2_profile_plan_job',
        'checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1',
        'paid_standard_capacity_approved_v1',
        'paid_standard_capacity_lineage_v1',
        'checkpoint_analysis_v2_ai_scoring_stage',
        'mark_analysis_v2_job_dispatched_v2',
        'checkpoint_analysis_v2_candidate_scores',
        'checkpoint_analysis_v2_partner_safety',
        'checkpoint_analysis_v2_preliminary_scores_v24',
        'checkpoint_analysis_v2_reverse_likes',
        'capture_analysis_v2_score_audit_source',
        'analysis_v2_relative_overview_fallback',
    ],
    6: [
        'analysis_v2_complete_result_and_purge_internal',
        'complete_published_capacity_order_v1',
        'load_analysis_v2_result_page',
        'save_admin_paid_gender_review_v1',
        'load_admin_console_overview',
    ],
    7: [
        'analysis_v2_relationship_coverage_met',
    ],
    8: [
        'analysis_v2_ordinary_paid_coregent_followers_allowed',
    ],
};

const ALL_PRO_FUNCTIONS = Object.values(LIVE_PINS).map((pin) => pin.signature);
const ALL_PRO_NAMES = Object.keys(LIVE_PINS);

// The spec rows come in the order the rounds appended them: round a (groups 1, 2, 3, 7, 8),
// round b (group 4), round c (groups 5 and 6). Together they are all 44 functions.
const ALL_PATCHED_IN_ORDER = [
    ...GROUPS[1],
    ...GROUPS[2],
    ...GROUPS[3],
    ...GROUPS[7],
    ...GROUPS[8],
    ...GROUPS[4],
    ...GROUPS[5],
    ...GROUPS[6],
];

const LEFT_ALONE = [
    'reserve_analysis_v2_provider_run',
    'auto_admit_eligible_earlybird_fulfillments',
    'finalize_paid_analysis_with_result_email_v1',
    'join_earlybird_waitlist',
    'analysis_v2_agreed_provider_list_side',
    'analysis_beta_plan_operation_budget_map',
];

const VALIDATORS = [
    { name: 'analysis_v2_valid_launch_snapshot', key: 'launch', cap: 2048 },
    { name: 'analysis_v2_valid_plan_catalog_snapshot', key: 'catalog', cap: 4096 },
    { name: 'analysis_v2_valid_plan_cards_snapshot', key: 'cards', cap: 8192 },
    { name: 'analysis_v2_valid_pricing_snapshot', key: 'pricing', cap: 8192 },
] as const;

function countOccurrences(text: string, needle: string): number {
    return text.split(needle).length - 1;
}

function applyPairs(definition: string, pairs: Pair[], label: string): string {
    let next = definition;
    for (const pair of pairs) {
        expect(countOccurrences(next, pair.old_text), `${label}: ${pair.old_text}`).toBe(pair.expected);
        next = next.split(pair.old_text).join(pair.new_text);
    }
    return next;
}

function invertPairs(definition: string, pairs: Pair[], label: string): string {
    let next = definition;
    for (const pair of [...pairs].reverse()) {
        expect(countOccurrences(next, pair.new_text), `${label}: ${pair.new_text}`).toBe(pair.expected);
        next = next.split(pair.new_text).join(pair.old_text);
    }
    return next;
}

const md5Of = (text: string): string => createHash('md5').update(text).digest('hex');

describe('Pro plan functions migration (static)', () => {
    it('starts with BEGIN and ends with COMMIT under the agreed timeouts, with one DO block', () => {
        expect(migration.startsWith('BEGIN;')).toBe(true);
        expect(migration.trimEnd().endsWith('COMMIT;')).toBe(true);
        expect(migration).toContain("SET LOCAL lock_timeout = '5s';");
        expect(migration).toContain("SET LOCAL statement_timeout = '120s';");
        const outside = migration
            .replace(/DO \$pro_functions\$[\s\S]*\$pro_functions\$;/, '')
            .split('\n')
            .filter((line) => line.trim() !== '' && !line.trim().startsWith('--'));
        expect(outside).toEqual([
            'BEGIN;',
            "SET LOCAL lock_timeout = '5s';",
            "SET LOCAL statement_timeout = '120s';",
            'COMMIT;',
        ]);
        expect(countOccurrences(migration, 'DO $pro_functions$')).toBe(1);
    });

    it('uses dollar-quote tags that nest inside the rehearsal wrapper', () => {
        const tags = new Set(migration.match(/\$[a-z_]*\$/g));
        for (const forbidden of ['$dryrun$', '$mig$', '$function$']) {
            expect(tags.has(forbidden), forbidden).toBe(false);
        }
        expect([...tags].sort()).toEqual(['$pro_fn_spec$', '$pro_functions$']);
    });

    it('lists all 44 functions once, grouped as the task brief groups them', () => {
        expect(ALL_PRO_FUNCTIONS).toHaveLength(44);
        expect(new Set(ALL_PRO_FUNCTIONS).size).toBe(44);
        expect(Object.values(GROUPS).flat().sort()).toEqual([...ALL_PRO_NAMES].sort());
        expect(GROUPS[1]).toHaveLength(4);
        expect(GROUPS[2]).toHaveLength(3);
        expect(GROUPS[4]).toHaveLength(11);
        expect(GROUPS[5]).toHaveLength(18);
        expect(GROUPS[6]).toHaveLength(5);
        expect(ALL_PRO_NAMES).not.toContain('reserve_analysis_v2_provider_run');
    });

    it('patches exactly the 44 functions, each once', () => {
        expect(ALL_PATCHED_IN_ORDER).toHaveLength(44);
        expect([...ALL_PATCHED_IN_ORDER].sort()).toEqual([...ALL_PRO_NAMES].sort());
        expect(specs).toHaveLength(44);
        expect(specs.map((spec) => spec.name)).toEqual(ALL_PATCHED_IN_ORDER);
        expect([...specs.map((spec) => spec.name)].sort()).toEqual([...ALL_PRO_NAMES].sort());
        expect(new Set(specs.map((spec) => spec.name)).size).toBe(specs.length);
        for (const spec of specs) expect(spec.sig, spec.name).toBe(LIVE_PINS[spec.name].signature);
    });

    it('pins the production md5 of every patched definition', () => {
        for (const spec of specs) expect(spec.md5, spec.name).toBe(LIVE_PINS[spec.name].md5);
    });

    it('guards drift and reruns before touching any function', () => {
        expect(migration).toContain("'PRO_PLAN_FUNCTION_DRIFT: %'");
        expect(migration).toContain("'PRO_PLAN_ALREADY_PATCHED'");
        expect(migration).toContain('md5(v_definition) IS DISTINCT FROM spec.md5');
        expect(migration).toContain('v_matches IS DISTINCT FROM pair.expected');
        expect(migration).toContain('IF v_new_definition = v_definition THEN');
        expect(migration).toContain(
            "'public.analysis_v2_relationship_coverage_met(text,integer,integer)'::regprocedure"
        );
        expect(migration).toContain("position('allow_missing_10_or_5pct_v1' IN");
        expect(migration.indexOf("'PRO_PLAN_ALREADY_PATCHED'")).toBeLessThan(
            migration.indexOf('FOR spec IN')
        );
        // The count is measured on the text as it stands when the pair is applied.
        expect(migration).toContain('replace(v_new_definition, pair.old_text');
    });

    it('executes only the patched definition and nothing from the left-alone list', () => {
        const executes = migration.match(/\bEXECUTE\b[^;]*;/g) ?? [];
        expect(executes).toEqual(['EXECUTE v_new_definition;']);
        for (const name of LEFT_ALONE) expect(migration).not.toContain(name);
        expect(migration).not.toMatch(/INSERT\s+INTO|ALTER\s+TABLE|\bGRANT\b|\bREVOKE\b/i);
    });

    it('never writes a bare number or a bare plan literal as a replacement', () => {
        for (const spec of specs) {
            expect(spec.pairs.length, spec.name).toBeGreaterThan(0);
            for (const pair of spec.pairs) {
                expect(pair.old_text, spec.name).not.toMatch(/^\s*[\d.]+\s*$/);
                expect(pair.old_text, spec.name).not.toMatch(/^\s*'plus'\s*$/);
                expect(pair.old_text.length, spec.name).toBeGreaterThan(14);
                expect(pair.expected, spec.name).toBeGreaterThan(0);
                expect(pair.old_text, spec.name).not.toBe(pair.new_text);
            }
        }
    });

    it('writes the exact Pro texts of the brief', () => {
        const pairsOf = (name: string): Pair[] => specByName.get(name)!.pairs;
        const checkout = pairsOf('create_earlybird_checkout');
        expect(checkout.map((pair) => pair.new_text).join('\n')).toContain(
            "WHEN 'plus' THEN 10900\n            WHEN 'pro' THEN 14900 END)"
        );
        expect(checkout.map((pair) => pair.new_text).join('\n')).toContain(
            'p_expected_amount_krw IS DISTINCT FROM CASE p_plan_id'
        );
        expect(checkout.map((pair) => pair.new_text).join('\n')).toContain(
            "IF p_plan_id = 'pro' AND greatest(v_preflight.target_followers_count,\n" +
                '        v_preflight.target_following_count) NOT BETWEEN 1201 AND 1500 THEN\n' +
                "        RAISE EXCEPTION 'PLAN_SELECTION_UNAVAILABLE';"
        );
        expect(pairsOf('analysis_v2_relationship_coverage_met')[0].new_text).toContain(
            "WHEN p_policy = 'allow_missing_10_or_5pct_v1' THEN p_collected >= p_declared - " +
                'greatest(least(p_declared / 10, 10), p_declared / 20)'
        );
        expect(pairsOf('analysis_v2_ordinary_paid_coregent_followers_allowed')).toEqual([
            { old_text: 'p_usd > 0 AND p_usd <= 1.60', new_text: 'p_usd > 0 AND p_usd <= 2.0', expected: 1 },
        ]);
        for (const name of ['complete_analysis_v2_preflight', 'complete_anonymous_analysis_v2_preflight']) {
            const rank = pairsOf(name).find((pair) => pair.old_text.includes('ELSE 3'))!;
            expect(rank.new_text, name).toBe("WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4 END");
            expect(rank.expected, name).toBe(2);
        }
    });
});

describe('Pro plan snapshot fixture', () => {
    const catalog = ANALYSIS_PLAN_CATALOG;
    const readySnapshot = (followers: number, following: number, full: boolean) => {
        const result = buildReadyPreflightSnapshot(
            { username: 'target.user', followersCount: followers, followingCount: following, isPrivate: false },
            'production',
            full
                ? {
                      plans: planCatalogSnapshot(catalog),
                      pricingVersion: PLAN_PRICING_VERSION,
                      prices: pricingSnapshot(catalog),
                  }
                : undefined
        );
        if (typeof result === 'string') throw new Error(result);
        return result;
    };

    it('equals what the PR 1 writers produce for a 1,300/800 account with all four plans', () => {
        const snapshot = readySnapshot(1_300, 800, true);
        const regenerated = {
            launch: launchStatusSnapshot(catalog),
            catalog: planCatalogSnapshot(catalog),
            cards: planCardsSnapshot(snapshot),
            pricing: pricingSnapshot(catalog),
        };
        expect(regenerated).toEqual(fixture);
        expect(JSON.stringify(regenerated)).toBe(JSON.stringify(fixture));
        for (const record of Object.values(fixture)) {
            expect(Object.keys(record)).toEqual([...PLAN_IDS]);
        }
    });

    it('is a Pro-required card set, and the default writers emit four plans while Pro is offered', () => {
        const cards = fixture.cards as Record<string, { selectionState: string }>;
        expect(Object.entries(cards).filter(([, card]) => card.selectionState === 'required'))
            .toEqual([['pro', expect.anything()]]);
        expect(Object.keys(launchStatusSnapshot())).toEqual([...PLAN_IDS]);
        expect(Object.keys(planCatalogSnapshot())).toEqual([...PLAN_IDS]);
        expect(Object.keys(pricingSnapshot())).toEqual([...PLAN_IDS]);
        expect(Object.keys(planCardsSnapshot(readySnapshot(300, 300, false)))).toEqual([...PLAN_IDS]);
        expect(Object.keys(launchStatusSnapshot(LEGACY_CATALOG))).toEqual([...LEGACY_PLAN_IDS]);
    });
});

const liveDirectory = fileURLToPath(
    new URL('../../../.superpowers/sdd/2026-12-15-pro-plan/live/functions/', import.meta.url)
);
const hasLive = existsSync(`${liveDirectory}INDEX.tsv`);

// pg_get_functiondef text ends with a newline of its own. Most live files hold exactly that text;
// a few were saved with one more trailing newline. The definition is whichever form hashes to the pin.
function liveDefinition(name: string): string {
    const text = readFileSync(`${liveDirectory}${name}.sql`, 'utf8');
    for (const candidate of [text, text.slice(0, -1)]) {
        if (md5Of(candidate) === LIVE_PINS[name].md5) return candidate;
    }
    throw new Error(`${name}: live file does not hash to its pin`);
}

describe.skipIf(!hasLive)('Pro plan functions migration against the live definitions', () => {
    const live = (name: string): string => liveDefinition(name);
    const patched = (name: string): string =>
        applyPairs(live(name), specByName.get(name)!.pairs, name);

    it('matches INDEX.tsv for all 44 functions', () => {
        const rows = readFileSync(`${liveDirectory}INDEX.tsv`, 'utf8').trim().split('\n');
        const indexed = new Map(rows.map((row) => {
            const [name, signature, md5] = row.split('\t');
            return [name, { signature: `public.${signature}`, md5: md5.replace('md5=', '') }] as const;
        }));
        for (const name of ALL_PRO_NAMES) expect(indexed.get(name), name).toEqual(LIVE_PINS[name]);
        expect([...indexed.keys()].filter((name) => !ALL_PRO_NAMES.includes(name)))
            .toEqual(['reserve_analysis_v2_provider_run']);
    });

    it('each live definition hashes to its pin and no dollar-quote tag of the file occurs in it', () => {
        for (const name of ALL_PRO_NAMES) {
            const text = live(name);
            expect(md5Of(text), name).toBe(LIVE_PINS[name].md5);
            expect(text, name).not.toMatch(/\$pro_fn_spec\$|\$pro_functions\$|\$dryrun\$|\$mig\$/);
        }
    });

    it('each pair matches its live definition exactly the expected number of times, in order', () => {
        for (const spec of specs) {
            const result = patched(spec.name);
            expect(result, spec.name).not.toBe(live(spec.name));
            expect(result.split('\n')[0], spec.name).toBe(live(spec.name).split('\n')[0]);
            expect(result.startsWith('CREATE OR REPLACE FUNCTION public.'), spec.name).toBe(true);
        }
    });

    it('patch shape: inverting the replacements gives the live text back byte for byte', () => {
        for (const spec of specs) {
            const inverse = invertPairs(patched(spec.name), spec.pairs, spec.name);
            expect(inverse, spec.name).toBe(live(spec.name));
            expect(md5Of(inverse), spec.name).toBe(spec.md5);
        }
    });

    it('rewrites the four validators to accept the legacy three plans or all four', () => {
        for (const { name } of VALIDATORS) {
            const text = patched(name);
            expect(text, name).toContain("OR NOT (p_snapshot ?& ARRAY['basic', 'standard', 'plus'])");
            expect(text, name).toContain(
                "p_snapshot - ARRAY['basic', 'standard', 'plus', 'pro'] <> '{}'::JSONB"
            );
            expect(text, name).toContain(
                "FOREACH plan_id IN ARRAY CASE WHEN p_snapshot ? 'pro' THEN " +
                    "ARRAY['basic', 'standard', 'plus', 'pro'] ELSE ARRAY['basic', 'standard', 'plus'] END LOOP"
            );
            expect(text, name).not.toContain("IN ARRAY ARRAY['basic', 'standard', 'plus']");
            expect(text, name).toContain('LANGUAGE plpgsql\n IMMUTABLE\n SET search_path TO \'\'');
        }
    });

    it('rewrites the preflight writers: allowlists, ranks and loops cover Pro', () => {
        for (const name of GROUPS[2]) {
            const text = patched(name);
            expect(text, name).not.toContain("IN ARRAY ARRAY['basic', 'standard', 'plus']");
            expect(text, name).not.toMatch(/NOT IN \('basic', 'standard', 'plus'\)/);
            expect(text, name).toContain('THEN ARRAY[\'basic\', \'standard\', \'plus\', \'pro\']');
        }
        for (const name of ['complete_analysis_v2_preflight', 'complete_anonymous_analysis_v2_preflight']) {
            const text = patched(name);
            expect(countOccurrences(text, "WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4 END"), name).toBe(2);
            expect(text, name).not.toContain('ELSE 3');
            expect(countOccurrences(text, "NOT IN ('basic', 'standard', 'plus', 'pro')"), name).toBe(2);
            expect(countOccurrences(text, "p_plan_cards_snapshot ? 'pro' OR v_preflight.plan_catalog_snapshot ? 'pro'"), name)
                .toBe(2);
        }
        expect(patched('create_or_replay_analysis_v2_preflight')).toContain(
            "WHEN p_launch_status_snapshot ? 'pro' OR p_plan_catalog_snapshot ? 'pro' THEN"
        );
    });

    it('rewrites checkout: Pro needs v6 at 14,900 and a 1,201-1,500 account', () => {
        const text = patched('create_earlybird_checkout');
        expect(text).toContain("p_plan_id NOT IN ('basic', 'standard', 'plus', 'pro')");
        expect(text).toContain("(p_plan_id IN ('plus', 'pro') AND p_pricing_version <> 'earlybird-2026-11-v6')");
        expect(text).toContain("WHEN 'plus' THEN 10900\n            WHEN 'pro' THEN 14900 END)");
        expect(text).toContain('p_expected_amount_krw IS DISTINCT FROM CASE p_plan_id');
        expect(text).not.toContain('p_expected_amount_krw <> CASE p_plan_id');
        expect(countOccurrences(text, "WHEN 'plus' THEN 3 WHEN 'pro' THEN 4 ELSE 99 END")).toBe(2);
        expect(text).not.toContain("WHEN 'plus' THEN 3 ELSE 99");
        expect(text).toContain('NOT BETWEEN 801 AND 1200 THEN');
        expect(text).toContain('NOT BETWEEN 1201 AND 1500 THEN');
        expect(countOccurrences(text, "RAISE EXCEPTION 'PLAN_SELECTION_UNAVAILABLE'")).toBe(3);
        expect(text).not.toContain('14900 END) OR');
    });

    it('rewrites the coverage policy and the Coregent gate', () => {
        const coverage = patched('analysis_v2_relationship_coverage_met');
        expect(coverage).toContain('greatest(least(p_declared / 10, 10), p_declared / 20)');
        expect(coverage).toContain(
            "WHEN p_policy = 'allow_missing_10_v1' THEN p_collected >= p_declared - least(p_declared / 10, 10)"
        );
        const gate = patched('analysis_v2_ordinary_paid_coregent_followers_allowed');
        expect(gate).toContain('p_usd <= 2.0');
        expect(gate).not.toContain('1.60');
    });
});

describe.skipIf(!hasLive)('Pro plan validators and coverage policy in PGlite', () => {
    const live = (name: string): string => liveDefinition(name);
    const patched = (name: string): string =>
        applyPairs(live(name), specByName.get(name)!.pairs, name);
    const FUNCTIONS = [...VALIDATORS.map((entry) => entry.name), 'analysis_v2_relationship_coverage_met'];

    async function database(useLive: boolean): Promise<PGlite> {
        const db = new PGlite();
        for (const name of FUNCTIONS) await db.exec(useLive ? live(name) : patched(name));
        return db;
    }

    async function valid(db: PGlite, name: string, snapshot: unknown): Promise<boolean> {
        const result = await db.query<{ ok: boolean }>(`SELECT public.${name}($1::jsonb) AS ok`, [
            JSON.stringify(snapshot),
        ]);
        return result.rows[0].ok;
    }

    const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    const legacy = () => {
        const result = buildReadyPreflightSnapshot(
            { username: 'target.user', followersCount: 300, followingCount: 300, isPrivate: false },
            'production',
            LEGACY_CATALOG_SNAPSHOT
        );
        if (typeof result === 'string') throw new Error(result);
        return {
            launch: launchStatusSnapshot(LEGACY_CATALOG),
            catalog: planCatalogSnapshot(LEGACY_CATALOG),
            cards: planCardsSnapshot(result),
            pricing: pricingSnapshot(LEGACY_CATALOG),
        } as Record<'launch' | 'catalog' | 'cards' | 'pricing', Record<string, unknown>>;
    };

    it('accepts the four-plan fixture and the legacy three-plan snapshots', async () => {
        const db = await database(false);
        const old = legacy();
        for (const { name, key, cap } of VALIDATORS) {
            expect(await valid(db, name, fixture[key]), `${name} fixture`).toBe(true);
            expect(await valid(db, name, old[key]), `${name} legacy`).toBe(true);
            const size = await db.query<{ n: number }>(
                'SELECT octet_length($1::jsonb::text) AS n',
                [JSON.stringify(fixture[key])]
            );
            expect(size.rows[0].n, `${name} stays under its ${cap} cap`).toBeLessThan(cap);
        }
        await db.close();
    });

    it('still rejects the four-plan fixture on the unpatched definitions (the test discriminates)', async () => {
        const db = await database(true);
        const old = legacy();
        for (const { name, key } of VALIDATORS) {
            expect(await valid(db, name, fixture[key]), `${name} fixture`).toBe(false);
            expect(await valid(db, name, old[key]), `${name} legacy`).toBe(true);
        }
        await db.close();
    });

    it('rejects a snapshot without plus, with another plan missing, or with a fifth key', async () => {
        const db = await database(false);
        for (const { name, key } of VALIDATORS) {
            for (const missing of ['plus', 'basic', 'standard']) {
                const broken = clone(fixture[key]);
                delete broken[missing];
                expect(await valid(db, name, broken), `${name} without ${missing}`).toBe(false);
            }
            const fifth = clone(fixture[key]);
            fifth.max = clone(fifth.pro);
            expect(await valid(db, name, fifth), `${name} fifth key`).toBe(false);
            const onlyPro = clone(fixture[key]);
            for (const legacyKey of ['basic', 'standard', 'plus']) delete onlyPro[legacyKey];
            expect(await valid(db, name, onlyPro), `${name} pro only`).toBe(false);
        }
        await db.close();
    });

    it('keeps the catalog strictly increasing with Pro last and the cards at one required card', async () => {
        const db = await database(false);
        type Entries = Record<string, Record<string, unknown>>;
        const edited = (
            key: 'launch' | 'catalog' | 'cards' | 'pricing',
            change: (entries: Entries) => void
        ): Entries => {
            const copy = clone(fixture[key]) as Entries;
            change(copy);
            return copy;
        };
        const capacity = (entries: Entries, plan: string) =>
            entries[plan].relationshipCapacity as Record<string, unknown>;
        const catalogName = 'analysis_v2_valid_plan_catalog_snapshot';
        const cardsName = 'analysis_v2_valid_plan_cards_snapshot';

        expect(await valid(db, catalogName, edited('catalog', (e) => { capacity(e, 'pro').followers = 1_200; })))
            .toBe(false);
        expect(await valid(db, catalogName, edited('catalog', (e) => { capacity(e, 'pro').following = 1_200; })))
            .toBe(false);
        expect(await valid(db, catalogName, edited('catalog', (e) => { e.pro.detailedMutualLimit = 900; })))
            .toBe(false);
        expect(await valid(db, catalogName, edited('catalog', (e) => {
            [e.plus, e.pro] = [e.pro, e.plus];
        }))).toBe(false);

        expect(await valid(db, cardsName, edited('cards', (e) => {
            e.plus.selectionState = 'required';
            e.plus.unavailableReason = null;
        }))).toBe(false);
        expect(await valid(db, cardsName, edited('cards', (e) => {
            e.pro.selectionState = 'available_upgrade';
        }))).toBe(false);
        expect(await valid(db, 'analysis_v2_valid_pricing_snapshot', edited('pricing', (e) => {
            e.pro.amountKrw = 'free';
        }))).toBe(false);
        expect(await valid(db, 'analysis_v2_valid_launch_snapshot', {
            ...(fixture.launch as Record<string, unknown>),
            pro: 'beta',
        })).toBe(false);
        await db.close();
    });

    it('applies the 10-or-5-percent coverage rule and leaves the other policies as they were', async () => {
        const probes: Array<[string | null, number, number, boolean]> = [
            ['allow_missing_10_or_5pct_v1', 1_500, 1_425, true],
            ['allow_missing_10_or_5pct_v1', 1_500, 1_424, false],
            ['allow_missing_10_or_5pct_v1', 250, 238, true],
            ['allow_missing_10_or_5pct_v1', 250, 237, false],
            ['allow_missing_10_or_5pct_v1', 150, 140, true],
            ['allow_missing_10_or_5pct_v1', 150, 139, false],
            ['allow_missing_10_or_5pct_v1', 0, 0, true],
            ['allow_missing_10_v1', 1_200, 1_190, true],
            ['allow_missing_10_v1', 1_200, 1_189, false],
            [null, 1_000, 990, true],
            [null, 1_000, 989, false],
            ['unknown_policy_v9', 100, 100, false],
        ];
        for (const useLive of [false, true]) {
            const db = await database(useLive);
            for (const [policy, declared, collected, expected] of probes) {
                const supported = useLive ? policy !== 'allow_missing_10_or_5pct_v1' : true;
                if (!supported) continue;
                const result = await db.query<{ ok: boolean }>(
                    'SELECT public.analysis_v2_relationship_coverage_met($1, $2, $3) AS ok',
                    [policy, declared, collected]
                );
                expect(result.rows[0].ok, `${useLive ? 'live' : 'patched'} ${policy} ${declared}/${collected}`)
                    .toBe(expected);
            }
            if (useLive) {
                const unknown = await db.query<{ ok: boolean }>(
                    "SELECT public.analysis_v2_relationship_coverage_met('allow_missing_10_or_5pct_v1', 1500, 1500) AS ok"
                );
                expect(unknown.rows[0].ok).toBe(false);
            }
            await db.close();
        }
    });
});

describe.skipIf(!hasLive)('Pro plan functions migration executed in PGlite', () => {
    const doStatement = migration.match(/DO \$pro_functions\$[\s\S]*\$pro_functions\$;/)![0];

    // Bodies of the live functions reference tables that do not exist here; the SQL-language
    // function would otherwise be rejected at creation.
    async function liveDatabase(): Promise<PGlite> {
        const db = new PGlite();
        await db.exec('SET check_function_bodies = off');
        for (const spec of specs) await db.exec(liveDefinition(spec.name));
        return db;
    }

    async function definitionOf(db: PGlite, signature: string): Promise<string> {
        const result = await db.query<{ definition: string }>(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [signature]
        );
        return result.rows[0].definition;
    }

    it('rewrites every patched function to the text the contract applies, once', async () => {
        const db = await liveDatabase();
        for (const spec of specs) {
            expect(md5Of(await definitionOf(db, spec.sig)), `${spec.name} before`).toBe(spec.md5);
        }
        await db.exec(migration);
        for (const spec of specs) {
            const expected = applyPairs(liveDefinition(spec.name), spec.pairs, spec.name);
            expect(await definitionOf(db, spec.sig), `${spec.name} after`).toBe(expected);
        }
        await expect(db.exec(migration)).rejects.toThrow('PRO_PLAN_ALREADY_PATCHED');
        await db.close();
    });

    it('raises PRO_PLAN_FUNCTION_DRIFT for a function that changed after the pin', async () => {
        // The failed run aborts the migration's own transaction block; roll it back each time.
        const db = await liveDatabase();
        for (const spec of specs) {
            await db.exec(liveDefinition(spec.name).replace('$function$\n', '$function$\n-- drift\n'));
            expect(md5Of(await definitionOf(db, spec.sig)), spec.name).not.toBe(spec.md5);
            await expect(db.exec(migration), spec.name).rejects.toThrow(
                `PRO_PLAN_FUNCTION_DRIFT: ${spec.name}`
            );
            await db.exec('ROLLBACK');
            await db.exec(liveDefinition(spec.name));
        }
        await db.close();
    });

    it('raises on a function that is missing', async () => {
        const db = await liveDatabase();
        await db.exec('DROP FUNCTION public.analysis_v2_valid_pricing_snapshot(jsonb)');
        await expect(db.exec(migration)).rejects.toThrow(
            'PRO_PLAN_FUNCTION_DRIFT: analysis_v2_valid_pricing_snapshot'
        );
        await db.close();
    });

    it('runs unchanged inside the $mig$ / $dryrun$ rehearsal wrapper', async () => {
        const db = await liveDatabase();
        const wrapped =
            'DO $dryrun$ BEGIN EXECUTE $mig$' + doStatement + "$mig$; RAISE EXCEPTION 'PRO_PLAN_REHEARSAL_OK'; END $dryrun$;";
        await expect(db.exec(wrapped)).rejects.toThrow('PRO_PLAN_REHEARSAL_OK');
        for (const spec of specs) {
            expect(md5Of(await definitionOf(db, spec.sig)), `${spec.name} rolled back`).toBe(spec.md5);
        }
        await db.close();
    });
});

describe.skipIf(!hasLive)('Pro required plan must exist in the snapshots (preflight completion guard)', () => {
    const patched = (name: string): string =>
        applyPairs(liveDefinition(name), specByName.get(name)!.pairs, name);
    const COMPLETERS = [
        { name: 'complete_analysis_v2_preflight', code: 'ANALYSIS_V2_PLAN_NOT_ALLOWED', anonymous: false },
        {
            name: 'complete_anonymous_analysis_v2_preflight',
            code: 'ANONYMOUS_PREFLIGHT_PLAN_NOT_ALLOWED',
            anonymous: true,
        },
    ] as const;
    const USER = '00000000-0000-4000-8000-000000000001';
    const PREFLIGHT = '00000000-0000-4000-8000-000000000002';
    const CLAIM = '00000000-0000-4000-8000-000000000003';

    it('adds exact-text guards that reuse the function own plan error code', () => {
        for (const { name, code } of COMPLETERS) {
            const text = patched(name);
            // Both required ids, only when not null, against the cards and the stored catalog.
            expect(text, name).toContain('AND (NOT (p_plan_cards_snapshot ? p_required_plan_id)');
            expect(text, name).toContain('NOT (v_preflight.plan_catalog_snapshot ? p_required_plan_id)');
            expect(text, name).toContain('p_capacity_required_plan_id IS NOT NULL');
            expect(text, name).toContain('p_required_plan_id IS NOT NULL');
            expect(text, name).toContain(`MESSAGE = '${code}'`);
            // The guard precedes the first comparison that would go NULL (the rank check).
            const guardAt = text.indexOf('p_plan_cards_snapshot ? p_required_plan_id');
            expect(guardAt, name).toBeGreaterThan(-1);
            expect(guardAt, name).toBeLessThan(text.indexOf("->>'selectionState' <> 'required'"));
        }
    });

    async function database(): Promise<PGlite> {
        const db = new PGlite();
        await db.exec(`
CREATE TABLE public.analysis_preflights (
    id uuid PRIMARY KEY, user_id uuid, provider_selector text, status text, access_mode text,
    expires_at timestamptz, lease_token uuid, lease_expires_at timestamptz,
    launch_status_snapshot jsonb, plan_catalog_snapshot jsonb,
    target_full_name text, target_bio text, target_profile_image_url text,
    target_followers_count integer, target_following_count integer, target_is_private boolean,
    capacity_required_plan_id text, required_plan_id text, plan_cards_snapshot jsonb,
    ready_at timestamptz, updated_at timestamptz
);`);
        await db.exec('SET check_function_bodies = off');
        for (const name of [
            'analysis_v2_valid_plan_cards_snapshot',
            ...COMPLETERS.map((entry) => entry.name),
        ]) {
            await db.exec(patched(name));
        }
        return db;
    }

    const legacy = (followers: number) => {
        const result = buildReadyPreflightSnapshot(
            { username: 'target.user', followersCount: followers, followingCount: followers, isPrivate: false },
            'production',
            LEGACY_CATALOG_SNAPSHOT
        );
        if (typeof result === 'string') throw new Error(result);
        return {
            launch: launchStatusSnapshot(LEGACY_CATALOG),
            catalog: planCatalogSnapshot(LEGACY_CATALOG),
            cards: planCardsSnapshot(result),
            requiredPlan: result.requiredPlan,
            capacityPlan: result.capacityRequiredPlan,
        };
    };
    const fourPlan = {
        launch: fixture.launch,
        catalog: fixture.catalog,
        cards: fixture.cards,
        requiredPlan: 'pro',
        capacityPlan: 'pro',
    };

    async function complete(
        db: PGlite,
        anonymous: boolean,
        row: { launch: unknown; catalog: unknown },
        call: { cards: unknown; requiredPlan: string; capacityPlan: string; followers: number; following: number }
    ): Promise<boolean> {
        await db.exec('DELETE FROM public.analysis_preflights');
        await db.query(
            `INSERT INTO public.analysis_preflights
                (id, user_id, provider_selector, status, access_mode, expires_at, lease_token,
                 lease_expires_at, launch_status_snapshot, plan_catalog_snapshot)
             VALUES ($1, $2, $3, 'processing', 'production', now() + interval '10 minutes', $4,
                 now() + interval '10 minutes', $5::jsonb, $6::jsonb)`,
            [
                PREFLIGHT,
                anonymous ? null : USER,
                anonymous ? 'anonymous_apify' : 'apify',
                CLAIM,
                JSON.stringify(row.launch),
                JSON.stringify(row.catalog),
            ]
        );
        const tail = [call.followers, call.following, false, call.capacityPlan, call.requiredPlan];
        const result = anonymous
            ? await db.query<{ ok: boolean }>(
                  `SELECT public.complete_anonymous_analysis_v2_preflight(
                      $1::uuid, $2::uuid, 'Name', 'Bio', 'https://example.com/a.jpg',
                      $3, $4, $5, $6, $7, $8::jsonb) AS ok`,
                  [PREFLIGHT, CLAIM, ...tail, JSON.stringify(call.cards)]
              )
            : await db.query<{ ok: boolean }>(
                  `SELECT public.complete_analysis_v2_preflight(
                      $1::uuid, $2::uuid, $3::uuid, 'Name', 'Bio', 'https://example.com/a.jpg',
                      $4, $5, $6, $7, $8, $9::jsonb) AS ok`,
                  [PREFLIGHT, USER, CLAIM, ...tail, JSON.stringify(call.cards)]
              );
        return result.rows[0].ok;
    }

    it('rejects a required Pro plan against three-plan snapshots', async () => {
        const db = await database();
        const old = legacy(300);
        for (const { anonymous, code, name } of COMPLETERS) {
            const threePlanRow = { launch: old.launch, catalog: old.catalog };
            // Cards and catalog both lack pro.
            await expect(
                complete(db, anonymous, threePlanRow, {
                    cards: old.cards, requiredPlan: 'pro', capacityPlan: 'pro', followers: 1_300, following: 800,
                }),
                `${name} three-plan cards`
            ).rejects.toThrow(code);
            // Valid four-plan cards, but the stored catalog is the legacy three-plan one.
            await expect(
                complete(db, anonymous, threePlanRow, {
                    cards: fourPlan.cards, requiredPlan: 'pro', capacityPlan: 'pro', followers: 1_300, following: 800,
                }),
                `${name} three-plan stored catalog`
            ).rejects.toThrow(code);
            // Capacity plan Pro only.
            await expect(
                complete(db, anonymous, threePlanRow, {
                    cards: old.cards, requiredPlan: 'basic', capacityPlan: 'pro', followers: 300, following: 300,
                }),
                `${name} capacity only`
            ).rejects.toThrow(code);
        }
        await db.close();
    });

    it('lets a required Pro plan through the guard against four-plan snapshots', async () => {
        const db = await database();
        for (const { anonymous, name } of COMPLETERS) {
            const ok = await complete(db, anonymous, fourPlan, {
                cards: fourPlan.cards, requiredPlan: 'pro', capacityPlan: 'pro', followers: 1_300, following: 800,
            });
            expect(ok, name).toBe(true);
            const stored = await db.query<{ status: string; required_plan_id: string }>(
                'SELECT status, required_plan_id FROM public.analysis_preflights'
            );
            expect(stored.rows[0], name).toEqual({ status: 'ready', required_plan_id: 'pro' });
        }
        await db.close();
    });

    it('leaves the legacy three-plan flow unchanged', async () => {
        const db = await database();
        const small = legacy(300);
        const big = legacy(1_100);
        expect([small.requiredPlan, big.requiredPlan]).toEqual(['basic', 'plus']);
        for (const { anonymous, name } of COMPLETERS) {
            for (const [label, snapshot, followers] of [['basic', small, 300], ['plus', big, 1_100]] as const) {
                const ok = await complete(db, anonymous, snapshot, {
                    cards: snapshot.cards,
                    requiredPlan: snapshot.requiredPlan,
                    capacityPlan: snapshot.capacityPlan,
                    followers,
                    following: followers,
                });
                expect(ok, `${name} ${label}`).toBe(true);
            }
        }
        await db.close();
    });
});

describe.skipIf(!hasLive)('Pro plan capacity and admission functions (group 4)', () => {
    const live = (name: string): string => liveDefinition(name);
    const patched = (name: string): string =>
        applyPairs(live(name), specByName.get(name)!.pairs, name);
    const IN3 = "IN ('basic', 'standard', 'plus')";
    const IN4 = "IN ('basic', 'standard', 'plus', 'pro')";

    it('patches the 11 group 4 functions, each with its own drift pin', () => {
        for (const name of GROUPS[4]) {
            expect(specByName.get(name), name).toBeDefined();
            expect(specByName.get(name)!.md5, name).toBe(LIVE_PINS[name].md5);
        }
    });

    it('adds pro to every plan allowlist that decides queueing, slot counting, admission and handoff', () => {
        const allowlists: Record<string, number> = {
            register_paid_analysis_capacity_v1: 1,
            paid_analysis_capacity_available_v1: 1,
            claim_paid_analysis_capacity_v1: 1,
            admit_earlybird_fulfillment_core_20260730140000: 1,
            rebind_expired_paid_earlybird_preflight: 1,
            analysis_v2_reserve_preflight_admission_after_settlement_intern: 1,
            handoff_ready_signed_paid_fulfillment_v1: 1,
            create_or_replay_earlybird_fulfillment_request: 1,
            analysis_v2_parallel_paid_order: 1,
            recover_earlybird_schema_failed_fulfillment: 1,
        };
        for (const [name, count] of Object.entries(allowlists)) {
            const text = patched(name);
            expect(countOccurrences(text, IN4), name).toBe(count);
            expect(text, name).not.toContain(IN3);
        }
    });

    it('claim reads expected_pro_max_minutes for Pro the way it reads the Plus column', () => {
        const text = patched('claim_paid_analysis_capacity_v1');
        expect(text).toContain(
            "WHEN 'plus' THEN v_policy.expected_plus_max_minutes\n" +
                "                 WHEN 'pro' THEN v_policy.expected_pro_max_minutes END INTO v_expected_minutes"
        );
        expect(countOccurrences(text, 'expected_pro_max_minutes')).toBe(1);
    });

    it('admission core takes the largest plan from the stored catalog and keeps the over-capacity names', () => {
        const text = patched('complete_analysis_v2_preflight_admission_core_20260730140000');
        // Not CONSTANT any more: the plan list follows the stored snapshots.
        expect(text).not.toContain('CONSTANT TEXT[]');
        expect(text).toContain("v_plan_ids TEXT[] := ARRAY['basic', 'standard', 'plus'];");
        expect(text).toContain(
            "IF v_preflight.plan_catalog_snapshot ? 'pro' OR v_preflight.launch_status_snapshot ? 'pro' THEN\n" +
                "        v_plan_ids := ARRAY['basic', 'standard', 'plus', 'pro'];"
        );
        expect(text.indexOf("v_plan_ids := ARRAY['basic', 'standard', 'plus', 'pro']")).toBeLessThan(
            text.indexOf('FOREACH v_plan_id IN ARRAY v_plan_ids LOOP')
        );
        // The bound is the catalog itself, never a literal 1,200 or 1,500.
        expect(text).not.toMatch(/\b(1200|1500)\b/);
        expect(countOccurrences(text, "WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4 END")).toBe(3);
        expect(text).not.toContain('ELSE 3');
        // Error and reason names stay as stored in DB rows and analytics.
        expect(countOccurrences(text, "v_error_code := 'ANALYSIS_V2_OVER_PLUS_CAPACITY'")).toBe(1);
        expect(countOccurrences(text, "v_unavailable_reason := 'over_plus_capacity'")).toBe(1);
    });

    it('admission rebuild and rebind loop over the keys present and rank Pro 4th', () => {
        for (const name of [
            'admit_earlybird_fulfillment_core_20260730140000',
            'rebind_expired_paid_earlybird_preflight',
        ]) {
            const text = patched(name);
            expect(text, name).not.toContain("IN ARRAY ARRAY['basic', 'standard', 'plus']");
            expect(
                countOccurrences(
                    text,
                    "WHEN v_preflight.plan_catalog_snapshot ? 'pro' OR v_preflight.launch_status_snapshot ? 'pro' THEN"
                ),
                name
            ).toBe(3);
            expect(countOccurrences(text, "THEN ARRAY['basic', 'standard', 'plus', 'pro']"), name).toBe(3);
            expect(countOccurrences(text, "WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4 END"), name).toBe(3);
            expect(text, name).not.toContain('ELSE 3 END');
            // A plan missing from the stored catalog fails closed instead of going NULL.
            expect(text, name).toContain("->>'launchStatus' IS DISTINCT FROM 'production' THEN");
        }
        const admit = patched('admit_earlybird_fulfillment_core_20260730140000');
        expect(countOccurrences(admit, "WHEN 'plus' THEN 3 WHEN 'pro' THEN 4")).toBe(3);
        expect(patched('rebind_expired_paid_earlybird_preflight')).toContain(
            "WHEN 'plus' THEN 3 WHEN 'pro' THEN 4 END)"
        );
    });

    it('recovery lets Pro join the Plus branch and keeps the Basic/Standard-only adoption branch', () => {
        const text = patched('recover_earlybird_schema_failed_fulfillment');
        expect(text).toContain("(v_order.plan_id IN ('plus', 'pro') OR v_failed_request.error_message NOT IN (");
        expect(text).not.toContain("v_order.plan_id = 'plus'");
        expect(countOccurrences(text, "WHEN 'plus' THEN 3 WHEN 'pro' THEN 4 ELSE NULL END;")).toBe(3);
        expect(text).toContain("THEN ARRAY['basic', 'standard', 'plus', 'pro']");
        expect(text).toContain(
            "WHEN v_preflight.plan_cards_snapshot ? 'pro' OR v_preflight.plan_catalog_snapshot ? 'pro' THEN"
        );
        expect(text).toContain("OR v_order.plan_id NOT IN ('basic', 'standard')\n");
    });

    it('does not touch the Plus-only or legacy pieces of these functions', () => {
        const recovery = patched('recover_earlybird_schema_failed_fulfillment');
        // The failed-request recovery proof requirement is the Plus rule, now shared with Pro.
        expect(recovery).toContain('earlybird_checkpoint_recovery_proven');
        for (const name of GROUPS[4]) {
            const text = patched(name);
            expect(text, name).not.toContain('allow_missing_10_or_5pct_v1');
            expect(text, name).not.toMatch(/\b14900\b/);
        }
    });

    describe('paid_analysis_capacity_available_v1 in PGlite', () => {
        async function database(name: string): Promise<PGlite> {
            const db = new PGlite();
            await db.exec(`
CREATE SCHEMA extensions;
CREATE FUNCTION extensions.digest(text, text) RETURNS bytea LANGUAGE sql
    AS $$ SELECT sha256(convert_to($1, 'UTF8')) $$;
CREATE TABLE public.earlybird_orders (id uuid PRIMARY KEY, plan_id text, status text, preflight_id uuid);
CREATE TABLE public.earlybird_fulfillments (
    order_id uuid, request_id uuid, status text, capacity_acquired_at timestamptz,
    capacity_queued_at timestamptz, lease_token uuid, lease_expires_at timestamptz);
CREATE TABLE public.analysis_requests (id uuid PRIMARY KEY, status text);
CREATE TABLE public.analysis_preflights (id uuid, admission_status text, admission_entitlement_jti_hash text);`);
            await db.exec(name);
            return db;
        }

        async function seed(db: PGlite): Promise<void> {
            const plans = ['basic', 'standard', 'plus', 'pro', 'unknown_plan'];
            for (const [index, plan] of plans.entries()) {
                const id = `00000000-0000-4000-8000-00000000010${index}`;
                await db.query(
                    "INSERT INTO public.earlybird_orders VALUES ($1, $2, 'analysis_in_progress', NULL)",
                    [id, plan]
                );
                await db.query("INSERT INTO public.analysis_requests VALUES ($1, 'processing')", [id]);
                await db.query(
                    "INSERT INTO public.earlybird_fulfillments(order_id, request_id, status) VALUES ($1, $1, 'analysis_in_progress')",
                    [id]
                );
            }
        }

        it('counts a running Pro order against the slots, like Basic, Standard and Plus', async () => {
            const patchedDb = await database(patched('paid_analysis_capacity_available_v1'));
            await seed(patchedDb);
            const after = await patchedDb.query<{ n: number }>(
                'SELECT public.paid_analysis_capacity_available_v1(10) AS n'
            );
            expect(after.rows[0].n).toBe(6);
            await patchedDb.close();

            const liveDb = await database(live('paid_analysis_capacity_available_v1'));
            await seed(liveDb);
            const before = await liveDb.query<{ n: number }>(
                'SELECT public.paid_analysis_capacity_available_v1(10) AS n'
            );
            expect(before.rows[0].n).toBe(7);
            await liveDb.close();
        });
    });

    describe('admission core in PGlite: the over-capacity bound is the largest stored plan', () => {
        const CORE = 'complete_analysis_v2_preflight_admission_core_20260730140000';
        const PREFLIGHT = '00000000-0000-4000-8000-000000000201';
        const CLAIM = '00000000-0000-4000-8000-000000000202';
        const legacySnapshots = {
            launch: launchStatusSnapshot(LEGACY_CATALOG),
            catalog: planCatalogSnapshot(LEGACY_CATALOG),
            pricing: pricingSnapshot(LEGACY_CATALOG),
        };
        const fourPlanSnapshots = {
            launch: fixture.launch,
            catalog: fixture.catalog,
            pricing: fixture.pricing,
        };

        async function database(): Promise<PGlite> {
            const db = new PGlite();
            await db.exec(`
CREATE TABLE public.analysis_preflights (
    id uuid PRIMARY KEY, admission_generation integer, admission_status text, admission_claim_token uuid,
    target_instagram_id text, status text, consumed_request_id uuid, expires_at timestamptz,
    access_mode text, launch_status_snapshot jsonb, plan_catalog_snapshot jsonb, pricing_snapshot jsonb,
    policy_versions_snapshot jsonb, target_followers_count integer, target_following_count integer,
    target_is_private boolean, capacity_required_plan_id text, required_plan_id text,
    plan_cards_snapshot jsonb, admission_refreshed_at timestamptz, admission_lease_expires_at timestamptz,
    admission_error_code text, admission_target_followers_count integer,
    admission_target_following_count integer, admission_capacity_required_plan_id text,
    admission_required_plan_id text, admission_plan_cards_snapshot jsonb, updated_at timestamptz);
CREATE FUNCTION public.analysis_v2_valid_policy_versions_snapshot(jsonb) RETURNS boolean
    LANGUAGE sql AS 'SELECT true';`);
            await db.exec('SET check_function_bodies = off');
            for (const entry of [...VALIDATORS.map((item) => item.name), CORE]) {
                await db.exec(patched(entry));
            }
            return db;
        }

        async function admit(
            db: PGlite,
            snapshots: { launch: unknown; catalog: unknown; pricing: unknown },
            followers: number,
            following: number
        ) {
            await db.exec('DELETE FROM public.analysis_preflights');
            await db.query(
                `INSERT INTO public.analysis_preflights
                    (id, admission_generation, admission_status, admission_claim_token, target_instagram_id,
                     status, expires_at, access_mode, launch_status_snapshot, plan_catalog_snapshot,
                     pricing_snapshot, policy_versions_snapshot)
                 VALUES ($1, 1, 'processing', $2, 'target.user', 'ready', now() + interval '10 minutes',
                     'production', $3::jsonb, $4::jsonb, $5::jsonb, '{}'::jsonb)`,
                [
                    PREFLIGHT,
                    CLAIM,
                    JSON.stringify(snapshots.launch),
                    JSON.stringify(snapshots.catalog),
                    JSON.stringify(snapshots.pricing),
                ]
            );
            const result = await db.query<{ admission_status: string; admission_error_code: string | null }>(
                `SELECT * FROM public.${CORE}($1::uuid, 1, $2::uuid, 'target.user', $3, $4, false)`,
                [PREFLIGHT, CLAIM, followers, following]
            );
            const stored = await db.query<{
                capacity: string | null;
                required: string | null;
                pro_reason: string | null;
            }>(
                `SELECT admission_capacity_required_plan_id AS capacity, admission_required_plan_id AS required,
                        admission_plan_cards_snapshot->'pro'->>'unavailableReason' AS pro_reason
                   FROM public.analysis_preflights`
            );
            return { ...result.rows[0], ...stored.rows[0] };
        }

        it('a three-plan row blocks above 1,200 and still resolves Plus at 1,200', async () => {
            const db = await database();
            expect(await admit(db, legacySnapshots, 1_200, 1_200)).toMatchObject({
                admission_status: 'ready',
                admission_error_code: null,
                capacity: 'plus',
                required: 'plus',
            });
            expect(await admit(db, legacySnapshots, 1_201, 10)).toMatchObject({
                admission_status: 'blocked',
                admission_error_code: 'ANALYSIS_V2_OVER_PLUS_CAPACITY',
            });
            expect(await admit(db, legacySnapshots, 300, 300)).toMatchObject({
                admission_status: 'ready',
                capacity: 'basic',
            });
            await db.close();
        });

        it('a four-plan row admits Pro up to 1,500 and blocks above it with the same names', async () => {
            const db = await database();
            expect(await admit(db, fourPlanSnapshots, 1_300, 800)).toMatchObject({
                admission_status: 'ready',
                admission_error_code: null,
                capacity: 'pro',
                required: 'pro',
            });
            expect(await admit(db, fourPlanSnapshots, 1_500, 1_500)).toMatchObject({
                admission_status: 'ready',
                capacity: 'pro',
            });
            expect(await admit(db, fourPlanSnapshots, 1_201, 10)).toMatchObject({
                admission_status: 'ready',
                capacity: 'pro',
            });
            expect(await admit(db, fourPlanSnapshots, 1_501, 10)).toMatchObject({
                admission_status: 'blocked',
                admission_error_code: 'ANALYSIS_V2_OVER_PLUS_CAPACITY',
                pro_reason: 'over_plus_capacity',
            });
            expect(await admit(db, fourPlanSnapshots, 1_100, 1_100)).toMatchObject({
                admission_status: 'ready',
                capacity: 'plus',
                required: 'plus',
            });
            await db.close();
        });
    });
});

describe.skipIf(!hasLive)('Pro plan worker, result and console functions (groups 5 and 6)', () => {
    const live = (name: string): string => liveDefinition(name);
    const patched = (name: string): string =>
        applyPairs(live(name), specByName.get(name)!.pairs, name);
    const count = (name: string, needle: string): number => countOccurrences(patched(name), needle);
    const bare = (name: string, literal: number): number =>
        (patched(name).match(new RegExp(`\\b${literal}\\b`, 'g')) ?? []).length;
    const WORKER_AND_RESULT = [...GROUPS[5], ...GROUPS[6]];

    it('has a spec row for each of the 23 functions, in the brief order', () => {
        expect(WORKER_AND_RESULT).toHaveLength(23);
        expect(specs.slice(-23).map((spec) => spec.name)).toEqual(WORKER_AND_RESULT);
        for (const name of WORKER_AND_RESULT) expect(specByName.get(name)!.md5, name).toBe(LIVE_PINS[name].md5);
    });

    it('adds pro to every plan allowlist and leaves no three-plan list behind', () => {
        const four = "('basic', 'standard', 'plus', 'pro')";
        const compact = "('basic','standard','plus','pro')";
        for (const name of ['initialize_analysis_v2_dag_scope', 'analysis_v2_complete_result_and_purge_internal']) {
            expect(count(name, `selected_plan_id_snapshot NOT IN ${four}`), name).toBe(1);
        }
        expect(count('complete_published_capacity_order_v1', `o.plan_id IN ${four}`)).toBe(1);
        for (const name of [
            'load_analysis_v2_collection_context_with_policy_v2',
            'paid_standard_capacity_approved_v1',
            'paid_standard_capacity_lineage_v1',
        ]) {
            expect(count(name, `selected_plan_id_snapshot ${name.startsWith('load') ? 'NOT IN' : 'IN'} ${compact}`), name)
                .toBe(1);
        }
        expect(count('mark_analysis_v2_job_dispatched_v2', "selected_plan_id_snapshot IN ('standard', 'plus', 'pro')"))
            .toBe(1);
        expect(count('lock_analysis_v2_profile_plan_job', "AND v_plan IN ('basic','plus','pro'))")).toBe(1);
        for (const name of WORKER_AND_RESULT) {
            const text = patched(name);
            expect(text, name).not.toMatch(/IN \('basic', ?'standard', ?'plus'\)/);
            expect(text, name).not.toContain("IN ('standard', 'plus')");
            expect(text, name).not.toContain("IN ('basic','plus')");
        }
    });

    it('profile checkpoint: eight plan lists and both rank chains know Pro', () => {
        const name = 'checkpoint_analysis_v2_profile_fresh_apify_earlybird_v1';
        const text = patched(name);
        expect(countOccurrences(text, "NOT IN ('basic', 'standard', 'plus', 'pro')")).toBe(8);
        expect(countOccurrences(text, "WHEN 'standard' THEN 2 WHEN 'plus' THEN 3 ELSE 4")).toBe(4);
        expect(text).not.toContain('ELSE 3');
        expect(text).not.toContain('ELSE 99');
    });

    it('manifest: Pro limits are explicit and an unknown plan fails closed instead of getting the Plus limits', () => {
        const name = 'checkpoint_analysis_v2_dag_manifest_legacy';
        const text = patched(name);
        expect(text).toContain("WHEN 'basic' THEN 300 WHEN 'standard' THEN 600 WHEN 'plus' THEN 900 WHEN 'pro' THEN 1200 ELSE -1");
        expect(text).toContain("WHEN 'basic' THEN 400 WHEN 'standard' THEN 800 WHEN 'plus' THEN 1200 WHEN 'pro' THEN 1500 ELSE -1");
        expect(text).not.toContain('ELSE 900');
        expect(text).not.toContain('ELSE 1200');
        // Relationship counts widen 1200 -> 1500, the detailed selection 900 -> 1200.
        for (const key of ['detectedMutualCount', 'publicCount', 'privateCount', 'notScreenedPublicCount']) {
            expect(text, key).toContain(`'${key}', 0, 1500`);
            expect(text, key).not.toContain(`'${key}', 0, 1200`);
        }
        expect(text).toContain("'detailedSelectedPublicCount', 0, 1200");
        expect(countOccurrences(text, "'verifiedFemaleCount', 0, 1200)")).toBe(2);
        expect(text).not.toMatch(/'(?:detailedSelectedPublicCount|verifiedFemaleCount)', 0, 900/);
        // The only 900 left is the Plus detailed limit; 1200 is the Pro detailed limit, the Plus
        // capacity and the three detailed/female bounds; 1500 is four count bounds and the Pro capacity.
        expect(bare(name, 900)).toBe(1);
        expect(bare(name, 1200)).toBe(5);
        expect(bare(name, 1500)).toBe(5);
    });

    it('no detailed or female-row bound of 900 is left in the worker and result functions', () => {
        // Allowed: the detailed limit sets that keep 900 beside the new 1200 (Plus), nothing else.
        const allowed: Record<string, number> = {
            checkpoint_analysis_v2_dag_manifest_legacy: 1,
            load_analysis_v2_collection_context_with_policy_v2: 1,
            freeze_analysis_v2_relationships: 1,
        };
        for (const name of WORKER_AND_RESULT) expect(bare(name, 900), name).toBe(allowed[name] ?? 0);
        for (const name of WORKER_AND_RESULT) expect(patched(name), name).not.toMatch(/(?:<=|>|AND) 900\b/);
        expect(count('load_analysis_v2_collection_context_with_policy_v2', 'NOT IN (300,600,900,1200)')).toBe(1);
        expect(count('freeze_analysis_v2_relationships', 'NOT IN (300, 600, 900, 1200)')).toBe(1);
    });

    it('widens the 1,200 relationship bounds to 1,500 and the 900 row caps to 1,200', () => {
        expect(count('analysis_v2_valid_relationship_rows', 'pg_catalog.jsonb_array_length(p_rows) <= 1500')).toBe(1);
        expect(bare('analysis_v2_valid_relationship_rows', 1200)).toBe(0);
        expect(count('checkpoint_analysis_v2_relationship_side', 'p_declared_count NOT BETWEEN 0 AND 1500')).toBe(1);
        expect(bare('checkpoint_analysis_v2_relationship_side', 1200)).toBe(0);
        expect(count('freeze_analysis_v2_relationships', 'v_mutual_count > 1500')).toBe(1);
        expect(bare('freeze_analysis_v2_relationships', 1200)).toBe(1);
        expect(count('checkpoint_analysis_v2_ai_scoring_stage', 'p_item_count > 1500')).toBe(1);
        expect(bare('checkpoint_analysis_v2_ai_scoring_stage', 1200)).toBe(0);
        for (const name of [
            'checkpoint_analysis_v2_candidate_scores',
            'checkpoint_analysis_v2_partner_safety',
            'checkpoint_analysis_v2_preliminary_scores_v24',
            'checkpoint_analysis_v2_reverse_likes',
        ]) {
            expect(count(name, 'pg_catalog.jsonb_array_length(p_rows) > 1200'), name).toBe(1);
        }
        expect(count('capture_analysis_v2_score_audit_source', "jsonb_array_length(v_stage.payload->'candidates') > 1200"))
            .toBe(1);
        expect(count('analysis_v2_relative_overview_fallback', 'p_duplicate_ordinal NOT BETWEEN 1 AND 1200')).toBe(1);
    });

    it('result page and gender review take the new ordinals and review sizes', () => {
        const page = patched('load_analysis_v2_result_page');
        expect(page).toContain('p_female_after_ordinal NOT BETWEEN 1 AND 1200');
        expect(page).toContain('p_private_after_ordinal NOT BETWEEN 1 AND 1500');
        expect(bare('load_analysis_v2_result_page', 900)).toBe(0);
        const review = patched('save_admin_paid_gender_review_v1');
        expect(review).toContain('jsonb_array_length(p_changes) NOT BETWEEN 1 AND 1200');
        expect(review).toContain('jsonb_object_keys(new_decisions)) > 1200');
        expect(bare('save_admin_paid_gender_review_v1', 900)).toBe(0);
    });

    it('console overview adds proPayers beside plusPayers, once in the daily and once in the weekly bucket', () => {
        const name = 'load_admin_console_overview';
        const text = patched(name);
        expect(countOccurrences(text, "'plusPayers', daily.plus_payers, 'proPayers', daily.pro_payers,")).toBe(1);
        expect(countOccurrences(text, "'plusPayers', weekly.plus_payers, 'proPayers', weekly.pro_payers,")).toBe(1);
        expect(countOccurrences(text, "'proPayers'")).toBe(2);
        expect(countOccurrences(text, "FILTER (WHERE paid.plan_id = 'pro') AS pro_payers")).toBe(1);
        expect(countOccurrences(text, "COALESCE(paid.pro_payers, 0) AS pro_payers")).toBe(1);
        expect(countOccurrences(text, "AND paid.plan_id = 'pro') AS pro_payers")).toBe(1);
        // The Pro count is computed exactly like the Plus count.
        expect(countOccurrences(text, "FILTER (WHERE paid.plan_id = 'plus') AS plus_payers")).toBe(1);
        expect(countOccurrences(text, "AND paid.plan_id = 'plus') AS plus_payers")).toBe(1);
        // standardPayers keeps meaning "not Basic", so it already counts Pro; its definition is unchanged.
        expect(countOccurrences(text, "FILTER (WHERE paid.plan_id <> 'basic') AS standard_payers")).toBe(1);
        expect(countOccurrences(text, "AND paid.plan_id <> 'basic') AS standard_payers")).toBe(1);
        expect(text).not.toMatch(/plan_id IN \(/);
    });

    it('leaves the Plus pilots, order-specific scopes and old coverage policy alone', () => {
        const lock = patched('lock_analysis_v2_profile_plan_job');
        expect(lock).toContain(
            "AND NOT (v_plan='plus' AND p_job_key~'^track:profile-ai:batch:[2-9]$'\n" +
                '            AND EXISTS (SELECT FROM public.paid_plus_010417_archive_scope_v1(p_request_id))))'
        );
        expect(countOccurrences(lock, 'paid_plus_010417_archive_scope_v1')).toBe(1);
        expect(count('load_analysis_v2_collection_context_with_policy_v2',
            "selected_plan_id_snapshot='plus' THEN '{\"paidPlusCoregentFollowers\":true}'::jsonb")).toBe(1);
        const result = patched('analysis_v2_complete_result_and_purge_internal');
        expect(countOccurrences(result, "relationship_coverage_policy='allow_missing_10_v1'")).toBe(4);
        expect(result).not.toContain('allow_missing_10_or_5pct_v1');
        for (const name of WORKER_AND_RESULT) expect(patched(name), name).not.toContain('ELSE 99');
    });
});

describe.skipIf(!hasLive)('Pro plan worker, result and console functions in PGlite', () => {
    const live = (name: string): string => liveDefinition(name);
    const patched = (name: string): string =>
        applyPairs(live(name), specByName.get(name)!.pairs, name);

    // %ROWTYPE variables resolve their table when the function starts, so the functions that declare one
    // get an empty stub table; the validation under test runs before any table is read.
    const ROWTYPE_STUBS = `
CREATE TABLE public.analysis_v2_result_summaries (id integer);
CREATE TABLE public.analysis_pipeline_jobs (id integer);
CREATE TABLE public.analysis_v2_ai_scoring_stage_checkpoints (id integer);`;

    async function database(names: string[], useLive: boolean): Promise<PGlite> {
        const db = new PGlite();
        await db.exec('SET check_function_bodies = off');
        await db.exec(ROWTYPE_STUBS);
        for (const name of names) await db.exec(useLive ? live(name) : patched(name));
        return db;
    }

    const relationshipRows = (size: number): string =>
        JSON.stringify(
            Array.from({ length: size }, (_, index) => ({
                username: `user.${index}`,
                is_private: index % 2 === 0,
                is_verified: false,
                full_name: null,
                profile_pic_url: null,
            }))
        );

    async function rowsValid(db: PGlite, size: number): Promise<boolean> {
        const result = await db.query<{ ok: boolean }>(
            'SELECT public.analysis_v2_valid_relationship_rows($1::jsonb) AS ok',
            [relationshipRows(size)]
        );
        return result.rows[0].ok;
    }

    async function errorOf(db: PGlite, sql: string): Promise<string> {
        try {
            await db.query(sql);
        } catch (error) {
            return (error as Error).message;
        }
        return 'no error';
    }

    it('analysis_v2_valid_relationship_rows accepts 1,500 rows and rejects 1,501', async () => {
        const db = await database(['analysis_v2_valid_relationship_rows'], false);
        expect(await rowsValid(db, 1_500)).toBe(true);
        expect(await rowsValid(db, 1_200)).toBe(true);
        expect(await rowsValid(db, 1_501)).toBe(false);
        expect(await rowsValid(db, 0)).toBe(true);
        const shape = await db.query<{ ok: boolean | null }>(
            `SELECT public.analysis_v2_valid_relationship_rows(NULL) AS ok`
        );
        expect(shape.rows[0].ok).toBe(false);
        const duplicate = JSON.stringify([
            { username: 'same.user', is_private: false, is_verified: false, full_name: null, profile_pic_url: null },
            { username: 'same.user', is_private: false, is_verified: false, full_name: null, profile_pic_url: null },
        ]);
        const dup = await db.query<{ ok: boolean }>(
            'SELECT public.analysis_v2_valid_relationship_rows($1::jsonb) AS ok',
            [duplicate]
        );
        expect(dup.rows[0].ok).toBe(false);
        await db.close();
    });

    it('the unpatched relationship rows validator stops at 1,200 (the test discriminates)', async () => {
        const db = await database(['analysis_v2_valid_relationship_rows'], true);
        expect(await rowsValid(db, 1_200)).toBe(true);
        expect(await rowsValid(db, 1_201)).toBe(false);
        await db.close();
    });

    it('analysis_v2_relative_overview_fallback returns a row up to 1,200 and keeps the first 900 texts', async () => {
        const fresh = await database(['analysis_v2_relative_overview_fallback'], false);
        const old = await database(['analysis_v2_relative_overview_fallback'], true);
        const text = async (db: PGlite, ordinal: number): Promise<string | null> =>
            (await db.query<{ copy: string | null }>(
                'SELECT public.analysis_v2_relative_overview_fallback($1::integer) AS copy',
                [ordinal]
            )).rows[0].copy;
        expect(await text(fresh, 1_200)).toEqual(expect.any(String));
        expect(await text(fresh, 901)).toEqual(expect.any(String));
        expect(await errorOf(fresh, 'SELECT public.analysis_v2_relative_overview_fallback(1201)'))
            .toContain('ANALYSIS_V2_RELATIVE_OVERVIEW_INVALID');
        expect(await errorOf(fresh, 'SELECT public.analysis_v2_relative_overview_fallback(0)'))
            .toContain('ANALYSIS_V2_RELATIVE_OVERVIEW_INVALID');
        expect(await errorOf(old, 'SELECT public.analysis_v2_relative_overview_fallback(1200)'))
            .toContain('ANALYSIS_V2_RELATIVE_OVERVIEW_INVALID');
        const digest = async (db: PGlite): Promise<{ n: number; unique: number; hash: string }> => {
            const result = await db.query<{ n: number; unique: number; hash: string }>(
                `SELECT count(*)::integer AS n, count(DISTINCT copy)::integer AS unique,
                        md5(string_agg(copy, '|' ORDER BY ordinal)) AS hash
                   FROM (SELECT ordinal, public.analysis_v2_relative_overview_fallback(ordinal) AS copy
                           FROM generate_series(1, 900) AS ordinal) AS generated`
            );
            return result.rows[0];
        };
        const [before, after] = [await digest(old), await digest(fresh)];
        expect(after).toEqual(before);
        expect(after).toMatchObject({ n: 900, unique: 900 });
        await fresh.close();
        await old.close();
    });

    it('both pure helpers stay IMMUTABLE with search_path empty and read no table', async () => {
        const names = ['analysis_v2_valid_relationship_rows', 'analysis_v2_relative_overview_fallback'];
        const db = await database(names, false);
        const result = await db.query<{ proname: string; provolatile: string; proconfig: string[] | null; src: string }>(
            `SELECT proname, provolatile, proconfig, prosrc AS src FROM pg_proc
              WHERE proname = ANY($1::text[]) ORDER BY proname`,
            [names]
        );
        expect(result.rows.map((row) => row.proname)).toEqual([...names].sort());
        for (const row of result.rows) {
            expect(row.provolatile, row.proname).toBe('i');
            expect(row.proconfig, row.proname).toEqual(['search_path=""']);
            expect(row.src, row.proname).not.toMatch(/\bpublic\./);
            expect(row.src, row.proname).not.toMatch(/\bFROM\s+(?!pg_catalog\.jsonb_array_elements)\w/i);
        }
        await db.close();
    });

    it('result page ordinals: female up to 1,200 and private up to 1,500 pass validation, one more is rejected', async () => {
        const call = (female: number, private_: number): string =>
            `SELECT public.load_analysis_v2_result_page(
                '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000002'::uuid,
                ${female}, 'candidate.one', ${private_}, 'candidate.two', 10)`;
        const fresh = await database(['load_analysis_v2_result_page'], false);
        const old = await database(['load_analysis_v2_result_page'], true);
        // Past validation the function reads a table that does not exist here, so any other error means "accepted".
        for (const [female, private_] of [[1_200, 1_500], [901, 1_201], [1, 1]] as const) {
            expect(await errorOf(fresh, call(female, private_)), `${female}/${private_}`)
                .not.toContain('ANALYSIS_V2_RESULT_INVALID');
        }
        for (const [female, private_] of [[1_201, 1], [1, 1_501], [0, 1]] as const) {
            expect(await errorOf(fresh, call(female, private_)), `${female}/${private_}`)
                .toContain('ANALYSIS_V2_RESULT_INVALID');
        }
        expect(await errorOf(old, call(901, 1))).toContain('ANALYSIS_V2_RESULT_INVALID');
        expect(await errorOf(old, call(1, 1_201))).toContain('ANALYSIS_V2_RESULT_INVALID');
        await fresh.close();
        await old.close();
    });

    it('gender review takes up to 1,200 changes and the AI stage checkpoint up to 1,500 items', async () => {
        const fresh = await database(
            ['save_admin_paid_gender_review_v1', 'checkpoint_analysis_v2_ai_scoring_stage'],
            false
        );
        const old = await database(
            ['save_admin_paid_gender_review_v1', 'checkpoint_analysis_v2_ai_scoring_stage'],
            true
        );
        const review = (size: number): string =>
            `SELECT public.save_admin_paid_gender_review_v1(
                '00000000-0000-4000-8000-000000000001'::uuid, 1, 0, '00000000-0000-4000-8000-000000000003'::uuid,
                (SELECT jsonb_agg(jsonb_build_object('candidateId', 'c' || n)) FROM generate_series(1, ${size}) AS n))`;
        expect(await errorOf(fresh, review(1_200))).not.toContain('ADMIN_GENDER_REVIEW_INVALID');
        expect(await errorOf(fresh, review(1_201))).toContain('ADMIN_GENDER_REVIEW_INVALID');
        expect(await errorOf(old, review(901))).toContain('ADMIN_GENDER_REVIEW_INVALID');
        const stage = (items: number): string =>
            `SELECT public.checkpoint_analysis_v2_ai_scoring_stage(
                '00000000-0000-4000-8000-000000000001'::uuid, 'job', '00000000-0000-4000-8000-000000000004'::uuid,
                'hash', 'final_score', 0, ${items}, '{}'::jsonb)`;
        expect(await errorOf(fresh, stage(1_500))).not.toContain('ANALYSIS_V2_AI_SCORING_STAGE_INVALID');
        expect(await errorOf(fresh, stage(1_501))).toContain('ANALYSIS_V2_AI_SCORING_STAGE_INVALID');
        expect(await errorOf(old, stage(1_201))).toContain('ANALYSIS_V2_AI_SCORING_STAGE_INVALID');
        await fresh.close();
        await old.close();
    });
});

describe.skipIf(!hasLive)('Pro plan preflight creation: pricing and catalog must agree on Pro', () => {
    const patched = (name: string): string =>
        applyPairs(liveDefinition(name), specByName.get(name)!.pairs, name);
    const INVALID = 'ANALYSIS_V2_INVALID_PREFLIGHT_INPUT';
    const legacy = {
        launch: launchStatusSnapshot(LEGACY_CATALOG),
        catalog: planCatalogSnapshot(LEGACY_CATALOG),
        pricing: pricingSnapshot(LEGACY_CATALOG),
    } as Record<'launch' | 'catalog' | 'pricing', unknown>;
    const fourPlan = {
        launch: fixture.launch,
        catalog: fixture.catalog,
        pricing: fixture.pricing,
    } as Record<'launch' | 'catalog' | 'pricing', unknown>;

    async function database(): Promise<PGlite> {
        const db = new PGlite();
        // The writer's later statements read tables this test does not build; only the input
        // guards in front of them are under test, so the body is created without checking.
        await db.exec(`
CREATE TABLE public.analysis_preflights (id uuid PRIMARY KEY);
CREATE FUNCTION public.analysis_v2_valid_policy_versions_snapshot(p jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE AS 'SELECT true';`);
        await db.exec('SET check_function_bodies = off');
        for (const name of [
            'analysis_v2_valid_launch_snapshot',
            'analysis_v2_valid_plan_catalog_snapshot',
            'analysis_v2_valid_pricing_snapshot',
            'create_or_replay_analysis_v2_preflight',
        ]) {
            await db.exec(patched(name));
        }
        return db;
    }

    async function create(
        db: PGlite,
        launch: unknown,
        catalog: unknown,
        pricing: unknown
    ): Promise<string> {
        try {
            await db.query(
                `SELECT * FROM public.create_or_replay_analysis_v2_preflight(
                    '00000000-0000-4000-8000-000000000301'::uuid, 'owner@example.com', 'kakao',
                    'target.user', 'idempotency-key-0001', 'production',
                    $1::jsonb, $2::jsonb, 'pricing-v1', $3::jsonb, '{}'::jsonb)`,
                [JSON.stringify(launch), JSON.stringify(catalog), JSON.stringify(pricing)]
            );
            return 'ok';
        } catch (error) {
            return (error as Error).message;
        }
    }

    it('carries the guard as an extension of the round a pair', () => {
        const spec = specByName.get('create_or_replay_analysis_v2_preflight')!;
        expect(spec.pairs).toHaveLength(1);
        expect(spec.pairs[0].new_text).toContain(
            "IF (p_pricing_snapshot ? 'pro') IS DISTINCT FROM (p_plan_catalog_snapshot ? 'pro') THEN\n"
            + "        RAISE EXCEPTION USING MESSAGE = 'ANALYSIS_V2_INVALID_PREFLIGHT_INPUT', ERRCODE = 'P0001';"
        );
        expect(spec.pairs[0].new_text.indexOf('IS DISTINCT FROM (p_plan_catalog_snapshot')).toBeLessThan(
            spec.pairs[0].new_text.indexOf('FOREACH v_plan_id')
        );
    });

    it('rejects Pro in pricing only and Pro in the catalog and launch only, with the existing code', async () => {
        const db = await database();
        expect(
            await create(db, legacy.launch, legacy.catalog, fourPlan.pricing),
            'pricing has pro, catalog does not'
        ).toContain(INVALID);
        expect(
            await create(db, fourPlan.launch, fourPlan.catalog, legacy.pricing),
            'catalog has pro, pricing does not'
        ).toContain(INVALID);
        await db.close();
    });

    it('lets matching three-plan and four-plan snapshots past the guard', async () => {
        const db = await database();
        // Past the guard the writer reads tables this test does not build (the first is
        // public.users), so it fails there, with anything but the input error.
        const threePlan = await create(db, legacy.launch, legacy.catalog, legacy.pricing);
        const fourPlanResult = await create(db, fourPlan.launch, fourPlan.catalog, fourPlan.pricing);
        expect(threePlan).not.toContain(INVALID);
        expect(fourPlanResult).not.toContain(INVALID);
        expect(threePlan).toContain('relation "public.users" does not exist');
        expect(fourPlanResult).toContain('relation "public.users" does not exist');
        await db.close();
    });
});
