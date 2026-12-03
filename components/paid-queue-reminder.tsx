'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { primaryCls } from '@/components/case-ui';
import { PAID_EARLYBIRD_PLAN_IDS } from '@/lib/domain/earlybird/catalog';
import styles from './paid-queue-reminder.module.css';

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
    const title = useRef<HTMLHeadingElement>(null);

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
        if (order && dialog.current && !dialog.current.open) {
            dialog.current.showModal();
            title.current?.focus({ preventScroll: true });
        }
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
            className={`${styles.dialog} anim-sheet-rise`}
        >
            <div className={styles.message}>
                <span className={styles.radar} aria-hidden="true" />
                <button
                    type="button"
                    className={styles.close}
                    aria-label="닫기"
                    onClick={() => dialog.current?.close()}
                >
                    <span aria-hidden="true" />
                </button>
                <h2 ref={title} id="paid-queue-reminder-title" tabIndex={-1} className={styles.title}>
                    아직 분석<br />{' '}대기 중이에요
                </h2>
                <p id="paid-queue-reminder-description" className={styles.description}>
                    화면을 닫아도 내 차례가 되면 자동으로 분석을 시작해요.
                </p>
            </div>
            <div className={styles.footer}>
                <Link href={href} prefetch={false} onClick={dismiss} className={`${primaryCls} ${styles.action}`}>
                    대기 화면 보기
                    <span className={styles.arrow} aria-hidden="true" />
                </Link>
            </div>
        </dialog>
    );
}
