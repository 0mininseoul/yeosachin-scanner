'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import styles from './sheet.module.css';

const FOCUSABLE = 'a[href], button:not([disabled]), summary, input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** A modal bottom sheet. Escape and the dimmed page close it, and focus returns to what opened it. */
export function CherrySheet({ open, titleId, onClose, children }: {
    open: boolean; titleId: string; onClose: () => void; children: ReactNode;
}) {
    const sheet = useRef<HTMLElement>(null);
    const close = useRef(onClose);
    useEffect(() => { close.current = onClose; }, [onClose]);

    useEffect(() => {
        if (!open) return;
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') close.current();
            if (event.key !== 'Tab' || !sheet.current) return;
            // Tab and Shift+Tab go round the sheet's own controls, never to the page behind it.
            const controls = [...sheet.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
            if (controls.length === 0) return;
            const [first, last] = [controls[0], controls[controls.length - 1]];
            const active = document.activeElement;
            const inside = active instanceof Node && sheet.current.contains(active);
            if (event.shiftKey ? !inside || active === first || active === sheet.current : !inside || active === last) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        };
        document.addEventListener('keydown', onKey);
        const overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        sheet.current?.focus();
        return () => {
            document.removeEventListener('keydown', onKey);
            document.body.style.overflow = overflow;
            if (opener?.isConnected) opener.focus();
        };
    }, [open]);

    if (!open) return null;
    return <div className={styles.layer}>
        <div className={styles.scrim} onClick={() => close.current()} aria-hidden="true" data-sheet-scrim />
        <section ref={sheet} className={styles.sheet} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
            <div className={styles.grab} aria-hidden="true" />
            {children}
        </section>
    </div>;
}
