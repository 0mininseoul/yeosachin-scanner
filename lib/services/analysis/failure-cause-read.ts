import 'server-only';

import { z } from 'zod';
import type { AdminOrderFailureCause } from '@/lib/contracts/admin-order-failure-cause';
import { observableAnalysisV2JobKey } from '@/lib/observability/schema';
import { supabaseAdmin } from '@/lib/supabase/admin';

// Reads the stored failure codes of paid orders through a service-role-only function
// (migration 20261208120000). The fulfillment summary code and the failure receipt table
// are not readable directly. Codes are returned as stored; callers categorize them.

const MAX_LOOKUPS = 50;
// The paid alert reads causes after it claims its outbox rows, inside the recovery sweep.
// A slow read must not hold those claims until they expire unsent, so it gives up early.
const LOOKUP_TIMEOUT_MS = 3_000;
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

const rowSchema = z.object({
    order_id: z.string().uuid(),
    alert_id: z.string().uuid().nullable(),
    fulfillment_error_code: z.string().nullable(),
    failure_error_code: z.string().nullable(),
    failed_job_key: z.string().nullable(),
    failed_at: z.string().nullable(),
});

export interface PaidAnalysisFailureCause extends AdminOrderFailureCause {
    orderId: string;
    alertId: string | null;
}

interface RpcResult {
    data: unknown;
    error: unknown;
}

function storedCode(value: string | null): string | null {
    return value && CODE.test(value) ? value : null;
}

function isoTime(value: string | null): string | null {
    if (!value) return null;
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * Failure codes of the given orders or paid-alert outbox rows. Returns an empty list on any
 * read problem: a cause is diagnostic and must not block the console or the alert.
 */
export async function loadPaidAnalysisFailureCauses(input: {
    orderIds?: readonly string[];
    alertIds?: readonly string[];
}): Promise<PaidAnalysisFailureCause[]> {
    const orderIds = [...new Set(input.orderIds ?? [])];
    const alertIds = [...new Set(input.alertIds ?? [])];
    if (!orderIds.length && !alertIds.length) return [];
    if (orderIds.length + alertIds.length > MAX_LOOKUPS) return [];
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const invocation = supabaseAdmin.rpc('load_paid_analysis_failure_causes_v1', {
            p_order_ids: orderIds.length ? orderIds : null,
            p_alert_ids: alertIds.length ? alertIds : null,
        }) as { abortSignal?: (signal: AbortSignal) => PromiseLike<RpcResult> } & PromiseLike<RpcResult>;
        const pending = typeof invocation.abortSignal === 'function'
            ? invocation.abortSignal(controller.signal)
            : invocation;
        const response = await Promise.race([
            Promise.resolve(pending),
            new Promise<null>(resolve => {
                timer = setTimeout(() => {
                    controller.abort();
                    resolve(null);
                }, LOOKUP_TIMEOUT_MS);
            }),
        ]);
        if (!response) return [];
        const { data, error } = response;
        if (error) return [];
        const rows = z.array(rowSchema).safeParse(data ?? []);
        if (!rows.success) return [];
        return rows.data.map(row => ({
            orderId: row.order_id,
            alertId: row.alert_id,
            fulfillmentErrorCode: storedCode(row.fulfillment_error_code),
            failureErrorCode: storedCode(row.failure_error_code),
            failedJobKey: observableAnalysisV2JobKey(row.failed_job_key),
            failedAt: isoTime(row.failed_at),
        }));
    } catch {
        return [];
    } finally {
        if (timer) clearTimeout(timer);
    }
}
