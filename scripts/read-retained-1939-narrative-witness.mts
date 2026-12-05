import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { featureAnalysisResultSchema, genderTriageResultSchema } from '@/lib/services/ai/v2-staged-analysis';
import { analysisV2CanonicalAiResultHash } from '@/lib/services/analysis/v2-ai-stage-runtime';
import { analysisV2CandidateId } from '@/lib/services/analysis/v2-candidate-identity';
import { canonicalProfile } from '@/lib/services/analysis/v2-profile-fetch-store';
import {
    analysisV2SourceMediaArchiveId,
    createConfiguredAnalysisV2SourceMediaArchiveStore,
} from '@/lib/services/analysis/v2-source-media-archive';
import { parseApifyProfileDataset } from '@/lib/services/instagram/providers/apify';
import { verifyRetained1939NarrativeKeys } from './prove-retained-1939-narrative-keys.mjs';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const opaqueId = z.string().regex(/^[A-Za-z0-9]{8,64}$/);
type WitnessStep = 'plan' | 'scope' | 'provider_archive' | 'media_archive' | 'key_comparison';
let step: WitnessStep = 'plan';
const planSchema = z.object({
    sourceTargetEvidenceHash: digest,
    oldOperationDigests: z.array(digest).length(2),
    receipts: z.array(z.object({ jobKey: z.enum(['track:profiles:batch:0','track:profiles:batch:1','track:target-evidence:collect']),
        operationKey: z.string().regex(/^(?:target-profile|profile-fallback):[a-f0-9]{64}$/), inputHash: digest }).strict()).length(3),
    candidates: z.array(z.object({
        candidateId: z.string().regex(/^candidate:[a-f0-9]{40}$/),
        featureOperationKey: z.string().regex(/^feature-analysis:[a-f0-9]{64}$/),
        featureResultHash: digest,
        triageOperationKey: z.string().regex(/^gender-triage:[a-f0-9]{64}$/),
        triageResultHash: digest,
        triageAccountId: z.string().regex(/^account:[a-f0-9]{64}$/),
        reverseStatus: z.enum(['observed', 'observed_not_found', 'not_collected']),
        triageArchiveSha: digest,
        featureRemainderArchiveSha: digest.nullable(),
    }).strict()).length(2),
}).strict();

function requireOne<T>(rows: readonly T[]): T {
    if (rows.length !== 1) throw new Error('READ_SCOPE_NOT_UNIQUE');
    return rows[0]!;
}

async function get(url: URL, headers: Record<string, string>) {
    const response = await fetch(url, { method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error('READ_SOURCE_UNAVAILABLE');
    return { value: await response.json() as unknown, headers: response.headers };
}

async function main() {
    // The execution input contains only opaque comparison keys, never raw data.
    const plan = planSchema.parse(JSON.parse(process.env.PAID_1939_WITNESS_HASH_PLAN ?? readFileSync(0, 'utf8')));
    if (new Set(plan.candidates.map(candidate => candidate.candidateId)).size !== 2) throw new Error('READ_PLAN_SCOPE_INVALID');
    if (new Set(plan.receipts.map(receipt => receipt.jobKey)).size !== 3
        || plan.receipts.some(receipt => receipt.operationKey.split(':')[0] !== (
            receipt.jobKey === 'track:target-evidence:collect' ? 'target-profile' : 'profile-fallback'))) {
        throw new Error('READ_PLAN_SCOPE_INVALID');
    }
    const database = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '');
    const databaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const apifyKey = process.env.APIFY_SECONDARY_API_TOKEN;
    if (database.origin !== 'https://ddfugwqninkkofkgnbve.supabase.co' || !databaseKey || !apifyKey) {
        throw new Error('READ_CONFIGURATION_INVALID');
    }
    async function sqlGet(table: string, params: URLSearchParams) {
        const url = new URL(`/rest/v1/${table}`, database);
        url.search = params.toString();
        return (await get(url, { apikey: databaseKey!, Authorization: `Bearer ${databaseKey}` })).value;
    }
    async function readProviderReceipt(requestId: string, receipt: typeof plan.receipts[number]) {
        // PostgREST encodes this existing SELECT-only routine as an RPC. It
        // needs no job claim, takes no locks and never starts a provider run.
        const url = new URL('/rest/v1/rpc/load_analysis_v2_provider_run', database);
        const response = await fetch(url, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { apikey: databaseKey!, Authorization: `Bearer ${databaseKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_request_id: requestId, p_job_key: receipt.jobKey, p_operation_key: receipt.operationKey }),
        });
        if (!response.ok) throw new Error('READ_PROVIDER_RECEIPT_UNAVAILABLE');
        const read = z.object({ requestId: z.string().uuid(), jobKey: z.string(), operationKey: z.string(), inputHash: digest,
            runId: opaqueId, actorId: z.literal('apify/instagram-profile-scraper'), status: z.literal('succeeded'),
            credentialSlot: z.literal('secondary'), logicalProvider: z.literal('apify'), usageReconciledAt: z.string(),
            maxChargeUsd: z.coerce.number(), actualUsageUsd: z.coerce.number(),
        }).parse(await response.json());
        if (read.requestId !== requestId || read.jobKey !== receipt.jobKey || read.operationKey !== receipt.operationKey
            || read.inputHash !== receipt.inputHash || read.actualUsageUsd < 0 || read.actualUsageUsd > read.maxChargeUsd) {
            throw new Error('READ_PROVIDER_RECEIPT_INVALID');
        }
        return read;
    }
    async function apifyGet(path: string, params?: Record<string, string>) {
        const url = new URL(`/v2/${path}`, 'https://api.apify.com');
        if (params) url.search = new URLSearchParams(params).toString();
        return get(url, { Authorization: `Bearer ${apifyKey}` });
    }

    step = 'scope';
    const order = requireOne(z.array(z.object({ id: z.string().uuid(), result_request_id: z.string().uuid(),
        user_id: z.string().uuid(), payment_id: z.string(), target_instagram_id: z.string(), expected_groble_product_id: z.string(),
    })).parse(await sqlGet('earlybird_orders', new URLSearchParams([
        ['select', 'id,result_request_id,user_id,payment_id,target_instagram_id,expected_groble_product_id'],
        ['paid_at', 'gte.2026-12-02T10:39:51Z'], ['paid_at', 'lt.2026-12-02T10:39:52Z'],
        ['plan_id', 'eq.basic'], ['expected_amount_krw', 'eq.3900'], ['actual_amount_krw', 'eq.3900'],
        ['status', 'eq.analysis_in_progress'], ['limit', '2'],
    ]))));
    const requestId = order.result_request_id;
    const runFilter = `eq.${requestId}`;
    const schedulerKeys = [...new Set(plan.candidates.flatMap(row => [row.triageOperationKey, row.featureOperationKey]))];
    const [requestRows, fulfillment, checkout, refunds, receipts, scheduler] = await Promise.all([
        sqlGet('analysis_requests', new URLSearchParams({ select: 'policy_versions_snapshot', id: runFilter,
            user_id: `eq.${order.user_id}`, idempotency_key: `eq.earlybird:${order.id}`, status: 'eq.failed', pipeline_version: 'eq.v2' })),
        sqlGet('earlybird_fulfillments', new URLSearchParams({ select: 'status', request_id: runFilter,
            order_id: `eq.${order.id}`, status: 'eq.manual_review', limit: '2' })),
        sqlGet('earlybird_webhook_events', new URLSearchParams({ select: 'event_type', order_id: `eq.${order.id}`,
            payment_id: `eq.${order.payment_id}`, product_id: `eq.${order.expected_groble_product_id}`, amount_krw: 'eq.3900',
            event_type: 'eq.payment.completed', disposition: 'eq.accepted', limit: '1' })),
        sqlGet('earlybird_webhook_events', new URLSearchParams({ select: 'event_type', payment_id: `eq.${order.payment_id}`,
            or: '(event_type.in.(payment.refunded,payment.cancel_requested),refunded_at.not.is.null,refund_amount_krw.gt.0)', limit: '1' })),
        Promise.all(plan.receipts.map(receipt => readProviderReceipt(requestId, receipt))),
        sqlGet('analysis_v2_scheduler_operations', new URLSearchParams({ select: 'operation_key,stage,result_json', request_id: runFilter,
            status: 'eq.ready', stage: 'in.(genderTriage,featureAnalysis)', operation_key: `in.(${schedulerKeys.join(',')})`,
            limit: String(schedulerKeys.length + 1) })),
    ]);
    requireOne(z.array(z.object({ policy_versions_snapshot: z.object({ aiStage: z.literal('ai-stage-policy-v2.11'),
        scheduler: z.literal('ai-scheduler-v1') }) })).parse(requestRows));
    requireOne(z.array(z.object({ status: z.literal('manual_review') })).parse(fulfillment));
    if (z.array(z.unknown()).parse(checkout).length !== 1 || z.array(z.unknown()).parse(refunds).length !== 0) {
        throw new Error('READ_PAYMENT_SCOPE_INVALID');
    }
    const provedScheduler = z.array(z.object({ operation_key: z.string(), stage: z.enum(['genderTriage','featureAnalysis']),
        result_json: z.unknown() })).length(schedulerKeys.length).parse(scheduler);
    step = 'provider_archive';
    const collected = await Promise.all(receipts.map(async receipt => {
        const run = z.object({ data: z.object({ id: opaqueId, status: z.literal('SUCCEEDED'), actId: opaqueId,
            defaultDatasetId: opaqueId, defaultKeyValueStoreId: opaqueId, usageTotalUsd: z.number(),
            maxTotalChargeUsd: z.number().optional(),
            options: z.object({ maxTotalChargeUsd: z.number().optional() }).optional(),
        }) }).parse((await apifyGet(`actor-runs/${receipt.runId}`)).value).data;
        if (run.id !== receipt.runId || Math.abs(run.usageTotalUsd - receipt.actualUsageUsd) > 0.000001
            || (run.options?.maxTotalChargeUsd ?? run.maxTotalChargeUsd) !== receipt.maxChargeUsd) {
            throw new Error('READ_PROVIDER_RECEIPT_INVALID');
        }
        const [{ value: actor }, { value: source }, { value: metadata }] = await Promise.all([
            apifyGet(`acts/${run.actId}`), apifyGet(`key-value-stores/${run.defaultKeyValueStoreId}/records/INPUT`),
            apifyGet(`datasets/${run.defaultDatasetId}`),
        ]);
        z.object({ data: z.object({ username: z.literal('apify'), name: z.literal('instagram-profile-scraper') }) }).parse(actor);
        const requested = z.object({ usernames: z.array(z.string().regex(/^[a-z0-9._]{1,30}$/i)).min(1).max(30) }).parse(source).usernames;
        const dataset = z.object({ data: z.object({ actRunId: opaqueId, itemCount: z.number().int().min(1).max(40) }) }).parse(metadata).data;
        if (dataset.actRunId !== run.id || new Set(requested).size !== requested.length) throw new Error('READ_DATASET_SCOPE_INVALID');
        const { value, headers } = await apifyGet(`datasets/${run.defaultDatasetId}/items`, { offset: '0', limit: '40', clean: 'false' });
        const items = z.array(z.unknown()).length(dataset.itemCount).parse(value);
        if (Number(headers.get('x-apify-pagination-total')) !== items.length) throw new Error('READ_DATASET_SCOPE_INVALID');
        const profiles = parseApifyProfileDataset(items, requested);
        if (profiles.datasetContaminated) throw new Error('READ_DATASET_PROFILE_INVALID');
        return { target: receipt.operationKey.startsWith('target-profile:'), profiles: profiles.profilesByUsername };
    }));

    step = 'media_archive';
    const sourceMedia = createConfiguredAnalysisV2SourceMediaArchiveStore();
    const targetProfile = canonicalProfile(requireOne(collected
        .filter(row => row.target).flatMap(row => [...row.profiles.values()].filter(profile => profile.username === order.target_instagram_id))));
    const candidates = await Promise.all(plan.candidates.map(async candidate => {
        const profile = canonicalProfile(requireOne(collected.filter(row => !row.target)
            .flatMap(row => [...row.profiles.values()].filter(person => analysisV2CandidateId(person.username) === candidate.candidateId))));
        const feature = z.object({ source: z.literal('checkpoint'), operationKey: z.string(), resultHash: digest,
            result: featureAnalysisResultSchema }).parse(requireOne(provedScheduler.filter(row => row.stage === 'featureAnalysis'
                && row.operation_key === candidate.featureOperationKey)).result_json);
        if (feature.operationKey !== candidate.featureOperationKey || feature.resultHash !== candidate.featureResultHash
            || analysisV2CanonicalAiResultHash(feature.result.features) !== candidate.featureResultHash) {
            throw new Error('READ_MODEL_RECEIPT_INVALID');
        }
        const triage = z.object({ operationKey: z.literal(candidate.triageOperationKey), results: z.array(z.object({
            source: z.literal('checkpoint'), accountId: z.string(), result: genderTriageResultSchema,
        })) }).parse(requireOne(provedScheduler.filter(row => row.stage === 'genderTriage'
            && row.operation_key === candidate.triageOperationKey)).result_json);
        const member = requireOne(triage.results.filter(result => result.accountId === candidate.triageAccountId));
        if (analysisV2CanonicalAiResultHash(member.result.assessment) !== candidate.triageResultHash) throw new Error('READ_TRIAGE_RECEIPT_INVALID');
        const triageIds = new Set(member.result.analyzedSelectionIds);
        const remainder = feature.result.analyzedSelectionIds.filter(id => !triageIds.has(id));
        if (Boolean(remainder.length) !== Boolean(candidate.featureRemainderArchiveSha)) throw new Error('READ_RETAINED_MEDIA_UNAVAILABLE');
        const bundles = await Promise.all(([
            ['triage', candidate.triageArchiveSha, member.result.analyzedSelectionIds],
            ['feature_remainder', candidate.featureRemainderArchiveSha, remainder],
        ] as const).map(async ([stage, contentSha256, expectedSelectionIds]) => contentSha256 === null ? [] : await sourceMedia.loadBundle({
            requestId, archiveId: analysisV2SourceMediaArchiveId({ candidateId: candidate.candidateId, stage }),
            contentSha256, expectedSelectionIds,
        })));
        if (bundles.some(bundle => bundle === null)) throw new Error('READ_RETAINED_MEDIA_UNAVAILABLE');
        const saved = new Map(bundles.flatMap(bundle => bundle ?? []).map(image => [image.selectionId, image.normalizedJpeg]));
        const images = feature.result.analyzedSelectionIds.map(selectionId => {
            const bytes = saved.get(selectionId);
            if (!bytes) throw new Error('READ_RETAINED_MEDIA_UNAVAILABLE');
            return { selectionId, normalizedJpegBase64: bytes.toString('base64') };
        });
        return { profile, feature: feature.result, images, reverseStatus: candidate.reverseStatus };
    }));
    step = 'key_comparison';
    const witness = verifyRetained1939NarrativeKeys({ target: targetProfile, candidates,
        sourceTargetEvidenceHash: plan.sourceTargetEvidenceHash, oldOperationDigests: plan.oldOperationDigests });
    console.log(JSON.stringify({ providerNewRuns: 0, modelCalls: 0, databaseWrites: 0, candidates: witness }));
}

try {
    await main();
} catch {
    console.error(`PAID_BASIC_1939_READ_ONLY_WITNESS_FAILED ${step}`);
    process.exitCode = 1;
}
