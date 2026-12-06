'use client';

import { useState } from 'react';
import {
    ADMIN_ORDER_HOLD_REASON_LABEL,
    adminOrderHoldReasonSchema,
    adminOrderHoldResponseSchema,
    type AdminOrderHold,
    type AdminOrderHoldReason,
    type AdminOrderHoldRequest,
} from '@/lib/contracts/admin-order-hold';
import { ConsoleRequestError, errorMessage, requestJson } from './console-data';
import { Card, ErrorNotice } from './console-ui';

const REASONS = adminOrderHoldReasonSchema.options;

function holdErrorMessage(caught: unknown): string {
    if (caught instanceof ConsoleRequestError && caught.status === 409) {
        return '지금 상태에서는 보류하거나 해제할 수 없습니다. 상세를 새로고침해 주세요.';
    }
    return errorMessage(caught, '보류 상태를 저장하지 못했습니다.');
}

/**
 * Operator hold for a paid order that stopped in manual review. Holding parks it as
 * "분석 보류": the order stays paid (revenue unchanged), nothing is refunded, and it
 * drops out of the 정밀 분석 필요 list and the paid-order alerts until it is released or
 * the order leaves this manual review (a resume, or a later stop that needs a new hold).
 */
export function OrderHoldControl({ orderId, hold, holdable, onChanged }: {
    orderId: string;
    hold: AdminOrderHold | null;
    holdable: boolean;
    onChanged: () => void;
}) {
    const [reason, setReason] = useState<AdminOrderHoldReason>('buyer_withdrawn');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    if (!hold && !holdable) return null;

    const submit = async (body: AdminOrderHoldRequest) => {
        setBusy(true);
        setError(null);
        try {
            await requestJson(`/api/admin/orders/${encodeURIComponent(orderId)}/hold`, adminOrderHoldResponseSchema, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            onChanged();
        } catch (caught) {
            setError(holdErrorMessage(caught));
            // Another operator or a resume may have changed the order; show where it stands.
            if (caught instanceof ConsoleRequestError && caught.status === 409) onChanged();
        } finally {
            setBusy(false);
        }
    };

    if (hold) {
        return <Card
            title="분석 보류"
            description={`${ADMIN_ORDER_HOLD_REASON_LABEL[hold.reason]} · ${new Date(hold.heldAt).toLocaleString('ko-KR')} 보류 · 환불 없음`}
            actions={<button type="button" className="ac-btn ac-btn--sm" disabled={busy}
                onClick={() => void submit({ action: 'release' })}>
                {busy ? '해제 중…' : '보류 해제'}
            </button>}
        ><ErrorNotice message={error} /></Card>;
    }

    return <Card
        title="분석 보류"
        description="정밀 분석 필요 목록과 알림에서 빼고 보류로 둡니다. 주문·결제 상태는 그대로이며 환불하지 않습니다."
        actions={<>
            <label className="ac-field">사유
                <select value={reason} disabled={busy}
                    onChange={event => setReason(adminOrderHoldReasonSchema.parse(event.target.value))}>
                    {REASONS.map(value => <option key={value} value={value}>{ADMIN_ORDER_HOLD_REASON_LABEL[value]}</option>)}
                </select>
            </label>
            <button type="button" className="ac-btn ac-btn--sm" disabled={busy}
                onClick={() => void submit({ action: 'hold', reason })}>
                {busy ? '보류 중…' : '분석 보류'}
            </button>
        </>}
    ><ErrorNotice message={error} /></Card>;
}
