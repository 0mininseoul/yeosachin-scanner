'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ApifyAccountCreditInventoryRow } from '@/lib/contracts/apify-account-credit-inventory';
import type { ApifyCredentialSlot } from '@/lib/services/instagram/providers/types';
import { AccountsView } from './accounts-view';
import { errorMessage, inventoryEnvelopeSchema, requestJson } from './console-data';

/** Apify account snapshot plus its two operator actions; both consoles' 'Apify 계정' menu reads it. */
export function useApifyInventory() {
    const [inventory, setInventory] = useState<readonly ApifyAccountCreditInventoryRow[] | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [busySlot, setBusySlot] = useState<ApifyCredentialSlot | null>(null);
    const [paidBusy, setPaidBusy] = useState(false);

    const load = useCallback(async () => {
        setLoadError(null);
        try {
            setInventory((await requestJson('/api/admin/apify-accounts', inventoryEnvelopeSchema)).inventory);
            setActionError(null);
        } catch (caught) {
            setInventory(null);
            setLoadError(errorMessage(caught, '계정 상태를 불러오지 못했습니다.'));
        }
    }, []);

    const toggle = useCallback(async (row: ApifyAccountCreditInventoryRow) => {
        setBusySlot(row.credentialSlot);
        setActionError(null);
        try {
            const body = await requestJson('/api/admin/apify-accounts', inventoryEnvelopeSchema, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ credentialSlot: row.credentialSlot, excluded: !row.manuallyExcluded }),
            });
            setInventory(body.inventory);
        } catch (caught) {
            setActionError(errorMessage(caught, '배차 상태를 저장하지 못했습니다.'));
        } finally {
            setBusySlot(null);
        }
    }, []);

    const refreshPaid = useCallback(async () => {
        setPaidBusy(true);
        setActionError(null);
        try {
            const body = await requestJson('/api/admin/apify-accounts', inventoryEnvelopeSchema, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'refresh-paid-secondary' }),
            });
            setInventory(body.inventory);
        } catch (caught) {
            setActionError(errorMessage(caught, '유료 계정 잔액을 새로고침하지 못했습니다.'));
            // The refresh may still have landed server-side; show the latest snapshot.
            void load();
        } finally {
            setPaidBusy(false);
        }
    }, [load]);

    const clearActionError = useCallback(() => setActionError(null), []);

    return { inventory, loadError, actionError, busySlot, paidBusy, load, toggle, refreshPaid, clearActionError };
}

export type ApifyInventoryState = ReturnType<typeof useApifyInventory>;

export function ApifyAccountsSection({ state }: { state: ApifyInventoryState }) {
    return <AccountsView
        inventory={state.inventory}
        loadError={state.loadError}
        actionError={state.actionError}
        busySlot={state.busySlot}
        paidBusy={state.paidBusy}
        onRetry={() => void state.load()}
        onToggle={row => void state.toggle(row)}
        onRefreshPaid={() => void state.refreshPaid()}
    />;
}

/** The same screen for a console that keeps no inventory of its own (체리): loads once and on each refresh. */
export function ApifyAccountsPanel({ refreshVersion = 0 }: { refreshVersion?: number }) {
    const state = useApifyInventory();
    const { load } = state;
    useEffect(() => { void load(); }, [load, refreshVersion]);
    return <ApifyAccountsSection state={state} />;
}
