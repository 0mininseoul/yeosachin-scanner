'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { primaryCls } from '@/components/case-ui';
import { PAID_EARLYBIRD_PLAN_IDS } from '@/lib/domain/earlybird/catalog';

const responseSchema = z.object({
    order: z.object({
        orderId: z.string().uuid(),
        planId: z.enum(PAID_EARLYBIRD_PLAN_IDS),
    }).nullable(),
});

function reminderKey(orderId: string) {
    return `paid-queue-reminder:${orderId}`;
}

function dismissedInThisTab(orderId: string) {
    try {
        return sessionStorage.getItem(reminderKey(orderId)) === 'dismissed';
    } catch {
        return false;
    }
}

export function PaidQueueReminder() {
    const [order, setOrder] = useState<z.infer<typeof responseSchema>['order']>(null);
    const dialog = useRef<HTMLDialogElement>(null);

    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            try {
                const response = await fetch('/api/earlybird/orders/latest?view=waiting', {
                    cache: 'no-store',
                    signal: controller.signal,
                });
                if (!response.ok) return;
                const parsed = responseSchema.safeParse(await response.json());
                if (controller.signal.aborted || !parsed.success || !parsed.data.order) return;
                if (!dismissedInThisTab(parsed.data.order.orderId)) setOrder(parsed.data.order);
            } catch {
                // Landing stays usable when the optional reminder cannot be loaded.
            }
        }
        void load();
        return () => controller.abort();
    }, []);

    useEffect(() => {
        if (order && dialog.current && !dialog.current.open) dialog.current.showModal();
    }, [order]);

    if (!order) return null;
    const { orderId, planId } = order;
    const href = `/earlybird?${new URLSearchParams({ plan: planId, orderId })}`;

    function dismiss() {
        try {
            sessionStorage.setItem(reminderKey(orderId), 'dismissed');
        } catch {
            // The current reminder can still be closed without browser storage.
        }
        setOrder(null);
    }

    return (
        <dialog
            ref={dialog}
            onClose={dismiss}
            aria-labelledby="paid-queue-reminder-title"
            aria-describedby="paid-queue-reminder-description"
            className="m-auto w-[calc(100%_-_2.5rem)] max-w-sm border border-line bg-ink-2 p-6 text-fg shadow-2xl backdrop:bg-ink/80"
        >
            <div className="flex items-start justify-between gap-3">
                <h2 id="paid-queue-reminder-title" className="text-xl font-extrabold tracking-tight">
                    아직 분석 대기 중이에요
                </h2>
                <button
                    type="button"
                    className="shrink-0 px-2 py-1 text-sm font-semibold text-fg-dim hover:text-fg"
                    onClick={() => dialog.current?.close()}
                >
                    닫기
                </button>
            </div>
            <p id="paid-queue-reminder-description" className="mt-3 text-sm leading-relaxed text-fg-dim">
                내 차례가 되면 자동으로 분석을 시작해요.
            </p>
            <Link href={href} prefetch={false} onClick={dismiss} className={`mt-5 ${primaryCls}`}>
                대기 화면 보기
            </Link>
        </dialog>
    );
}
