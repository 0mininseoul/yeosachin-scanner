import { after, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { classifyClientDevice } from '@/lib/services/admin/client-signals';
import { handleDevUiCheckoutCreate, shouldHandleDevUiRequest, withDevUiSession } from '@/lib/services/dev-ui/routes';
import {
    earlybirdCheckoutRecoveryRequestSchema,
    earlybirdCheckoutRequestSchema,
    isJsonRequest,
    isSameOriginMutation,
} from '@/lib/services/earlybird/contracts';
import {
    createEarlybirdCheckout,
    EarlybirdCheckoutDisclosureChangedError,
    EarlybirdCheckoutRecoveryError,
    EarlybirdSoldOutError,
    EarlybirdWaitlistRequiredError,
    loadCurrentEarlybirdCheckoutPhone,
    recoverEarlybirdCheckout,
} from '@/lib/services/earlybird/checkout';
import { EarlybirdPersistenceError, earlybirdStore } from '@/lib/services/earlybird/store';
import {
    AccountPrincipalAdmissionError,
    requireActiveAccountClassification,
} from '@/lib/services/identity/account-principal-store';
import {
    EARLYBIRD_PLAN_CATALOG,
    isPaidEarlybirdPlanId,
    PLAN_NAMES,
} from '@/lib/domain/earlybird/catalog';
import type { PlanId } from '@/lib/domain/analysis/plan-catalog';
import { preflightStore } from '@/lib/services/analysis/preflight';
import {
    observeRoute,
    suppressOperationalObservation,
    type OperationalRequestContext,
} from '@/lib/observability/request';
import {
    flushOperationalLogs,
    operationalLogger,
} from '@/lib/observability/server';
import { demoResponseHeaders, isDemoOperator } from '@/lib/services/demo-analysis/demo-analysis';
import { demoAnalysisStore } from '@/lib/services/demo-analysis/store';
import { buildEarlybirdCheckoutContinuationUrl } from '@/lib/services/earlybird/checkout-continuation';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function errorResponse(
    status: number,
    code: string,
    error: string,
    subreason?: 'STALE_PRICING_LINEAGE' | 'SUPERSEDED_LINEAGE',
): NextResponse {
    return NextResponse.json({
        code,
        error,
        ...(subreason ? { subreason } : {}),
    }, { status });
}

/** Demo rejections intentionally bypass operational and commercial instrumentation. */
function silentDemoErrorResponse(status: number, code: string, error: string): NextResponse {
    return NextResponse.json({
        code: code.slice(0, 64),
        error: error.slice(0, 200),
    }, { status, headers: demoResponseHeaders() });
}

function persistenceErrorResponse(error: EarlybirdPersistenceError): NextResponse {
    if (error.code === 'CHECKOUT_PHONE_REQUIRED') {
        return errorResponse(
            409,
            error.code,
            '카카오 계정의 전화번호 동의 정보를 확인한 뒤 다시 로그인해주세요.'
        );
    }
    if (error.code === 'EARLYBIRD_CHECKOUT_ACTIVE_PENDING_LINEAGE') {
        return errorResponse(
            409,
            error.code,
            '기존 결제창의 처리 상태를 먼저 확인해주세요.',
            error.subreason,
        );
    }
    if (error.code === 'EARLYBIRD_CHECKOUT_CANCELLED_UNRESOLVED_LINEAGE') {
        return errorResponse(
            409,
            error.code,
            '이전 결제 요청의 처리 상태를 먼저 확인해주세요. 새 결제를 만들 수 없습니다.',
            error.subreason,
        );
    }
    if (error.code === 'EARLYBIRD_PRICING_REFRESH_REQUIRED') {
        return errorResponse(
            409,
            error.code,
            '가격이 변경되어 대상 계정을 다시 확인해주세요.'
        );
    }
    if (error.code === 'PLAN_UPGRADE_REQUIRED'
        || error.code === 'PLAN_SELECTION_UNAVAILABLE'
        || error.code === 'EARLYBIRD_ORDER_CONFLICT') {
        return errorResponse(409, error.code, '선택한 플랜으로 사전 구매할 수 없습니다.');
    }
    if (error.code === 'PREFLIGHT_NOT_VALID' || error.code === 'PREFLIGHT_NOT_LATEST') {
        return errorResponse(409, error.code, '최신 사전 점검을 다시 확인해주세요.');
    }
    return errorResponse(503, 'EARLYBIRD_UNAVAILABLE', '사전 구매 접수를 잠시 후 다시 시도해주세요.');
}

function checkoutErrorCode(code: string): string {
    if (code === 'UNAUTHORIZED' || code === 'ACCOUNT_ADMISSION_DENIED') {
        return 'UNAUTHORIZED';
    }
    if (code === 'EARLYBIRD_UNAVAILABLE') return 'INTERNAL_ERROR';
    return 'VALIDATION_ERROR';
}

function scheduleCheckoutEvent(input: {
    context: OperationalRequestContext;
    userId: string;
    preflightId: string;
    planId: PlanId;
    orderId?: string;
    created?: boolean;
    status?: number;
    errorCode?: string;
}): void {
    const amountKrw = isPaidEarlybirdPlanId(input.planId)
        ? EARLYBIRD_PLAN_CATALOG[input.planId].earlybirdAmountKrw
        : undefined;
    const success = Boolean(input.orderId);
    let emitted = false;
    const emitCheckoutEvent = (targetInstagramId?: string): void => {
        if (emitted) return;
        emitted = true;
        operationalLogger.emit({
            event: success ? 'earlybird.checkout_created' : 'earlybird.checkout_failed',
            severity: success ? 'info' : (input.status ?? 500) >= 500 ? 'error' : 'warn',
            fields: {
                ...input.context,
                user_id: input.userId,
                preflight_id: input.preflightId,
                ...(input.orderId ? { order_id: input.orderId } : {}),
                ...(targetInstagramId ? { target_instagram_id: targetInstagramId } : {}),
                plan_id: input.planId,
                ...(amountKrw === undefined ? {} : { amount_krw: amountKrw }),
                operation: 'checkout',
                disposition: success
                    ? input.created ? 'accepted' : 'exists'
                    : 'rejected',
                ...(input.errorCode ? { error_code: input.errorCode } : {}),
            },
        });
    };
    const emitBackgroundEvent = async (): Promise<void> => {
        let targetInstagramId: string | undefined;
        try {
            const preflight = await preflightStore.findForOwner(
                input.preflightId,
                input.userId,
            );
            targetInstagramId = preflight?.readySnapshot?.target.username;
        } catch {
            // Checkout observability remains best-effort and must not affect the response.
        }

        try {
            emitCheckoutEvent(targetInstagramId);
        } finally {
            await flushOperationalLogs();
        }
    };

    try {
        after(emitBackgroundEvent);
    } catch {
        try {
            // The route-level observer will flush this bounded event with the response.
            emitCheckoutEvent();
        } catch {
            // Observability must never alter an already-decided checkout response.
        }
    }
}

async function handlePOST(
    request: Request,
    context: OperationalRequestContext,
): Promise<NextResponse> {
    const state: {
        userId?: string;
        preflightId?: string;
        planId?: PlanId;
    } = {};
    const failed = (status: number, code: string, error: string): NextResponse => {
        const amountKrw = state.planId && isPaidEarlybirdPlanId(state.planId)
            ? EARLYBIRD_PLAN_CATALOG[state.planId].earlybirdAmountKrw
            : undefined;
        operationalLogger.emit({
            event: 'earlybird.checkout_failed',
            severity: status >= 500 ? 'error' : 'warn',
            fields: {
                ...context,
                ...(state.userId ? { user_id: state.userId } : {}),
                ...(state.preflightId ? { preflight_id: state.preflightId } : {}),
                ...(state.planId ? { plan_id: state.planId } : {}),
                ...(amountKrw === undefined ? {} : { amount_krw: amountKrw }),
                operation: 'checkout',
                disposition: 'rejected',
                error_code: checkoutErrorCode(code),
            },
        });
        return errorResponse(status, code, error);
    };

    if (!isSameOriginMutation(request)) {
        return failed(403, 'FORBIDDEN_ORIGIN', '허용되지 않은 요청입니다.');
    }
    if (!isJsonRequest(request)) {
        return failed(415, 'UNSUPPORTED_MEDIA_TYPE', 'JSON 요청이 필요합니다.');
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
        return failed(401, 'UNAUTHORIZED', '로그인이 필요합니다.');
    }
    state.userId = user.id;
    try {
        await requireActiveAccountClassification(user.id);
    } catch (error) {
        if (error instanceof AccountPrincipalAdmissionError) {
            return failed(403, error.code, '이 계정은 현재 사용할 수 없습니다.');
        }
        return failed(503, 'EARLYBIRD_UNAVAILABLE', '사전 구매 접수를 잠시 후 다시 시도해주세요.');
    }

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return failed(400, 'INVALID_REQUEST', '요청 형식이 올바르지 않습니다.');
    }
    const rawPreflightId = body && typeof body === 'object'
        ? Reflect.get(body, 'preflightId')
        : undefined;
    const demo = typeof rawPreflightId === 'string' && UUID_PATTERN.test(rawPreflightId)
        ? await demoAnalysisStore.findForOwner(rawPreflightId, user.id)
        : null;
    if (demo) {
        if (!isDemoOperator(user.id)) {
            return suppressOperationalObservation(silentDemoErrorResponse(404, 'NOT_FOUND', '사전 점검 요청을 찾을 수 없습니다.'));
        }
        const demoParsed = earlybirdCheckoutRequestSchema.safeParse(body);
        if (!demoParsed.success) {
            return suppressOperationalObservation(silentDemoErrorResponse(400, 'DISCLOSURE_REQUIRED', '필수 안내에 동의해주세요.'));
        }
        if (demoParsed.data.planId !== 'standard') {
            return suppressOperationalObservation(silentDemoErrorResponse(409, 'PLAN_SELECTION_UNAVAILABLE', '선택한 플랜으로 사전 구매할 수 없습니다.'));
        }
        let started: Awaited<ReturnType<typeof demoAnalysisStore.startForOwner>>;
        try {
            started = await demoAnalysisStore.startForOwner(demo.id, user.id);
        } catch {
            return suppressOperationalObservation(silentDemoErrorResponse(
                409,
                'PREFLIGHT_NOT_VALID',
                '최신 사전 점검을 다시 확인해주세요.'
            ));
        }
        if (!started) {
            return suppressOperationalObservation(silentDemoErrorResponse(409, 'PREFLIGHT_NOT_VALID', '최신 사전 점검을 다시 확인해주세요.'));
        }
        return suppressOperationalObservation(NextResponse.json(
            { nextUrl: `/progress/${started.id}` },
            { status: 200, headers: demoResponseHeaders() }
        ));
    }
    const parsed = earlybirdCheckoutRequestSchema.safeParse(body);
    if (!parsed.success) {
        return failed(400, 'DISCLOSURE_REQUIRED', '필수 안내에 동의해주세요.');
    }
    state.preflightId = parsed.data.preflightId;
    state.planId = parsed.data.planId;

    try {
        const result = await createEarlybirdCheckout({
            userId: user.id,
            preflightId: parsed.data.preflightId,
            planId: parsed.data.planId,
            disclosureVersion: parsed.data.disclosureVersion,
        });
        scheduleCheckoutEvent({
            context,
            userId: user.id,
            preflightId: parsed.data.preflightId,
            planId: parsed.data.planId,
            orderId: result.orderId,
            created: result.created,
        });
        const deviceLabel = classifyClientDevice(request.headers.get('user-agent'));
        if (deviceLabel) {
            // Short device summary for the operator console; fills only NULL
            // and never affects checkout.
            const orderId = result.orderId;
            const userId = user.id;
            after(async () => {
                try {
                    await supabaseAdmin.rpc('set_earlybird_order_client_device', {
                        p_order_id: orderId,
                        p_user_id: userId,
                        p_label: deviceLabel,
                    });
                } catch {
                    // Intentionally ignored.
                }
            });
        }
        return NextResponse.json({
            orderId: result.orderId,
            nextUrl: buildEarlybirdCheckoutContinuationUrl({
                orderId: result.orderId,
                planId: parsed.data.planId,
            }),
        }, { status: result.created ? 201 : 200 });
    } catch (error) {
        if (error instanceof EarlybirdCheckoutDisclosureChangedError) {
            return NextResponse.json({
                code: error.message,
                disclosureVersion: error.version,
            }, { status: 409 });
        }
        if (error instanceof EarlybirdWaitlistRequiredError) {
            scheduleCheckoutEvent({
                context,
                userId: user.id,
                preflightId: parsed.data.preflightId,
                planId: parsed.data.planId,
                status: 409,
                errorCode: 'VALIDATION_ERROR',
            });
            return errorResponse(
                409,
                error.message,
                parsed.data.planId === 'plus'
                    ? 'Plus 플랜은 대기 신청으로 접수해주세요.'
                    : `${PLAN_NAMES[parsed.data.planId]} 플랜 결제를 준비하고 있어요. 잠시 후 다시 시도해주세요.`,
            );
        }
        if (error instanceof EarlybirdSoldOutError) {
            scheduleCheckoutEvent({
                context,
                userId: user.id,
                preflightId: parsed.data.preflightId,
                planId: parsed.data.planId,
                status: 409,
                errorCode: 'VALIDATION_ERROR',
            });
            return errorResponse(
                409,
                error.message,
                '이 플랜의 얼리버드 물량이 모두 소진되었습니다.',
            );
        }
        if (error instanceof EarlybirdPersistenceError) {
            const response = persistenceErrorResponse(error);
            scheduleCheckoutEvent({
                context,
                userId: user.id,
                preflightId: parsed.data.preflightId,
                planId: parsed.data.planId,
                status: response.status,
                errorCode: response.status >= 500
                    ? 'INTERNAL_ERROR'
                    : 'VALIDATION_ERROR',
            });
            return response;
        }
        scheduleCheckoutEvent({
            context,
            userId: user.id,
            preflightId: parsed.data.preflightId,
            planId: parsed.data.planId,
            status: 503,
            errorCode: 'INTERNAL_ERROR',
        });
        return errorResponse(
            503,
            'EARLYBIRD_UNAVAILABLE',
            '사전 구매 접수를 잠시 후 다시 시도해주세요.',
        );
    }
}

async function handlePUT(request: Request): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return errorResponse(403, 'FORBIDDEN_ORIGIN', '허용되지 않은 요청입니다.');
    }
    if (!isJsonRequest(request)) {
        return errorResponse(415, 'UNSUPPORTED_MEDIA_TYPE', 'JSON 요청이 필요합니다.');
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
        return errorResponse(401, 'UNAUTHORIZED', '로그인이 필요합니다.');
    }
    try {
        await requireActiveAccountClassification(user.id);
    } catch (error) {
        if (error instanceof AccountPrincipalAdmissionError) {
            return errorResponse(403, error.code, '이 계정은 현재 사용할 수 없습니다.');
        }
        return errorResponse(
            503,
            'EARLYBIRD_UNAVAILABLE',
            '결제창을 다시 불러오지 못했습니다.',
        );
    }

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return errorResponse(400, 'INVALID_REQUEST', '요청 형식이 올바르지 않습니다.');
    }
    const parsed = earlybirdCheckoutRecoveryRequestSchema.safeParse(body);
    if (!parsed.success) {
        return errorResponse(400, 'INVALID_REQUEST', '요청 형식이 올바르지 않습니다.');
    }

    try {
        const ownerPreflight = await preflightStore.findForOwner(
            parsed.data.preflightId,
            user.id,
        );
        const currentPhone = await loadCurrentEarlybirdCheckoutPhone(user.id);
        const result = await recoverEarlybirdCheckout({
            userId: user.id,
            preflightId: parsed.data.preflightId,
            planId: parsed.data.planId,
            targetInstagramId: ownerPreflight?.readySnapshot?.target.username ?? null,
            currentPhone,
        });
        return NextResponse.json({
            orderId: result.orderId,
            nextUrl: buildEarlybirdCheckoutContinuationUrl({
                orderId: result.orderId,
                planId: result.planId,
            }),
        });
    } catch (error) {
        if (error instanceof EarlybirdCheckoutRecoveryError) {
            if (error.code === 'EARLYBIRD_CHECKOUT_RECOVERY_NOT_FOUND') {
                return errorResponse(404, error.code, '복구할 결제창이 없습니다.');
            }
            return errorResponse(
                409,
                error.code,
                '이 주문의 결제창을 다시 열 수 없습니다.'
            );
        }
        if (error instanceof EarlybirdPersistenceError) {
            return persistenceErrorResponse(error);
        }
        return errorResponse(
            503,
            'EARLYBIRD_UNAVAILABLE',
            '결제창을 다시 불러오지 못했습니다.'
        );
    }
}

/** Which plan this owner already has an open checkout for on the preflight. */
async function handleGET(request: Request): Promise<NextResponse> {
    const url = new URL(request.url);
    const preflightId = url.searchParams.get('preflightId');
    if (!preflightId || !UUID_PATTERN.test(preflightId)) {
        return errorResponse(400, 'INVALID_REQUEST', '요청 형식이 올바르지 않습니다.');
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
        return errorResponse(401, 'UNAUTHORIZED', '로그인이 필요합니다.');
    }
    try {
        await requireActiveAccountClassification(user.id);
    } catch (error) {
        if (error instanceof AccountPrincipalAdmissionError) {
            return errorResponse(403, error.code, '이 계정은 현재 사용할 수 없습니다.');
        }
        return errorResponse(503, 'EARLYBIRD_UNAVAILABLE', '결제 상태를 확인하지 못했습니다.');
    }

    try {
        const pendingPlanId = await earlybirdStore.findPayablePendingCheckoutPlan(
            user.id,
            preflightId,
        );
        const response = NextResponse.json({ pendingPlanId });
        response.headers.set('Cache-Control', 'no-store');
        return response;
    } catch {
        return errorResponse(503, 'EARLYBIRD_UNAVAILABLE', '결제 상태를 확인하지 못했습니다.');
    }
}

export async function GET(request: Request): Promise<NextResponse> {
    if (shouldHandleDevUiRequest(request)) return withDevUiSession(request, async () => new NextResponse(null, { status: 403 }));
    return observeRoute(
        request,
        '/api/earlybird/checkout',
        () => handleGET(request),
    );
}

export async function POST(request: Request): Promise<NextResponse> {
    if (shouldHandleDevUiRequest(request)) return handleDevUiCheckoutCreate(request);
    return observeRoute(
        request,
        '/api/earlybird/checkout',
        context => handlePOST(request, context),
    );
}

export async function PUT(request: Request): Promise<NextResponse> {
    if (shouldHandleDevUiRequest(request)) return withDevUiSession(request, async () => new NextResponse(null, { status: 403 }));
    return observeRoute(
        request,
        '/api/earlybird/checkout',
        () => handlePUT(request),
    );
}
