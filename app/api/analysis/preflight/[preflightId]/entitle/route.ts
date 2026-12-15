import type { User } from '@supabase/supabase-js';
import { z } from 'zod';
import { NextResponse } from 'next/server';
import {
    isDevLiveAnalysisRequest,
    withDevLiveApproval,
    type DevLiveApproval,
} from '@/lib/services/dev-ui/live-analysis';
import { DEV_LIVE_RUNNER_PLAN } from '@/lib/services/dev-ui/live-approval';
import { shouldHandleDevUiRequest } from '@/lib/services/dev-ui/routes';
import {
    ANALYSIS_V2_SCHEMA_VERSION,
    planIdSchema,
} from '@/lib/contracts/analysis-v2';
import {
    analysisTestEntitlementsEnabled,
    assertAnalysisTestEntitlementConfiguration,
    createAnalysisTestEntitlement,
    verifyAnalysisTestEntitlement,
} from '@/lib/services/analysis/test-entitlement';
import {
    AnalysisV2EntitlementConsumptionError,
    consumeAnalysisV2TestEntitlement,
    hashAnalysisTestEntitlementJti,
    validatePreflightForTestEntitlement,
    type AnalysisV2InitialJobDispatcher,
    type AnalysisV2EntitlementErrorCode,
    type AnalysisV2PreflightRow,
} from '@/lib/services/analysis/test-entitlement-consumption';
import {
    configuredAuthorizedTestProviderPolicy,
} from '@/lib/services/analysis/authorized-test-provider-policy';
import {
    ANALYSIS_V2_REVENUE_SETTLEMENT_FENCE_CODE,
    ANALYSIS_V2_FRESH_ADMISSION_ERROR_CODES,
    AnalysisV2FreshAdmissionError,
    AnalysisV2RevenueSettlementFenceError,
    markAnalysisV2FreshAdmissionDispatched,
    reserveAnalysisV2FreshAdmission,
    type AnalysisV2FreshPlanSnapshot,
    type AnalysisV2FreshAdmissionErrorCode,
} from '@/lib/services/analysis/fresh-plan-admission';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { preflightTargetInputHash } from '@/lib/services/analysis/preflight-identity';
import {
    dispatchAnalysisV2Job,
    enqueueAnalysisV2FreshAdmissionTask,
    getAnalysisV2TasksConfig,
} from '@/lib/services/analysis/v2-tasks';
import {
    observeRoute,
    requestContext,
    type OperationalRequestContext,
} from '@/lib/observability/request';
import { operationalLogger } from '@/lib/observability/server';
import {
    AccountPrincipalAdmissionError,
    requireActiveE2eTestRunner,
} from '@/lib/services/identity/account-principal-store';
import { RevenueCostOperationStore } from '@/lib/services/analysis/revenue-cost-operation-store';

const revenueCostOperationStore = new RevenueCostOperationStore(supabaseAdmin);

const uuidSchema = z.string().uuid().transform(value => value.toLowerCase());
const requestBodySchema = z.object({
    planId: planIdSchema,
}).strict();

type EntitlementRouteContext = { params: Promise<{ preflightId: string }> };

const PREFLIGHT_COLUMNS = [
    'id',
    'user_id',
    'status',
    'expires_at',
    'target_instagram_id',
    'target_followers_count',
    'target_following_count',
    'access_mode',
    'capacity_required_plan_id',
    'required_plan_id',
    'launch_status_snapshot',
    'plan_cards_snapshot',
    'exclusion_decision',
    'excluded_instagram_id',
    'pricing_version',
    'pricing_snapshot',
    'consumed_request_id',
].join(', ');

const ERROR_STATUS: Readonly<Record<AnalysisV2EntitlementErrorCode, number>> = {
    ANALYSIS_V2_PREFLIGHT_NOT_FOUND: 404,
    ANALYSIS_V2_PREFLIGHT_NOT_READY: 409,
    ANALYSIS_V2_PREFLIGHT_EXPIRED: 410,
    ANALYSIS_V2_EXCLUSION_REQUIRED: 409,
    ANALYSIS_V2_PLAN_NOT_ALLOWED: 409,
    ANALYSIS_V2_ENTITLEMENT_CONFLICT: 409,
    ANALYSIS_ALREADY_IN_PROGRESS: 409,
    ANALYSIS_V2_AUTHORIZED_TEST_POLICY_INVALID: 503,
    ANALYSIS_V2_AUTHORIZED_TEST_POLICY_SCOPE_MISMATCH: 403,
    ANALYSIS_V2_AUTHORIZED_TEST_POLICY_CONFLICT: 409,
    ANALYSIS_V2_AUTHORIZED_TEST_POLICY_TOO_LATE: 409,
    ANALYSIS_V2_REVENUE_SETTLEMENT_PENDING: 503,
};

const FRESH_ADMISSION_ERROR_STATUS: Readonly<
Record<AnalysisV2FreshAdmissionErrorCode, number>
> = {
    ANALYSIS_V2_PREFLIGHT_NOT_FOUND: 404,
    ANALYSIS_V2_PREFLIGHT_NOT_READY: 409,
    ANALYSIS_V2_PREFLIGHT_EXPIRED: 410,
    ANALYSIS_V2_PLAN_NOT_ALLOWED: 409,
    ANALYSIS_V2_TARGET_NOT_FOUND: 409,
    ANALYSIS_V2_TARGET_PRIVATE: 409,
    ANALYSIS_V2_TARGET_MISMATCH: 409,
    ANALYSIS_V2_OVER_PLUS_CAPACITY: 409,
    ANALYSIS_V2_FRESH_PROFILE_UNAVAILABLE: 503,
};

const STRICT_REVENUE_SETTLEMENT_RETRY_AFTER_MS = 5_000;
const strictRevenueSettlementAdmissionSchema = z.discriminatedUnion('disposition', [
    z.object({ disposition: z.literal('not_applicable') }).strict(),
    z.object({ disposition: z.literal('replayable') }).strict(),
    z.object({ disposition: z.literal('pending') }).strict(),
    z.object({
        disposition: z.literal('ready'),
        admissionToken: uuidSchema,
    }).strict(),
]);

function entitlementError(code: AnalysisV2EntitlementErrorCode) {
    return NextResponse.json(
        { error: '분석 테스트 이용권을 사용할 수 없습니다.', code },
        { status: ERROR_STATUS[code] }
    );
}

function freshAdmissionError(
    code: AnalysisV2FreshAdmissionErrorCode,
    latestPlan: AnalysisV2FreshPlanSnapshot | null = null
) {
    return NextResponse.json(
        {
            error: '최신 계정 정보로 분석 가능 여부를 확인할 수 없습니다.',
            code,
            ...(latestPlan ? { latestPlan } : {}),
        },
        { status: FRESH_ADMISSION_ERROR_STATUS[code] }
    );
}

function strictRevenueSettlementPendingResponse(preflightId: string) {
    return NextResponse.json({
        schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
        preflightId,
        status: 'admission_pending',
        backgroundProcessing: true,
        retryAfterMs: STRICT_REVENUE_SETTLEMENT_RETRY_AFTER_MS,
    }, {
        status: 202,
        headers: { 'Retry-After': '5' },
    });
}

async function prepareStrictRevenueSettlementAdmission(input: {
    preflightId: string;
    userId: string;
    selectedPlanId: 'basic' | 'standard';
    entitlementJtiHash: string;
    serverTargetInputHash: string;
}): Promise<z.infer<typeof strictRevenueSettlementAdmissionSchema>> {
    const { data, error } = await supabaseAdmin.rpc(
        'prepare_analysis_v2_authorized_revenue_settlement_admission',
        {
            p_preflight_id: input.preflightId,
            p_user_id: input.userId,
            p_selected_plan_id: input.selectedPlanId,
            p_entitlement_jti_hash: input.entitlementJtiHash,
            p_server_target_input_hash: input.serverTargetInputHash,
        },
    );
    if (error) {
        if (error.message === ANALYSIS_V2_REVENUE_SETTLEMENT_FENCE_CODE) {
            throw new AnalysisV2RevenueSettlementFenceError();
        }
        if (
            typeof error.message === 'string'
            && ANALYSIS_V2_FRESH_ADMISSION_ERROR_CODES.includes(
                error.message as AnalysisV2FreshAdmissionErrorCode
            )
        ) {
            throw new AnalysisV2FreshAdmissionError(
                error.message as AnalysisV2FreshAdmissionErrorCode
            );
        }
        throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
    }
    const parsed = strictRevenueSettlementAdmissionSchema.safeParse(data);
    if (!parsed.success) {
        throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
    }
    return parsed.data;
}

async function dispatchInitialJob(
    dispatcher: AnalysisV2InitialJobDispatcher,
    requestId: string,
    jobKey: Parameters<AnalysisV2InitialJobDispatcher>[1]
) {
    return dispatcher(requestId, jobKey);
}

async function handlePOST(
    request: Request,
    { params }: EntitlementRouteContext,
    context: OperationalRequestContext,
    devLive?: { user: User; approval: DevLiveApproval },
) {
    try {
        const { data: { user }, error: authError } = devLive
            ? { data: { user: devLive.user }, error: null }
            : await (await createClient()).auth.getUser();
        if (authError || !user) {
            return NextResponse.json(
                { error: '로그인이 필요합니다.', code: 'AUTHENTICATION_REQUIRED' },
                { status: 401 }
            );
        }
        let entitlementsEnabled = false;
        try {
            entitlementsEnabled = analysisTestEntitlementsEnabled();
            if (entitlementsEnabled) assertAnalysisTestEntitlementConfiguration();
        } catch {
            console.error('Analysis V2 test entitlement configuration is invalid.');
            return NextResponse.json(
                {
                    error: '분석 테스트 이용권 설정을 확인할 수 없습니다.',
                    code: 'TEST_ENTITLEMENTS_UNAVAILABLE',
                },
                { status: 503 }
            );
        }
        if (!entitlementsEnabled) {
            return NextResponse.json(
                {
                    error: '분석 테스트 이용권 기능이 비활성화되어 있습니다.',
                    code: 'TEST_ENTITLEMENTS_DISABLED',
                },
                { status: 503 }
            );
        }
        const parsedPreflightId = uuidSchema.safeParse((await params).preflightId);
        if (!parsedPreflightId.success) {
            return NextResponse.json(
                { error: '사전 점검 ID가 올바르지 않습니다.', code: 'INVALID_PREFLIGHT_ID' },
                { status: 400 }
            );
        }
        const preflightId = parsedPreflightId.data;

        let rawBody: unknown;
        try {
            rawBody = await request.json();
        } catch {
            return NextResponse.json(
                { error: '요청 형식이 올바르지 않습니다.', code: 'INVALID_REQUEST' },
                { status: 400 }
            );
        }
        const body = requestBodySchema.safeParse(rawBody);
        if (!body.success) {
            return NextResponse.json(
                { error: '요청 형식이 올바르지 않습니다.', code: 'INVALID_REQUEST' },
                { status: 400 }
            );
        }

        // The test entitlement is free-lane only; Pro is a paid-only plan.
        if (body.data.planId === 'pro') {
            return NextResponse.json(
                {
                    error: '선택한 플랜으로 분석 테스트 이용권을 사용할 수 없습니다.',
                    code: 'PLAN_SELECTION_UNAVAILABLE',
                },
                { status: 409 }
            );
        }

        if (devLive && body.data.planId !== devLive.approval.planId) {
            return entitlementError('ANALYSIS_V2_PLAN_NOT_ALLOWED');
        }

        try {
            // The Dev-only grant authorizes the analysis plan after the existing
            // Basic Kakao runner has been authenticated by the Dev gate.
            await requireActiveE2eTestRunner(user, devLive ? DEV_LIVE_RUNNER_PLAN : body.data.planId);
        } catch (accountError) {
            if (accountError instanceof AccountPrincipalAdmissionError) {
                return NextResponse.json(
                    {
                        error: '이 계정은 현재 사용할 수 없습니다.',
                        code: accountError.code,
                    },
                    { status: 403 },
                );
            }
            return NextResponse.json(
                {
                    error: '분석 테스트 이용권을 사용할 수 없습니다.',
                    code: 'TEST_ENTITLEMENTS_UNAVAILABLE',
                },
                { status: 503 },
            );
        }

        const entitlementScope = { preflightId, userId: user.id, planId: body.data.planId };
        const entitlementToken = devLive
            ? createAnalysisTestEntitlement({ ...entitlementScope, nonce: devLive.approval.nonce })
            : request.headers.get('x-analysis-test-entitlement');
        if (!entitlementToken) {
            return NextResponse.json(
                { error: '유효한 분석 테스트 이용권이 필요합니다.', code: 'INVALID_ENTITLEMENT' },
                { status: 403 }
            );
        }

        const entitlement = verifyAnalysisTestEntitlement(entitlementToken, entitlementScope);
        if (!entitlement) {
            return NextResponse.json(
                { error: '유효한 분석 테스트 이용권이 필요합니다.', code: 'INVALID_ENTITLEMENT' },
                { status: 403 }
            );
        }
        const entitlementJtiHash = hashAnalysisTestEntitlementJti(entitlement.nonce);
        const preflightQuery = await supabaseAdmin
            .from('analysis_preflights')
            .select(PREFLIGHT_COLUMNS)
            .eq('id', preflightId)
            .eq('user_id', user.id)
            .maybeSingle();
        if (preflightQuery.error) {
            throw new Error('ANALYSIS_V2_ENTITLEMENT_ROUTE_ERROR: preflight read failed.');
        }
        if (!preflightQuery.data) {
            return entitlementError('ANALYSIS_V2_PREFLIGHT_NOT_FOUND');
        }

        const row = preflightQuery.data as unknown as AnalysisV2PreflightRow;
        if (row.id !== preflightId || row.user_id !== user.id.toLowerCase()) {
            return entitlementError('ANALYSIS_V2_PREFLIGHT_NOT_FOUND');
        }

        if (devLive && row.target_instagram_id !== devLive.approval.targetInstagramId) {
            return entitlementError('ANALYSIS_V2_PREFLIGHT_NOT_FOUND');
        }

        const validatedPreflight = validatePreflightForTestEntitlement(
            row,
            body.data.planId,
            { deferPlanSelectionToFreshAdmission: true }
        );
        let providerExecutionPolicy;
        try {
            providerExecutionPolicy = devLive ? null : configuredAuthorizedTestProviderPolicy(
                {
                    targetUsername: row.target_instagram_id,
                    ownerUserId: user.id,
                }
            );
        } catch {
            console.error('Authorized analysis test provider policy is invalid.');
            return NextResponse.json(
                {
                    error: '분석 테스트 공급자 설정을 확인할 수 없습니다.',
                    code: 'TEST_PROVIDER_POLICY_UNAVAILABLE',
                },
                { status: 503 }
            );
        }

        let analysisTasksConfig;
        if (validatedPreflight.state === 'ready') {
            try {
                analysisTasksConfig = getAnalysisV2TasksConfig();
                if (!analysisTasksConfig) {
                    throw new Error('queue disabled');
                }
            } catch {
                console.error('Analysis V2 task queue configuration is unavailable.');
                return NextResponse.json(
                    { error: '분석 작업 큐를 사용할 수 없습니다.', code: 'QUEUE_UNAVAILABLE' },
                    { status: 503 }
                );
            }
        }

        const strictRevenueCohort = (
            (body.data.planId === 'basic' || body.data.planId === 'standard')
            && providerExecutionPolicy?.mode === 'test_operation_split'
            && providerExecutionPolicy.policyVersion === 'authorized-free-e2e-v1'
        );

        let serverTargetInputHash: string | null = null;
        if (strictRevenueCohort && validatedPreflight.state === 'ready') {
            try {
                serverTargetInputHash = preflightTargetInputHash(row.target_instagram_id);
            } catch {
                console.error('Authorized analysis test target identity is unavailable.');
                return NextResponse.json(
                    {
                        error: '분석 테스트 대상 확인을 사용할 수 없습니다.',
                        code: 'TEST_ENTITLEMENTS_UNAVAILABLE',
                    },
                    { status: 503 },
                );
            }
        }

        let admissionToken: string | null = null;
        let strictRevenueSettlementPrepared = false;
        let strictRevenueSettlementReplayable = false;
        if (strictRevenueCohort && validatedPreflight.state === 'ready') {
            const selectedPlanId = body.data.planId;
            if (selectedPlanId !== 'basic' && selectedPlanId !== 'standard') {
                throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
            }
            const settlement = await prepareStrictRevenueSettlementAdmission({
                preflightId,
                userId: user.id,
                selectedPlanId,
                entitlementJtiHash,
                serverTargetInputHash: serverTargetInputHash!,
            });
            if (settlement.disposition === 'pending') {
                return strictRevenueSettlementPendingResponse(preflightId);
            }
            if (settlement.disposition === 'replayable') {
                strictRevenueSettlementReplayable = true;
                strictRevenueSettlementPrepared = true;
            }
            if (settlement.disposition === 'ready') {
                admissionToken = settlement.admissionToken;
                strictRevenueSettlementPrepared = true;
            }
        }

        if (
            validatedPreflight.state === 'ready'
            && admissionToken === null
            && !strictRevenueSettlementReplayable
        ) {
            const admission = await reserveAnalysisV2FreshAdmission(supabaseAdmin, {
                preflightId,
                userId: user.id,
                selectedPlanId: body.data.planId,
                entitlementJtiHash,
            });
            if (admission.state === 'pending') {
                if (admission.shouldEnqueue) {
                    const dispatch = {
                        preflightId,
                        userId: user.id,
                        generation: admission.generation,
                        dispatchGeneration: admission.dispatchGeneration,
                        dispatchToken: admission.dispatchToken!,
                    };
                    try {
                        await enqueueAnalysisV2FreshAdmissionTask({
                            preflightId,
                            generation: admission.generation,
                            dispatchGeneration: admission.dispatchGeneration,
                            dispatchToken: admission.dispatchToken!,
                            workloadRole: 'paid',
                        }, { config: analysisTasksConfig! });
                    } catch (error) {
                        // Retain every accepted-work fence, including typed terminal responses:
                        // the task service can commit before returning its response. Maintenance
                        // must reconcile this exact generation/token rather than allowing an idle
                        // transition to strand the paid admission.
                        console.error('Analysis V2 fresh admission dispatch failed.');
                        return NextResponse.json(
                            {
                                error: '최신 계정 확인 작업을 시작할 수 없습니다.',
                                code: 'QUEUE_UNAVAILABLE',
                            },
                            { status: 503 }
                        );
                    }
                    try {
                        await markAnalysisV2FreshAdmissionDispatched(
                            supabaseAdmin,
                            dispatch
                        );
                    } catch {
                        console.error('Analysis V2 fresh admission dispatch mark failed.');
                        return NextResponse.json(
                            {
                                error: '최신 계정 확인 작업 상태를 확정할 수 없습니다.',
                                code: 'QUEUE_UNAVAILABLE',
                            },
                            { status: 503 }
                        );
                    }
                    if (!devLive) operationalLogger.emit({
                        event: 'analysis_v2.fresh_admission_enqueued',
                        severity: 'info',
                        fields: {
                            ...context,
                            user_id: user.id,
                            preflight_id: preflightId,
                            plan_id: body.data.planId,
                            operation: 'fresh_admission',
                            disposition: 'enqueued',
                        },
                    });
                }
                return NextResponse.json({
                    schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
                    preflightId,
                    status: 'admission_pending',
                    backgroundProcessing: true,
                    retryAfterMs: 1_000,
                }, {
                    status: 202,
                    headers: { 'Retry-After': '1' },
                });
            }
            if (admission.state === 'blocked') {
                return freshAdmissionError(admission.errorCode, admission.snapshot);
            }
            if (!admission.selectedPlanAllowed) {
                return freshAdmissionError(
                    'ANALYSIS_V2_PLAN_NOT_ALLOWED',
                    admission.snapshot
                );
            }
            admissionToken = admission.admissionToken;
        }

        // The first prepare call avoids re-reserving an already-completed
        // strict admission. If this request just received a ready admission,
        // run it again to close the worker/route race before consumption.
        if (
            strictRevenueCohort
            && validatedPreflight.state === 'ready'
            && !strictRevenueSettlementPrepared
            && !strictRevenueSettlementReplayable
        ) {
            const selectedPlanId = body.data.planId;
            if (selectedPlanId !== 'basic' && selectedPlanId !== 'standard') {
                throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
            }
            const settlement = await prepareStrictRevenueSettlementAdmission({
                preflightId,
                userId: user.id,
                selectedPlanId,
                entitlementJtiHash,
                serverTargetInputHash: serverTargetInputHash!,
            });
            if (settlement.disposition === 'pending') {
                return strictRevenueSettlementPendingResponse(preflightId);
            }
            if (settlement.disposition === 'replayable') {
                strictRevenueSettlementReplayable = true;
                admissionToken = null;
            } else if (settlement.disposition === 'not_applicable') {
                // A competing request may have consumed the exact token after
                // reserve returned. Keep that token and let the durable
                // consume RPC return its existing request idempotently.
                if (admissionToken === null) {
                    throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
                }
            } else if (settlement.disposition !== 'ready') {
                throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
            } else {
                admissionToken = settlement.admissionToken;
            }
        }

        if (
            strictRevenueCohort
            && validatedPreflight.state === 'ready'
            && admissionToken === null
            && !strictRevenueSettlementReplayable
        ) {
            throw new Error('ANALYSIS_V2_REVENUE_SETTLEMENT_ADMISSION_ERROR');
        }

        const consumed = await consumeAnalysisV2TestEntitlement(supabaseAdmin, {
            preflightId,
            userId: user.id,
            selectedPlanId: body.data.planId,
            entitlementJtiHash,
            admissionToken,
            ...(providerExecutionPolicy ? {
                targetUsername: row.target_instagram_id,
                providerExecutionPolicy,
            } : {}),
        });

        // A terminal entitlement replay is a read of its durable outcome, not
        // a fresh admission. In particular, it must never replay begin against
        // a completed/failed/manual-review revenue lineage.
        const terminal = consumed.requestStatus === 'completed'
            || consumed.requestStatus === 'failed';
        // This remains opt-in for the signed Basic/Standard test cohort. The
        // SQL begin RPC locks the consumed lineage before any job can dispatch;
        // Plus and ordinary production paths retain zero revenue RPCs.
        if (strictRevenueCohort && !terminal) {
            try {
                const begun = await revenueCostOperationStore.begin({
                    requestId: consumed.requestId,
                });
                if (begun.disposition !== 'begun') {
                    throw new Error('ANALYSIS_V2_REVENUE_LEDGER_BEGIN_CONFLICT');
                }
                await revenueCostOperationStore.activateDispatchGuard({
                    requestId: consumed.requestId,
                    jobKey: consumed.initialJobKey,
                });
            } catch {
                // begin is after entitlement consumption. A definite error or
                // an ambiguous transport result must never leave the consumed
                // job recoverable for later scheduler delivery. The durable
                // guard quarantines the request (and marks a proven parent for
                // review) whenever the database can observe it.
                try {
                    await revenueCostOperationStore.quarantineDispatch({
                        requestId: consumed.requestId,
                        jobKey: consumed.initialJobKey,
                    });
                } catch {
                    // The caller still fails closed: no provider task is
                    // dispatched even if the quarantine RPC itself is down.
                }
                console.error('Analysis V2 revenue ledger begin was not durably confirmed.');
                return NextResponse.json(
                    { error: '분석 작업을 안전하게 시작할 수 없습니다.', code: 'ANALYSIS_START_FAILED' },
                    { status: 503 },
                );
            }
        }

        let dispatchOutcome: unknown;
        if (!terminal) {
            try {
                dispatchOutcome = await dispatchInitialJob(
                    dispatchAnalysisV2Job,
                    consumed.requestId,
                    consumed.initialJobKey
                );
            } catch {
                // The transaction already persisted a recoverable outbox job. A replay
                // uses the same request and job key instead of consuming another token.
                console.error('Analysis V2 initial job dispatch failed.');
                return NextResponse.json(
                    { error: '분석 작업 큐를 사용할 수 없습니다.', code: 'QUEUE_UNAVAILABLE' },
                    { status: 503 }
                );
            }
        }

        if (!terminal && !devLive) {
            operationalLogger.emit({
                event: 'analysis_v2.request_queued',
                severity: 'info',
                fields: {
                    ...context,
                    user_id: user.id,
                    preflight_id: preflightId,
                    analysis_request_id: consumed.requestId,
                    job_key: consumed.initialJobKey,
                    plan_id: body.data.planId,
                    operation: 'entitlement',
                    disposition: dispatchOutcome === 'already_dispatched' ? 'exists' : 'enqueued',
                },
            });
        }

        const responseStatus = consumed.requestStatus === 'pending'
            ? 'queued'
            : consumed.requestStatus;
        const backgroundProcessing = consumed.requestStatus === 'pending'
            ? true
            : consumed.backgroundProcessing;

        return NextResponse.json({
            schemaVersion: ANALYSIS_V2_SCHEMA_VERSION,
            requestId: consumed.requestId,
            status: responseStatus,
            backgroundProcessing,
        }, { status: consumed.created ? 201 : 200 });
    } catch (error) {
        if (error instanceof AnalysisV2RevenueSettlementFenceError) {
            return NextResponse.json(
                {
                    error: '분석 테스트 대상 확인을 사용할 수 없습니다.',
                    code: 'TEST_ENTITLEMENTS_UNAVAILABLE',
                },
                { status: 503 },
            );
        }
        if (error instanceof AnalysisV2FreshAdmissionError) {
            return freshAdmissionError(error.code);
        }
        if (
            error instanceof AnalysisV2EntitlementConsumptionError
            && error.code === 'ANALYSIS_V2_REVENUE_SETTLEMENT_PENDING'
        ) {
            // A draining older route can reach the DB gate after its previous
            // prepare. Preserve the bounded retry contract; it has not
            // consumed an entitlement or created a new provider generation.
            return strictRevenueSettlementPendingResponse(
                uuidSchema.parse((await params).preflightId)
            );
        }
        if (error instanceof AnalysisV2EntitlementConsumptionError) {
            return entitlementError(error.code);
        }
        // Deliberately omit request headers and error details: they may contain credentials.
        console.error('Analysis V2 test entitlement consumption failed.');
        return NextResponse.json(
            { error: '분석 요청 생성에 실패했습니다.', code: 'ANALYSIS_START_FAILED' },
            { status: 500 }
        );
    }
}

export async function POST(
    request: Request,
    routeContext: EntitlementRouteContext,
) {
    if (isDevLiveAnalysisRequest(request)) {
        return withDevLiveApproval(request, (user, approval) => handlePOST(
            request,
            routeContext,
            requestContext(request, '/api/analysis/preflight/[preflightId]/entitle'),
            { user, approval },
        ), (await routeContext.params).preflightId);
    }
    if (shouldHandleDevUiRequest(request)) {
        return NextResponse.json({ code: 'DEV_UI_ROUTE_DISABLED' }, { status: 403 });
    }
    return observeRoute(
        request,
        '/api/analysis/preflight/[preflightId]/entitle',
        context => handlePOST(request, routeContext, context),
    );
}
